import Vegetable from "../Model/vegetable.model.js";
import InventoryReservation from "../Model/inventoryReservation.model.js";
import StockLedger from "../Model/stockLedger.model.js";
import Order from "../Model/order.model.js";
import Coupon from "../Model/coupon.model.js";
import WalletTransaction from "../Model/walletTransaction.model.js";
import { appendAuditLog } from "../utility/paymentStateMachine.utility.js";

const WEIGHT_TO_GRAMS = new Map([
  ["1kg", 1000],
  ["500g", 500],
  ["250g", 250],
  ["100g", 100],
]);

export const toBaseUnitItem = (veg, item) => {
  const isSet = veg.setPricing?.enabled || String(item.weight || "").startsWith("set");
  if (isSet) {
    const setIdx = item.setIndex ?? (parseInt(String(item.weight || "set0").replace(/^set/, ""), 10) || 0);
    const setQty = veg.setPricing?.sets?.[setIdx]?.quantity || 1;
    return {
      vegetableId: veg._id,
      unitType: "pieces",
      baseQty: Math.round(setQty * item.quantity),
    };
  }
  const grams = WEIGHT_TO_GRAMS.get(item.weight);
  if (!grams) {
    const match = /^(\d+)(kg|g)$/.exec(String(item.weight || ""));
    if (!match) throw new Error(`Unsupported weight unit: ${item.weight}`);
    const parsed = Number(match[1]) * (match[2] === "kg" ? 1000 : 1);
    return {
      vegetableId: veg._id,
      unitType: "grams",
      baseQty: Math.round(parsed * item.quantity),
    };
  }
  return {
    vegetableId: veg._id,
    unitType: "grams",
    baseQty: Math.round(grams * item.quantity),
  };
};

/**
 * Ensures integer base-unit fields are initialized from legacy float stockKg / stockPieces.
 */
const fieldNamesFor = (unitType) =>
  unitType === "pieces"
    ? { onHand: "stockPiecesOnHand", reserved: "stockPiecesReserved", available: "stockPiecesAvailable", legacy: "stockPieces", minThreshold: 1 }
    : { onHand: "stockGramsOnHand", reserved: "stockGramsReserved", available: "stockGramsAvailable", legacy: "stockKg", minThreshold: 250 };

/**
 * Reserves all items or none inside a Mongo transaction, writing unique StockLedger rows.
 */
export const reserveStockForOrder = async ({ orderId, orderCode, items, expiresAt, actor = "system" }, session) => {
  const aggregated = new Map();
  for (const item of items) {
    const key = `${item.vegetableId}_${item.unitType}`;
    const prev = aggregated.get(key);
    if (prev) prev.baseQty += item.baseQty;
    else aggregated.set(key, { ...item });
  }
  const normalizedItems = Array.from(aggregated.values());

  for (const item of normalizedItems) {
    const f = fieldNamesFor(item.unitType);
    const updated = await Vegetable.findOneAndUpdate(
      { _id: item.vegetableId, [f.available]: { $gte: item.baseQty } },
      { $inc: { [f.available]: -item.baseQty, [f.reserved]: item.baseQty } },
      { returnDocument: "after", session },
    );

    if (!updated) {
      const err = new Error(`Insufficient stock for vegetable ${item.vegetableId}`);
      err.statusCode = 409;
      err.code = "INSUFFICIENT_STOCK";
      throw err;
    }

    const outOfStock = updated[f.available] < f.minThreshold;
    const legacyVal = item.unitType === "pieces" ? updated[f.available] : Number((updated[f.available] / 1000).toFixed(3));
    await Vegetable.updateOne(
      { _id: item.vegetableId },
      { $set: { outOfStock, [f.legacy]: legacyVal } },
      { session },
    );

    await StockLedger.create(
      [
        {
          orderCode,
          vegetableId: item.vegetableId,
          action: "reserve",
          unitType: item.unitType,
          deltaBaseQty: -item.baseQty,
          balanceAfterOnHand: updated[f.onHand],
          balanceAfterReserved: updated[f.reserved],
          actor,
        },
      ],
      { session },
    );
  }

  const [reservation] = await InventoryReservation.create(
    [
      {
        orderId,
        orderCode,
        items: normalizedItems,
        status: "held",
        expiresAt,
      },
    ],
    { session },
  );

  await appendAuditLog(
    { entity: "reservation", entityId: reservation._id, fromState: null, toState: "held", actor, source: "checkout", meta: { orderCode } },
    session,
  );
  return reservation;
};

