import crypto from "crypto";
import mongoose from "mongoose";
import Razorpay from "razorpay";
import Order from "../Model/order.model.js";
import Payment from "../Model/payment.model.js";
import Vegetable from "../Model/vegetable.model.js";
import Basket from "../Model/basket.model.js";
import Address from "../Model/address.model.js";
import Coupon from "../Model/coupon.model.js";
import Wallet from "../Model/wallet.model.js";
import WalletTransaction from "../Model/walletTransaction.model.js";
import { DELIVERY_CHARGES } from "../../const.js";
import {
  computeDeliverySchedule,
  appendAuditLog,
} from "../utility/paymentStateMachine.utility.js";
import {
  toBaseUnitItem,
  reserveStockForOrder,
  consumeReservationForOrder,
  releaseReservationForOrder,
  tryReReserveForOrder,
} from "./inventoryReservation.service.js";
import { applyPayment } from "./paymentApplicator.service.js";
import { incrementCouponUsage } from "../controller/coupon.controller.js";

const FREE_DELIVERY_THRESHOLD_PAISE = 26900; // ₹269
const WEIGHT_PRICE_MAP = new Map([
  ["1kg", "weight1kg"],
  ["500g", "weight500g"],
  ["250g", "weight250g"],
  ["100g", "weight100g"],
]);

const getRazorpayClient = () => {
  if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_SECRET) {
    const err = new Error("Razorpay is not configured");
    err.statusCode = 503;
    throw err;
  }
  return new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_SECRET,
  });
};

const computeLineItemSnapshot = (veg, item) => {
  const qty = Number(item.quantity);
  if (!Number.isInteger(qty) || qty < 1) {
    const err = new Error(`Invalid quantity for ${veg.name}`);
    err.statusCode = 400;
    throw err;
  }

  const isSet = veg.setPricing?.enabled || String(item.weight || "").startsWith("set");
  const baseUnit = toBaseUnitItem(veg, { ...item, quantity: qty });

  let unitPriceRupees;
  let weightLabel = item.weight || "1kg";
  if (isSet) {
    const setIdx = item.setIndex ?? (parseInt(String(weightLabel).replace(/^set/, ""), 10) || 0);
    const setObj = veg.setPricing?.sets?.[setIdx];
    if (!setObj) {
      const err = new Error(`Invalid set index ${setIdx} for ${veg.name}`);
      err.statusCode = 400;
      throw err;
    }
    unitPriceRupees = setObj.price;
  } else {
    const priceKey = WEIGHT_PRICE_MAP.get(weightLabel);
    unitPriceRupees = priceKey ? veg.prices?.[priceKey] : null;
    if (!unitPriceRupees || unitPriceRupees <= 0) {
      const err = new Error(`Invalid weight ${weightLabel} for ${veg.name}`);
      err.statusCode = 400;
      throw err;
    }
  }

  const unitPricePaise = Math.round(unitPriceRupees * 100);
  const lineSubtotalPaise = unitPricePaise * qty;
  return {
    vegetableId: veg._id,
    name: veg.name,
    unitType: baseUnit.unitType,
    weightLabel,
    baseQty: baseUnit.baseQty,
    packQty: qty,
    unitPricePaise,
    lineSubtotalPaise,
    legacyItem: {
      vegetable: veg._id,
      weight: weightLabel,
      quantity: qty,
      pricePerUnit: unitPriceRupees,
      subtotal: unitPricePaise / 100,
    },
  };
};

const generateOrderCode = () =>
  `ORD${Date.now().toString().slice(-9)}${crypto.randomInt(100, 1000)}`;

/**
 * V2 Checkout (Order-at-checkout):
 *  1) Inside Mongo tx: check clientIdempotencyKey, snapshot items/address/IST slot,
 *     reserve integer base-unit stock, hold coupon/wallet, create Order(pending_payment).
 *  2) Outside tx: create Razorpay order (no deprecated payment_capture param) & Payment(created).
 *  On retry with same Idempotency-Key and unchanged amount, reuses existing Razorpay order.
 */
