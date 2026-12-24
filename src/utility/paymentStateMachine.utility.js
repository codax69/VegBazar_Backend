import AuditLog from "../Model/auditLog.model.js";

export const ORDER_TRANSITIONS = Object.freeze({
  pending_payment: new Set(["confirmed", "expired", "cancelled", "needs_review"]),
  confirmed: new Set(["packing", "cancelled", "needs_review"]),
  packing: new Set(["out_for_delivery", "cancelled", "needs_review"]),
  out_for_delivery: new Set(["delivered", "needs_review"]),
  delivered: new Set([]),
  expired: new Set(["confirmed", "needs_review"]),
  cancelled: new Set(["needs_review"]),
  needs_review: new Set(["confirmed", "packing", "out_for_delivery", "delivered", "cancelled", "expired"]),
  legacy_unverified: new Set(["needs_review", "cancelled"]),
});

export const PAYMENT_TRANSITIONS = Object.freeze({
  created: new Set(["authorized", "captured", "failed"]),
  authorized: new Set(["captured", "failed"]),
  failed: new Set(["authorized", "captured"]),
  captured: new Set([]), // Terminal: refunds tracked via refundedPaise / pendingRefundPaise
});

export const REFUND_TRANSITIONS = Object.freeze({
  requested: new Set(["submitting", "pending", "processed", "failed", "unknown", "frozen_dispute", "manual_review"]),
  submitting: new Set(["pending", "processed", "failed", "unknown", "frozen_dispute", "manual_review"]),
  pending: new Set(["processed", "failed", "unknown", "manual_review"]),
  unknown: new Set(["pending", "processed", "failed", "manual_review", "submitting"]),
  failed: new Set(["manual_review"]),
  frozen_dispute: new Set(["requested", "manual_review"]),
  manual_review: new Set(["requested", "processed", "failed"]),
  processed: new Set([]),
});

export const RESERVATION_TRANSITIONS = Object.freeze({
  held: new Set(["consumed", "released"]),
  consumed: new Set([]),
  released: new Set(["held"]), // Allowed only during explicit re-reserve for late capture
});

export const DISPUTE_TRANSITIONS = Object.freeze({
  created: new Set(["under_review", "action_required", "won", "lost", "closed"]),
  under_review: new Set(["action_required", "won", "lost", "closed"]),
  action_required: new Set(["under_review", "won", "lost", "closed"]),
  won: new Set(["closed"]),
  lost: new Set(["closed"]),
  closed: new Set([]),
});

const TABLES = Object.freeze({
  order: ORDER_TRANSITIONS,
  payment: PAYMENT_TRANSITIONS,
  refund: REFUND_TRANSITIONS,
  reservation: RESERVATION_TRANSITIONS,
  dispute: DISPUTE_TRANSITIONS,
});

export const LEGACY_ORDER_STATUS_MAP = Object.freeze({
  placed: "confirmed",
  processed: "packing",
  shipped: "out_for_delivery",
  delivered: "delivered",
  cancelled: "cancelled",
});

export const CANONICAL_TO_LEGACY_ORDER_STATUS = Object.freeze({
  pending_payment: "placed",
  confirmed: "placed",
  packing: "processed",
  out_for_delivery: "shipped",
  delivered: "delivered",
  cancelled: "cancelled",
  expired: "cancelled",
  needs_review: "placed",
});

export const canTransition = (entity, fromState, toState) => {
  const table = TABLES[entity];
  if (!table || !fromState || !toState) return false;
  if (fromState === toState) return false;
  return Boolean(table[fromState]?.has(toState));
};

export const assertTransition = (entity, fromState, toState) => {
  if (!canTransition(entity, fromState, toState)) {
    const err = new Error(`Invalid ${entity} transition: ${fromState} -> ${toState}`);
    err.statusCode = 409;
    err.code = "INVALID_STATE_TRANSITION";
    throw err;
  }
};

export const appendAuditLog = async (
  { entity, entityId, fromState = null, toState, actor = "system", source = "system", reason = null, meta = {} },
  session = null,
) => {
  const doc = {
    entity,
    entityId: String(entityId),
    fromState,
    toState,
    actor,
    source,
    reason,
    meta,
    at: new Date(),
  };
  await AuditLog.create([doc], session ? { session } : {});
  return doc;
};

/**
 * Conditional state transition on any Mongoose model with audit log append.
 */
