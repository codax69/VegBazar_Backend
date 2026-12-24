import { Router } from "express";
import { verifyJWT, isAdmin } from "../middleware/auth.middleware.js";
import { majorLimiter } from "../middleware/rateLimiter.middleware.js";
import { asyncHandler } from "../utility/AsyncHandler.utility.js";
import { ApiResponse } from "../utility/ApiResponse.utility.js";
import { ApiError } from "../utility/ApiError.utility.js";
import WebhookEvent from "../Model/webhookEvent.model.js";
import OutboxJob from "../Model/outboxJob.model.js";
import ReconciliationIssue from "../Model/reconciliationIssue.model.js";
import Dispute from "../Model/dispute.model.js";
import Payment from "../Model/payment.model.js";
import Order from "../Model/order.model.js";
import {
  verifyRazorpayWebhookSignature,
  ingestWebhookEvent,
  replayDeadLetterWebhook,
} from "../services/webhookInbox.service.js";
import { requestRefund, createRefundRecordsInSession } from "../services/refund.service.js";
import { runTwoWayReconciliation } from "../services/reconciliation.service.js";
import { adminAdjustStock } from "../services/inventoryReservation.service.js";
import { getWebhookMetrics, recordWebhookOutcome } from "../services/alerting.service.js";
import { appendAuditLog } from "../utility/paymentStateMachine.utility.js";
import { createCheckoutOrderV2, verifyCheckoutPaymentV2 } from "../services/checkoutV2.service.js";
import mongoose from "mongoose";
import { releaseReservationForOrder } from "../services/inventoryReservation.service.js";

const router = Router();

/**
 * Durable v2 Razorpay webhook receiver.
 * Raw body captured in app.js BEFORE express.json(); never rate-limited.
 */
router.post(
  "/webhook",
  asyncHandler(async (req, res) => {
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!secret) {
      await recordWebhookOutcome(false);
      return res.status(503).json(new ApiResponse(503, null, "Webhook secret not configured"));
    }

    const rawBody = Buffer.isBuffer(req.rawBody) ? req.rawBody : Buffer.isBuffer(req.body) ? req.body : null;
    const signature = req.get("x-razorpay-signature");
    if (!rawBody || !verifyRazorpayWebhookSignature(rawBody, signature, secret)) {
      return res.status(400).json(new ApiResponse(400, null, "Invalid webhook signature"));
    }

    let payload;
    try {
      payload = JSON.parse(rawBody.toString("utf8"));
    } catch {
      return res.status(400).json(new ApiResponse(400, null, "Malformed JSON payload"));
    }

    const eventId = req.get("x-razorpay-event-id");
    const eventType = payload?.event;
    if (!eventId || !eventType) {
      return res.status(400).json(new ApiResponse(400, null, "Missing event ID or event type"));
    }

    try {
      const result = await ingestWebhookEvent({ eventId, eventType, payload });
      return res.status(200).json(new ApiResponse(200, result, result.duplicate ? "Duplicate acknowledged" : "Webhook stored"));
    } catch (err) {
      console.error("[payments/webhook] Failed to persist event:", err.message);
      return res.status(503).json(new ApiResponse(503, null, "Temporary storage failure; please retry"));
    }
  }),
);

// Feature-flagged v2 Order-at-checkout endpoints
router.post(
  "/v2/checkout",
  verifyJWT,
  majorLimiter,
  asyncHandler(async (req, res) => {
    if (process.env.NEW_CHECKOUT_FLOW !== "true") {
      throw new ApiError(503, "NEW_CHECKOUT_FLOW is disabled");
    }
    const idempotencyKey = req.get("Idempotency-Key") || req.get("X-Idempotency-Key");
    const result = await createCheckoutOrderV2({
      customerId: req.user.id,
      clientIdempotencyKey: idempotencyKey,
      orderType: req.body?.orderType || "custom",
      selectedBasket: req.body?.selectedBasket || null,
      selectedVegetables: req.body?.selectedVegetables || [],
      deliveryAddressId: req.body?.deliveryAddressId || null,
      deliverySlot: req.body?.deliverySlot || "8AM-10AM",
      couponCode: req.body?.couponCode || null,
      useWallet: Boolean(req.body?.useWallet),
    });
    res.status(result.reused ? 200 : 201).json(new ApiResponse(result.reused ? 200 : 201, result, "V2 checkout order ready"));
  }),
);