export const createCheckoutOrderV2 = async ({
  customerId,
  clientIdempotencyKey,
  orderType = "custom",
  selectedBasket = null,
  selectedVegetables = [],
  deliveryAddressId = null,
  deliverySlot = "8AM-10AM",
  couponCode = null,
  useWallet = false,
  razorpayClient = null,
}) => {
  if (!clientIdempotencyKey || String(clientIdempotencyKey).trim().length < 8) {
    const err = new Error("Idempotency-Key header (min 8 chars) is required");
    err.statusCode = 400;
    throw err;
  }
  if (orderType !== "basket" && (!Array.isArray(selectedVegetables) || selectedVegetables.length === 0)) {
    const err = new Error("Items required");
    err.statusCode = 400;
    throw err;
  }
  if (orderType === "basket" && !selectedBasket) {
    const err = new Error("Basket ID required");
    err.statusCode = 400;
    throw err;
  }

  const key = String(clientIdempotencyKey).trim();
  let order;
  let reused = false;

  const session = await mongoose.startSession();
  session.startTransaction();
  try {
    const existing = await Order.findOne({ customerInfo: customerId, clientIdempotencyKey: key }).session(session);
    if (existing) {
      await session.commitTransaction();
      order = existing;
      reused = true;
    } else {
      let basketPricePaise = 0;
      let authoritativeItems = selectedVegetables;
      if (orderType === "basket") {
        const basket = await Basket.findById(selectedBasket).session(session).lean();
        if (!basket) {
          const err = new Error("Basket not found");
          err.statusCode = 404;
          throw err;
        }
        basketPricePaise = Math.round(basket.price * 100);
        // Always derive basket items strictly from DB (never trust client payload)
        authoritativeItems = Array.isArray(basket.vegetables) ? basket.vegetables : [];
        if (authoritativeItems.length === 0) {
          const err = new Error("Basket has no configured vegetables");
          err.statusCode = 400;
          throw err;
        }
      }

      const vegIds = [...new Set(authoritativeItems.map((i) => i.vegetable || i.vegetableId || i.id).filter(Boolean))];
      const vegDocs = await Vegetable.find({ _id: { $in: vegIds } }).session(session).lean();
      const vegMap = new Map(vegDocs.map((v) => [v._id.toString(), v]));

      const itemSnapshot = [];
      const legacyVegetables = [];
      let itemsTotalPaise = 0;

      for (const raw of authoritativeItems) {
        const vegId = String(raw.vegetable || raw.vegetableId || raw.id || "");
        const veg = vegMap.get(vegId);
        if (!veg) {
          const err = new Error(`Vegetable not found: ${vegId}`);
          err.statusCode = 404;
          throw err;
        }
        const snap = computeLineItemSnapshot(veg, raw);
        itemSnapshot.push(snap);
        legacyVegetables.push({ ...snap.legacyItem, isFromBasket: orderType === "basket" });
        itemsTotalPaise += snap.lineSubtotalPaise;
      }

      const subtotalPaise = orderType === "basket" ? basketPricePaise : itemsTotalPaise;
      let couponId = null;
      let couponDiscountPaise = 0;
      let validatedCouponCode = null;

      if (couponCode) {
        const upper = String(couponCode).trim().toUpperCase();
        const coupon = await Coupon.findOne({ code: upper, isActive: true }).session(session).lean();
        if (!coupon) {
          const err = new Error("Invalid coupon");
          err.statusCode = 400;
          throw err;
        }
        if (coupon.expiryDate && new Date(coupon.expiryDate) < new Date()) {
          const err = new Error("Coupon expired");
          err.statusCode = 400;
          throw err;
        }
        if (coupon.minOrderAmount && subtotalPaise < Math.round(coupon.minOrderAmount * 100)) {
          const err = new Error(`Minimum ₹${coupon.minOrderAmount} required`);
          err.statusCode = 400;
          throw err;
        }
        const rawDiscountPaise =
          coupon.discountType === "percentage"
            ? Math.round((subtotalPaise * coupon.discountValue) / 100)
            : Math.round(coupon.discountValue * 100);
        const capPaise = coupon.maxDiscount ? Math.round(coupon.maxDiscount * 100) : Infinity;
        couponDiscountPaise = Math.min(rawDiscountPaise, capPaise, subtotalPaise);
        couponId = coupon._id;
        validatedCouponCode = coupon.code;
        await incrementCouponUsage(couponId, customerId, session);
      }

      const afterDiscountPaise = Math.max(0, subtotalPaise - couponDiscountPaise);
      const deliveryFeePaise =
        orderType === "custom" && afterDiscountPaise > FREE_DELIVERY_THRESHOLD_PAISE
          ? 0
          : DELIVERY_CHARGES;
      const grossTotalPaise = afterDiscountPaise + deliveryFeePaise;

      const orderCode = generateOrderCode();
      let walletCreditPaise = 0;
      if (useWallet) {
        const wallet = await Wallet.findOne({ userId: customerId, status: "active" }).session(session);
        if (wallet) {
          const balPaise = await WalletTransaction.getCurrentBalance(wallet._id, session);
          walletCreditPaise = Math.min(balPaise, grossTotalPaise);
          if (walletCreditPaise > 0) {
            await WalletTransaction.createDebitTransaction(
              wallet._id,
              "order_payment",
              orderCode,
              walletCreditPaise,
              `Wallet credit held for order ${orderCode}`,
              session,
            );
          }
        }
      }

      const onlinePayablePaise = Math.max(0, grossTotalPaise - walletCreditPaise);
      const schedule = computeDeliverySchedule({ placementTime: new Date(), deliverySlot });

      let addressSnapshot = null;
      if (deliveryAddressId) {
        const addr = await Address.findOne({ _id: deliveryAddressId, user: customerId }).session(session).lean();
        if (!addr) {
          const err = new Error("Delivery address not found");
          err.statusCode = 404;
          throw err;
        }
        addressSnapshot = {
          street: addr.street,
          area: addr.area,
          city: addr.city,
          state: addr.state,
          pincode: addr.pincode,
          country: addr.country || "India",
          type: addr.type || "home",
          phone: addr.phone || addr.mobile || null,
        };
      }

      const isFullyWallet = onlinePayablePaise === 0;
      const [created] = await Order.create(
        [
          {
            orderId: orderCode,
            orderType,
            customerInfo: customerId,
            deliveryAddressId,
            ...(orderType === "basket" ? { selectedBasket } : {}),
            selectedVegetables: legacyVegetables,
            vegetablesTotal: itemsTotalPaise / 100,
            basketPrice: basketPricePaise / 100,
            couponCode: validatedCouponCode,
            couponId,
            couponDiscount: couponDiscountPaise / 100,
            subtotalAfterDiscount: afterDiscountPaise / 100,
            deliveryCharges: deliveryFeePaise / 100,
            totalAmount: grossTotalPaise / 100,
            walletCreditUsed: walletCreditPaise / 100,
            finalPayableAmount: onlinePayablePaise / 100,
            grossTotalPaise,
            walletCreditPaise,
            onlinePayablePaise,
            paymentMethod: isFullyWallet ? "WALLET" : "ONLINE",
            paymentStatus: isFullyWallet ? "completed" : "awaiting_payment",
            orderStatus: "placed",
            canonicalStatus: isFullyWallet ? "confirmed" : "pending_payment",
            clientIdempotencyKey: key,
            DeliveryTimeSlot: schedule.deliverySlot,
            deliveryDate: schedule.deliveryDate,
            cutoffAtUtc: schedule.cutoffAtUtc,
            slotEndAtUtc: schedule.slotEndAtUtc,
            expiresAt: isFullyWallet ? null : schedule.expiresAt,
            addressSnapshot,
            itemSnapshot: itemSnapshot.map(({ legacyItem, ...rest }) => rest),
            walletDebitState: walletCreditPaise > 0 ? (isFullyWallet ? "consumed" : "held") : "none",
            couponState: couponId ? (isFullyWallet ? "consumed" : "reserved") : "none",
          },
        ],
        { session },
      );

      await reserveStockForOrder(
        {
          orderId: created._id,
          orderCode,
          items: itemSnapshot.map((s) => ({
            vegetableId: s.vegetableId,
            unitType: s.unitType,
            baseQty: s.baseQty,
          })),
          expiresAt: schedule.expiresAt,
          actor: customerId.toString(),
        },
        session,
      );

      if (isFullyWallet) {
        await consumeReservationForOrder({ order: created, session, actor: customerId.toString() });
      }

      await appendAuditLog(
        {
          entity: "order",
          entityId: orderCode,
          fromState: null,
          toState: created.canonicalStatus,
          actor: customerId.toString(),
          source: "checkout_v2",
          meta: { onlinePayablePaise, walletCreditPaise, deliveryDate: schedule.deliveryDate, deliverySlot: schedule.deliverySlot },
        },
        session,
      );

      await session.commitTransaction();
      order = created;
    }
  } catch (err) {
    try { if (session.inTransaction()) await session.abortTransaction(); } catch { /* ignore */ }
    throw err;
  } finally {
    await session.endSession();
  }

  // Fully paid via wallet — no Razorpay order required
  if (order.onlinePayablePaise === 0) {
    return { order, razorpayOrder: null, reused };
  }

  // Reuse existing Razorpay order on retry while amount is unchanged
  if (order.razorpayOrderId) {
    return {
      order,
      razorpayOrder: {
        id: order.razorpayOrderId,
        amount: order.onlinePayablePaise,
        currency: "INR",
        receipt: order.orderId,
      },
      reused: true,
    };
  }

  // Atomic claim before calling Razorpay outside transaction (prevents duplicate orders.create race)
  const staleClaimBefore = new Date(Date.now() - 30 * 1000);
  const claimed = await Order.findOneAndUpdate(
    {
      _id: order._id,
      razorpayOrderId: null,
      $or: [
        { razorpayOrderCreatingAt: null },
        { razorpayOrderCreatingAt: { $exists: false } },
        { razorpayOrderCreatingAt: { $lt: staleClaimBefore } },
      ],
    },
    { $set: { razorpayOrderCreatingAt: new Date() } },
    { returnDocument: "after" },
  );
  if (!claimed) {
    const refreshed = await Order.findById(order._id);
    if (refreshed?.razorpayOrderId) {
      return {
        order: refreshed,
        razorpayOrder: {
          id: refreshed.razorpayOrderId,
          amount: refreshed.onlinePayablePaise,
          currency: "INR",
          receipt: refreshed.orderId,
        },
        reused: true,
      };
    }
    const err = new Error("Checkout order creation is already in progress; retry shortly");
    err.statusCode = 409;
    throw err;
  }

  // Create Razorpay order OUTSIDE transaction (no deprecated payment_capture param)
  const gateway = razorpayClient || getRazorpayClient();
  let rzpOrder;
  try {
    rzpOrder = await gateway.orders.create({
      amount: order.onlinePayablePaise,
      currency: "INR",
      receipt: order.orderId,
      notes: {
        orderId: order.orderId,
        walletCreditPaise: String(order.walletCreditPaise || 0),
      },
    });
  } catch (gatewayErr) {
    // Immediately release stock, coupon, and held wallet debit instead of trapping them until expiry sweep
    const cleanupSession = await mongoose.startSession();
    cleanupSession.startTransaction();
    try {
      const expired = await Order.findOneAndUpdate(
        { _id: order._id, canonicalStatus: "pending_payment", razorpayOrderId: null },
        { $set: { canonicalStatus: "expired", orderStatus: "cancelled", razorpayOrderCreatingAt: null } },
        { returnDocument: "after", session: cleanupSession },
      );
      if (expired) {
        await releaseReservationForOrder({ order: expired, reason: "razorpay_order_create_failed", session: cleanupSession });
      }
      await cleanupSession.commitTransaction();
    } catch {
      try { if (cleanupSession.inTransaction()) await cleanupSession.abortTransaction(); } catch { /* ignore */ }
    } finally {
      await cleanupSession.endSession();
    }
    throw gatewayErr;
  }

  await Order.updateOne(
    { _id: order._id, razorpayOrderId: null },
    { $set: { razorpayOrderId: rzpOrder.id, razorpayOrderCreatingAt: null } },
  );
  await Payment.findOneAndUpdate(
    { razorpayOrderId: rzpOrder.id, razorpayPaymentId: { $exists: false } },
    {
      $setOnInsert: {
        orderId: order._id,
        orderCode: order.orderId,
        provider: "razorpay",
        razorpayOrderId: rzpOrder.id,
        status: "created",
        amountPaise: order.onlinePayablePaise,
        currency: "INR",
      },
    },
    { upsert: true },
  );

  order.razorpayOrderId = rzpOrder.id;
  return { order, razorpayOrder: rzpOrder, reused };
};