/**
 * Consumes a held reservation when payment captures. Competes conditionally on status: "held".
 */
export const consumeReservationForOrder = async ({ order, session, actor = "system" }) => {
  const reservation = await InventoryReservation.findOneAndUpdate(
    { orderId: order._id, status: "held" },
    { $set: { status: "consumed", consumedAt: new Date() } },
    { returnDocument: "after", session },
  );
  if (!reservation) {
    return { consumed: false };
  }

  for (const item of reservation.items) {
    const f = fieldNamesFor(item.unitType);
    const updated = await Vegetable.findOneAndUpdate(
      { _id: item.vegetableId, [f.reserved]: { $gte: item.baseQty }, [f.onHand]: { $gte: item.baseQty } },
      { $inc: { [f.reserved]: -item.baseQty, [f.onHand]: -item.baseQty } },
      { returnDocument: "after", session },
    );
    if (!updated) {
      throw new Error(`Stock invariant broken consuming ${item.vegetableId} for ${order.orderId}`);
    }
    await StockLedger.create(
      [
        {
          orderCode: order.orderId,
          vegetableId: item.vegetableId,
          action: "consume",
          unitType: item.unitType,
          deltaBaseQty: -item.baseQty,
          balanceAfterOnHand: updated[f.onHand],
          balanceAfterReserved: updated[f.reserved],
          actor,
        },
      ],
      { session },
    );
  }

  await appendAuditLog(
    { entity: "reservation", entityId: reservation._id, fromState: "held", toState: "consumed", actor, source: "applyPayment", meta: { orderCode: order.orderId } },
    session,
  );
  return { consumed: true, reservation };
};

/**
 * Releases a held reservation (on expiry or pre-packing cancellation).
 */
export const releaseReservationForOrder = async ({ order, reason = "expired", actor = "system", session }) => {
  const reservation = await InventoryReservation.findOneAndUpdate(
    { orderId: order._id, status: "held" },
    { $set: { status: "released", releasedAt: new Date(), releaseReason: reason } },
    { returnDocument: "after", session },
  );
  if (!reservation) {
    return { released: false };
  }

  for (const item of reservation.items) {
    const f = fieldNamesFor(item.unitType);
    const updated = await Vegetable.findOneAndUpdate(
      { _id: item.vegetableId, [f.reserved]: { $gte: item.baseQty } },
      { $inc: { [f.reserved]: -item.baseQty, [f.available]: item.baseQty } },
      { returnDocument: "after", session },
    );
    if (!updated) {
      throw new Error(`Stock invariant broken releasing ${item.vegetableId} for ${order.orderId}`);
    }
    const outOfStock = updated[f.available] < f.minThreshold;
    const legacyVal = item.unitType === "pieces" ? updated[f.available] : Number((updated[f.available] / 1000).toFixed(3));
    await Vegetable.updateOne(
      { _id: item.vegetableId },
      { $set: { outOfStock, [f.legacy]: legacyVal } },
      { session },
    );

    await StockLedger.create(
      [
        {
          orderCode: order.orderId,
          vegetableId: item.vegetableId,
          action: "release",
          unitType: item.unitType,
          deltaBaseQty: item.baseQty,
          balanceAfterOnHand: updated[f.onHand],
          balanceAfterReserved: updated[f.reserved],
          actor,
          reason,
        },
      ],
      { session },
    );
  }

  // Release exactly ONE coupon usage entry (never $pull all uses for perUserLimit > 1) (D10)
  if (order.couponId && order.couponState === "reserved") {
    const couponDoc = await Coupon.findById(order.couponId).session(session);
    if (couponDoc) {
      const custIdStr = order.customerInfo?.toString?.() || String(order.customerInfo);
      const nextUsedBy = Array.isArray(couponDoc.usedBy) ? [...couponDoc.usedBy] : [];
      const idx = nextUsedBy.findIndex((uid) => uid?.toString?.() === custIdStr);
      if (idx !== -1) nextUsedBy.splice(idx, 1);
      const nextUsedCount = Math.max(0, (couponDoc.usedCount || 0) - 1);
      await Coupon.updateOne(
        { _id: order.couponId },
        { $set: { usedBy: nextUsedBy, usedCount: nextUsedCount } },
        { session },
      );
    }
    await Order.updateOne(
      { _id: order._id, couponState: "reserved" },
      { $set: { couponState: "released" } },
      { session },
    );
  }

  // Reverse held wallet debit atomically inside same session
  if (order.walletDebitState === "held" && (order.walletCreditPaise || 0) > 0) {
    const debitTxn = await WalletTransaction.findOne({
      referenceId: order.orderId,
      source: "order_payment",
      type: "debit",
      status: "success",
    }).session(session);
    if (debitTxn && typeof debitTxn.reverse === "function") {
      await debitTxn.reverse(session);
    }
    await Order.updateOne(
      { _id: order._id, walletDebitState: "held" },
      { $set: { walletDebitState: "released" } },
      { session },
    );
  }

  await appendAuditLog(
    { entity: "reservation", entityId: reservation._id, fromState: "held", toState: "released", actor, source: reason, meta: { orderCode: order.orderId } },
    session,
  );
  return { released: true, reservation };
};

