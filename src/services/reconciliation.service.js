import Order from "../Model/order.model.js";
import Payment from "../Model/payment.model.js";
import Refund from "../Model/refund.model.js";
import ReconciliationIssue from "../Model/reconciliationIssue.model.js";
import { emitAlert } from "./alerting.service.js";

const upsertIssue = async ({ fingerprint, type, severity = "high", orderCode = null, razorpayPaymentId = null, razorpayRefundId = null, expectedPaise = null, actualPaise = null, details = {} }) => {
  const doc = await ReconciliationIssue.findOneAndUpdate(
    { fingerprint },
    {
      $setOnInsert: {
        fingerprint,
        type,
        severity,
        status: "open",
        orderCode,
        razorpayPaymentId,
        razorpayRefundId,
        expectedPaise,
        actualPaise,
        details,
        detectedAt: new Date(),
      },
    },
    { upsert: true, returnDocument: "after" },
  );
  return doc;
};

/**
 * Pure settlement math verification:
 *   expectedNet = capturedPaise - refundedPaise - feePaise - taxPaise - disputeDebitsPaise + disputeCreditsPaise
 * Handles partial and negative settlements safely.
 */
export const verifySettlementMath = ({
  settlementId,
  capturedPaise = 0,
  refundedPaise = 0,
  feePaise = 0,
  taxPaise = 0,
  disputeDebitsPaise = 0,
  disputeCreditsPaise = 0,
  reportedNetPaise = 0,
}) => {
  const expectedNetPaise = capturedPaise - refundedPaise - feePaise - taxPaise - disputeDebitsPaise + disputeCreditsPaise;
  const variancePaise = reportedNetPaise - expectedNetPaise;
  return {
    settlementId,
    expectedNetPaise,
    reportedNetPaise,
    variancePaise,
    matched: variancePaise === 0,
  };
};

/**
 * Two-way reconciliation comparing Razorpay snapshots against local MongoDB state.
 * Accepts injected Razorpay API lists so tests and cron jobs share identical logic.
 */
