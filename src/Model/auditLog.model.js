import mongoose from "mongoose";

const auditLogSchema = new mongoose.Schema(
  {
    entity: {
      type: String,
      enum: ["order", "payment", "refund", "dispute", "reservation", "vegetable", "reconciliation"],
      required: true,
    },
    entityId: {
      type: String,
      required: true,
      trim: true,
    },
    fromState: {
      type: String,
      default: null,
    },
    toState: {
      type: String,
      required: true,
    },
    actor: {
      type: String,
      required: true,
      default: "system",
    },
    source: {
      type: String,
      required: true,
      default: "system",
    },
    reason: {
      type: String,
      default: null,
    },
    meta: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    at: {
      type: Date,
      required: true,
      default: Date.now,
    },
  },
  { versionKey: false },
);

auditLogSchema.index({ entity: 1, entityId: 1, at: -1 });

const AuditLog = mongoose.models.AuditLog || mongoose.model("AuditLog", auditLogSchema);
export default AuditLog;
