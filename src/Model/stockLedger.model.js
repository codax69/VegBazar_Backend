import mongoose from "mongoose";

const stockLedgerSchema = new mongoose.Schema(
  {
    orderCode: {
      type: String,
      required: true,
      trim: true,
    },
    vegetableId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Vegetable",
      required: true,
    },
    action: {
      type: String,
      enum: [
        "reserve",
        "re_reserve",
        "consume",
        "release",
        "restock",
        "wastage",
        "short_weight_adjust",
        "admin_adjust",
      ],
      required: true,
    },
    unitType: {
      type: String,
      enum: ["grams", "pieces"],
      required: true,
    },
    deltaBaseQty: {
      type: Number,
      required: true,
      validate: Number.isInteger,
    },
    balanceAfterOnHand: {
      type: Number,
      required: true,
      validate: Number.isInteger,
    },
    balanceAfterReserved: {
      type: Number,
      required: true,
      validate: Number.isInteger,
    },
    actor: {
      type: String,
      required: true,
      default: "system",
    },
    reason: {
      type: String,
      default: null,
    },
  },
  { timestamps: true },
);

// Blocks double reserve, double consume/deduction, and double release per order+item+action.
stockLedgerSchema.index({ orderCode: 1, vegetableId: 1, action: 1 }, { unique: true });
stockLedgerSchema.index({ vegetableId: 1, createdAt: -1 });

const StockLedger = mongoose.models.StockLedger || mongoose.model("StockLedger", stockLedgerSchema);
export default StockLedger;
