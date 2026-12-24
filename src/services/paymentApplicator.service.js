import crypto from "crypto";
import mongoose from "mongoose";
import Order from "../Model/order.model.js";
import Payment from "../Model/payment.model.js";
import Refund from "../Model/refund.model.js";
import ReconciliationIssue from "../Model/reconciliationIssue.model.js";
import {
  appendAuditLog,
  canTransition,
  isSlotStillAchievable,
} from "../utility/paymentStateMachine.utility.js";
import { enqueueOutboxJob } from "./outboxWorker.service.js";

const createAutoRefundRecord = async (
  { order, payment, reason, source, amountPaise, includeWallet = false },
  session,
) => {
  const idempotencyKey = `rfnd_${crypto.randomUUID().replace(/-/g, "")}`;
  const reqBody = {
    amount: amountPaise,
    speed: "normal",
    notes: {
      orderId: order.orderId,
      paymentId: payment.razorpayPaymentId,
      reason,
      idempotencyKey,
    },
  };

  // Atomically reserve refund budget on Payment
  const reserved = await Payment.findOneAndUpdate(
    {
      _id: payment._id,
      status: "captured",
      disputeHold: false,
      $expr: {
        $lte: [{ $add: ["$refundedPaise", "$pendingRefundPaise", amountPaise] }, "$capturedPaise"],
      },
    },
    { $inc: { pendingRefundPaise: amountPaise } },
    { returnDocument: "after", session },
  );

  if (!reserved) {
    return null;
  }

  const [refundDoc] = await Refund.create(
    [
      {
        orderId: order._id,
        orderCode: order.orderId,
        paymentId: payment._id,
        razorpayPaymentId: payment.razorpayPaymentId,
        idempotencyKey,
        source,
        leg: "razorpay",
        amountPaise,
        currency: payment.currency || "INR",
        status: "requested",
        reason,
        requestedBy: "system",
        requestBody: reqBody,
        requestBodyHash: crypto.createHash("sha256").update(JSON.stringify(reqBody)).digest("hex"),
      },
    ],
    { session },
  );

  await enqueueOutboxJob(
    {
      dedupeKey: `submit_refund:${refundDoc._id}`,
      jobType: "submit_refund",
      payload: { refundId: refundDoc._id.toString(), paymentId: payment._id.toString() },
    },
    session,
  );

  await appendAuditLog(
    {
      entity: "refund",
      entityId: refundDoc._id,
      fromState: null,
      toState: "requested",
      actor: "system",
      source,
      reason,
      meta: { orderCode: order.orderId, amountPaise },
    },
    session,
  );

  // Also refund wallet leg on cancelled / expired late captures when wallet debit was not already released
  if (includeWallet && (order.walletCreditPaise || 0) > 0 && order.walletDebitState !== "released") {
    const remainingWallet = Math.max(
      0,
      (order.walletCreditPaise || 0) - (order.walletRefundedPaise || 0) - (order.pendingWalletRefundPaise || 0),
    );
    if (remainingWallet > 0) {
      await Order.updateOne(
        { _id: order._id },
        { $inc: { pendingWalletRefundPaise: remainingWallet } },
        { session },
      );
      const [walletRefundDoc] = await Refund.create(
        [
          {
            orderId: order._id,
            orderCode: order.orderId,
            paymentId: payment._id,
            idempotencyKey: `${idempotencyKey}_w`,
            source,
            leg: "wallet",
            amountPaise: remainingWallet,
            currency: "INR",
            status: "requested",
            reason,
            requestedBy: "system",
          },
        ],
        { session },
      );
      await enqueueOutboxJob(
        {
          dedupeKey: `wallet_refund:${walletRefundDoc._id}`,
          jobType: "wallet_refund",
          payload: { refundId: walletRefundDoc._id.toString(), userId: order.customerInfo?.toString?.() },
        },
        session,
      );
    }
  }

  return refundDoc;
};

const logBlockedRefundIssue = async ({ order, razorpayPaymentId, amountPaise, reason }, session) => {
  await ReconciliationIssue.findOneAndUpdate(
    { fingerprint: `refund_blocked:${razorpayPaymentId}` },
    {
      $setOnInsert: {
        fingerprint: `refund_blocked:${razorpayPaymentId}`,
        type: "refund_mismatch",
        severity: "critical",
        status: "open",
        orderCode: order.orderId,
        razorpayPaymentId,
        expectedPaise: amountPaise,
        details: { reason },
      },
    },
    { upsert: true, session },
  );
};

