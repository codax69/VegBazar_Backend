import mongoose from "mongoose";

const paymentSchema = new mongoose.Schema(
  {
    orderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Order",
      required: true,
    },
    orderCode: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    provider: {
      type: String,
      enum: ["razorpay", "wallet", "cod"],
      required: true,
      default: "razorpay",
    },
    razorpayOrderId: {
      type: String,
      trim: true,
    },
    razorpayPaymentId: {
      type: String,
      trim: true,
    },
    status: {
      type: String,
      enum: ["created", "authorized", "captured", "failed"],
      required: true,
      default: "created",
    },
    amountPaise: {
      type: Number,
      required: true,
      min: 0,
      validate: Number.isInteger,
    },
    capturedPaise: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
      validate: Number.isInteger,
    },
    refundedPaise: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
      validate: Number.isInteger,
    },
    pendingRefundPaise: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
      validate: Number.isInteger,
    },
    currency: {
      type: String,
      required: true,
      default: "INR",
    },
    isApplied: {
      type: Boolean,
      required: true,
      default: false,
    },
    disputeHold: {
      type: Boolean,
      required: true,
      default: false,
    },
    method: {
      type: String,
      default: null,
    },
    failureCode: {
      type: String,
      default: null,
    },
    failureDescription: {
      type: String,
      default: null,
    },
    authorizedAt: {
      type: Date,
      default: null,
    },
    capturedAt: {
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

paymentSchema.index(
  { razorpayPaymentId: 1 },
  { unique: true, partialFilterExpression: { razorpayPaymentId: { $type: "string" } } },
);
// Enforces at most ONE applied captured payment per order.
paymentSchema.index(
  { orderId: 1 },
  { unique: true, partialFilterExpression: { isApplied: true, status: "captured" } },
);
paymentSchema.index({ razorpayOrderId: 1 });
paymentSchema.index({ status: 1, createdAt: -1 });

const Payment = mongoose.models.Payment || mongoose.model("Payment", paymentSchema);
export default Payment;
