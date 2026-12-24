import crypto from "crypto";
import mongoose from "mongoose";
import Razorpay from "razorpay";
import Payment from "../Model/payment.model.js";
import Refund from "../Model/refund.model.js";
import Order from "../Model/order.model.js";
import Wallet from "../Model/wallet.model.js";
import WalletTransaction from "../Model/walletTransaction.model.js";
import ReconciliationIssue from "../Model/reconciliationIssue.model.js";
import { appendAuditLog } from "../utility/paymentStateMachine.utility.js";
import { enqueueOutboxJob } from "./outboxWorker.service.js";
import { emitAlert } from "./alerting.service.js";

/**
 * Razorpay Node SDK 2.9.x does not support per-call headers on payments.refund().
 * Instantiate a short-lived client carrying X-Refund-Idempotency.
 */
export const createIdempotentRazorpayClient = (idempotencyKey) => {
  if (!/^[a-zA-Z0-9_-]{10,128}$/.test(idempotencyKey)) {
    throw new Error("Invalid X-Refund-Idempotency key format");
  }
  return new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_SECRET,
    headers: { "X-Refund-Idempotency": idempotencyKey },
  });
};

const hashRequestBody = (body) =>
  crypto.createHash("sha256").update(JSON.stringify(body)).digest("hex");

/**
 * Plans refund split for WALLET_ONLINE orders per D8: Razorpay leg first, then wallet credit.
 */
export const planRefundSplit = ({ requestedPaise, remainingRazorpayPaise, remainingWalletPaise }) => {
  if (!Number.isInteger(requestedPaise) || requestedPaise <= 0) {
    throw new Error("requestedPaise must be a positive integer");
  }
  const razorpayPaise = Math.min(requestedPaise, Math.max(0, remainingRazorpayPaise));
  const walletPaise = Math.min(requestedPaise - razorpayPaise, Math.max(0, remainingWalletPaise));
  const shortfallPaise = requestedPaise - razorpayPaise - walletPaise;
  return { razorpayPaise, walletPaise, shortfallPaise };
};

/**
 * Creates Razorpay and/or wallet refund + outbox records inside an existing Mongo transaction.
 * Supports full WALLET-only orders (payment === null) and enforces atomic budget reservations.
 */
