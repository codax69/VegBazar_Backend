import "dotenv/config";
import mongoose from "mongoose";
import { ConnectDB } from "../db/db.db.js";
import { processWebhookBatch } from "../services/webhookInbox.service.js";
import { processOutboxBatch } from "../services/outboxWorker.service.js";
import { applyPayment } from "../services/paymentApplicator.service.js";
import { applyRefundWebhook, submitRazorpayRefundJob, creditWalletRefundJob } from "../services/refund.service.js";
import { applyDisputeWebhook, checkUpcomingDisputeDeadlines } from "../services/dispute.service.js";
import {
  consumeReservationForOrder,
  tryReReserveForOrder,
  expireStaleReservations,
} from "../services/inventoryReservation.service.js";
import { emitAlert } from "../services/alerting.service.js";
import { processOrderInvoice, sendInvoiceEmail } from "../controller/invoice.controller.js";
import Order from "../Model/order.model.js";
import Wallet from "../Model/wallet.model.js";
import WalletTransaction from "../Model/walletTransaction.model.js";
import ReconciliationIssue from "../Model/reconciliationIssue.model.js";

const buildWebhookHandlers = () => {
  const handlePaymentEvent = async (event) => {
    const entity = event.payload?.payload?.payment?.entity;
    if (!entity?.id || !entity?.order_id) {
      throw new Error(`Missing payment entity in ${event.eventType}`);
    }
    const status = event.eventType.replace("payment.", "");
    if (!["authorized", "captured", "failed"].includes(status)) return;

    await applyPayment({
      razorpayOrderId: entity.order_id,
      razorpayPaymentId: entity.id,
      status,
      amountPaise: entity.amount,
      currency: entity.currency || "INR",
      method: entity.method || null,
      failureCode: entity.error_code || null,
      failureDescription: entity.error_description || null,
      source: `webhook:${event.eventId}`,
      actor: "webhook_worker",
      consumeReservation: consumeReservationForOrder,
      tryReReserve: tryReReserveForOrder,
    });
  };

  const handleRefundEvent = async (event) => {
    const refundEntity = event.payload?.payload?.refund?.entity;
    await applyRefundWebhook({ eventType: event.eventType, refundEntity });
  };

  const handleDisputeEvent = async (event) => {
    const disputeEntity = event.payload?.payload?.dispute?.entity;
    await applyDisputeWebhook({ eventType: event.eventType, disputeEntity });
  };

  return {
    "payment.authorized": handlePaymentEvent,
    "payment.captured": handlePaymentEvent,
    "payment.failed": handlePaymentEvent,
    "refund.created": handleRefundEvent,
    "refund.processed": handleRefundEvent,
    "refund.failed": handleRefundEvent,
    "payment.dispute.created": handleDisputeEvent,
    "payment.dispute.under_review": handleDisputeEvent,
    "payment.dispute.action_required": handleDisputeEvent,
    "payment.dispute.won": handleDisputeEvent,
    "payment.dispute.lost": handleDisputeEvent,
    "payment.dispute.closed": handleDisputeEvent,
  };
};