/**
 * Attempts to re-reserve stock for a late capture on an expired order (D3).
 * Rolls back every already-decremented item on partial failure so stock never leaks.
 */
export const tryReReserveForOrder = async ({ order, session, actor = "system" }) => {
  const reservation = await InventoryReservation.findOne({ orderId: order._id }).session(session);
  if (!reservation || reservation.status !== "released") {
    return { reserved: false };
  }

  const applied = [];
  for (const item of reservation.items) {
    const f = fieldNamesFor(item.unitType);
    const updated = await Vegetable.findOneAndUpdate(
      { _id: item.vegetableId, [f.available]: { $gte: item.baseQty } },
      { $inc: { [f.available]: -item.baseQty, [f.reserved]: item.baseQty } },
      { returnDocument: "after", session },
    );
    if (!updated) {
      // Roll back every earlier item in this loop so no reserved stock leaks when caller commits refund
      for (const prev of applied) {
        const pf = fieldNamesFor(prev.item.unitType);
        await Vegetable.updateOne(
          { _id: prev.item.vegetableId },
          { $inc: { [pf.available]: prev.item.baseQty, [pf.reserved]: -prev.item.baseQty } },
          { session },
        );
      }
      return { reserved: false, missingVegetableId: item.vegetableId };
    }
    applied.push({ item, updated });
  }

  for (const { item, updated } of applied) {
    const f = fieldNamesFor(item.unitType);
    const outOfStock = updated[f.available] < f.minThreshold;
    const legacyVal = item.unitType === "pieces" ? updated[f.available] : Number((updated[f.available] / 1000).toFixed(3));
    await Vegetable.updateOne(
      { _id: item.vegetableId },
      { $set: { outOfStock, [f.legacy]: legacyVal } },
      { session },
    );
    await StockLedger.create(
      [
        {
          orderCode: order.orderId,
          vegetableId: item.vegetableId,
          action: "re_reserve",
          unitType: item.unitType,
          deltaBaseQty: -item.baseQty,
          balanceAfterOnHand: updated[f.onHand],
          balanceAfterReserved: updated[f.reserved],
          actor,
          reason: "late_capture_rereserve",
        },
      ],
      { session },
    );
  }

  const flipped = await InventoryReservation.findOneAndUpdate(
    { _id: reservation._id, status: "released" },
    { $set: { status: "held", releasedAt: null, releaseReason: null } },
    { returnDocument: "after", session },
  );
  if (!flipped) return { reserved: false };

  await appendAuditLog(
    { entity: "reservation", entityId: reservation._id, fromState: "released", toState: "held", actor, source: "late_capture_rereserve", meta: { orderCode: order.orderId } },
    session,
  );
  return { reserved: true, reservation: flipped };
};