export const createRefundRecordsInSession = async ({
  order,
  payment = null,
  amountPaise,
  reason,
  source = "api",
  requestedBy = "system",
  idempotencyKey = `rfnd_${crypto.randomUUID().replace(/-/g, "")}`,
  session,
}) => {
  if (payment?.disputeHold) {
    const err = new Error("Refund blocked: payment has an active dispute hold");
    err.statusCode = 409;
    err.code = "DISPUTE_HOLD";
    throw err;
  }

  const remainingRzp =
    payment && payment.status === "captured"
      ? Math.max(0, payment.capturedPaise - payment.refundedPaise - payment.pendingRefundPaise)
      : 0;
  const remainingWallet = Math.max(
    0,
    (order.walletCreditPaise || 0) - (order.walletRefundedPaise || 0) - (order.pendingWalletRefundPaise || 0),
  );

  const split = planRefundSplit({
    requestedPaise: amountPaise,
    remainingRazorpayPaise: remainingRzp,
    remainingWalletPaise: remainingWallet,
  });

  if (split.shortfallPaise > 0) {
    const err = new Error("Requested refund exceeds remaining refundable balance");
    err.statusCode = 409;
    err.code = "REFUND_EXCEEDS_CAPTURED";
    throw err;
  }

  const createdRefunds = [];

  if (split.razorpayPaise > 0) {
    const reserved = await Payment.findOneAndUpdate(
      {
        _id: payment._id,
        status: "captured",
        disputeHold: false,
        $expr: {
          $lte: [{ $add: ["$refundedPaise", "$pendingRefundPaise", split.razorpayPaise] }, "$capturedPaise"],
        },
      },
      { $inc: { pendingRefundPaise: split.razorpayPaise } },
      { returnDocument: "after", session },
    );
    if (!reserved) {
      const err = new Error("Refund exceeds captured balance or dispute hold engaged");
      err.statusCode = 409;
      err.code = "REFUND_RESERVATION_FAILED";
      throw err;
    }

    const requestBody = {
      amount: split.razorpayPaise,
      speed: "normal",
      notes: { orderId: order.orderId, reason, idempotencyKey },
    };

    const [rzpRefund] = await Refund.create(
      [
        {
          orderId: order._id,
          orderCode: order.orderId,
          paymentId: payment._id,
          razorpayPaymentId: payment.razorpayPaymentId,
          idempotencyKey,
          source,
          leg: "razorpay",
          amountPaise: split.razorpayPaise,
          currency: payment.currency || "INR",
          status: "requested",
          reason,
          requestedBy,
          requestBody,
          requestBodyHash: hashRequestBody(requestBody),
        },
      ],
      { session },
    );

    await enqueueOutboxJob(
      {
        dedupeKey: `submit_refund:${rzpRefund._id}`,
        jobType: "submit_refund",
        payload: { refundId: rzpRefund._id.toString(), paymentId: payment._id.toString() },
      },
      session,
    );
    await appendAuditLog(
      { entity: "refund", entityId: rzpRefund._id, fromState: null, toState: "requested", actor: requestedBy, source, reason, meta: { leg: "razorpay", amountPaise: split.razorpayPaise } },
      session,
    );
    createdRefunds.push(rzpRefund);
  }

  if (split.walletPaise > 0) {
    const reservedOrder = await Order.findOneAndUpdate(
      {
        _id: order._id,
        $expr: {
          $lte: [
            { $add: [{ $ifNull: ["$walletRefundedPaise", 0] }, { $ifNull: ["$pendingWalletRefundPaise", 0] }, split.walletPaise] },
            { $ifNull: ["$walletCreditPaise", 0] },
          ],
        },
      },
      { $inc: { pendingWalletRefundPaise: split.walletPaise } },
      { returnDocument: "after", session },
    );
    if (!reservedOrder) {
      const err = new Error("Requested wallet refund exceeds remaining wallet credit");
      err.statusCode = 409;
      err.code = "WALLET_REFUND_EXCEEDS_CREDIT";
      throw err;
    }

    const walletKey = `${idempotencyKey}_w`;
    const [walletRefund] = await Refund.create(
      [
        {
          orderId: order._id,
          orderCode: order.orderId,
          ...(payment ? { paymentId: payment._id } : { paymentId: order._id }),
          idempotencyKey: walletKey,
          source,
          leg: "wallet",
          amountPaise: split.walletPaise,
          currency: "INR",
          status: "requested",
          reason,
          requestedBy,
        },
      ],
      { session },
    );

    await enqueueOutboxJob(
      {
        dedupeKey: `wallet_refund:${walletRefund._id}`,
        jobType: "wallet_refund",
        payload: { refundId: walletRefund._id.toString(), userId: order.customerInfo.toString() },
      },
      session,
    );
    await appendAuditLog(
      { entity: "refund", entityId: walletRefund._id, fromState: null, toState: "requested", actor: requestedBy, source, reason, meta: { leg: "wallet", amountPaise: split.walletPaise } },
      session,
    );
    createdRefunds.push(walletRefund);
  }

  return { refunds: createdRefunds, split };
};

/**
 * Atomically reserves refund amount and creates Refund + OutboxJob inside a transaction.
 */