/**
 * V2 Checkout verification delegating directly to canonical idempotent applyPayment.
 */
export const verifyCheckoutPaymentV2 = async ({
  customerId,
  razorpayOrderId,
  razorpayPaymentId,
  razorpaySignature,
  razorpayClient = null,
}) => {
  const secret = process.env.RAZORPAY_SECRET;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(`${razorpayOrderId}|${razorpayPaymentId}`)
    .digest();
  if (
    typeof razorpaySignature !== "string" ||
    !/^[0-9a-fA-F]+$/.test(razorpaySignature) ||
    razorpaySignature.length !== expected.length * 2 ||
    !crypto.timingSafeEqual(Buffer.from(razorpaySignature, "hex"), expected)
  ) {
    const err = new Error("Invalid Razorpay signature");
    err.statusCode = 400;
    throw err;
  }

  const order = await Order.findOne({ razorpayOrderId }).lean();
  if (!order) {
    const err = new Error("Order not found for Razorpay order ID");
    err.statusCode = 404;
    throw err;
  }
  if (order.customerInfo.toString() !== customerId.toString()) {
    const err = new Error("Access denied");
    err.statusCode = 403;
    throw err;
  }

  const gateway = razorpayClient || getRazorpayClient();
  const payment = await gateway.payments.fetch(razorpayPaymentId);
  if (payment?.order_id !== razorpayOrderId) {
    const err = new Error("Payment does not match Razorpay order");
    err.statusCode = 400;
    throw err;
  }

  const status = ["authorized", "captured", "failed"].includes(payment.status)
    ? payment.status
    : "authorized";

  return applyPayment({
    razorpayOrderId,
    razorpayPaymentId,
    status,
    amountPaise: payment.amount,
    currency: payment.currency || "INR",
    method: payment.method || null,
    failureCode: payment.error_code || null,
    failureDescription: payment.error_description || null,
    source: "checkout_callback",
    actor: customerId.toString(),
    consumeReservation: consumeReservationForOrder,
    tryReReserve: tryReReserveForOrder,
  });
};
