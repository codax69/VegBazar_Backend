import mongoose from "mongoose";

const refundSchema = new mongoose.Schema(
  {
    orderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Order",
      required: true,
      index: true,
    },
    orderCode: {
      type: String,
      required: true,
      trim: true,
    },
    paymentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Payment",
      required: true,
      index: true,
    },
    razorpayPaymentId: {
      type: String,
      trim: true,
    },
    razorpayRefundId: {
      type: String,
      trim: true,
    },
    idempotencyKey: {
      type: String,
      required: true,
      unique: true,
      match: /^[a-zA-Z0-9_-]{10,128}$/,
    },
    source: {
      type: String,
      enum: ["api", "dashboard_import", "auto_late_capture", "auto_duplicate_capture", "auto_cancel", "short_weight"],
      required: true,
      default: "api",
    },
    leg: {
      type: String,
      enum: ["razorpay", "wallet"],
      required: true,
      default: "razorpay",
    },
    amountPaise: {
      type: Number,
      required: true,
      min: 1,
      validate: Number.isInteger,
    },
    currency: {
      type: String,
      required: true,
      default: "INR",
    },
    status: {
      type: String,
      enum: ["requested", "submitting", "pending", "processed", "failed", "unknown", "manual_review", "frozen_dispute"],
      required: true,
      default: "requested",
    },
    reason: {
      type: String,
      required: true,
      trim: true,
    },
    requestedBy: {
      type: String,
      required: true,
      default: "system",
    },
    requestBody: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    requestBodyHash: {
      type: String,
      default: null,
    },
    errorCode: {
      type: String,
      default: null,
    },
    errorDescription: {
      type: String,
      default: null,
    },
    attempts: {
      type: Number,
      default: 0,
    },
    lastAttemptAt: {
      type: Date,
      default: null,
    },
    processedAt: {
      type: Date,
      default: null,
    },
    failedAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true },
);

refundSchema.index(
  { razorpayRefundId: 1 },
  { unique: true, partialFilterExpression: { razorpayRefundId: { $type: "string" } } },
);
refundSchema.index({ status: 1, updatedAt: 1 });

const Refund = mongoose.models.Refund || mongoose.model("Refund", refundSchema);
export default Refund;
