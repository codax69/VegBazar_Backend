import mongoose from "mongoose";

const orderIdReservationSchema = new mongoose.Schema(
  {
    _id: {
      type: String,
      required: true,
    },
    status: {
      type: String,
      enum: ["reserved", "consumed", "refunded", "needs_reconciliation"],
      default: "reserved",
      required: true,
    },
    expiresAt: {
      type: Date,
      default: null,
    },
    razorpayOrderId: {
      type: String,
      default: null,
    },
    razorpayPaymentId: {
      type: String,
      default: null,
    },
    quotedAmount: {
      type: Number,
      default: null,
    },
    quotedCurrency: {
      type: String,
      default: null,
    },
    refundId: {
      type: String,
      default: null,
    },
    refundStatus: {
      type: String,
      default: null,
    },
    failureReason: {
      type: String,
      default: null,
    },
    refundError: {
      type: String,
      default: null,
    },
    recoveryAction: {
      type: String,
      enum: ["refund", "verify_payment"],
      default: null,
    },
    refundClaimToken: {
      type: String,
      default: null,
    },
    refundClaimedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  },
);

orderIdReservationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
orderIdReservationSchema.index({ refundId: 1 });
orderIdReservationSchema.index({ razorpayPaymentId: 1 });

const OrderIdReservation =
  mongoose.models.OrderIdReservation ||
  mongoose.model("OrderIdReservation", orderIdReservationSchema);

export default OrderIdReservation;