export const transitionEntity = async ({
  model,
  entity,
  filter,
  expectedFromStates,
  toState,
  setFields = {},
  incFields = {},
  actor = "system",
  source = "system",
  reason = null,
  meta = {},
  session = null,
}) => {
  const fromList = Array.isArray(expectedFromStates) ? expectedFromStates : [expectedFromStates];
  for (const from of fromList) {
    if (!canTransition(entity, from, toState)) {
      const err = new Error(`Disallowed ${entity} transition: ${from} -> ${toState}`);
      err.statusCode = 409;
      err.code = "INVALID_STATE_TRANSITION";
      throw err;
    }
  }

  const stateField = entity === "order" ? "canonicalStatus" : "status";
  const update = {
    $set: { [stateField]: toState, ...setFields },
    ...(Object.keys(incFields).length > 0 ? { $inc: incFields } : {}),
  };

  const previous = await model.findOneAndUpdate(
    { ...filter, [stateField]: { $in: fromList } },
    update,
    { returnDocument: "before", ...(session ? { session } : {}) },
  );

  if (!previous) {
    return null;
  }

  await appendAuditLog(
    {
      entity,
      entityId: previous.orderId || previous._id,
      fromState: previous[stateField],
      toState,
      actor,
      source,
      reason,
      meta,
    },
    session,
  );

  return previous;
};

// ─────────────────────────────────────────────────────────────────────────────
// IST (Asia/Kolkata, UTC+05:30) date & cutoff helpers
// ─────────────────────────────────────────────────────────────────────────────
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
export const RESERVATION_TTL_MS = 15 * 60 * 1000; // D13: 15 min reservation window

export const toIstDateString = (date = new Date()) => {
  const ist = new Date(date.getTime() + IST_OFFSET_MS);
  return ist.toISOString().slice(0, 10); // YYYY-MM-DD in IST
};

export const getIstHourMinute = (date = new Date()) => {
  const ist = new Date(date.getTime() + IST_OFFSET_MS);
  return { hour: ist.getUTCHours(), minute: ist.getUTCMinutes() };
};

export const istDayRangeUtc = (istDateStr) => {
  const startUtc = new Date(`${istDateStr}T00:00:00+05:30`);
  const endUtc = new Date(`${istDateStr}T23:59:59.999+05:30`);
  return { startUtc, endUtc };
};

/**
 * Computes delivery date & cutoff based on placement time in IST (D13).
 * - 8AM-10AM slot cutoff: 07:00 IST same day (else next day)
 * - 4PM-6PM slot cutoff: 15:00 IST same day (else next day)
 */
export const computeDeliverySchedule = ({ placementTime = new Date(), deliverySlot = "8AM-10AM" }) => {
  const slot = deliverySlot === "4PM-6PM" ? "4PM-6PM" : "8AM-10AM";
  const cutoffHour = slot === "8AM-10AM" ? 7 : 15;
  const slotEndHour = slot === "8AM-10AM" ? 10 : 18;
  const istDateStr = toIstDateString(placementTime);
  const { hour, minute } = getIstHourMinute(placementTime);
  const afterCutoff = hour > cutoffHour || (hour === cutoffHour && minute > 0);

  let deliveryDate = istDateStr;
  if (afterCutoff) {
    const nextDay = new Date(placementTime.getTime() + IST_OFFSET_MS + 24 * 60 * 60 * 1000);
    deliveryDate = nextDay.toISOString().slice(0, 10);
  }

  const cutoffAtUtc = new Date(`${deliveryDate}T${String(cutoffHour).padStart(2, "0")}:00:00+05:30`);
  const slotEndAtUtc = new Date(`${deliveryDate}T${String(slotEndHour).padStart(2, "0")}:00:00+05:30`);
  const expiresAt = new Date(
    Math.min(
      placementTime.getTime() + RESERVATION_TTL_MS,
      cutoffAtUtc.getTime() > placementTime.getTime() ? cutoffAtUtc.getTime() : placementTime.getTime() + RESERVATION_TTL_MS,
    ),
  );

  return { deliveryDate, deliverySlot: slot, cutoffAtUtc, slotEndAtUtc, expiresAt };
};

export const isSlotStillAchievable = (deliverySchedule, now = new Date()) => {
  if (!deliverySchedule?.slotEndAtUtc) return true;
  return now.getTime() < new Date(deliverySchedule.slotEndAtUtc).getTime();
};
