import mongoose from "mongoose";

const outboxJobSchema = new mongoose.Schema(
  {
    dedupeKey: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    jobType: {
      type: String,
      enum: [
        "submit_refund",
        "wallet_refund",
        "send_invoice",
        "notify_customer",
        "notify_admin",
        "credit_cashback",
        "clawback_cashback",
      ],
      required: true,
    },
    payload: {
      type: mongoose.Schema.Types.Mixed,
      required: true,
    },
    status: {
      type: String,
      enum: ["pending", "processing", "completed", "dead_letter", "frozen_dispute"],
      required: true,
      default: "pending",
    },
    attempts: {
      type: Number,
      required: true,
      default: 0,
    },
    maxAttempts: {
      type: Number,
      required: true,
      default: 6,
    },
    nextAttemptAt: {
      type: Date,
      required: true,
      default: Date.now,
    },
    leaseOwner: {
      type: String,
      default: null,
    },
    leaseToken: {
      type: String,
      default: null,
    },
    leaseExpiresAt: {
      type: Date,
      default: null,
    },
    lastError: {
      type: String,
      default: null,
    },
    completedAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true },
);

outboxJobSchema.index({ status: 1, nextAttemptAt: 1, leaseExpiresAt: 1 });
outboxJobSchema.index({ jobType: 1, "payload.paymentId": 1, status: 1 });

const OutboxJob = mongoose.models.OutboxJob || mongoose.model("OutboxJob", outboxJobSchema);
export default OutboxJob;
