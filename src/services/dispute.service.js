import Dispute from "../Model/dispute.model.js";
import Payment from "../Model/payment.model.js";
import OutboxJob from "../Model/outboxJob.model.js";
import Refund from "../Model/refund.model.js";
import ReconciliationIssue from "../Model/reconciliationIssue.model.js";
import { appendAuditLog, canTransition } from "../utility/paymentStateMachine.utility.js";
import { emitAlert, ALERT_THRESHOLDS } from "./alerting.service.js";

const EVENT_TO_STATUS = Object.freeze({
  "payment.dispute.created": "created",
  "payment.dispute.under_review": "under_review",
  "payment.dispute.action_required": "action_required",
  "payment.dispute.won": "won",
  "payment.dispute.lost": "lost",
  "payment.dispute.closed": "closed",
});

export const applyDisputeWebhook = async ({ eventType, disputeEntity }) => {
  const nextStatus = EVENT_TO_STATUS[eventType];
  const razorpayDisputeId = disputeEntity?.id;
  const razorpayPaymentId = disputeEntity?.payment_id;
  if (!nextStatus || !razorpayDisputeId || !razorpayPaymentId) {
    throw new Error(`Invalid dispute webhook: ${eventType}`);
  }

  const payment = await Payment.findOne({ razorpayPaymentId });
  const respondBy = disputeEntity.respond_by ? new Date(disputeEntity.respond_by * 1000) : null;

  let dispute = await Dispute.findOne({ razorpayDisputeId });
  const prevStatus = dispute?.status || null;

  if (!dispute) {
    dispute = await Dispute.create({
      razorpayDisputeId,
      razorpayPaymentId,
      paymentId: payment?._id || null,
      orderId: payment?.orderId || null,
      amountPaise: disputeEntity.amount || 0,
      currency: disputeEntity.currency || "INR",
      reasonCode: disputeEntity.reason_code || null,
      phase: disputeEntity.phase || null,
      status: nextStatus,
      respondBy,
      rawPayload: disputeEntity,
      resolvedAt: ["won", "lost", "closed"].includes(nextStatus) ? new Date() : null,
    });
  } else if (canTransition("dispute", dispute.status, nextStatus)) {
    dispute.status = nextStatus;
    if (respondBy) dispute.respondBy = respondBy;
    dispute.rawPayload = disputeEntity;
    if (["won", "lost", "closed"].includes(nextStatus)) dispute.resolvedAt = new Date();
    await dispute.save();
  }

  if (payment) {
    if (["created", "under_review", "action_required"].includes(nextStatus)) {
      await Payment.updateOne({ _id: payment._id }, { $set: { disputeHold: true } });

      // Freeze unsent pending refund jobs on disputed payment
      const pendingJobs = await OutboxJob.updateMany(
        { jobType: "submit_refund", "payload.paymentId": payment._id.toString(), status: "pending" },
        { $set: { status: "frozen_dispute" } },
      );
      if (pendingJobs.modifiedCount > 0) {
        await Refund.updateMany(
          { paymentId: payment._id, status: "requested" },
          { $set: { status: "frozen_dispute" } },
        );
      }

      await emitAlert({
        level: "critical",
        code: "PAYMENT_DISPUTE_OPEN",
        message: `Dispute ${razorpayDisputeId} (${nextStatus}) on payment ${razorpayPaymentId}`,
        meta: { respondBy: respondBy?.toISOString() || null, amountPaise: dispute.amountPaise },
      });
    } else if (nextStatus === "lost" && !dispute.settlementDebitRecorded) {
      dispute.settlementDebitRecorded = true;
      await dispute.save();
      await ReconciliationIssue.findOneAndUpdate(
        { fingerprint: `dispute_lost_debit:${razorpayDisputeId}` },
        {
          $setOnInsert: {
            fingerprint: `dispute_lost_debit:${razorpayDisputeId}`,
            type: "settlement_variance",
            severity: "high",
            status: "open",
            razorpayPaymentId,
            actualPaise: -dispute.amountPaise,
            details: { disputeId: razorpayDisputeId, reason: "dispute_lost_settlement_debit" },
          },
        },
        { upsert: true },
      );
      await emitAlert({
        level: "high",
        code: "PAYMENT_DISPUTE_LOST",
        message: `Dispute ${razorpayDisputeId} lost; settlement debit of ${dispute.amountPaise} paise logged`,
        meta: { razorpayPaymentId, amountPaise: dispute.amountPaise },
      });
    } else if (nextStatus === "won" || nextStatus === "closed") {
      const openCount = await Dispute.countDocuments({
        paymentId: payment._id,
        status: { $in: ["created", "under_review", "action_required"] },
      });
      if (openCount === 0) {
        await Payment.updateOne({ _id: payment._id }, { $set: { disputeHold: false } });
      }
    }
  }

  await appendAuditLog({
    entity: "dispute",
    entityId: razorpayDisputeId,
    fromState: prevStatus,
    toState: dispute.status,
    actor: "system",
    source: "webhook",
    meta: { razorpayPaymentId, respondBy: respondBy?.toISOString() || null },
  });

  return dispute;
};

/**
 * Alerts on open disputes whose evidence respondBy deadline is within warnWindowMs (default 48h).
 */
export const checkUpcomingDisputeDeadlines = async ({
  warnWindowMs = ALERT_THRESHOLDS.disputeRespondByWarnMs,
  now = new Date(),
} = {}) => {
  const cutoff = new Date(now.getTime() + warnWindowMs);
  const urgent = await Dispute.find({
    status: { $in: ["created", "under_review", "action_required"] },
    respondBy: { $ne: null, $lte: cutoff },
  }).lean();

  for (const d of urgent) {
    await emitAlert({
      level: "critical",
      code: "DISPUTE_DEADLINE_APPROACHING",
      message: `Dispute ${d.razorpayDisputeId} evidence due by ${new Date(d.respondBy).toISOString()}`,
      meta: { razorpayDisputeId: d.razorpayDisputeId, razorpayPaymentId: d.razorpayPaymentId, respondBy: d.respondBy },
    });
  }
  return urgent.length;
};
