import mongoose from "mongoose";

const disputeSchema = new mongoose.Schema(
  {
    razorpayDisputeId: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    razorpayPaymentId: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    paymentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Payment",
      default: null,
      index: true,
    },
    orderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Order",
      default: null,
      index: true,
    },
    amountPaise: {
      type: Number,
      required: true,
      min: 0,
      validate: Number.isInteger,
    },
    currency: {
      type: String,
      default: "INR",
    },
    reasonCode: {
      type: String,
      default: null,
    },
    phase: {
      type: String,
      default: null,
    },
    status: {
      type: String,
      enum: ["created", "under_review", "action_required", "won", "lost", "closed"],
      required: true,
      default: "created",
    },
    respondBy: {
      type: Date,
      default: null,
    },
    evidenceSubmittedAt: {
      type: Date,
      default: null,
    },
    settlementDebitRecorded: {
      type: Boolean,
      default: false,
    },
    rawPayload: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    resolvedAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true },
);

disputeSchema.index({ paymentId: 1, status: 1 });
disputeSchema.index({ respondBy: 1, status: 1 });

const Dispute = mongoose.models.Dispute || mongoose.model("Dispute", disputeSchema);
export default Dispute;
