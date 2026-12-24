import { jest } from "@jest/globals";

const makeSession = () => {
  let active = false;
  return {
    startTransaction: jest.fn(() => { active = true; }),
    commitTransaction: jest.fn(async () => { active = false; }),
    abortTransaction: jest.fn(async () => { active = false; }),
    endSession: jest.fn(async () => { active = false; }),
    inTransaction: jest.fn(() => active),
  };
};

const mockVegFindOneAndUpdate = jest.fn();
const mockVegUpdateOne = jest.fn().mockResolvedValue({});
const mockVegFind = jest.fn();
const mockResvFindOne = jest.fn();
const mockResvFindOneAndUpdate = jest.fn();
const mockStockLedgerCreate = jest.fn().mockResolvedValue([{}]);
const mockCouponFindById = jest.fn();
const mockCouponUpdateOne = jest.fn().mockResolvedValue({});
const mockWalletTxnFindOne = jest.fn();
const mockWalletTxnCreateCredit = jest.fn().mockResolvedValue([{}]);
const mockWalletFindOne = jest.fn();
const mockWalletCreate = jest.fn();
const mockOrderFindById = jest.fn();
const mockOrderFindOne = jest.fn();
const mockOrderFindOneAndUpdate = jest.fn();
const mockOrderUpdateOne = jest.fn().mockResolvedValue({});
const mockPaymentFindById = jest.fn();
const mockPaymentFindOne = jest.fn();
const mockPaymentCreate = jest.fn();
const mockPaymentFindOneAndUpdate = jest.fn();
const mockPaymentUpdateOne = jest.fn().mockResolvedValue({});
const mockRefundFindOne = jest.fn();
const mockRefundCreate = jest.fn();
const mockRefundFindById = jest.fn();
const mockOutboxCreate = jest.fn().mockResolvedValue([{}]);
const mockOutboxUpdateMany = jest.fn().mockResolvedValue({ modifiedCount: 0 });
const mockAuditCreate = jest.fn().mockResolvedValue([{}]);
const mockReconFindOneAndUpdate = jest.fn().mockResolvedValue({});
const mockDisputeFindOne = jest.fn();
const mockDisputeCreate = jest.fn();
const mockDisputeCountDocuments = jest.fn().mockResolvedValue(0);
const mockBasketFindById = jest.fn();

jest.unstable_mockModule("mongoose", () => {
  class ObjectId {}
  return {
    default: {
      startSession: jest.fn(async () => makeSession()),
      Types: { ObjectId },
      models: {},
      model: jest.fn(),
    },
  };
});

jest.unstable_mockModule("../src/Model/vegetable.model.js", () => ({
  default: { findOneAndUpdate: mockVegFindOneAndUpdate, updateOne: mockVegUpdateOne, find: mockVegFind },
}));
jest.unstable_mockModule("../src/Model/inventoryReservation.model.js", () => ({
  default: { findOne: mockResvFindOne, findOneAndUpdate: mockResvFindOneAndUpdate, create: jest.fn() },
}));
jest.unstable_mockModule("../src/Model/stockLedger.model.js", () => ({
  default: { create: mockStockLedgerCreate },
}));
jest.unstable_mockModule("../src/Model/coupon.model.js", () => ({
  default: { findById: mockCouponFindById, updateOne: mockCouponUpdateOne, findOne: jest.fn() },
}));
jest.unstable_mockModule("../src/Model/walletTransaction.model.js", () => ({
  default: {
    findOne: mockWalletTxnFindOne,
    createCreditTransaction: mockWalletTxnCreateCredit,
    getCurrentBalance: jest.fn(),
    createDebitTransaction: jest.fn(),
  },
}));
jest.unstable_mockModule("../src/Model/wallet.model.js", () => ({
  default: { findOne: mockWalletFindOne, create: mockWalletCreate },
}));
jest.unstable_mockModule("../src/Model/order.model.js", () => ({
  default: {
    findById: mockOrderFindById,
    findOne: mockOrderFindOne,
    findOneAndUpdate: mockOrderFindOneAndUpdate,
    updateOne: mockOrderUpdateOne,
    create: jest.fn(),
  },
}));
jest.unstable_mockModule("../src/Model/payment.model.js", () => ({
  default: {
    findById: mockPaymentFindById,
    findOne: mockPaymentFindOne,
    create: mockPaymentCreate,
    findOneAndUpdate: mockPaymentFindOneAndUpdate,
    updateOne: mockPaymentUpdateOne,
  },
}));
jest.unstable_mockModule("../src/Model/refund.model.js", () => ({
  default: {
    findOne: mockRefundFindOne,
    create: mockRefundCreate,
    findById: mockRefundFindById,
    updateMany: jest.fn(),
  },
}));
jest.unstable_mockModule("../src/Model/outboxJob.model.js", () => ({
  default: { create: mockOutboxCreate, updateMany: mockOutboxUpdateMany },
}));
jest.unstable_mockModule("../src/Model/auditLog.model.js", () => ({
  default: { create: mockAuditCreate },
}));
jest.unstable_mockModule("../src/Model/reconciliationIssue.model.js", () => ({
  default: { findOneAndUpdate: mockReconFindOneAndUpdate },
}));
jest.unstable_mockModule("../src/Model/dispute.model.js", () => ({
  default: { findOne: mockDisputeFindOne, create: mockDisputeCreate, countDocuments: mockDisputeCountDocuments, find: jest.fn() },
}));
jest.unstable_mockModule("../src/Model/basket.model.js", () => ({
  default: { findById: mockBasketFindById },
}));
jest.unstable_mockModule("../src/Model/address.model.js", () => ({
  default: { findOne: jest.fn() },
}));