const buildOutboxHandlers = () => ({
  submit_refund: (job) => submitRazorpayRefundJob(job),
  wallet_refund: (job) => creditWalletRefundJob(job),
  send_invoice: (job) =>
    processOrderInvoice(job.payload.orderId, { sendEmail: true, emailType: "invoice" }),
  credit_cashback: async (job) => {
    const order = await Order.findOneAndUpdate(
      {
        _id: job.payload.orderId,
        orderStatus: "delivered",
        cashbackCredited: false,
        cashbackEligible: true,
        cashbackAmount: { $gt: 0 },
      },
      { $set: { cashbackCredited: true, cashbackCreditedAt: new Date() } },
      { returnDocument: "before" },
    );
    if (!order) return { skipped: true };
    let wallet = await Wallet.findByUserId(order.customerInfo);
    if (!wallet) wallet = await Wallet.createWallet(order.customerInfo);
    await WalletTransaction.createCreditTransaction(
      wallet._id,
      "cashback",
      `CASH_${order.orderId}`,
      Math.round(order.cashbackAmount * 100),
      `Cashback for delivered order ${order.orderId}`,
    );
    return { credited: true };
  },
  clawback_cashback: async (job) => {
    const { orderId, orderCode, userId, clawbackPaise } = job.payload;
    if (!Number.isInteger(clawbackPaise) || clawbackPaise <= 0) return { skipped: true };
    const wallet = await Wallet.findByUserId(userId);
    if (!wallet) return { skipped: true };
    const balance = await WalletTransaction.getCurrentBalance(wallet._id);
    const debitPaise = Math.min(balance, clawbackPaise);
    if (debitPaise > 0) {
      await WalletTransaction.createDebitTransaction(
        wallet._id,
        "adjustment",
        `CLAW_${orderCode}`,
        debitPaise,
        `Cashback clawback for refunded order ${orderCode}`,
      );
    }
    if (debitPaise < clawbackPaise) {
      await ReconciliationIssue.findOneAndUpdate(
        { fingerprint: `cashback_clawback_shortfall:${orderCode}` },
        {
          $setOnInsert: {
            fingerprint: `cashback_clawback_shortfall:${orderCode}`,
            type: "wallet_imbalance",
            severity: "medium",
            status: "open",
            orderCode,
            expectedPaise: clawbackPaise,
            actualPaise: debitPaise,
            details: { orderId },
          },
        },
        { upsert: true },
      );
    }
    return { debitedPaise: debitPaise, shortfallPaise: clawbackPaise - debitPaise };
  },
  notify_customer: async (job) => {
    const { orderCode, template } = job.payload || {};
    if (!process.env.EMAIL_USER || !orderCode) return { skipped: true };
    const order = await Order.findOne({ orderId: orderCode }).populate("customerInfo", "name email").lean();
    if (!order?.customerInfo?.email) return { skipped: true };
    await sendInvoiceEmail(order, null, {
      customSubject: `VegBazar Order Update - #${orderCode}`,
      customMessage: `<p>Dear ${order.customerInfo.name || "Customer"}, update for order <strong>#${orderCode}</strong>: ${template || "status changed"}.</p>`,
      emailType: "statusUpdate",
    });
    return { sent: true };
  },
  notify_admin: async (job) => {
    await emitAlert({
      level: "medium",
      code: job.payload?.reason || job.payload?.event || "ADMIN_NOTIFICATION",
      message: `Admin notice for order ${job.payload?.orderCode || "unknown"}`,
      meta: job.payload,
    });
  },
});

let lastDeadlineCheckAt = 0;

export const runWorkerTick = async ({ batchLimit = 10 } = {}) => {
  const webhookResults = await processWebhookBatch({
    handlers: buildWebhookHandlers(),
    limit: batchLimit,
  });
  const outboxResults = await processOutboxBatch({
    handlers: buildOutboxHandlers(),
    limit: batchLimit,
  });
  const expiredResults = await expireStaleReservations({
    mongoose,
    limit: batchLimit,
  });
  let urgentDisputes = 0;
  if (Date.now() - lastDeadlineCheckAt > 60 * 60 * 1000) {
    lastDeadlineCheckAt = Date.now();
    urgentDisputes = await checkUpcomingDisputeDeadlines();
  }
  return { webhookResults, outboxResults, expiredResults, urgentDisputes };
};

const isDirectRun = process.argv[1]?.endsWith("paymentWorker.js");
if (isDirectRun) {
  const pollMs = Math.max(2000, Number(process.env.WORKER_POLL_MS) || 5000);
  let shuttingDown = false;

  const stop = async () => {
    shuttingDown = true;
    await mongoose.disconnect().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  await ConnectDB();
  console.log(`[payment-worker] Started (poll=${pollMs}ms)`);

  while (!shuttingDown) {
    try {
      const res = await runWorkerTick({ batchLimit: 10 });
      const active =
        res.webhookResults.length + res.outboxResults.length + res.expiredResults.length;
      if (active > 0) {
        console.log("[payment-worker] tick", JSON.stringify({
          webhooks: res.webhookResults.length,
          outbox: res.outboxResults.length,
          expired: res.expiredResults.length,
        }));
      }
    } catch (err) {
      console.error("[payment-worker] tick error:", err.message);
    }
    if (!shuttingDown) {
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }
}
