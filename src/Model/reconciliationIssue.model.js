import mongoose from "mongoose";

const reconciliationIssueSchema = new mongoose.Schema(
  {
    fingerprint: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    type: {
      type: String,
      enum: [
        "captured_without_confirmed_order",
        "paid_order_without_capture",
        "amount_mismatch",
        "duplicate_capture",
        "refund_mismatch",
        "stuck_unknown_refund",
        "missing_dashboard_refund",
        "settlement_variance",
        "wallet_imbalance",
        "legacy_missing_order",
      ],
      required: true,
    },
    severity: {
      type: String,
      enum: ["low", "medium", "high", "critical"],
      default: "high",
    },
    status: {
      type: String,
      enum: ["open", "investigating", "resolved", "ignored"],
      default: "open",
    },
    orderCode: {
      type: String,
      default: null,
      index: true,
    },
    razorpayPaymentId: {
      type: String,
      default: null,
      index: true,
    },
    razorpayRefundId: {
      type: String,
      default: null,
    },
    expectedPaise: {
      type: Number,
      default: null,
    },
    actualPaise: {
      type: Number,
      default: null,
    },
    owner: {
      type: String,
      default: null,
    },
    resolutionNote: {
      type: String,
      default: null,
    },
    details: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    detectedAt: {
      type: Date,
      default: Date.now,
    },
    resolvedAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true },
);

reconciliationIssueSchema.index({ status: 1, severity: 1, detectedAt: -1 });

const ReconciliationIssue =
  mongoose.models.ReconciliationIssue ||
  mongoose.model("ReconciliationIssue", reconciliationIssueSchema);

export default ReconciliationIssue;