export const runTwoWayReconciliation = async ({
  rzpPayments = [],
  rzpRefunds = [],
  rzpSettlements = [],
  staleRefundAfterMs = 15 * 60 * 1000,
} = {}) => {
  const detected = [];
  const rzpPaymentById = new Map(rzpPayments.map((p) => [p.id, p]));
  const rzpRefundById = new Map(rzpRefunds.map((r) => [r.id, r]));

  // 1) Gateway → Local payments
  for (const gp of rzpPayments) {
    if (gp.status !== "captured") continue;
    const localPayment = await Payment.findOne({ razorpayPaymentId: gp.id }).lean();
    if (!localPayment) {
      detected.push(
        await upsertIssue({
          fingerprint: `captured_without_confirmed_order:${gp.id}`,
          type: "captured_without_confirmed_order",
          severity: "critical",
          razorpayPaymentId: gp.id,
          actualPaise: gp.amount,
          details: { razorpayOrderId: gp.order_id },
        }),
      );
      continue;
    }

    if (localPayment.capturedPaise !== gp.amount || localPayment.status !== "captured") {
      detected.push(
        await upsertIssue({
          fingerprint: `amount_mismatch:${gp.id}`,
          type: "amount_mismatch",
          severity: "critical",
          orderCode: localPayment.orderCode,
          razorpayPaymentId: gp.id,
          expectedPaise: localPayment.amountPaise,
          actualPaise: gp.amount,
          details: { localStatus: localPayment.status },
        }),
      );
    }

    if (!localPayment.isApplied) {
      const order = await Order.findById(localPayment.orderId).lean();
      if (order?.appliedPaymentId && order.appliedPaymentId.toString() !== localPayment._id.toString()) {
        detected.push(
          await upsertIssue({
            fingerprint: `duplicate_capture:${gp.id}`,
            type: "duplicate_capture",
            severity: "high",
            orderCode: localPayment.orderCode,
            razorpayPaymentId: gp.id,
            actualPaise: gp.amount,
          }),
        );
      }
    }
  }

  // 2) Local → Gateway paid orders without capture
  const localPaidOrders = await Order.find({
    paymentMethod: "ONLINE",
    paymentStatus: "completed",
  }).lean();

  for (const order of localPaidOrders) {
    if (!order.razorpayPaymentId) {
      detected.push(
        await upsertIssue({
          fingerprint: `paid_order_without_capture:${order.orderId}`,
          type: "paid_order_without_capture",
          severity: "critical",
          orderCode: order.orderId,
          expectedPaise: order.onlinePayablePaise ?? Math.round((order.finalPayableAmount || 0) * 100),
        }),
      );
      continue;
    }
    if (rzpPayments.length > 0) {
      const gp = rzpPaymentById.get(order.razorpayPaymentId);
      if (!gp || gp.status !== "captured") {
        detected.push(
          await upsertIssue({
            fingerprint: `paid_order_without_capture:${order.orderId}:${order.razorpayPaymentId}`,
            type: "paid_order_without_capture",
            severity: "critical",
            orderCode: order.orderId,
            razorpayPaymentId: order.razorpayPaymentId,
            details: { gatewayStatus: gp?.status || "missing" },
          }),
        );
      }
    }
  }

  // 3) Gateway → Local refunds (missing Dashboard refunds + mismatches)
  for (const gr of rzpRefunds) {
    const localRefund = await Refund.findOne({ razorpayRefundId: gr.id }).lean();
    if (!localRefund) {
      detected.push(
        await upsertIssue({
          fingerprint: `missing_dashboard_refund:${gr.id}`,
          type: "missing_dashboard_refund",
          severity: "high",
          razorpayPaymentId: gr.payment_id,
          razorpayRefundId: gr.id,
          actualPaise: gr.amount,
        }),
      );
      continue;
    }
    if (localRefund.amountPaise !== gr.amount || (gr.status === "processed" && localRefund.status !== "processed")) {
      detected.push(
        await upsertIssue({
          fingerprint: `refund_mismatch:${gr.id}`,
          type: "refund_mismatch",
          severity: "high",
          orderCode: localRefund.orderCode,
          razorpayPaymentId: gr.payment_id,
          razorpayRefundId: gr.id,
          expectedPaise: localRefund.amountPaise,
          actualPaise: gr.amount,
          details: { localStatus: localRefund.status, gatewayStatus: gr.status },
        }),
      );
    }
  }

  // 4) Stuck unknown refunds
  const staleBefore = new Date(Date.now() - staleRefundAfterMs);
  const stuckRefunds = await Refund.find({
    status: { $in: ["unknown", "submitting"] },
    updatedAt: { $lte: staleBefore },
  }).lean();
  for (const sr of stuckRefunds) {
    detected.push(
      await upsertIssue({
        fingerprint: `stuck_unknown_refund:${sr._id}`,
        type: "stuck_unknown_refund",
        severity: "high",
        orderCode: sr.orderCode,
        razorpayPaymentId: sr.razorpayPaymentId,
        expectedPaise: sr.amountPaise,
        details: { idempotencyKey: sr.idempotencyKey, gatewayPresent: sr.razorpayRefundId ? rzpRefundById.has(sr.razorpayRefundId) : false },
      }),
    );
  }

  // 5) Settlement variance (T+2 / T+3, incl. fees, tax, dispute debits, negative nets)
  for (const s of rzpSettlements) {
    const check = verifySettlementMath(s);
    if (!check.matched) {
      detected.push(
        await upsertIssue({
          fingerprint: `settlement_variance:${s.settlementId}`,
          type: "settlement_variance",
          severity: "high",
          expectedPaise: check.expectedNetPaise,
          actualPaise: check.reportedNetPaise,
          details: check,
        }),
      );
    }
  }

  if (detected.length > 0) {
    await emitAlert({
      level: "high",
      code: "RECONCILIATION_ISSUES_FOUND",
      message: `Reconciliation detected ${detected.length} issue(s)`,
      meta: { count: detected.length },
    });
  }

  return { issuesCount: detected.length, issues: detected };
};