export const requestRefund = async ({
  orderId,
  amountPaise,
  reason,
  source = "api",
  requestedBy,
  idempotencyKey = `rfnd_${crypto.randomUUID().replace(/-/g, "")}`,
}) => {
  if (!reason || !String(reason).trim()) {
    const err = new Error("Refund reason is required");
    err.statusCode = 400;
    throw err;
  }
  if (!Number.isInteger(amountPaise) || amountPaise <= 0) {
    const err = new Error("Refund amountPaise must be a positive integer");
    err.statusCode = 400;
    throw err;
  }

  const session = await mongoose.startSession();
  session.startTransaction();
  try {
    const existing = await Refund.findOne({ idempotencyKey }).session(session);
    if (existing) {
      await session.commitTransaction();
      return { refund: existing, duplicate: true };
    }

    const order = await Order.findById(orderId).session(session);
    if (!order) {
      const err = new Error("Order not found");
      err.statusCode = 404;
      throw err;
    }

    const payment = order.appliedPaymentId
      ? await Payment.findById(order.appliedPaymentId).session(session)
      : null;

    if ((!payment || payment.status !== "captured") && !(order.walletCreditPaise > 0)) {
      const err = new Error("No captured payment or wallet credit found for order");
      err.statusCode = 409;
      throw err;
    }

    const { refunds: createdRefunds, split } = await createRefundRecordsInSession({
      order,
      payment,
      amountPaise,
      reason,
      source,
      requestedBy,
      idempotencyKey,
      session,
    });

    await session.commitTransaction();
    return { refunds: createdRefunds, split, duplicate: false };
  } catch (err) {
    try {
      if (session.inTransaction()) await session.abortTransaction();
    } catch { /* ignore */ }
    throw err;
  } finally {
    await session.endSession();
  }
};

/**
 * Outbox worker handler: submits refund to Razorpay with exact saved body & X-Refund-Idempotency.
 */
export const submitRazorpayRefundJob = async (job, { clientFactory = createIdempotentRazorpayClient } = {}) => {
  const refund = await Refund.findById(job.payload.refundId);
  if (!refund || ["processed", "failed", "manual_review", "frozen_dispute"].includes(refund.status)) {
    return { skipped: true };
  }

  const payment = await Payment.findById(refund.paymentId);
  if (payment?.disputeHold) {
    refund.status = "frozen_dispute";
    await refund.save();
    return { frozen: true };
  }

  // Never alter requestBody on retry (Razorpay returns BAD_REQUEST on mismatch)
  if (refund.requestBody && refund.requestBodyHash !== hashRequestBody(refund.requestBody)) {
    throw new Error(`Refund body hash mismatch for ${refund.idempotencyKey}`);
  }

  refund.status = "submitting";
  refund.attempts += 1;
  refund.lastAttemptAt = new Date();
  await refund.save();

  const client = clientFactory(refund.idempotencyKey);
  try {
    const res = await client.payments.refund(refund.razorpayPaymentId, refund.requestBody);
    const rzpStatus = String(res?.status || "pending").toLowerCase();

    refund.razorpayRefundId = res?.id || refund.razorpayRefundId;
    if (rzpStatus === "processed") {
      await markRefundProcessed({ refund, razorpayRefundId: res.id, source: "api_response" });
    } else if (rzpStatus === "failed") {
      await markRefundFailed({ refund, errorDescription: res.error_description || "Razorpay refund failed", source: "api_response" });
    } else {
      refund.status = "pending";
      await refund.save();
    }
    return { status: refund.status, razorpayRefundId: refund.razorpayRefundId };
  } catch (err) {
    // 409 Conflict = prior request with same idempotency key still processing → retryable!
    if (err?.statusCode === 409) {
      refund.status = "unknown";
      refund.errorCode = "409_IN_PROGRESS";
      refund.errorDescription = "Razorpay refund still in progress; retrying";
      await refund.save();
      throw err;
    }
    refund.status = "unknown";
    refund.errorDescription = err.message;
    await refund.save();
    await emitAlert({
      level: "high",
      code: "REFUND_UNKNOWN",
      message: `Refund ${refund.idempotencyKey} returned unknown outcome — retrying with same idempotency key`,
      meta: { orderCode: refund.orderCode, error: err.message },
    });
    throw err;
  }
};