router.post(
  "/v2/verify",
  verifyJWT,
  majorLimiter,
  asyncHandler(async (req, res) => {
    const result = await verifyCheckoutPaymentV2({
      customerId: req.user.id,
      razorpayOrderId: req.body?.razorpay_order_id,
      razorpayPaymentId: req.body?.razorpay_payment_id,
      razorpaySignature: req.body?.razorpay_signature,
    });
    res.status(200).json(new ApiResponse(200, result, "Payment processed"));
  }),
);

// Customer cancellation (allowed only in pending_payment or confirmed per D11)
// Refund records are created ATOMICALLY inside the same Mongo transaction as cancellation.
router.post(
  "/orders/:orderCode/cancel",
  verifyJWT,
  majorLimiter,
  asyncHandler(async (req, res) => {
    const { orderCode } = req.params;
    const reason = String(req.body?.reason || "Customer cancelled").trim();
    const session = await mongoose.startSession();
    session.startTransaction();
    try {
      const order = await Order.findOne({ orderId: orderCode }).session(session);
      if (!order) throw new ApiError(404, "Order not found");
      if (order.customerInfo.toString() !== req.user.id.toString() && req.user.role !== "admin") {
        throw new ApiError(403, "Access denied");
      }
      const currentState = order.canonicalStatus;
      if (!["pending_payment", "confirmed"].includes(currentState)) {
        throw new ApiError(409, `Cancellation not allowed once order is in '${currentState || order.orderStatus}'`);
      }

      let refundResult = null;
      if (currentState === "confirmed") {
        const payment = order.appliedPaymentId
          ? await Payment.findById(order.appliedPaymentId).session(session)
          : null;
        if (payment?.disputeHold) {
          throw new ApiError(409, "Cannot cancel/refund order while payment has an active dispute hold");
        }
        const totalRefundPaise = (payment?.capturedPaise || 0) + (order.walletCreditPaise || 0);
        if (totalRefundPaise > 0) {
          refundResult = await createRefundRecordsInSession({
            order,
            payment,
            amountPaise: totalRefundPaise,
            reason,
            source: "auto_cancel",
            requestedBy: req.user.id,
            session,
          });
        }
      }

      order.canonicalStatus = "cancelled";
      order.orderStatus = "cancelled";
      await order.save({ session });
      await releaseReservationForOrder({ order, reason: "customer_cancel", actor: req.user.id, session });
      await appendAuditLog(
        { entity: "order", entityId: order.orderId, fromState: currentState, toState: "cancelled", actor: req.user.id, source: "customer_api", reason },
        session,
      );
      await session.commitTransaction();

      res.status(200).json(new ApiResponse(200, { orderCode, status: "cancelled", refundResult }, "Order cancelled"));
    } catch (err) {
      try { if (session.inTransaction()) await session.abortTransaction(); } catch { /* ignore */ }
      throw err;
    } finally {
      await session.endSession();
    }
  }),
);

// ============= ADMIN ROUTES =============
router.post(
  "/admin/refunds",
  verifyJWT,
  isAdmin,
  majorLimiter,
  asyncHandler(async (req, res) => {
    const { orderId, amountPaise, reason, idempotencyKey } = req.body;
    const result = await requestRefund({
      orderId,
      amountPaise,
      reason,
      source: "api",
      requestedBy: req.user.id,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });
    res.status(result.duplicate ? 200 : 201).json(new ApiResponse(result.duplicate ? 200 : 201, result, "Refund queued"));
  }),
);