/**
 * Single canonical idempotent payment applicator called by:
 *  - checkout callback verification
 *  - webhook worker (payment.authorized / payment.captured / payment.failed)
 *  - reconciliation sweep
 *
 * Never calls Razorpay or messaging inside the DB transaction.
 * Reservation hooks are injected (`consumeReservation`, `tryReReserve`) so Phase 2
 * works cleanly with Phase 3 inventory reservation logic.
 */
export const applyPayment = async ({
  razorpayOrderId,
  razorpayPaymentId,
  status, // "authorized" | "captured" | "failed"
  amountPaise,
  currency = "INR",
  method = null,
  failureCode = null,
  failureDescription = null,
  source = "webhook",
  actor = "system",
  consumeReservation = async () => ({ consumed: true }),
  tryReReserve = async () => ({ reserved: false }),
}) => {
  if (!razorpayOrderId || !razorpayPaymentId || !["authorized", "captured", "failed"].includes(status)) {
    throw new Error("Invalid applyPayment input");
  }
  if (!Number.isInteger(amountPaise) || amountPaise <= 0) {
    throw new Error("Payment amountPaise must be a positive integer");
  }

  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const order = await Order.findOne({ razorpayOrderId }).session(session);
    if (!order) {
      // Legacy pre-v2 order created outside Order-at-checkout flow: never guess.
      await ReconciliationIssue.findOneAndUpdate(
        { fingerprint: `legacy_missing_order:${razorpayPaymentId}` },
        {
          $setOnInsert: {
            fingerprint: `legacy_missing_order:${razorpayPaymentId}`,
            type: status === "captured" ? "captured_without_confirmed_order" : "legacy_missing_order",
            severity: status === "captured" ? "critical" : "medium",
            status: "open",
            razorpayPaymentId,
            actualPaise: amountPaise,
            details: { razorpayOrderId, status, source },
          },
        },
        { upsert: true, session },
      );
      await session.commitTransaction();
      return { outcome: "order_missing", reconciliationLogged: true };
    }

    // Validate amount & currency match server-computed snapshot
    const expectedPaise = order.onlinePayablePaise ?? Math.round((order.finalPayableAmount || 0) * 100);
    if (status === "captured" && (amountPaise !== expectedPaise || currency !== "INR")) {
      await ReconciliationIssue.findOneAndUpdate(
        { fingerprint: `amount_mismatch:${razorpayPaymentId}` },
        {
          $setOnInsert: {
            fingerprint: `amount_mismatch:${razorpayPaymentId}`,
            type: "amount_mismatch",
            severity: "critical",
            status: "open",
            orderCode: order.orderId,
            razorpayPaymentId,
            expectedPaise,
            actualPaise: amountPaise,
            details: { currency, source },
          },
        },
        { upsert: true, session },
      );
      await session.commitTransaction();
      return { outcome: "amount_mismatch", expectedPaise, actualPaise: amountPaise };
    }

    // Load or create Payment doc
    let payment = await Payment.findOne({ razorpayPaymentId }).session(session);
    if (!payment) {
      [payment] = await Payment.create(
        [
          {
            orderId: order._id,
            orderCode: order.orderId,
            provider: "razorpay",
            razorpayOrderId,
            razorpayPaymentId,
            status: "created",
            amountPaise,
            currency,
            method,
          },
        ],
        { session },
      );
    }

    // Captured is terminal — late failure or duplicate webhook NEVER reverts it.
    if (payment.status === "captured") {
      await session.commitTransaction();
      return { outcome: "already_captured", paymentId: payment._id, orderCode: order.orderId };
    }

    // Non-captured transitions
    if (status !== "captured") {
      if (canTransition("payment", payment.status, status)) {
        const prevStatus = payment.status;
        payment.status = status;
        if (status === "authorized") payment.authorizedAt = new Date();
        if (status === "failed") {
          payment.failedAt = new Date();
          payment.failureCode = failureCode;
          payment.failureDescription = failureDescription;
        }
        await payment.save({ session });
        await appendAuditLog(
          {
            entity: "payment",
            entityId: payment._id,
            fromState: prevStatus,
            toState: status,
            actor,
            source,
            meta: { orderCode: order.orderId, razorpayPaymentId },
          },
          session,
        );
      }
      await session.commitTransaction();
      return { outcome: status, paymentId: payment._id, orderCode: order.orderId };
    }

    // Transition Payment → captured
    const prevPaymentStatus = payment.status;
    payment.status = "captured";
    payment.capturedPaise = amountPaise;
    payment.capturedAt = new Date();
    payment.method = method || payment.method;

    // Duplicate capture: order already has a different applied payment
    if (order.appliedPaymentId && order.appliedPaymentId.toString() !== payment._id.toString()) {
      payment.isApplied = false;
      await payment.save({ session });

      await appendAuditLog(
        {
          entity: "payment",
          entityId: payment._id,
          fromState: prevPaymentStatus,
          toState: "captured",
          actor,
          source,
          reason: "duplicate_capture",
          meta: { orderCode: order.orderId, appliedPaymentId: order.appliedPaymentId.toString() },
        },
        session,
      );

      const refundDoc = await createAutoRefundRecord(
        {
          order,
          payment,
          reason: "Duplicate capture on already-paid order",
          source: "auto_duplicate_capture",
          amountPaise,
        },
        session,
      );

      await ReconciliationIssue.findOneAndUpdate(
        { fingerprint: `duplicate_capture:${razorpayPaymentId}` },
        {
          $setOnInsert: {
            fingerprint: `duplicate_capture:${razorpayPaymentId}`,
            type: "duplicate_capture",
            severity: "high",
            status: "open",
            orderCode: order.orderId,
            razorpayPaymentId,
            actualPaise: amountPaise,
          },
        },
        { upsert: true, session },
      );

      if (!refundDoc) {
        await logBlockedRefundIssue({ order, razorpayPaymentId, amountPaise, reason: "duplicate_capture_refund_blocked" }, session);
        await session.commitTransaction();
        return { outcome: "refund_blocked_needs_review", orderCode: order.orderId };
      }

      await session.commitTransaction();
      return { outcome: "duplicate_capture_refund_queued", orderCode: order.orderId };
    }

    const orderState = order.canonicalStatus || "pending_payment";
    const slotAchievable = isSlotStillAchievable({ slotEndAtUtc: order.slotEndAtUtc });

    // Case: captured after customer cancellation → never revive, full refund (Razorpay + wallet)
    if (orderState === "cancelled") {
      payment.isApplied = false;
      await payment.save({ session });
      const refundDoc = await createAutoRefundRecord(
        {
          order,
          payment,
          reason: "Payment captured after order cancellation",
          source: "auto_cancel",
          amountPaise,
          includeWallet: true,
        },
        session,
      );
      if (!refundDoc) {
        await logBlockedRefundIssue({ order, razorpayPaymentId, amountPaise, reason: "cancelled_refund_blocked" }, session);
        await session.commitTransaction();
        return { outcome: "refund_blocked_needs_review", orderCode: order.orderId };
      }
      await enqueueOutboxJob(
        {
          dedupeKey: `notify_cancel_refund:${razorpayPaymentId}`,
          jobType: "notify_customer",
          payload: { orderCode: order.orderId, template: "captured_after_cancel" },
        },
        session,
      );
      await session.commitTransaction();
      return { outcome: "cancelled_refund_queued", orderCode: order.orderId };
    }

    // Case: delivery slot/date already passed → manual review, never reschedule silently
    if (!slotAchievable && ["pending_payment", "expired"].includes(orderState)) {
      const updatedReviewOrder = await Order.findOneAndUpdate(
        { _id: order._id, appliedPaymentId: null },
        {
          $set: {
            canonicalStatus: "needs_review",
            paymentStatus: "completed",
            razorpayPaymentId,
            appliedPaymentId: payment._id,
          },
        },
        { returnDocument: "after", session },
      );
      if (!updatedReviewOrder) {
        throw new Error(`Concurrent order update blocked needs_review transition for ${order.orderId}`);
      }
      payment.isApplied = true;
      await payment.save({ session });
      await appendAuditLog(
        {
          entity: "order",
          entityId: order.orderId,
          fromState: orderState,
          toState: "needs_review",
          actor,
          source,
          reason: "Payment captured after original delivery slot passed",
        },
        session,
      );
      await enqueueOutboxJob(
        {
          dedupeKey: `notify_admin_slot_passed:${order.orderId}`,
          jobType: "notify_admin",
          payload: { orderCode: order.orderId, reason: "slot_passed_after_capture" },
        },
        session,
      );
      await session.commitTransaction();
      return { outcome: "needs_review_slot_passed", orderCode: order.orderId };
    }

    // Case: captured after reservation expiry → try re-reserve, else full refund (Razorpay + wallet)
    if (orderState === "expired") {
      const reReserve = await tryReReserve({ order, session });
      if (!reReserve?.reserved) {
        payment.isApplied = false;
        await payment.save({ session });
        const refundDoc = await createAutoRefundRecord(
          {
            order,
            payment,
            reason: "Captured after expiry and stock unavailable",
            source: "auto_late_capture",
            amountPaise,
            includeWallet: true,
          },
          session,
        );
        if (!refundDoc) {
          await logBlockedRefundIssue({ order, razorpayPaymentId, amountPaise, reason: "expired_refund_blocked" }, session);
          await session.commitTransaction();
          return { outcome: "refund_blocked_needs_review", orderCode: order.orderId };
        }
        await enqueueOutboxJob(
          {
            dedupeKey: `notify_expired_refund:${razorpayPaymentId}`,
            jobType: "notify_customer",
            payload: { orderCode: order.orderId, template: "captured_after_expiry_refunded" },
          },
          session,
        );
        await session.commitTransaction();
        return { outcome: "expired_refund_queued", orderCode: order.orderId };
      }
    }

    // Normal confirm path (pending_payment OR re-reserved expired)
    const consumeOutcome = await consumeReservation({ order, session });
    if (!consumeOutcome?.consumed && orderState === "pending_payment") {
      // Reservation lost race with expiry — attempt re-reserve before refunding
      const reReserve = await tryReReserve({ order, session });
      if (!reReserve?.reserved) {
        payment.isApplied = false;
        await payment.save({ session });
        const refundDoc = await createAutoRefundRecord(
          {
            order,
            payment,
            reason: "Reservation expired during capture and stock unavailable",
            source: "auto_late_capture",
            amountPaise,
            includeWallet: true,
          },
          session,
        );
        if (!refundDoc) {
          await logBlockedRefundIssue({ order, razorpayPaymentId, amountPaise, reason: "expired_race_refund_blocked" }, session);
          await session.commitTransaction();
          return { outcome: "refund_blocked_needs_review", orderCode: order.orderId };
        }
        await session.commitTransaction();
        return { outcome: "expired_refund_queued", orderCode: order.orderId };
      }
    }

    payment.isApplied = true;
    await payment.save({ session });

    const confirmedOrder = await Order.findOneAndUpdate(
      { _id: order._id, appliedPaymentId: null, canonicalStatus: { $in: ["pending_payment", "expired"] } },
      {
        $set: {
          canonicalStatus: "confirmed",
          orderStatus: "placed",
          paymentStatus: "completed",
          razorpayPaymentId,
          appliedPaymentId: payment._id,
          walletDebitState: order.walletCreditPaise > 0 ? "consumed" : "none",
          couponState: order.couponId ? "consumed" : "none",
          expiresAt: null,
        },
      },
      { returnDocument: "after", session },
    );

    if (!confirmedOrder) {
      throw new Error(`Could not confirm order ${order.orderId} due to concurrent state change`);
    }

    await appendAuditLog(
      {
        entity: "payment",
        entityId: payment._id,
        fromState: prevPaymentStatus,
        toState: "captured",
        actor,
        source,
        meta: { orderCode: order.orderId, razorpayPaymentId },
      },
      session,
    );
    await appendAuditLog(
      {
        entity: "order",
        entityId: order.orderId,
        fromState: orderState,
        toState: "confirmed",
        actor,
        source,
        meta: { razorpayPaymentId },
      },
      session,
    );

    await enqueueOutboxJob(
      {
        dedupeKey: `invoice:${order.orderId}`,
        jobType: "send_invoice",
        payload: { orderId: order._id.toString(), orderCode: order.orderId },
      },
      session,
    );
    await enqueueOutboxJob(
      {
        dedupeKey: `notify_admin_confirmed:${order.orderId}`,
        jobType: "notify_admin",
        payload: { orderCode: order.orderId, event: "order_confirmed" },
      },
      session,
    );

    await session.commitTransaction();
    return { outcome: "confirmed", orderCode: order.orderId, paymentId: payment._id };
  } catch (err) {
    try {
      if (session.inTransaction()) await session.abortTransaction();
    } catch {
      // ignore abort failure
    }
    throw err;
  } finally {
    await session.endSession();
  }
};