const { tryReReserveForOrder, releaseReservationForOrder } = await import("../src/services/inventoryReservation.service.js");
const { requestRefund, applyRefundWebhook, creditWalletRefundJob } = await import("../src/services/refund.service.js");
const { applyPayment } = await import("../src/services/paymentApplicator.service.js");
const { applyDisputeWebhook } = await import("../src/services/dispute.service.js");
const { createCheckoutOrderV2 } = await import("../src/services/checkoutV2.service.js");
const { validateReferenceId } = await import("../src/utility/walletHelpers.utility.js");

const sessionChain = (val) => ({ session: jest.fn().mockResolvedValue(val) });
const sessionLeanChain = (val) => ({ session: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(val) }) });

describe("Gap closure regression suite", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRefundCreate.mockImplementation(async ([doc]) => [{ _id: "rfnd_new_1", ...doc }]);
  });

  it("validateReferenceId accepts ORD... order codes from checkoutV2", () => {
    expect(validateReferenceId("ORD123456789012", "order_payment")).toBe(true);
    expect(validateReferenceId("ORD_legacy_1", "order_payment")).toBe(true);
  });

  it("tryReReserveForOrder rolls back item 1 when item 2 is out of stock (no leaked reserved qty)", async () => {
    mockResvFindOne.mockReturnValueOnce(
      sessionChain({
        _id: "resv_1",
        status: "released",
        items: [
          { vegetableId: "veg_1", unitType: "grams", baseQty: 500 },
          { vegetableId: "veg_2", unitType: "grams", baseQty: 1000 },
        ],
      }),
    );
    mockVegFindOneAndUpdate
      .mockResolvedValueOnce({ _id: "veg_1", stockGramsOnHand: 1000, stockGramsReserved: 500, stockGramsAvailable: 500 })
      .mockResolvedValueOnce(null); // veg_2 out of stock

    const res = await tryReReserveForOrder({
      order: { _id: "ord_1", orderId: "ORD1" },
      session: {},
    });

    expect(res).toEqual({ reserved: false, missingVegetableId: "veg_2" });
    expect(mockVegUpdateOne).toHaveBeenCalledWith(
      { _id: "veg_1" },
      { $inc: { stockGramsAvailable: 500, stockGramsReserved: -500 } },
      { session: {} },
    );
  });

  it("releaseReservationForOrder removes only ONE usedBy occurrence and reverses held wallet debit", async () => {
    mockResvFindOneAndUpdate.mockResolvedValueOnce({
      _id: "resv_2",
      items: [],
    });
    mockCouponFindById.mockReturnValueOnce(
      sessionChain({
        _id: "coup_1",
        usedCount: 2,
        usedBy: ["cust_1", "cust_2", "cust_1"],
      }),
    );
    const mockReverse = jest.fn().mockResolvedValue({});
    mockWalletTxnFindOne.mockReturnValueOnce(sessionChain({ reverse: mockReverse }));

    await releaseReservationForOrder({
      order: {
        _id: "ord_2",
        orderId: "ORD2",
        customerInfo: "cust_1",
        couponId: "coup_1",
        couponState: "reserved",
        walletDebitState: "held",
        walletCreditPaise: 3000,
      },
      reason: "customer_cancel",
      session: {},
    });

    expect(mockCouponUpdateOne).toHaveBeenCalledWith(
      { _id: "coup_1" },
      { $set: { usedBy: ["cust_2", "cust_1"], usedCount: 1 } },
      { session: {} },
    );
    expect(mockReverse).toHaveBeenCalledTimes(1);
    expect(mockOrderUpdateOne).toHaveBeenCalledWith(
      { _id: "ord_2", walletDebitState: "held" },
      { $set: { walletDebitState: "released" } },
      { session: {} },
    );
  });

  it("requestRefund supports full WALLET-only orders and blocks concurrent over-refund", async () => {
    mockRefundFindOne.mockReturnValueOnce(sessionChain(null));
    mockOrderFindById.mockReturnValueOnce(
      sessionChain({
        _id: "ord_w",
        orderId: "ORDW1",
        customerInfo: "u1",
        appliedPaymentId: null,
        walletCreditPaise: 5000,
        walletRefundedPaise: 0,
        pendingWalletRefundPaise: 0,
      }),
    );
    mockOrderFindOneAndUpdate.mockResolvedValueOnce({ _id: "ord_w", pendingWalletRefundPaise: 5000 });

    const res = await requestRefund({
      orderId: "ord_w",
      amountPaise: 5000,
      reason: "Cancel wallet order",
      requestedBy: "u1",
    });
    expect(res.split).toEqual({ razorpayPaise: 0, walletPaise: 5000, shortfallPaise: 0 });
    expect(mockRefundCreate).toHaveBeenCalledWith(
      [expect.objectContaining({ leg: "wallet", amountPaise: 5000 })],
      expect.anything(),
    );

    // Concurrent over-refund blocked because pendingWalletRefundPaise already holds 5000
    mockRefundFindOne.mockReturnValueOnce(sessionChain(null));
    mockOrderFindById.mockReturnValueOnce(
      sessionChain({
        _id: "ord_w",
        orderId: "ORDW1",
        customerInfo: "u1",
        appliedPaymentId: null,
        walletCreditPaise: 5000,
        walletRefundedPaise: 0,
        pendingWalletRefundPaise: 5000,
      }),
    );
    await expect(
      requestRefund({ orderId: "ord_w", amountPaise: 1000, reason: "Second", requestedBy: "u1" }),
    ).rejects.toThrow(/exceeds remaining refundable/);
  });

  it("creditWalletRefundJob commits credit, refund status, and order counters inside a session", async () => {
    const refundDoc = {
      _id: "rfnd_w1",
      orderId: "ord_w1",
      orderCode: "ORDW1",
      status: "requested",
      amountPaise: 2500,
      save: jest.fn().mockResolvedValue(true),
    };
    mockRefundFindById.mockReturnValueOnce(sessionChain(refundDoc));
    mockWalletFindOne.mockReturnValueOnce(sessionChain({ _id: "wal_1" }));

    const res = await creditWalletRefundJob({ payload: { refundId: "rfnd_w1", userId: "u1" } });
    expect(res.status).toBe("processed");
    expect(mockWalletTxnCreateCredit).toHaveBeenCalledWith(
      "wal_1",
      "refund",
      "REF_rfnd_w1",
      2500,
      "Refund for order ORDW1",
      expect.any(Object),
    );
    expect(mockOrderUpdateOne).toHaveBeenCalledWith(
      { _id: "ord_w1" },
      { $inc: { refundedPaise: 2500, walletRefundedPaise: 2500, pendingWalletRefundPaise: -2500 } },
      expect.anything(),
    );
  });

  it("applyRefundWebhook binds timed-out refund via notes.idempotencyKey and flags overflow on Dashboard refund", async () => {
    const localRefund = {
      _id: "rfnd_timeout",
      paymentId: "pay_doc",
      orderId: "ord_1",
      orderCode: "ORD1",
      amountPaise: 4000,
      razorpayRefundId: null,
      status: "unknown",
      save: jest.fn().mockResolvedValue(true),
    };
    mockRefundFindOne
      .mockResolvedValueOnce(null) // by razorpayRefundId
      .mockResolvedValueOnce(localRefund); // by notes.idempotencyKey

    await applyRefundWebhook({
      eventType: "refund.created",
      refundEntity: { id: "rfnd_rzp_99", payment_id: "pay_1", amount: 4000, status: "pending", notes: { idempotencyKey: "rfnd_key_99" } },
    });
    expect(localRefund.razorpayRefundId).toBe("rfnd_rzp_99");
    expect(mockRefundCreate).not.toHaveBeenCalled();

    // Overflow Dashboard refund flags ReconciliationIssue instead of incrementing pendingRefundPaise
    mockRefundFindOne.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    mockPaymentFindOne.mockResolvedValueOnce({
      _id: "pay_doc",
      orderCode: "ORD1",
      capturedPaise: 5000,
      refundedPaise: 4000,
      pendingRefundPaise: 0,
    });
    const res = await applyRefundWebhook({
      eventType: "refund.created",
      refundEntity: { id: "rfnd_overflow", payment_id: "pay_1", amount: 2000, status: "pending" },
    });
    expect(res.outcome).toBe("dashboard_refund_overflow_flagged");
    expect(mockReconFindOneAndUpdate).toHaveBeenCalledWith(
      { fingerprint: "refund_mismatch:rfnd_overflow" },
      expect.anything(),
      { upsert: true },
    );
    expect(mockPaymentUpdateOne).not.toHaveBeenCalled();
  });

  it("applyPayment logs ReconciliationIssue when createAutoRefundRecord returns null and queues wallet leg on cancel", async () => {
    mockOrderFindOne.mockReturnValueOnce(
      sessionChain({
        _id: "ord_blocked",
        orderId: "ORDBLOCK",
        customerInfo: "u1",
        onlinePayablePaise: 5000,
        walletCreditPaise: 2000,
        walletDebitState: "held",
        canonicalStatus: "cancelled",
        appliedPaymentId: null,
        slotEndAtUtc: new Date(Date.now() + 3600_000),
      }),
    );
    mockPaymentFindOne.mockReturnValueOnce(sessionChain(null));
    mockPaymentCreate.mockResolvedValueOnce([
      { _id: "p_blk", razorpayPaymentId: "pay_blk", status: "created", currency: "INR", save: jest.fn().mockResolvedValue(true) },
    ]);
    mockPaymentFindOneAndUpdate.mockResolvedValueOnce(null); // e.g., disputeHold blocked

    const res = await applyPayment({
      razorpayOrderId: "order_blk",
      razorpayPaymentId: "pay_blk",
      status: "captured",
      amountPaise: 5000,
    });
    expect(res.outcome).toBe("refund_blocked_needs_review");
    expect(mockReconFindOneAndUpdate).toHaveBeenCalledWith(
      { fingerprint: "refund_blocked:pay_blk" },
      expect.anything(),
      expect.anything(),
    );
  });

  it("applyDisputeWebhook records settlementDebitRecorded on payment.dispute.lost", async () => {
    const consoleErr = jest.spyOn(console, "error").mockImplementation(() => {});
    const disputeDoc = {
      razorpayDisputeId: "disp_lost",
      status: "under_review",
      amountPaise: 7000,
      settlementDebitRecorded: false,
      save: jest.fn().mockResolvedValue(true),
    };
    mockPaymentFindOne.mockResolvedValueOnce({ _id: "pay_doc_1", orderId: "ord_1" });
    mockDisputeFindOne.mockResolvedValueOnce(disputeDoc);

    await applyDisputeWebhook({
      eventType: "payment.dispute.lost",
      disputeEntity: { id: "disp_lost", payment_id: "pay_d", amount: 7000 },
    });
    consoleErr.mockRestore();

    expect(disputeDoc.settlementDebitRecorded).toBe(true);
    expect(mockReconFindOneAndUpdate).toHaveBeenCalledWith(
      { fingerprint: "dispute_lost_debit:disp_lost" },
      expect.anything(),
      { upsert: true },
    );
  });

  it("checkoutV2 blocks duplicate orders.create when razorpayOrderCreatingAt claim fails and rejects empty basket", async () => {
    mockOrderFindOne.mockReturnValueOnce(
      sessionChain({
        _id: "ord_claim",
        orderId: "ORDCLAIM",
        onlinePayablePaise: 8000,
        razorpayOrderId: null,
      }),
    );
    mockOrderFindOneAndUpdate.mockResolvedValueOnce(null);
    mockOrderFindById.mockResolvedValueOnce({ _id: "ord_claim", razorpayOrderId: null });

    const mockGateway = { orders: { create: jest.fn() } };
    await expect(
      createCheckoutOrderV2({
        customerId: "u1",
        clientIdempotencyKey: "idem_key_123456",
        selectedVegetables: [{ vegetable: "v1", weight: "1kg", quantity: 1 }],
        razorpayClient: mockGateway,
      }),
    ).rejects.toThrow(/already in progress/);
    expect(mockGateway.orders.create).not.toHaveBeenCalled();

    // Basket with no DB vegetables rejected regardless of client payload
    mockOrderFindOne.mockReturnValueOnce(sessionChain(null));
    mockBasketFindById.mockReturnValueOnce(sessionLeanChain({ _id: "b1", price: 100, vegetables: [] }));
    await expect(
      createCheckoutOrderV2({
        customerId: "u1",
        clientIdempotencyKey: "idem_basket_12345",
        orderType: "basket",
        selectedBasket: "b1",
        selectedVegetables: [{ vegetable: "fake", weight: "1kg", quantity: 1 }],
        razorpayClient: mockGateway,
      }),
    ).rejects.toThrow(/no configured vegetables/);
  });
});