router.post(
  "/admin/stock/:vegetableId/adjust",
  verifyJWT,
  isAdmin,
  asyncHandler(async (req, res) => {
    const { unitType, newOnHand, reason } = req.body;
    if (!reason || !String(reason).trim()) throw new ApiError(400, "Adjustment reason required");
    const updated = await adminAdjustStock({
      vegetableId: req.params.vegetableId,
      unitType,
      newOnHand,
      actor: req.user.id,
      reason,
    });
    res.json(new ApiResponse(200, updated, "Stock adjusted"));
  }),
);

router.post(
  "/admin/webhooks/:id/replay",
  verifyJWT,
  isAdmin,
  asyncHandler(async (req, res) => {
    const replayed = await replayDeadLetterWebhook(req.params.id);
    if (!replayed) throw new ApiError(404, "Dead-letter webhook not found");
    res.json(new ApiResponse(200, replayed, "Webhook queued for replay"));
  }),
);

router.get(
  "/admin/reconciliation",
  verifyJWT,
  isAdmin,
  asyncHandler(async (req, res) => {
    const filter = req.query.status ? { status: String(req.query.status) } : {};
    const issues = await ReconciliationIssue.find(filter).sort({ detectedAt: -1 }).limit(100).lean();
    res.json(new ApiResponse(200, { issues }, "Reconciliation issues fetched"));
  }),
);

router.post(
  "/admin/reconciliation/run",
  verifyJWT,
  isAdmin,
  asyncHandler(async (req, res) => {
    const { rzpPayments = [], rzpRefunds = [], rzpSettlements = [] } = req.body || {};
    const summary = await runTwoWayReconciliation({ rzpPayments, rzpRefunds, rzpSettlements });
    res.json(new ApiResponse(200, summary, "Reconciliation sweep completed"));
  }),
);

router.patch(
  "/admin/reconciliation/:id",
  verifyJWT,
  isAdmin,
  asyncHandler(async (req, res) => {
    const { status, owner, resolutionNote } = req.body;
    if (!["open", "investigating", "resolved", "ignored"].includes(status)) {
      throw new ApiError(400, "Invalid issue status");
    }
    const existing = await ReconciliationIssue.findById(req.params.id);
    if (!existing) throw new ApiError(404, "Issue not found");
    const prev = existing.status;
    existing.status = status;
    if (owner !== undefined) existing.owner = owner;
    if (resolutionNote !== undefined) existing.resolutionNote = resolutionNote;
    if (status === "resolved") existing.resolvedAt = new Date();
    await existing.save();

    await appendAuditLog({
      entity: "reconciliation",
      entityId: existing._id,
      fromState: prev,
      toState: status,
      actor: req.user.id,
      source: "admin_api",
      reason: resolutionNote || null,
    });
    res.json(new ApiResponse(200, existing, "Reconciliation issue updated"));
  }),
);

router.get(
  "/admin/disputes",
  verifyJWT,
  isAdmin,
  asyncHandler(async (_req, res) => {
    const disputes = await Dispute.find().sort({ respondBy: 1, createdAt: -1 }).limit(100).lean();
    res.json(new ApiResponse(200, { disputes }, "Disputes fetched"));
  }),
);

router.get(
  "/admin/health",
  verifyJWT,
  isAdmin,
  asyncHandler(async (_req, res) => {
    const [pendingWebhooks, deadWebhooks, pendingOutbox, deadOutbox, openIssues, openDisputes] = await Promise.all([
      WebhookEvent.countDocuments({ status: "pending" }),
      WebhookEvent.countDocuments({ status: "dead_letter" }),
      OutboxJob.countDocuments({ status: "pending" }),
      OutboxJob.countDocuments({ status: "dead_letter" }),
      ReconciliationIssue.countDocuments({ status: { $in: ["open", "investigating"] } }),
      Dispute.countDocuments({ status: { $in: ["created", "under_review", "action_required"] } }),
    ]);
    res.json(
      new ApiResponse(
        200,
        {
          webhookMetrics: getWebhookMetrics(),
          queues: { pendingWebhooks, deadWebhooks, pendingOutbox, deadOutbox },
          openIssues,
          openDisputes,
        },
        "Payment reliability health",
      ),
    );
  }),
);

export default router;
