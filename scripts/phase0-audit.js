import "dotenv/config";
import mongoose from "mongoose";
import { checkReplicaSet } from "../src/utility/walletHelpers.utility.js";
import Order from "../src/Model/order.model.js";
import Vegetable from "../src/Model/vegetable.model.js";
import OrderIdReservation from "../src/Model/orderIdReservation.model.js";

const runAudit = async () => {
  if (!process.env.DB_URI) {
    console.error("DB_URI missing in environment.");
    process.exit(1);
  }

  await mongoose.connect(process.env.DB_URI, {
    dbName: process.env.DB_NAME,
    serverSelectionTimeoutMS: 5000,
  });

  const db = mongoose.connection.db;
  const admin = db.admin();
  let topology = { isReplicaSet: false, type: "unknown" };

  try {
    const isReplicaSet = await checkReplicaSet(mongoose);
    const hello = await admin.command({ hello: 1 });
    topology = {
      isReplicaSet,
      setName: hello.setName || null,
      isSharded: hello.msg === "isdbgrid",
      maxWireVersion: hello.maxWireVersion ?? null,
    };
  } catch (err) {
    topology.error = err.message;
  }

  const [
    totalOrders,
    duplicatePaymentIds,
    duplicateOrderIds,
    duplicateRazorpayOrderIds,
    paidOnlineWithoutPaymentId,
    nullPaymentIdOrders,
    negativeStockVegs,
    needsReconciliationReservations,
    statusBreakdown,
  ] = await Promise.all([
    Order.countDocuments(),
    Order.aggregate([
      { $match: { razorpayPaymentId: { $type: "string" } } },
      { $group: { _id: "$razorpayPaymentId", count: { $sum: 1 }, orderIds: { $push: "$orderId" } } },
      { $match: { count: { $gt: 1 } } },
    ]),
    Order.aggregate([
      { $group: { _id: "$orderId", count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
    ]),
    Order.aggregate([
      { $match: { razorpayOrderId: { $type: "string" } } },
      { $group: { _id: "$razorpayOrderId", count: { $sum: 1 }, orderIds: { $push: "$orderId" } } },
      { $match: { count: { $gt: 1 } } },
    ]),
    Order.find(
      {
        paymentMethod: "ONLINE",
        paymentStatus: "completed",
        $or: [{ razorpayPaymentId: null }, { razorpayPaymentId: { $exists: false } }, { razorpayPaymentId: "" }],
      },
      { orderId: 1, totalAmount: 1, finalPayableAmount: 1, createdAt: 1 },
    ).lean(),
    Order.countDocuments({ razorpayPaymentId: null }),
    Vegetable.find(
      { $or: [{ stockKg: { $lt: 0 } }, { stockPieces: { $lt: 0 } }] },
      { name: 1, stockKg: 1, stockPieces: 1 },
    ).lean(),
    OrderIdReservation.find(
      { status: "needs_reconciliation" },
      { _id: 1, razorpayOrderId: 1, razorpayPaymentId: 1, refundStatus: 1, recoveryAction: 1, failureReason: 1 },
    ).lean(),
    Order.aggregate([
      { $group: { _id: { orderStatus: "$orderStatus", paymentStatus: "$paymentStatus", paymentMethod: "$paymentMethod" }, count: { $sum: 1 } } },
      { $sort: { count: -1 } },
    ]),
  ]);

  const report = {
    generatedAt: new Date().toISOString(),
    database: mongoose.connection.name,
    topology,
    counts: {
      totalOrders,
      nullPaymentIdOrders,
      duplicatePaymentIdGroups: duplicatePaymentIds.length,
      duplicateOrderIdGroups: duplicateOrderIds.length,
      duplicateRazorpayOrderIdGroups: duplicateRazorpayOrderIds.length,
      paidOnlineWithoutPaymentId: paidOnlineWithoutPaymentId.length,
      negativeStockVegetables: negativeStockVegs.length,
      needsReconciliationReservations: needsReconciliationReservations.length,
    },
    anomalies: {
      duplicatePaymentIds,
      duplicateOrderIds,
      duplicateRazorpayOrderIds,
      paidOnlineWithoutPaymentId,
      negativeStockVegs,
      needsReconciliationReservations,
    },
    statusBreakdown,
  };

  console.log(JSON.stringify(report, null, 2));
  await mongoose.disconnect();
};

runAudit().catch(async (err) => {
  console.error("Phase 0 audit failed:", err.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