export const creditWalletRefundJob = async (job) => {
  const session = await mongoose.startSession();
  session.startTransaction();
  try {
    const refund = await Refund.findById(job.payload.refundId).session(session);
    if (!refund || refund.status === "processed") {
      await session.commitTransaction();
      return { skipped: true };
    }

    let wallet = await Wallet.findOne({ userId: job.payload.userId }).session(session);
    if (!wallet) {
      [wallet] = await Wallet.create([{ userId: job.payload.userId }], { session });
    }

    await WalletTransaction.createCreditTransaction(
      wallet._id,
      "refund",
      `REF_${refund._id}`,
      refund.amountPaise,
      `Refund for order ${refund.orderCode}`,
      session,
    );

    const prevStatus = refund.status;
    refund.status = "processed";
    refund.processedAt = new Date();
    await refund.save({ session });

    await Order.updateOne(
      { _id: refund.orderId },
      {
        $inc: {
          refundedPaise: refund.amountPaise,
          walletRefundedPaise: refund.amountPaise,
          pendingWalletRefundPaise: -refund.amountPaise,
        },
      },
      { session },
    );

    await appendAuditLog(
      { entity: "refund", entityId: refund._id, fromState: prevStatus, toState: "processed", actor: "system", source: "wallet_refund_job", meta: { amountPaise: refund.amountPaise } },
      session,
    );

    await session.commitTransaction();
    return { status: "processed" };
  } catch (err) {
    try { if (session.inTransaction()) await session.abortTransaction(); } catch { /* ignore */ }
    throw err;
  } finally {
    await session.endSession();
  }
};

export const markRefundProcessed = async ({ refund, razorpayRefundId, source = "webhook" }) => {
  const session = await mongoose.startSession();
  session.startTransaction();
  try {
    const locked = await Refund.findOneAndUpdate(
      { _id: refund._id, status: { $ne: "processed" } },
      { $set: { status: "processed", razorpayRefundId: razorpayRefundId || refund.razorpayRefundId, processedAt: new Date(), errorDescription: null } },
      { returnDocument: "before", session },
    );
    if (!locked) {
      await session.commitTransaction();
      return { alreadyProcessed: true };
    }

    await Payment.updateOne(
      { _id: refund.paymentId },
      { $inc: { refundedPaise: refund.amountPaise, pendingRefundPaise: -refund.amountPaise } },
      { session },
    );
    await Order.updateOne({ _id: refund.orderId }, { $inc: { refundedPaise: refund.amountPaise } }, { session });
    await appendAuditLog(
      { entity: "refund", entityId: refund._id, fromState: locked.status, toState: "processed", actor: "system", source, meta: { razorpayRefundId } },
      session,
    );
    await session.commitTransaction();
    return { processed: true };
  } catch (err) {
    try { if (session.inTransaction()) await session.abortTransaction(); } catch { /* ignore */ }
    throw err;
  } finally {
    await session.endSession();
  }
};

export const markRefundFailed = async ({ refund, errorDescription, source = "webhook" }) => {
  const session = await mongoose.startSession();
  session.startTransaction();
  try {
    const locked = await Refund.findOneAndUpdate(
      { _id: refund._id, status: { $nin: ["processed", "manual_review"] } },
      { $set: { status: "manual_review", failedAt: new Date(), errorDescription } },
      { returnDocument: "before", session },
    );
    if (!locked) {
      await session.commitTransaction();
      return { skipped: true };
    }

    await Payment.updateOne(
      { _id: refund.paymentId, pendingRefundPaise: { $gte: refund.amountPaise } },
      { $inc: { pendingRefundPaise: -refund.amountPaise } },
      { session },
    );
    await enqueueOutboxJob(
      {
        dedupeKey: `notify_refund_failed:${refund._id}`,
        jobType: "notify_customer",
        payload: { orderCode: refund.orderCode, template: "refund_failed_manual_review" },
      },
      session,
    );
    await appendAuditLog(
      { entity: "refund", entityId: refund._id, fromState: locked.status, toState: "manual_review", actor: "system", source, reason: errorDescription },
      session,
    );
    await session.commitTransaction();
  } catch (err) {
    try { if (session.inTransaction()) await session.abortTransaction(); } catch { /* ignore */ }
    throw err;
  } finally {
    await session.endSession();
  }

  await emitAlert({
    level: "high",
    code: "REFUND_FAILED",
    message: `Refund ${refund.idempotencyKey} failed and requires manual review`,
    meta: { orderCode: refund.orderCode, errorDescription },
  });
  return { status: "manual_review" };
};

/**
 * Handles refund.created / refund.processed / refund.failed webhooks,
 * including importing refunds initiated directly in Razorpay Dashboard.
 */
