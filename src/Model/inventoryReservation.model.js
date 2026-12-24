import mongoose from "mongoose";

const reservedItemSchema = new mongoose.Schema(
  {
    vegetableId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Vegetable",
      required: true,
    },
    unitType: {
      type: String,
      enum: ["grams", "pieces"],
      required: true,
    },
    baseQty: {
      type: Number,
      required: true,
      min: 1,
      validate: Number.isInteger,
    },
  },
  { _id: false },
);

const inventoryReservationSchema = new mongoose.Schema(
  {
    orderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Order",
      required: true,
      unique: true,
    },
    orderCode: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    items: {
      type: [reservedItemSchema],
      required: true,
    },
    status: {
      type: String,
      enum: ["held", "consumed", "released"],
      required: true,
      default: "held",
    },
    expiresAt: {
      type: Date,
      required: true,
    },
    consumedAt: {
      type: Date,
      default: null,
    },
    releasedAt: {
      type: Date,
      default: null,
    },
    releaseReason: {
      type: String,
      default: null,
    },
  },
  { timestamps: true },
);

inventoryReservationSchema.index({ status: 1, expiresAt: 1 });

const InventoryReservation =
  mongoose.models.InventoryReservation ||
  mongoose.model("InventoryReservation", inventoryReservationSchema);

export default InventoryReservation;