/**
 * Admin stock adjustment: updates OnHand + Available delta; rejects if newOnHand < reserved.
 */
export const adminAdjustStock = async ({ vegetableId, unitType, newOnHand, actor, reason }, session = null) => {
  if (!Number.isInteger(newOnHand) || newOnHand < 0) {
    const err = new Error("newOnHand must be a non-negative integer");
    err.statusCode = 400;
    throw err;
  }
  const f = fieldNamesFor(unitType);
  const veg = await Vegetable.findById(vegetableId).session(session);
  if (!veg) {
    const err = new Error("Vegetable not found");
    err.statusCode = 404;
    throw err;
  }
  const reserved = veg[f.reserved] || 0;
  if (newOnHand < reserved) {
    const err = new Error(`Cannot set on-hand stock (${newOnHand}) below reserved (${reserved})`);
    err.statusCode = 409;
    err.code = "STOCK_BELOW_RESERVED";
    throw err;
  }
  const prevOnHand = veg[f.onHand] ?? 0;
  const newAvailable = newOnHand - reserved;
  const outOfStock = newAvailable < f.minThreshold;
  const legacyVal = unitType === "pieces" ? newAvailable : Number((newAvailable / 1000).toFixed(3));

  const updated = await Vegetable.findOneAndUpdate(
    { _id: vegetableId, [f.reserved]: reserved },
    { $set: { [f.onHand]: newOnHand, [f.available]: newAvailable, outOfStock, [f.legacy]: legacyVal } },
    { returnDocument: "after", ...(session ? { session } : {}) },
  );
  if (!updated) {
    const err = new Error("Concurrent stock change detected; retry");
    err.statusCode = 409;
    throw err;
  }

  await StockLedger.create(
    [
      {
        orderCode: `ADMIN_${Date.now()}_${vegetableId}`,
        vegetableId,
        action: "admin_adjust",
        unitType,
        deltaBaseQty: newOnHand - prevOnHand,
        balanceAfterOnHand: newOnHand,
        balanceAfterReserved: reserved,
        actor,
        reason,
      },
    ],
    session ? { session } : {},
  );
  return updated;
};

/**
 * DB-backed expiry sweeper (call via external cron / worker tick, never in-memory setTimeout).
 */
export const expireStaleReservations = async ({ mongoose, now = new Date(), limit = 20 }) => {
  const stale = await InventoryReservation.find({
    status: "held",
    expiresAt: { $lte: now },
  })
    .limit(limit)
    .lean();

  const results = [];
  for (const resv of stale) {
    const session = await mongoose.startSession();
    session.startTransaction();
    try {
      const order = await Order.findOneAndUpdate(
        { _id: resv.orderId, canonicalStatus: "pending_payment", appliedPaymentId: null },
        { $set: { canonicalStatus: "expired", orderStatus: "cancelled" } },
        { returnDocument: "after", session },
      );
      if (!order) {
        await session.abortTransaction();
        results.push({ orderCode: resv.orderCode, action: "skipped_state_changed" });
        continue;
      }
      await releaseReservationForOrder({ order, reason: "reservation_expired", session });
      await appendAuditLog(
        { entity: "order", entityId: order.orderId, fromState: "pending_payment", toState: "expired", actor: "system", source: "expiry_sweeper" },
        session,
      );
      await session.commitTransaction();
      results.push({ orderCode: resv.orderCode, action: "expired" });
    } catch (err) {
      try {
        if (session.inTransaction()) await session.abortTransaction();
      } catch { /* ignore */ }
      results.push({ orderCode: resv.orderCode, action: "error", error: err.message });
    } finally {
      await session.endSession();
    }
  }
  return results;
};