export const applyRefundWebhook = async ({ eventType, refundEntity }) => {
  const rzpRefundId = refundEntity?.id;
  const rzpPaymentId = refundEntity?.payment_id;
  if (!rzpRefundId || !rzpPaymentId) throw new Error("Missing refund webhook identifiers");

  // Match order: (1) razorpayRefundId, (2) notes.idempotencyKey, (3) pending/unknown local refund without rzp ID
  let refund = await Refund.findOne({ razorpayRefundId: rzpRefundId });
  if (!refund && refundEntity.notes?.idempotencyKey) {
    refund = await Refund.findOne({ idempotencyKey: refundEntity.notes.idempotencyKey });
  }
  if (!refund) {
    refund = await Refund.findOne({
      razorpayPaymentId: rzpPaymentId,
      amountPaise: refundEntity.amount,
      status: { $in: ["submitting", "unknown", "requested"] },
      $or: [{ razorpayRefundId: null }, { razorpayRefundId: { $exists: false } }],
    });
  }

  if (refund && !refund.razorpayRefundId) {
    refund.razorpayRefundId = rzpRefundId;
    await refund.save();
  }

  if (!refund) {
    // Import Dashboard-initiated refund
    const payment = await Payment.findOne({ razorpayPaymentId: rzpPaymentId });
    if (!payment) {
      await ReconciliationIssue.findOneAndUpdate(
        { fingerprint: `missing_dashboard_refund:${rzpRefundId}` },
        {
          $setOnInsert: {
            fingerprint: `missing_dashboard_refund:${rzpRefundId}`,
            type: "missing_dashboard_refund",
            severity: "high",
            status: "open",
            razorpayPaymentId: rzpPaymentId,
            razorpayRefundId: rzpRefundId,
            actualPaise: refundEntity.amount,
          },
        },
        { upsert: true },
      );
      return { outcome: "payment_not_found_logged" };
    }

    // Check cap before reserving pendingRefundPaise so Dashboard overflow is flagged immediately
    const projected = (payment.refundedPaise || 0) + (payment.pendingRefundPaise || 0) + refundEntity.amount;
    if (projected > payment.capturedPaise) {
      await ReconciliationIssue.findOneAndUpdate(
        { fingerprint: `refund_mismatch:${rzpRefundId}` },
        {
          $setOnInsert: {
            fingerprint: `refund_mismatch:${rzpRefundId}`,
            type: "refund_mismatch",
            severity: "critical",
            status: "open",
            orderCode: payment.orderCode,
            razorpayPaymentId: rzpPaymentId,
            razorpayRefundId: rzpRefundId,
            expectedPaise: payment.capturedPaise,
            actualPaise: projected,
            details: { source: "dashboard_import_overflow" },
          },
        },
        { upsert: true },
      );
      return { outcome: "dashboard_refund_overflow_flagged" };
    }

    refund = await Refund.create({
      orderId: payment.orderId,
      orderCode: payment.orderCode,
      paymentId: payment._id,
      razorpayPaymentId: rzpPaymentId,
      razorpayRefundId: rzpRefundId,
      idempotencyKey: `dash_${rzpRefundId}`.replace(/[^a-zA-Z0-9_-]/g, "_"),
      source: "dashboard_import",
      leg: "razorpay",
      amountPaise: refundEntity.amount,
      currency: refundEntity.currency || "INR",
      status: "pending",
      reason: "Imported from Razorpay Dashboard",
      requestedBy: "razorpay_dashboard",
    });
    await Payment.updateOne({ _id: payment._id }, { $inc: { pendingRefundPaise: refundEntity.amount } });
  }

  const normalized = String(refundEntity.status || eventType.replace("refund.", "")).toLowerCase();
  if (normalized === "processed" || eventType === "refund.processed") {
    return markRefundProcessed({ refund, razorpayRefundId: rzpRefundId, source: "webhook" });
  }
  if (normalized === "failed" || eventType === "refund.failed") {
    return markRefundFailed({
      refund,
      errorDescription: refundEntity.error_description || refundEntity.error_reason || "Razorpay refund failed",
      source: "webhook",
    });
  }
  return { outcome: "acknowledged", status: refund.status };
};
