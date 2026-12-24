import { jest } from "@jest/globals";

const sessions = [];
const makeSession = () => {
  let active = false;
  const s = {
    startTransaction: jest.fn(() => {
      active = true;
    }),
    commitTransaction: jest.fn(async () => {
      active = false;
    }),
    abortTransaction: jest.fn(async () => {
      active = false;
    }),
    endSession: jest.fn(async () => {
      active = false;
    }),
    inTransaction: jest.fn(() => active),
  };
  sessions.push(s);
  return s;
};

const mockRandomInt = jest.fn();
const mockOrderCreate = jest.fn();
const mockOrderExists = jest.fn();
const mockOrderCountDocuments = jest.fn();
const mockOrderFindById = jest.fn();
const mockOrderFindOne = jest.fn();

const mockReservationCreate = jest.fn();
const mockReservationFindOneAndUpdate = jest.fn();
const mockReservationFindById = jest.fn();
const mockReservationFindOne = jest.fn();
const mockReservationFind = jest.fn();
const mockReservationDeleteOne = jest.fn();

const mockUserExists = jest.fn();
const mockUserFindByIdAndUpdate = jest.fn();

const mockVegFind = jest.fn();
const mockVegFindOneAndUpdate = jest.fn();

const mockWalletFindByUserId = jest.fn();
const mockWalletFindOneAndUpdate = jest.fn();
const mockWalletFindOne = jest.fn();

const mockGetCurrentBalance = jest.fn();
const mockCreateDebitTransaction = jest.fn();
const mockIncrementCouponUsage = jest.fn();
const mockCouponFindOne = jest.fn();
const mockRazorpayOrdersFetch = jest.fn();
const mockRazorpayOrdersCreate = jest.fn();
const mockRazorpayPaymentsFetch = jest.fn();
const mockRazorpayFetchMultipleRefund = jest.fn();
const mockRazorpayPaymentsRefund = jest.fn();

process.env.RAZORPAY_KEY_ID = "rzp_test_key";
process.env.RAZORPAY_SECRET = "test_secret";

jest.unstable_mockModule("razorpay", () => ({
  default: jest.fn(() => ({
    orders: {
      fetch: mockRazorpayOrdersFetch,
      create: mockRazorpayOrdersCreate,
    },
    payments: {
      fetch: mockRazorpayPaymentsFetch,
      fetchMultipleRefund: mockRazorpayFetchMultipleRefund,
      refund: mockRazorpayPaymentsRefund,
    },
  })),
}));

jest.unstable_mockModule("crypto", () => {
  const actual = jest.requireActual("crypto");
  return {
    default: {
      ...actual,
      randomInt: mockRandomInt,
      createHmac: actual.createHmac,
      timingSafeEqual: actual.timingSafeEqual,
    },
  };
});

jest.unstable_mockModule("nodemailer", () => ({
  default: {
    createTransport: jest.fn(() => ({
      verify: jest.fn().mockResolvedValue(true),
      sendMail: jest.fn().mockResolvedValue(true),
    })),
  },
}));

jest.unstable_mockModule("mongoose", () => {
  const startSession = jest.fn(async () => makeSession());
  class ObjectId {}
  return {
    default: {
      startSession,
      Types: { ObjectId },
      model: jest.fn(() => {
        throw new Error("not registered");
      }),
    },
  };
});

jest.unstable_mockModule("../src/Model/order.model.js", () => ({
  default: {
    create: mockOrderCreate,
    exists: mockOrderExists,
    countDocuments: mockOrderCountDocuments,
    findById: mockOrderFindById,
    findOne: mockOrderFindOne,
  },
}));

jest.unstable_mockModule("../src/Model/orderIdReservation.model.js", () => ({
  default: {
    create: mockReservationCreate,
    findOneAndUpdate: mockReservationFindOneAndUpdate,
    findById: mockReservationFindById,
    findOne: mockReservationFindOne,
    find: mockReservationFind,
    deleteOne: mockReservationDeleteOne,
  },
}));

jest.unstable_mockModule("../src/Model/user.model.js", () => ({
  default: {
    exists: mockUserExists,
    findByIdAndUpdate: mockUserFindByIdAndUpdate,
  },
}));

jest.unstable_mockModule("../src/Model/vegetable.model.js", () => ({
  default: {
    find: mockVegFind,
    findOneAndUpdate: mockVegFindOneAndUpdate,
  },
}));

jest.unstable_mockModule("../src/Model/basket.model.js", () => ({
  default: {},
}));

jest.unstable_mockModule("../src/Model/coupon.model.js", () => ({
  default: {
    find: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
    findOne: mockCouponFindOne,
  },
}));

jest.unstable_mockModule("../src/Model/address.model.js", () => ({
  default: {},
}));

jest.unstable_mockModule("../src/Model/wallet.model.js", () => ({
  default: {
    findByUserId: mockWalletFindByUserId,
    findOneAndUpdate: mockWalletFindOneAndUpdate,
    findOne: mockWalletFindOne,
  },
}));

jest.unstable_mockModule("../src/Model/walletTransaction.model.js", () => ({
  default: {
    getCurrentBalance: mockGetCurrentBalance,
    createDebitTransaction: mockCreateDebitTransaction,
  },
}));

jest.unstable_mockModule("../src/controller/coupon.controller.js", () => ({
  incrementCouponUsage: mockIncrementCouponUsage,
}));

jest.unstable_mockModule("../src/controller/invoice.controller.js", () => ({
  processOrderInvoice: jest.fn().mockResolvedValue(undefined),
  sendInvoiceEmail: jest.fn().mockResolvedValue(undefined),
}));

jest.unstable_mockModule("../src/services/outboxWorker.service.js", () => ({
  enqueueOutboxJob: jest.fn().mockResolvedValue({ created: true }),
}));

const {
  addOrder,
  verifyPayment,
  handleRazorpayWebhook,
  reconcilePendingPaymentRefunds,
} = await import("../src/controller/order.controller.js");

const makePopulateChain = (doc) => ({
  populate: jest.fn().mockReturnThis(),
  lean: jest.fn().mockResolvedValue(doc),
});

describe("order.controller - transaction retry, reservations, wallet & coupon safety", () => {
  const userId = "64b000000000000000000001";
  const vegId = "64b000000000000000000002";
  const couponId = "64b000000000000000000003";
  let req, res, next;

  beforeEach(() => {
    jest.clearAllMocks();
    sessions.length = 0;

    req = {
      body: {
        customerInfo: userId,
        orderType: "custom",
        paymentMethod: "COD",
        selectedVegetables: [{ vegetable: vegId, weight: "1kg", quantity: 1 }],
      },
    };
    res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
    next = jest.fn();

    let seq = 100;
    mockRandomInt.mockImplementation(() => ++seq);

    mockUserExists.mockResolvedValue({ _id: userId });
    mockVegFind.mockReturnValue({
      lean: jest.fn().mockResolvedValue([
        {
          _id: vegId,
          name: "Tomato",
          pricingType: "weight",
          prices: { weight1kg: 50 },
          stockKg: 100,
        },
      ]),
    });
    mockVegFindOneAndUpdate.mockResolvedValue({ _id: vegId, stockKg: 99 });
    mockWalletFindByUserId.mockResolvedValue(null);
    mockOrderCountDocuments.mockResolvedValue(0);
    mockOrderExists.mockResolvedValue(null);
    mockOrderFindOne.mockReturnValue({
      lean: jest.fn().mockResolvedValue(null),
    });
    mockReservationCreate.mockResolvedValue({});
    mockReservationFindOneAndUpdate.mockImplementation(async (filter, update) => ({
      _id: filter._id || "reserved",
      ...update.$set,
    }));
    mockReservationFindById.mockReturnValue({
      session: jest.fn().mockResolvedValue(null),
      lean: jest.fn().mockResolvedValue(null),
    });
    mockReservationFindOne.mockReturnValue({
      lean: jest.fn().mockResolvedValue(null),
    });
    mockReservationFind.mockReturnValue({
      limit: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue([]),
      }),
    });
    mockRazorpayOrdersFetch.mockImplementation(async (id) => ({
      id,
      receipt: req.body.orderId,
      amount: req.body.couponCode ? 7000 : 8000,
      currency: "INR",
      notes: { orderId: req.body.orderId, walletCreditUsed: "0" },
    }));
    mockRazorpayPaymentsFetch.mockImplementation(async (id) => ({
      id,
      order_id: req.body.razorpay_order_id,
      status: "captured",
      amount: req.body.couponCode ? 7000 : 8000,
      currency: "INR",
    }));
    mockRazorpayFetchMultipleRefund.mockResolvedValue({ items: [] });
    mockUserFindByIdAndUpdate.mockResolvedValue({});
    mockRazorpayPaymentsRefund.mockResolvedValue({
      id: "rfnd_default",
      status: "pending",
    });
  });

  it("aborts failed session and retries in a new session with distinct deterministic orderId on TransientTransactionError (code 251)", async () => {
    mockRandomInt.mockReturnValueOnce(111).mockReturnValueOnce(222);

    const transientErr = Object.assign(
      new Error("Transaction with { txnNumber: 1 } has been aborted."),
      { code: 251, errorLabels: ["TransientTransactionError"] },
    );
    const createdDoc = { _id: "ord_mongo_1", orderId: "ORD261205123222" };

    mockOrderCreate
      .mockRejectedValueOnce(transientErr)
      .mockImplementationOnce(async ([doc], opts) => {
        expect(opts.session).toBe(sessions[1]);
        expect(doc.orderId).toMatch(/^ORD\d{9,12}$/);
        return [{ ...createdDoc, orderId: doc.orderId }];
      });

    mockOrderFindById.mockImplementation(() => makePopulateChain(createdDoc));

    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      await addOrder(req, res, next);
    } finally {
      consoleErrorSpy.mockRestore();
    }

    expect(sessions).toHaveLength(2);
    expect(sessions[0].abortTransaction).toHaveBeenCalledTimes(1);
    expect(sessions[0].endSession).toHaveBeenCalledTimes(1);
    expect(sessions[0].commitTransaction).not.toHaveBeenCalled();

    expect(sessions[1].startTransaction).toHaveBeenCalledTimes(1);
    expect(sessions[1].commitTransaction).toHaveBeenCalledTimes(1);
    expect(sessions[1].endSession).toHaveBeenCalledTimes(1);

    expect(mockOrderCreate).toHaveBeenCalledTimes(2);
    const firstOrderId = mockOrderCreate.mock.calls[0][0][0].orderId;
    const secondOrderId = mockOrderCreate.mock.calls[1][0][0].orderId;
    expect(firstOrderId).toMatch(/111$/);
    expect(secondOrderId).toMatch(/222$/);
    expect(secondOrderId).not.toBe(firstOrderId);
    expect(mockOrderCreate.mock.calls[0][1].session).toBe(sessions[0]);
    expect(mockOrderCreate.mock.calls[1][1].session).toBe(sessions[1]);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 201, message: "Order placed with COD" }),
    );
    expect(next).not.toHaveBeenCalled();
  });

  it("aborts session and retries in a new session with distinct deterministic orderId on duplicate orderId (code 11000)", async () => {
    mockRandomInt.mockReturnValueOnce(333).mockReturnValueOnce(444);

    const dupErr = Object.assign(new Error("E11000 duplicate key error"), {
      code: 11000,
      keyPattern: { orderId: 1 },
    });
    const createdDoc = { _id: "ord_mongo_2", orderId: "ORD261205123444" };

    mockOrderCreate
      .mockRejectedValueOnce(dupErr)
      .mockImplementationOnce(async ([doc], opts) => {
        expect(opts.session).toBe(sessions[1]);
        return [{ ...createdDoc, orderId: doc.orderId }];
      });

    mockOrderFindById.mockImplementation(() => makePopulateChain(createdDoc));

    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      await addOrder(req, res, next);
    } finally {
      consoleErrorSpy.mockRestore();
    }

    expect(sessions).toHaveLength(2);
    expect(sessions[0].abortTransaction).toHaveBeenCalledTimes(1);
    expect(sessions[0].endSession).toHaveBeenCalledTimes(1);
    expect(sessions[1].commitTransaction).toHaveBeenCalledTimes(1);
    expect(mockOrderCreate).toHaveBeenCalledTimes(2);
    const firstOrderId = mockOrderCreate.mock.calls[0][0][0].orderId;
    const secondOrderId = mockOrderCreate.mock.calls[1][0][0].orderId;
    expect(firstOrderId).toMatch(/333$/);
    expect(secondOrderId).toMatch(/444$/);
    expect(secondOrderId).not.toBe(firstOrderId);
    expect(mockOrderCreate.mock.calls[0][1].session).toBe(sessions[0]);
    expect(mockOrderCreate.mock.calls[1][1].session).toBe(sessions[1]);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 201, message: "Order placed with COD" }),
    );
  });

  it("retries commitTransaction on the same session for UnknownTransactionCommitResult without replaying callback", async () => {
    const unknownCommitErr = Object.assign(new Error("WriteConcern timeout"), {
      errorLabels: ["UnknownTransactionCommitResult"],
    });
    const createdDoc = { _id: "ord_commit_retry", orderId: "ORD261205123555" };

    mockRandomInt.mockReturnValueOnce(555);
    mockOrderCreate.mockImplementationOnce(async ([doc]) => [{ ...createdDoc, orderId: doc.orderId }]);
    mockOrderFindById.mockImplementation(() => makePopulateChain(createdDoc));

    const origStart = sessions;
    await addOrder(req, res, next);
    // Re-run with a session whose first commitTransaction returns UnknownTransactionCommitResult then succeeds
    jest.clearAllMocks();
    sessions.length = 0;
    mockRandomInt.mockReturnValueOnce(556);
    mockOrderCreate.mockImplementationOnce(async ([doc]) => [{ ...createdDoc, orderId: doc.orderId }]);
    mockOrderFindById.mockImplementation(() => makePopulateChain(createdDoc));

    const mongooseMod = (await import("mongoose")).default;
    mongooseMod.startSession.mockImplementationOnce(async () => {
      const s = makeSession();
      s.commitTransaction
        .mockRejectedValueOnce(unknownCommitErr)
        .mockResolvedValueOnce(undefined);
      return s;
    });

    await addOrder(req, res, next);

    expect(origStart).toHaveLength(1);
    expect(origStart[0].commitTransaction).toHaveBeenCalledTimes(2);
    expect(origStart[0].abortTransaction).not.toHaveBeenCalled();
    expect(mockOrderCreate).toHaveBeenCalledTimes(1);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 201, message: "Order placed with COD" }),
    );
  });

  it("reconciles by orderId without replaying when UnknownTransactionCommitResult persists", async () => {
    const unknownCommitErr = Object.assign(new Error("Commit outcome unknown"), {
      code: 50, // exits bounded retry immediately while remaining UnknownTransactionCommitResult
      errorLabels: ["UnknownTransactionCommitResult"],
    });
    mockRandomInt.mockReturnValueOnce(666);

    let committedDoc;
    mockOrderCreate.mockImplementationOnce(async ([doc]) => {
      committedDoc = { ...doc, _id: "ord_reconciled" };
      return [committedDoc];
    });
    mockOrderFindOne.mockImplementation((filter) => ({
      lean: jest.fn().mockResolvedValue(
        filter.orderId === committedDoc.orderId ? committedDoc : null,
      ),
    }));
    mockOrderFindById.mockImplementation(() => makePopulateChain(committedDoc));

    const mongooseMod = (await import("mongoose")).default;
    mongooseMod.startSession.mockImplementationOnce(async () => {
      const s = makeSession();
      s.commitTransaction.mockRejectedValueOnce(unknownCommitErr);
      return s;
    });

    await addOrder(req, res, next);

    expect(sessions).toHaveLength(1);
    expect(sessions[0].abortTransaction).not.toHaveBeenCalled();
    expect(mockOrderCreate).toHaveBeenCalledTimes(1);
    expect(mockOrderFindOne).toHaveBeenCalledWith({ orderId: committedDoc.orderId });
    expect(mockOrderFindOne).toHaveBeenCalledTimes(1);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 201, message: "Order placed with COD" }),
    );
  });

  it("skips orderId already reserved in OrderIdReservation (e.g. pending online checkout)", async () => {
    mockRandomInt.mockReturnValueOnce(777).mockReturnValueOnce(778);
    const dupResErr = Object.assign(new Error("duplicate reservation"), { code: 11000 });
    mockReservationCreate
      .mockRejectedValueOnce(dupResErr)
      .mockResolvedValueOnce({});

    const createdDoc = { _id: "ord_res_2", orderId: "ORD261205123778" };
    mockOrderCreate.mockImplementationOnce(async ([doc]) => [{ ...createdDoc, orderId: doc.orderId }]);
    mockOrderFindById.mockImplementation(() => makePopulateChain(createdDoc));

    await addOrder(req, res, next);

    expect(mockReservationCreate).toHaveBeenCalledTimes(2);
    expect(mockOrderCreate).toHaveBeenCalledTimes(1);
    expect(mockOrderCreate.mock.calls[0][0][0].orderId).toMatch(/778$/);
  });

  it("builds walletDebit from the saved debit ledger transaction", async () => {
    req.body.paymentMethod = "WALLET";
    const walletObj = { _id: "wallet_1", isActive: () => true };
    mockWalletFindByUserId.mockResolvedValue(walletObj);
    mockWalletFindOneAndUpdate.mockResolvedValue(walletObj);
    // Total is 50 (weight1kg) + 30 (DELIVERY_CHARGES = 3000 paise) = 80 (8000 paise)
    mockGetCurrentBalance.mockResolvedValueOnce(50000);
    mockCreateDebitTransaction.mockResolvedValueOnce([
      { _id: "txn_1", openingBalance: 20000, closingBalance: 12000 },
    ]);

    const createdDoc = { _id: "ord_wallet_1", orderId: "ORD261205123888" };
    mockOrderCreate.mockImplementationOnce(async ([doc]) => [{ ...createdDoc, orderId: doc.orderId }]);
    mockOrderFindById.mockImplementation(() => makePopulateChain(createdDoc));

    await addOrder(req, res, next);

    expect(mockWalletFindOneAndUpdate).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 201,
        data: expect.objectContaining({
          walletDebit: {
            amount: 80,
            previousBalance: 200,
            newBalance: 120,
          },
        }),
      }),
    );
  });

  it("rejects verifyPayment if OrderIdReservation is already consumed", async () => {
    const actualCrypto = jest.requireActual("crypto");
    process.env.RAZORPAY_SECRET = "test_secret";
    const rzpOrderId = "order_test_1";
    const rzpPaymentId = "pay_test_1";
    const sig = actualCrypto
      .createHmac("sha256", "test_secret")
      .update(`${rzpOrderId}|${rzpPaymentId}`)
      .digest("hex");

    req.body = {
      razorpay_order_id: rzpOrderId,
      razorpay_payment_id: rzpPaymentId,
      razorpay_signature: sig,
      customerInfo: userId,
      orderType: "custom",
      orderId: "ORD261205123101",
      selectedVegetables: [{ vegetable: vegId, weight: "1kg", quantity: 1 }],
    };

    mockReservationFindById.mockReturnValueOnce({
      lean: jest.fn().mockResolvedValue({ _id: "ORD261205123101", status: "consumed" }),
    });

    await verifyPayment(req, res, next);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 400,
        message: "Order ID already exists",
      }),
    );
    expect(mockOrderCreate).not.toHaveBeenCalled();
  });

  it("rejects verifyPayment when Razorpay order fetch fails and does not consume reservation", async () => {
    const actualCrypto = jest.requireActual("crypto");
    const rzpOrderId = "order_fetch_fail";
    const rzpPaymentId = "pay_fetch_fail";
    const sig = actualCrypto
      .createHmac("sha256", "test_secret")
      .update(`${rzpOrderId}|${rzpPaymentId}`)
      .digest("hex");

    req.body = {
      razorpay_order_id: rzpOrderId,
      razorpay_payment_id: rzpPaymentId,
      razorpay_signature: sig,
      customerInfo: userId,
      orderType: "custom",
      orderId: "ORD261205123102",
      selectedVegetables: [{ vegetable: vegId, weight: "1kg", quantity: 1 }],
    };

    mockRazorpayOrdersFetch.mockRejectedValueOnce(new Error("Razorpay unavailable"));

    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      await verifyPayment(req, res, next);
    } finally {
      consoleErrorSpy.mockRestore();
    }

    expect(mockRazorpayOrdersFetch).toHaveBeenCalledWith(rzpOrderId);
    expect(sessions).toHaveLength(0);
    expect(mockReservationFindOneAndUpdate).toHaveBeenCalledWith(
      {
        _id: "ORD261205123102",
        status: "reserved",
        $or: [
          { razorpayOrderId: null },
          { razorpayOrderId: { $exists: false } },
          { razorpayOrderId: rzpOrderId },
        ],
      },
      {
        $set: {
          razorpayOrderId: rzpOrderId,
          razorpayPaymentId: rzpPaymentId,
          recoveryAction: "verify_payment",
          failureReason: "Failed to verify Razorpay order",
          expiresAt: null,
        },
      },
      { returnDocument: "after" },
    );
    expect(mockReservationFindOneAndUpdate).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ $set: expect.objectContaining({ status: "consumed" }) }),
      expect.anything(),
    );
    expect(mockOrderCreate).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(502);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 502,
        message: "Failed to verify Razorpay order",
      }),
    );
  });

  it("rejects verifyPayment when Razorpay order notes.orderId/receipt mismatches supplied orderId", async () => {
    const actualCrypto = jest.requireActual("crypto");
    const rzpOrderId = "order_mismatch";
    const rzpPaymentId = "pay_mismatch";
    const sig = actualCrypto
      .createHmac("sha256", "test_secret")
      .update(`${rzpOrderId}|${rzpPaymentId}`)
      .digest("hex");

    req.body = {
      razorpay_order_id: rzpOrderId,
      razorpay_payment_id: rzpPaymentId,
      razorpay_signature: sig,
      customerInfo: userId,
      orderType: "custom",
      orderId: "ORD261205123103",
      selectedVegetables: [{ vegetable: vegId, weight: "1kg", quantity: 1 }],
    };

    mockRazorpayOrdersFetch.mockResolvedValueOnce({
      id: rzpOrderId,
      receipt: "ORD261205999999",
      notes: { orderId: "ORD261205999999", walletCreditUsed: "0" },
    });

    await verifyPayment(req, res, next);

    expect(sessions).toHaveLength(0);
    expect(mockReservationFindOneAndUpdate).not.toHaveBeenCalled();
    expect(mockOrderCreate).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 400,
        message: "Order ID does not match Razorpay order",
      }),
    );
  });

  it("verifies Razorpay order binding and consumes reservation inside verifyPayment transaction", async () => {
    const actualCrypto = jest.requireActual("crypto");
    const rzpOrderId = "order_valid";
    const rzpPaymentId = "pay_valid";
    const boundOrderId = "ORD261205123104";
    const sig = actualCrypto
      .createHmac("sha256", "test_secret")
      .update(`${rzpOrderId}|${rzpPaymentId}`)
      .digest("hex");

    req.body = {
      razorpay_order_id: rzpOrderId,
      razorpay_payment_id: rzpPaymentId,
      razorpay_signature: sig,
      customerInfo: userId,
      orderType: "custom",
      orderId: boundOrderId,
      selectedVegetables: [{ vegetable: vegId, weight: "1kg", quantity: 1 }],
    };

    mockRazorpayOrdersFetch.mockResolvedValueOnce({
      id: rzpOrderId,
      receipt: boundOrderId,
      amount: 8000,
      currency: "INR",
      notes: { orderId: boundOrderId, walletCreditUsed: "0" },
    });

    const createdDoc = { _id: "ord_rzp_ok", orderId: boundOrderId };
    mockOrderCreate.mockImplementationOnce(async ([doc]) => [{ ...createdDoc, orderId: doc.orderId }]);
    mockOrderFindById.mockImplementation(() => makePopulateChain(createdDoc));

    await verifyPayment(req, res, next);

    expect(mockRazorpayOrdersFetch).toHaveBeenCalledWith(rzpOrderId);
    expect(mockReservationFindOneAndUpdate).toHaveBeenCalledWith(
      { _id: boundOrderId, status: "reserved" },
      { $set: { status: "consumed", expiresAt: null } },
      { returnDocument: "after", session: sessions[0] },
    );
    expect(sessions[0].commitTransaction).toHaveBeenCalledTimes(1);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 200, message: "Payment verified" }),
    );
  });

  it("rolls back order and fails when atomic coupon usage limit is exhausted inside transaction", async () => {
    req.body.couponCode = "SAVE10";
    mockCouponFindOne.mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        _id: couponId,
        code: "SAVE10",
        isActive: true,
        discountType: "fixed",
        discountValue: 10,
        usageLimit: 1,
        usedCount: 0,
      }),
    });

    const limitErr = Object.assign(new Error("Coupon usage limit reached"), {
      statusCode: 400,
      code: "COUPON_LIMIT_EXCEEDED",
    });
    mockIncrementCouponUsage.mockRejectedValueOnce(limitErr);

    const createdDoc = { _id: "ord_coupon_fail", orderId: "ORD261205123999" };
    mockOrderCreate.mockImplementationOnce(async ([doc]) => [{ ...createdDoc, orderId: doc.orderId }]);

    await addOrder(req, res, next);

    expect(sessions).toHaveLength(1);
    expect(sessions[0].abortTransaction).toHaveBeenCalledTimes(1);
    expect(sessions[0].commitTransaction).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 400,
        message: "Coupon usage limit reached",
      }),
    );
  });

  it("does not retry non-transient ValidationError and aborts cleanly", async () => {
    const valErr = Object.assign(new Error("Order validation failed"), {
      name: "ValidationError",
    });
    mockOrderCreate.mockRejectedValueOnce(valErr);

    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      await addOrder(req, res, next);
    } finally {
      consoleErrorSpy.mockRestore();
    }

    expect(sessions).toHaveLength(1);
    expect(sessions[0].abortTransaction).toHaveBeenCalledTimes(1);
    expect(sessions[0].endSession).toHaveBeenCalledTimes(1);
    expect(mockOrderCreate).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 500,
        message: "Order validation failed. Please check your order details.",
      }),
    );
  });

  it("acquires and commits OrderIdReservation before first transaction DB operation for COD and WALLET", async () => {
    for (const paymentMethod of ["COD", "WALLET"]) {
      jest.clearAllMocks();
      sessions.length = 0;

      const committedReservations = new Map();
      let txSnapshot = null;
      const callOrder = [];

      const captureSnapshotIfFirstTxOp = (opts) => {
        if (opts?.session && !txSnapshot) {
          txSnapshot = new Map(committedReservations);
        }
      };

      mockOrderExists.mockResolvedValue(null);
      mockReservationCreate.mockImplementation(async (arg) => {
        const doc = Array.isArray(arg) ? arg[0] : arg;
        callOrder.push("reserve");
        committedReservations.set(doc._id, { ...doc });
        return doc;
      });
      mockReservationFindOneAndUpdate.mockImplementation(async (filter, update, opts) => {
        callOrder.push("consume");
        captureSnapshotIfFirstTxOp(opts);
        const visible = txSnapshot ? txSnapshot.get(filter._id) : committedReservations.get(filter._id);
        if (!visible || visible.status !== filter.status) return null;
        const updated = { ...visible, ...update.$set };
        committedReservations.set(filter._id, updated);
        return updated;
      });
      mockReservationFindById.mockImplementation((id) => ({
        session: jest.fn(async () => (txSnapshot ? txSnapshot.get(id) || null : null)),
      }));
      mockVegFindOneAndUpdate.mockImplementation(async (_filter, _update, opts) => {
        callOrder.push("stock");
        captureSnapshotIfFirstTxOp(opts);
        return { _id: vegId, stockKg: 99 };
      });

      if (paymentMethod === "WALLET") {
        const walletObj = { _id: "wallet_snap", isActive: () => true };
        mockWalletFindByUserId.mockResolvedValue(walletObj);
        mockWalletFindOneAndUpdate.mockResolvedValue(walletObj);
        mockGetCurrentBalance.mockResolvedValue(50000);
        mockCreateDebitTransaction.mockResolvedValue([{ _id: "txn_snap" }]);
      } else {
        mockWalletFindByUserId.mockResolvedValue(null);
      }

      const createdDoc = { _id: `ord_${paymentMethod}`, orderId: "ORD261205123101" };
      mockOrderCreate.mockImplementationOnce(async ([doc]) => [{ ...createdDoc, orderId: doc.orderId }]);
      mockOrderFindById.mockImplementation(() => makePopulateChain(createdDoc));

      req.body.paymentMethod = paymentMethod;
      await addOrder(req, res, next);

      expect(callOrder.slice(0, 3)).toEqual(["reserve", "consume", "stock"]);
      expect(mockReservationCreate).toHaveBeenCalledTimes(1);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode: 201 }),
      );
    }
  });

  it("does not suppress fallback reservation write errors and fails checkout", async () => {
    const writeErr = new Error("Reservation write failed");
    mockReservationCreate.mockImplementation(async () => {
      throw writeErr;
    });

    await addOrder(req, res, next);

    expect(mockReservationCreate).toHaveBeenCalledTimes(10);
    expect(mockOrderCreate).not.toHaveBeenCalled();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].abortTransaction).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 500,
        message: "Reservation write failed",
      }),
    );
  });

  it("retries fallback reservation candidate on duplicate 11000 and succeeds only when reservation succeeds", async () => {
    let existsCalls = 0;
    mockOrderExists.mockImplementation(async () => {
      existsCalls += 1;
      if (existsCalls <= 5) throw new Error("Transient lookup error");
      return null;
    });

    let reserveCalls = 0;
    mockReservationCreate.mockImplementation(async () => {
      reserveCalls += 1;
      if (reserveCalls === 1) {
        throw Object.assign(new Error("E11000 duplicate key"), { code: 11000 });
      }
      return {};
    });

    let randCalls = 0;
    mockRandomInt.mockImplementation(() => {
      randCalls += 1;
      if (randCalls === 6) return 901;
      if (randCalls === 7) return 902;
      return 100 + randCalls;
    });

    const createdDoc = { _id: "ord_fallback_ok", orderId: "ORD000000000902" };
    mockOrderCreate.mockImplementationOnce(async ([doc]) => [{ ...createdDoc, orderId: doc.orderId }]);
    mockOrderFindById.mockImplementation(() => makePopulateChain(createdDoc));

    await addOrder(req, res, next);

    expect(mockReservationCreate).toHaveBeenCalledTimes(2);
    expect(mockOrderCreate).toHaveBeenCalledTimes(1);
    expect(mockOrderCreate.mock.calls[0][0][0].orderId).toMatch(/902$/);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 201, message: "Order placed with COD" }),
    );
  });

  it("fails checkout when all fallback reservation candidates return false (11000)", async () => {
    let existsCalls = 0;
    mockOrderExists.mockImplementation(async () => {
      existsCalls += 1;
      if (existsCalls <= 5) throw new Error("Transient lookup error");
      return null;
    });

    const dupErr = Object.assign(new Error("E11000 duplicate key"), { code: 11000 });
    mockReservationCreate.mockImplementation(async () => {
      throw dupErr;
    });

    await addOrder(req, res, next);

    expect(mockReservationCreate).toHaveBeenCalledTimes(5);
    expect(mockOrderCreate).not.toHaveBeenCalled();
    expect(sessions[0].abortTransaction).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(500);
  });

  it("rolls back WALLET checkout including wallet debit and reservation when COUPON_LIMIT_EXCEEDED is thrown", async () => {
    req.body.paymentMethod = "WALLET";
    req.body.couponCode = "SAVE10";
    mockCouponFindOne.mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        _id: couponId,
        code: "SAVE10",
        isActive: true,
        discountType: "fixed",
        discountValue: 10,
        usageLimit: 1,
        usedCount: 0,
      }),
    });

    const walletObj = { _id: "wallet_coupon_fail", isActive: () => true };
    mockWalletFindByUserId.mockResolvedValue(walletObj);
    mockWalletFindOneAndUpdate.mockResolvedValue(walletObj);
    mockGetCurrentBalance.mockResolvedValue(50000);
    mockCreateDebitTransaction.mockResolvedValueOnce([{ _id: "txn_coupon_fail" }]);

    const limitErr = Object.assign(new Error("Coupon usage limit reached"), {
      statusCode: 400,
      code: "COUPON_LIMIT_EXCEEDED",
    });
    mockIncrementCouponUsage.mockRejectedValueOnce(limitErr);

    const createdDoc = { _id: "ord_wallet_coupon_fail", orderId: "ORD261205123998" };
    mockOrderCreate.mockImplementationOnce(async ([doc]) => [{ ...createdDoc, orderId: doc.orderId }]);

    await addOrder(req, res, next);

    expect(sessions).toHaveLength(1);
    expect(sessions[0].abortTransaction).toHaveBeenCalledTimes(1);
    expect(sessions[0].commitTransaction).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 400,
        message: "Coupon usage limit reached",
      }),
    );
  });

  it("aborts verifyPayment transaction and records a pending refund for reconciliation after COUPON_LIMIT_EXCEEDED", async () => {
    const actualCrypto = jest.requireActual("crypto");
    const rzpOrderId = "order_coupon_fail";
    const rzpPaymentId = "pay_coupon_fail";
    const boundOrderId = "ORD261205123997";
    const sig = actualCrypto
      .createHmac("sha256", "test_secret")
      .update(`${rzpOrderId}|${rzpPaymentId}`)
      .digest("hex");

    req.body = {
      razorpay_order_id: rzpOrderId,
      razorpay_payment_id: rzpPaymentId,
      razorpay_signature: sig,
      customerInfo: userId,
      orderType: "custom",
      orderId: boundOrderId,
      couponCode: "SAVE10",
      selectedVegetables: [{ vegetable: vegId, weight: "1kg", quantity: 1 }],
    };

    mockCouponFindOne.mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        _id: couponId,
        code: "SAVE10",
        isActive: true,
        discountType: "fixed",
        discountValue: 10,
        usageLimit: 1,
        usedCount: 0,
      }),
    });
    mockRazorpayOrdersFetch.mockResolvedValueOnce({
      id: rzpOrderId,
      receipt: boundOrderId,
      amount: 7000,
      currency: "INR",
      notes: { orderId: boundOrderId, walletCreditUsed: "0" },
    });
    mockRazorpayPaymentsRefund.mockResolvedValueOnce({
      id: "rfnd_coupon_1",
      status: "pending",
    });

    const limitErr = Object.assign(new Error("Coupon usage limit reached"), {
      statusCode: 400,
      code: "COUPON_LIMIT_EXCEEDED",
    });
    mockIncrementCouponUsage.mockRejectedValueOnce(limitErr);

    const createdDoc = { _id: "ord_rzp_coupon_fail", orderId: boundOrderId };
    mockOrderCreate.mockImplementationOnce(async ([doc]) => [{ ...createdDoc, orderId: doc.orderId }]);

    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      await verifyPayment(req, res, next);
    } finally {
      consoleErrorSpy.mockRestore();
    }

    expect(sessions).toHaveLength(1);
    expect(sessions[0].abortTransaction).toHaveBeenCalledTimes(1);
    expect(sessions[0].commitTransaction).not.toHaveBeenCalled();
    expect(mockRazorpayPaymentsRefund).toHaveBeenCalledWith(rzpPaymentId, {
      notes: {
        orderId: boundOrderId,
        razorpayOrderId: rzpOrderId,
        reason: "COUPON_LIMIT_EXCEEDED",
      },
    });
    expect(mockReservationFindOneAndUpdate).toHaveBeenNthCalledWith(
      2,
      {
        _id: boundOrderId,
        status: { $nin: ["consumed", "refunded", "needs_reconciliation"] },
        refundStatus: {
          $nin: ["requested", "submitting", "pending", "processed", "failed"],
        },
      },
      {
        $set: {
          status: "needs_reconciliation",
          recoveryAction: "refund",
          refundStatus: "requested",
          expiresAt: null,
          razorpayOrderId: rzpOrderId,
          razorpayPaymentId: rzpPaymentId,
          failureReason: "Coupon usage limit reached",
          refundError: null,
          refundClaimToken: expect.any(String),
          refundClaimedAt: expect.any(Date),
        },
      },
      { upsert: true, returnDocument: "after" },
    );
    expect(mockReservationFindOneAndUpdate).toHaveBeenNthCalledWith(
      3,
      {
        _id: boundOrderId,
        status: "needs_reconciliation",
        refundClaimToken: expect.any(String),
      },
      {
        $set: {
          status: "needs_reconciliation",
          recoveryAction: "refund",
          refundStatus: "pending",
          expiresAt: null,
          razorpayOrderId: rzpOrderId,
          razorpayPaymentId: rzpPaymentId,
          refundId: "rfnd_coupon_1",
          failureReason: "Coupon usage limit reached",
          refundError: null,
          refundClaimToken: null,
          refundClaimedAt: null,
        },
      },
      { returnDocument: "after" },
    );
    expect(
      mockReservationFindOneAndUpdate.mock.invocationCallOrder[1],
    ).toBeLessThan(mockRazorpayPaymentsRefund.mock.invocationCallOrder[0]);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 400,
        message: "Coupon usage limit reached",
      }),
    );
  });

  it("retains durable needs_reconciliation record when verifyPayment auto-refund fails after COUPON_LIMIT_EXCEEDED", async () => {
    const actualCrypto = jest.requireActual("crypto");
    const rzpOrderId = "order_refund_fail";
    const rzpPaymentId = "pay_refund_fail";
    const boundOrderId = "ORD261205123996";
    const sig = actualCrypto
      .createHmac("sha256", "test_secret")
      .update(`${rzpOrderId}|${rzpPaymentId}`)
      .digest("hex");

    req.body = {
      razorpay_order_id: rzpOrderId,
      razorpay_payment_id: rzpPaymentId,
      razorpay_signature: sig,
      customerInfo: userId,
      orderType: "custom",
      orderId: boundOrderId,
      couponCode: "SAVE10",
      selectedVegetables: [{ vegetable: vegId, weight: "1kg", quantity: 1 }],
    };

    mockCouponFindOne.mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        _id: couponId,
        code: "SAVE10",
        isActive: true,
        discountType: "fixed",
        discountValue: 10,
        usageLimit: 1,
        usedCount: 0,
      }),
    });
    mockRazorpayOrdersFetch.mockResolvedValueOnce({
      id: rzpOrderId,
      receipt: boundOrderId,
      amount: 7000,
      currency: "INR",
      notes: { orderId: boundOrderId, walletCreditUsed: "0" },
    });
    mockRazorpayPaymentsRefund.mockRejectedValueOnce(new Error("Razorpay refund gateway error"));

    const limitErr = Object.assign(new Error("Coupon usage limit reached"), {
      statusCode: 400,
      code: "COUPON_LIMIT_EXCEEDED",
    });
    mockIncrementCouponUsage.mockRejectedValueOnce(limitErr);

    const createdDoc = { _id: "ord_rzp_refund_fail", orderId: boundOrderId };
    mockOrderCreate.mockImplementationOnce(async ([doc]) => [{ ...createdDoc, orderId: doc.orderId }]);

    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      await verifyPayment(req, res, next);
    } finally {
      consoleErrorSpy.mockRestore();
    }

    expect(sessions).toHaveLength(1);
    expect(sessions[0].abortTransaction).toHaveBeenCalledTimes(1);
    expect(sessions[0].commitTransaction).not.toHaveBeenCalled();
    expect(mockRazorpayPaymentsRefund).toHaveBeenCalledTimes(1);
    expect(mockReservationFindOneAndUpdate).toHaveBeenNthCalledWith(
      2,
      {
        _id: boundOrderId,
        status: { $nin: ["consumed", "refunded", "needs_reconciliation"] },
        refundStatus: {
          $nin: ["requested", "submitting", "pending", "processed", "failed"],
        },
      },
      {
        $set: {
          status: "needs_reconciliation",
          recoveryAction: "refund",
          refundStatus: "requested",
          expiresAt: null,
          razorpayOrderId: rzpOrderId,
          razorpayPaymentId: rzpPaymentId,
          failureReason: "Coupon usage limit reached",
          refundError: null,
          refundClaimToken: expect.any(String),
          refundClaimedAt: expect.any(Date),
        },
      },
      { upsert: true, returnDocument: "after" },
    );
    expect(mockReservationFindOneAndUpdate).toHaveBeenNthCalledWith(
      3,
      {
        _id: boundOrderId,
        status: "needs_reconciliation",
        refundClaimToken: expect.any(String),
      },
      {
        $set: {
          refundStatus: "unknown",
          refundError: "Razorpay refund gateway error",
          refundClaimToken: null,
          refundClaimedAt: null,
        },
      },
      { returnDocument: "after" },
    );
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 400,
        message: "Coupon usage limit reached",
      }),
    );
  });

  it("returns an already committed order instead of refunding a concurrent verification", async () => {
    const actualCrypto = jest.requireActual("crypto");
    const rzpOrderId = "order_concurrent";
    const rzpPaymentId = "pay_concurrent";
    const boundOrderId = "ORD261205123995";
    const sig = actualCrypto
      .createHmac("sha256", "test_secret")
      .update(`${rzpOrderId}|${rzpPaymentId}`)
      .digest("hex");
    const committedOrder = {
      _id: "ord_committed",
      orderId: boundOrderId,
      razorpayOrderId: rzpOrderId,
      razorpayPaymentId: rzpPaymentId,
    };

    req.body = {
      razorpay_order_id: rzpOrderId,
      razorpay_payment_id: rzpPaymentId,
      razorpay_signature: sig,
      customerInfo: userId,
      orderType: "custom",
      orderId: boundOrderId,
      selectedVegetables: [{ vegetable: vegId, weight: "1kg", quantity: 1 }],
    };
    mockRazorpayOrdersFetch.mockResolvedValueOnce({
      id: rzpOrderId,
      receipt: boundOrderId,
      amount: 8000,
      currency: "INR",
      notes: { orderId: boundOrderId, walletCreditUsed: "0" },
    });
    mockReservationFindById
      .mockReturnValueOnce({ lean: jest.fn().mockResolvedValue(null) })
      .mockReturnValueOnce({
        session: jest.fn().mockResolvedValue({ status: "consumed" }),
      });
    mockReservationFindOneAndUpdate.mockResolvedValueOnce(null);
    mockOrderFindOne.mockReturnValueOnce({
      lean: jest.fn().mockResolvedValue(committedOrder),
    });
    mockOrderFindById.mockImplementation(() => makePopulateChain(committedOrder));

    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      await verifyPayment(req, res, next);
    } finally {
      consoleErrorSpy.mockRestore();
    }

    expect(sessions).toHaveLength(1);
    expect(sessions[0].abortTransaction).toHaveBeenCalledTimes(1);
    expect(mockRazorpayPaymentsRefund).not.toHaveBeenCalled();
    expect(mockReservationFindOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 200,
        message: "Payment already verified",
      }),
    );
  });

  it("records later failed refund webhook status for manual reconciliation", async () => {
    const actualCrypto = jest.requireActual("crypto");
    const failedEvent = {
      event: "refund.failed",
      payload: {
        refund: {
          entity: {
            id: "rfnd_later_failed",
            payment_id: "pay_later_failed",
            status: "failed",
            error_description: "Bank rejected refund",
          },
        },
      },
    };
    process.env.RAZORPAY_WEBHOOK_SECRET = "webhook_test_secret";
    mockReservationFindOne.mockReturnValueOnce({
      lean: jest.fn().mockResolvedValue({
        _id: "ORD261205123994",
        status: "needs_reconciliation",
        refundStatus: "pending",
      }),
    });

    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      req.body = failedEvent;
      req.rawBody = Buffer.from(JSON.stringify(failedEvent));
      req.get = jest.fn().mockReturnValue(
        actualCrypto
          .createHmac("sha256", "webhook_test_secret")
          .update(req.rawBody)
          .digest("hex"),
      );
      await handleRazorpayWebhook(req, res, next);
    } finally {
      consoleErrorSpy.mockRestore();
    }

    expect(mockReservationFindOneAndUpdate).toHaveBeenCalledWith(
      {
        _id: "ORD261205123994",
        status: { $ne: "consumed" },
        refundStatus: { $ne: "processed" },
      },
      {
        $set: {
          status: "needs_reconciliation",
          refundStatus: "failed",
          refundId: "rfnd_later_failed",
          refundError: "Bank rejected refund",
          expiresAt: null,
          refundClaimToken: null,
          refundClaimedAt: null,
        },
      },
      { returnDocument: "after" },
    );
    expect(mockRazorpayPaymentsRefund).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);

    const processedEvent = {
      event: "refund.processed",
      payload: {
        refund: {
          entity: {
            id: "rfnd_later_failed",
            payment_id: "pay_later_failed",
            status: "processed",
          },
        },
      },
    };
    mockReservationFindOne.mockReturnValueOnce({
      lean: jest.fn().mockResolvedValue({
        _id: "ORD261205123994",
        status: "needs_reconciliation",
        refundStatus: "failed",
      }),
    });
    req.body = processedEvent;
    req.rawBody = Buffer.from(JSON.stringify(processedEvent));
    req.get = jest.fn().mockReturnValue(
      actualCrypto
        .createHmac("sha256", "webhook_test_secret")
        .update(req.rawBody)
        .digest("hex"),
    );

    await handleRazorpayWebhook(req, res, next);

    expect(mockReservationFindOneAndUpdate).toHaveBeenNthCalledWith(
      2,
      {
        _id: "ORD261205123994",
        status: { $ne: "consumed" },
        refundStatus: { $ne: "processed" },
      },
      {
        $set: {
          status: "refunded",
          refundStatus: "processed",
          refundId: "rfnd_later_failed",
          refundError: null,
          expiresAt: null,
          refundClaimToken: null,
          refundClaimedAt: null,
        },
      },
      { returnDocument: "after" },
    );
    expect(res.status).toHaveBeenCalledTimes(2);
  });

  it("keeps the durable pre-refund state when the refund outcome update fails", async () => {
    const actualCrypto = jest.requireActual("crypto");
    const rzpOrderId = "order_outcome_write_fail";
    const rzpPaymentId = "pay_outcome_write_fail";
    const boundOrderId = "ORD261205123993";
    const sig = actualCrypto
      .createHmac("sha256", "test_secret")
      .update(`${rzpOrderId}|${rzpPaymentId}`)
      .digest("hex");
    const durableRecord = {
      _id: boundOrderId,
      status: "reserved",
      refundStatus: null,
    };
    let updateCount = 0;

    req.body = {
      razorpay_order_id: rzpOrderId,
      razorpay_payment_id: rzpPaymentId,
      razorpay_signature: sig,
      customerInfo: userId,
      orderType: "custom",
      orderId: boundOrderId,
      couponCode: "SAVE10",
      selectedVegetables: [{ vegetable: vegId, weight: "1kg", quantity: 1 }],
    };
    mockCouponFindOne.mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        _id: couponId,
        code: "SAVE10",
        isActive: true,
        discountType: "fixed",
        discountValue: 10,
        usageLimit: 1,
        usedCount: 0,
      }),
    });
    mockRazorpayOrdersFetch.mockResolvedValueOnce({
      id: rzpOrderId,
      receipt: boundOrderId,
      amount: 7000,
      currency: "INR",
      notes: { orderId: boundOrderId, walletCreditUsed: "0" },
    });
    mockRazorpayPaymentsRefund.mockResolvedValueOnce({
      id: "rfnd_outcome_write_fail",
      status: "processed",
    });
    mockIncrementCouponUsage.mockRejectedValueOnce(
      Object.assign(new Error("Coupon usage limit reached"), {
        statusCode: 400,
        code: "COUPON_LIMIT_EXCEEDED",
      }),
    );
    mockOrderCreate.mockImplementationOnce(async ([doc]) => [
      { _id: "ord_outcome_write_fail", orderId: doc.orderId },
    ]);
    mockReservationFindOneAndUpdate.mockImplementation(async (filter, update) => {
      updateCount += 1;
      if (updateCount === 1) return { _id: filter._id, ...update.$set };
      if (updateCount === 2) {
        Object.assign(durableRecord, update.$set);
        return durableRecord;
      }
      throw new Error("Reconciliation store unavailable");
    });

    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      await verifyPayment(req, res, next);
    } finally {
      consoleErrorSpy.mockRestore();
    }

    expect(sessions[0].abortTransaction).toHaveBeenCalledTimes(1);
    expect(mockRazorpayPaymentsRefund).toHaveBeenCalledTimes(1);
    expect(durableRecord).toMatchObject({
      status: "needs_reconciliation",
      refundStatus: "requested",
      razorpayOrderId: rzpOrderId,
      razorpayPaymentId: rzpPaymentId,
    });
    expect(res.status).toHaveBeenCalledWith(400);
  });

  it("propagates original UnknownTransactionCommitResult when reconcile lookup throws", async () => {
    const unknownCommitErr = Object.assign(new Error("Commit outcome unknown"), {
      code: 50,
      errorLabels: ["UnknownTransactionCommitResult"],
    });
    mockRandomInt.mockReturnValueOnce(677);
    mockOrderCreate.mockImplementationOnce(async ([doc]) => [{ _id: "ord_unk", orderId: doc.orderId }]);
    mockOrderFindOne.mockReturnValueOnce({
      lean: jest.fn().mockRejectedValueOnce(new Error("Reconcile read failed")),
    });

    const mongooseMod = (await import("mongoose")).default;
    mongooseMod.startSession.mockImplementationOnce(async () => {
      const s = makeSession();
      s.commitTransaction.mockRejectedValueOnce(unknownCommitErr);
      return s;
    });

    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      await addOrder(req, res, next);
    } finally {
      consoleErrorSpy.mockRestore();
    }

    expect(sessions).toHaveLength(1);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 500,
        message: "Commit outcome unknown",
      }),
    );
  });

  it("tries fallback orderId candidates when all primary attempts collide (reserveOrderId returns false)", async () => {
    const dupErr = Object.assign(new Error("E11000 duplicate key"), { code: 11000 });
    mockReservationCreate
      .mockRejectedValueOnce(dupErr)
      .mockRejectedValueOnce(dupErr)
      .mockRejectedValueOnce(dupErr)
      .mockRejectedValueOnce(dupErr)
      .mockRejectedValueOnce(dupErr)
      .mockResolvedValueOnce({});

    let randCalls = 0;
    mockRandomInt.mockImplementation(() => {
      randCalls += 1;
      if (randCalls === 6) return 808;
      return 100 + randCalls;
    });

    const createdDoc = { _id: "ord_col_fallback", orderId: "ORD000000000808" };
    mockOrderCreate.mockImplementationOnce(async ([doc]) => [{ ...createdDoc, orderId: doc.orderId }]);
    mockOrderFindById.mockImplementation(() => makePopulateChain(createdDoc));

    await addOrder(req, res, next);

    expect(mockReservationCreate).toHaveBeenCalledTimes(6);
    expect(mockOrderCreate).toHaveBeenCalledTimes(1);
    expect(mockOrderCreate.mock.calls[0][0][0].orderId).toMatch(/808$/);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 201, message: "Order placed with COD" }),
    );
  });

  it("routes confirmed bound payment to refund recovery when an item was removed, while keeping invalid sig/mismatch out", async () => {
    const actualCrypto = jest.requireActual("crypto");
    const rzpOrderId = "order_removed_item";
    const rzpPaymentId = "pay_removed_item";
    const boundOrderId = "ORD261205123911";
    const sig = actualCrypto
      .createHmac("sha256", "test_secret")
      .update(`${rzpOrderId}|${rzpPaymentId}`)
      .digest("hex");

    // 1. Invalid signature stays outside refund path
    req.body = {
      razorpay_order_id: rzpOrderId,
      razorpay_payment_id: rzpPaymentId,
      razorpay_signature: "bad_signature",
      customerInfo: userId,
      orderType: "custom",
      orderId: boundOrderId,
      selectedVegetables: [{ vegetable: vegId, weight: "1kg", quantity: 1 }],
    };
    await verifyPayment(req, res, next);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockRazorpayPaymentsRefund).not.toHaveBeenCalled();

    // 2. Confirmed, bound payment with removed vegetable enters handleVerifyPaymentFailure -> refund
    jest.clearAllMocks();
    req.body = {
      razorpay_order_id: rzpOrderId,
      razorpay_payment_id: rzpPaymentId,
      razorpay_signature: sig,
      customerInfo: userId,
      orderType: "custom",
      orderId: boundOrderId,
      selectedVegetables: [{ vegetable: "64b000000000000000000099", weight: "1kg", quantity: 1 }],
    };
    mockRazorpayOrdersFetch.mockResolvedValueOnce({
      id: rzpOrderId,
      receipt: boundOrderId,
      amount: 8000,
      currency: "INR",
      notes: { orderId: boundOrderId, walletCreditUsed: "0" },
    });
    mockRazorpayPaymentsFetch.mockResolvedValueOnce({
      id: rzpPaymentId,
      order_id: rzpOrderId,
      status: "captured",
      amount: 8000,
      currency: "INR",
    });
    mockVegFind.mockReturnValueOnce({ lean: jest.fn().mockResolvedValue([]) });
    mockRazorpayPaymentsRefund.mockResolvedValueOnce({ id: "rfnd_removed_1", status: "processed" });

    await verifyPayment(req, res, next);

    expect(mockRazorpayPaymentsRefund).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 400,
        message: "Missing vegetables",
      }),
    );
  });

  it("routes payment to refund recovery when captured payment amount or currency mismatches quote", async () => {
    const actualCrypto = jest.requireActual("crypto");
    const rzpOrderId = "order_amt_mismatch";
    const rzpPaymentId = "pay_amt_mismatch";
    const boundOrderId = "ORD261205123912";
    const sig = actualCrypto
      .createHmac("sha256", "test_secret")
      .update(`${rzpOrderId}|${rzpPaymentId}`)
      .digest("hex");

    req.body = {
      razorpay_order_id: rzpOrderId,
      razorpay_payment_id: rzpPaymentId,
      razorpay_signature: sig,
      customerInfo: userId,
      orderType: "custom",
      orderId: boundOrderId,
      selectedVegetables: [{ vegetable: vegId, weight: "1kg", quantity: 1 }],
    };
    mockRazorpayOrdersFetch.mockResolvedValueOnce({
      id: rzpOrderId,
      receipt: boundOrderId,
      amount: 8000,
      currency: "INR",
      notes: { orderId: boundOrderId, walletCreditUsed: "0" },
    });
    mockRazorpayPaymentsFetch.mockResolvedValueOnce({
      id: rzpPaymentId,
      order_id: rzpOrderId,
      status: "captured",
      amount: 5000,
      currency: "INR",
    });
    mockRazorpayPaymentsRefund.mockResolvedValueOnce({ id: "rfnd_amt_1", status: "pending" });

    await verifyPayment(req, res, next);

    expect(mockOrderCreate).not.toHaveBeenCalled();
    expect(mockRazorpayPaymentsRefund).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 400,
        message: "Captured payment does not match the checkout quote",
      }),
    );
  });

  it("prevents a second concurrent request from claiming requested refund and checks Razorpay before retrying unknown claim", async () => {
    const actualCrypto = jest.requireActual("crypto");
    const rzpOrderId = "order_race";
    const rzpPaymentId = "pay_race";
    const boundOrderId = "ORD261205123913";
    const sig = actualCrypto
      .createHmac("sha256", "test_secret")
      .update(`${rzpOrderId}|${rzpPaymentId}`)
      .digest("hex");

    req.body = {
      razorpay_order_id: rzpOrderId,
      razorpay_payment_id: rzpPaymentId,
      razorpay_signature: sig,
      customerInfo: userId,
      orderType: "custom",
      orderId: boundOrderId,
      selectedVegetables: [{ vegetable: vegId, weight: "1kg", quantity: 1 }],
    };
    mockRazorpayOrdersFetch.mockResolvedValue({
      id: rzpOrderId,
      receipt: boundOrderId,
      amount: 8000,
      currency: "INR",
      notes: { orderId: boundOrderId, walletCreditUsed: "0" },
    });
    mockRazorpayPaymentsFetch.mockResolvedValue({
      id: rzpPaymentId,
      order_id: rzpOrderId,
      status: "captured",
      amount: 8000,
      currency: "INR",
    });

    // Simulate second verification hitting a reservation already claimed as "requested"
    const dupErr = Object.assign(new Error("E11000"), { code: 11000 });
    mockOrderCreate.mockRejectedValueOnce(new Error("DB write error"));
    mockReservationFindOneAndUpdate
      .mockResolvedValueOnce({ _id: boundOrderId, status: "consumed" })
      .mockRejectedValueOnce(dupErr);
    mockReservationFindById
      .mockReturnValueOnce({ lean: jest.fn().mockResolvedValue(null) })
      .mockReturnValueOnce({
        lean: jest.fn().mockResolvedValue({
          _id: boundOrderId,
          status: "needs_reconciliation",
          recoveryAction: "refund",
          refundStatus: "requested",
          refundId: null,
          refundClaimedAt: new Date(),
        }),
      });

    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      await verifyPayment(req, res, next);
    } finally {
      consoleErrorSpy.mockRestore();
    }

    expect(mockRazorpayPaymentsRefund).not.toHaveBeenCalled();

    // Now simulate retrying when refundStatus is "unknown" and Razorpay already accepted a refund
    jest.clearAllMocks();
    mockReservationFindById.mockReturnValueOnce({
      lean: jest.fn().mockResolvedValue({
        _id: boundOrderId,
        status: "needs_reconciliation",
        recoveryAction: "refund",
        refundStatus: "unknown",
        refundId: null,
        razorpayOrderId: rzpOrderId,
        razorpayPaymentId: rzpPaymentId,
      }),
    });
    mockRazorpayFetchMultipleRefund.mockResolvedValueOnce({
      items: [{ id: "rfnd_accepted", status: "processed", notes: { orderId: boundOrderId } }],
    });
    mockReservationFindOneAndUpdate.mockResolvedValueOnce({
      _id: boundOrderId,
      status: "refunded",
      refundStatus: "processed",
    });

    await verifyPayment(req, res, next);

    expect(mockRazorpayFetchMultipleRefund).toHaveBeenCalledWith(rzpPaymentId, { count: 100 });
    expect(mockRazorpayPaymentsRefund).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 400,
        message: "Payment was refunded; the order was not created",
      }),
    );
  });

  it("recovers reservation stuck at refundStatus requested without refundId on repeat verification instead of returning 202 indefinitely", async () => {
    const actualCrypto = jest.requireActual("crypto");
    const rzpOrderId = "order_stuck_req";
    const rzpPaymentId = "pay_stuck_req";
    const boundOrderId = "ORD261205123914";
    const sig = actualCrypto
      .createHmac("sha256", "test_secret")
      .update(`${rzpOrderId}|${rzpPaymentId}`)
      .digest("hex");

    req.body = {
      razorpay_order_id: rzpOrderId,
      razorpay_payment_id: rzpPaymentId,
      razorpay_signature: sig,
      customerInfo: userId,
      orderType: "custom",
      orderId: boundOrderId,
      selectedVegetables: [{ vegetable: vegId, weight: "1kg", quantity: 1 }],
    };

    mockReservationFindById.mockReturnValueOnce({
      lean: jest.fn().mockResolvedValue({
        _id: boundOrderId,
        status: "needs_reconciliation",
        recoveryAction: null, // e.g. stopped before Razorpay call or legacy record
        refundStatus: "requested",
        refundId: null,
        refundClaimedAt: null,
        razorpayOrderId: rzpOrderId,
        razorpayPaymentId: rzpPaymentId,
        failureReason: "Coupon usage limit reached",
      }),
    });
    mockRazorpayFetchMultipleRefund.mockResolvedValueOnce({ items: [] });
    mockReservationFindOneAndUpdate
      .mockResolvedValueOnce({
        _id: boundOrderId,
        status: "needs_reconciliation",
        refundStatus: "submitting",
      })
      .mockResolvedValueOnce({
        _id: boundOrderId,
        status: "refunded",
        refundStatus: "processed",
        refundId: "rfnd_recovered_1",
      });
    mockRazorpayPaymentsRefund.mockResolvedValueOnce({
      id: "rfnd_recovered_1",
      status: "processed",
    });

    await verifyPayment(req, res, next);

    expect(mockRazorpayFetchMultipleRefund).toHaveBeenCalledWith(rzpPaymentId, { count: 100 });
    expect(mockRazorpayPaymentsRefund).toHaveBeenCalledWith(rzpPaymentId, {
      notes: {
        orderId: boundOrderId,
        razorpayOrderId: rzpOrderId,
        reason: "Coupon usage limit reached",
      },
    });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 400,
        message: "Payment was refunded; the order was not created",
      }),
    );
    expect(typeof reconcilePendingPaymentRefunds).toBe("function");
  });

  it("fulfills late verified payments both before TTL deletion (expired expiresAt) and after TTL deletion (missing row)", async () => {
    const actualCrypto = jest.requireActual("crypto");
    for (const scenario of ["expired_not_deleted", "ttl_deleted"]) {
      jest.clearAllMocks();
      sessions.length = 0;

      const rzpOrderId = `order_late_${scenario}`;
      const rzpPaymentId = `pay_late_${scenario}`;
      const boundOrderId = scenario === "expired_not_deleted" ? "ORD261205123915" : "ORD261205123916";
      const sig = actualCrypto
        .createHmac("sha256", "test_secret")
        .update(`${rzpOrderId}|${rzpPaymentId}`)
        .digest("hex");

      req.body = {
        razorpay_order_id: rzpOrderId,
        razorpay_payment_id: rzpPaymentId,
        razorpay_signature: sig,
        customerInfo: userId,
        orderType: "custom",
        orderId: boundOrderId,
        selectedVegetables: [{ vegetable: vegId, weight: "1kg", quantity: 1 }],
      };
      mockRazorpayOrdersFetch.mockResolvedValueOnce({
        id: rzpOrderId,
        receipt: boundOrderId,
        amount: 8000,
        currency: "INR",
        notes: { orderId: boundOrderId, walletCreditUsed: "0" },
      });
      mockRazorpayPaymentsFetch.mockResolvedValueOnce({
        id: rzpPaymentId,
        order_id: rzpOrderId,
        status: "captured",
        amount: 8000,
        currency: "INR",
      });

      if (scenario === "expired_not_deleted") {
        const pastDate = new Date(Date.now() - 48 * 60 * 60 * 1000);
        mockReservationFindById.mockReturnValueOnce({
          lean: jest.fn().mockResolvedValue({
            _id: boundOrderId,
            status: "reserved",
            expiresAt: pastDate,
          }),
        });
        mockReservationFindOneAndUpdate.mockResolvedValueOnce({
          _id: boundOrderId,
          status: "consumed",
          expiresAt: null,
        });
      } else {
        mockReservationFindById
          .mockReturnValueOnce({ lean: jest.fn().mockResolvedValue(null) })
          .mockReturnValueOnce({ session: jest.fn().mockResolvedValue(null) });
        mockReservationFindOneAndUpdate.mockResolvedValueOnce(null);
      }

      const createdDoc = { _id: `ord_${scenario}`, orderId: boundOrderId };
      mockOrderCreate.mockImplementationOnce(async ([doc]) => [{ ...createdDoc, orderId: doc.orderId }]);
      mockOrderFindById.mockImplementation(() => makePopulateChain(createdDoc));

      await verifyPayment(req, res, next);

      expect(sessions[0].commitTransaction).toHaveBeenCalledTimes(1);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ statusCode: 200, message: "Payment verified" }),
      );
    }
  });

  it("rejects mismatched existing order and keeps late refund.created from overwriting failed status or clearing refundError", async () => {
    const actualCrypto = jest.requireActual("crypto");
    const rzpOrderId = "order_existing_mismatch";
    const rzpPaymentId = "pay_existing_mismatch";
    const sig = actualCrypto
      .createHmac("sha256", "test_secret")
      .update(`${rzpOrderId}|${rzpPaymentId}`)
      .digest("hex");

    req.body = {
      razorpay_order_id: rzpOrderId,
      razorpay_payment_id: rzpPaymentId,
      razorpay_signature: sig,
      customerInfo: userId,
      orderType: "custom",
      orderId: "ORD261205123917",
      selectedVegetables: [{ vegetable: vegId, weight: "1kg", quantity: 1 }],
    };
    mockOrderExists.mockResolvedValueOnce({ _id: "ord_other" }).mockResolvedValueOnce(null);
    mockOrderFindOne.mockReturnValueOnce({
      lean: jest.fn().mockResolvedValue({
        _id: "ord_other",
        orderId: "ORD261205000001",
        razorpayOrderId: "order_other_rzp",
      }),
    });

    await verifyPayment(req, res, next);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 409,
        message: "Payment is already bound to another order",
      }),
    );

    // Webhook: invalid signature rejected before any DB lookup/update
    jest.clearAllMocks();
    process.env.RAZORPAY_WEBHOOK_SECRET = "webhook_test_secret";
    const pendingCreatedEvent = {
      event: "refund.created",
      payload: {
        refund: {
          entity: {
            id: "rfnd_late_pending",
            payment_id: "pay_late_pending",
            status: "pending",
          },
        },
      },
    };
    req.body = pendingCreatedEvent;
    req.rawBody = Buffer.from(JSON.stringify(pendingCreatedEvent));
    req.get = jest.fn().mockReturnValue("deadbeef".repeat(8) + "zz");
    await handleRazorpayWebhook(req, res, next);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockReservationFindOne).not.toHaveBeenCalled();
    expect(mockReservationFindOneAndUpdate).not.toHaveBeenCalled();

    // Webhook: valid late pending refund.created uses $nin: ["failed", "processed"]
    jest.clearAllMocks();
    mockReservationFindOne.mockReturnValueOnce({
      lean: jest.fn().mockResolvedValue({
        _id: "ORD261205123918",
        status: "needs_reconciliation",
        refundStatus: "failed",
        refundError: "Bank rejected refund",
      }),
    });
    req.get = jest.fn().mockReturnValue(
      actualCrypto
        .createHmac("sha256", "webhook_test_secret")
        .update(req.rawBody)
        .digest("hex"),
    );
    await handleRazorpayWebhook(req, res, next);
    expect(mockReservationFindOneAndUpdate).toHaveBeenCalledWith(
      {
        _id: "ORD261205123918",
        status: { $ne: "consumed" },
        refundStatus: { $nin: ["failed", "processed"] },
      },
      expect.anything(),
      { returnDocument: "after" },
    );
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("preserves pending verification details on 502 and completes verification when replayed after gateway recovery", async () => {
    const actualCrypto = jest.requireActual("crypto");
    const rzpOrderId = "order_502_replay";
    const rzpPaymentId = "pay_502_replay";
    const boundOrderId = "ORD261205123919";
    const sig = actualCrypto
      .createHmac("sha256", "test_secret")
      .update(`${rzpOrderId}|${rzpPaymentId}`)
      .digest("hex");

    const preservedState = {
      _id: boundOrderId,
      status: "reserved",
      expiresAt: new Date(Date.now() + 86400000),
    };

    req.body = {
      razorpay_order_id: rzpOrderId,
      razorpay_payment_id: rzpPaymentId,
      razorpay_signature: sig,
      customerInfo: userId,
      orderType: "custom",
      orderId: boundOrderId,
      selectedVegetables: [{ vegetable: vegId, weight: "1kg", quantity: 1 }],
    };

    // 1. Gateway fetch fails -> 502, payment details preserved without consuming reservation
    mockReservationFindById.mockReturnValueOnce({
      lean: jest.fn().mockResolvedValue({ ...preservedState }),
    });
    mockRazorpayOrdersFetch.mockRejectedValueOnce(new Error("Gateway timeout"));
    mockReservationFindOneAndUpdate.mockImplementationOnce(async (_filter, update) => {
      Object.assign(preservedState, update.$set);
      return preservedState;
    });

    const consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      await verifyPayment(req, res, next);
    } finally {
      consoleErrorSpy.mockRestore();
    }

    expect(res.status).toHaveBeenCalledWith(502);
    expect(preservedState).toMatchObject({
      status: "reserved",
      razorpayOrderId: rzpOrderId,
      razorpayPaymentId: rzpPaymentId,
      recoveryAction: "verify_payment",
      expiresAt: null,
    });
    expect(mockOrderCreate).not.toHaveBeenCalled();

    // 2. Client replays same signed payload after gateway recovers -> order succeeds
    jest.clearAllMocks();
    sessions.length = 0;
    mockReservationFindById.mockReturnValueOnce({
      lean: jest.fn().mockResolvedValue({ ...preservedState }),
    });
    mockRazorpayOrdersFetch.mockResolvedValueOnce({
      id: rzpOrderId,
      receipt: boundOrderId,
      amount: 8000,
      currency: "INR",
      notes: { orderId: boundOrderId, walletCreditUsed: "0" },
    });
    mockRazorpayPaymentsFetch.mockResolvedValueOnce({
      id: rzpPaymentId,
      order_id: rzpOrderId,
      status: "captured",
      amount: 8000,
      currency: "INR",
    });
    mockReservationFindOneAndUpdate.mockResolvedValueOnce({
      ...preservedState,
      status: "consumed",
    });
    const createdDoc = { _id: "ord_replay_ok", orderId: boundOrderId };
    mockOrderCreate.mockImplementationOnce(async ([doc]) => [{ ...createdDoc, orderId: doc.orderId }]);
    mockOrderFindById.mockImplementation(() => makePopulateChain(createdDoc));

    await verifyPayment(req, res, next);

    expect(sessions[0].commitTransaction).toHaveBeenCalledTimes(1);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 200, message: "Payment verified" }),
    );
  });

  it("routes payment to refund recovery when recalculated order total mismatches checkout quote", async () => {
    const actualCrypto = jest.requireActual("crypto");
    const rzpOrderId = "order_quote_drift";
    const rzpPaymentId = "pay_quote_drift";
    const boundOrderId = "ORD261205123920";
    const sig = actualCrypto
      .createHmac("sha256", "test_secret")
      .update(`${rzpOrderId}|${rzpPaymentId}`)
      .digest("hex");

    req.body = {
      razorpay_order_id: rzpOrderId,
      razorpay_payment_id: rzpPaymentId,
      razorpay_signature: sig,
      customerInfo: userId,
      orderType: "custom",
      orderId: boundOrderId,
      selectedVegetables: [{ vegetable: vegId, weight: "1kg", quantity: 1 }],
    };
    mockRazorpayOrdersFetch.mockResolvedValueOnce({
      id: rzpOrderId,
      receipt: boundOrderId,
      amount: 5000, // quote was 50, now Tomato price (50) + delivery (30) = 80 (8000 paise)
      currency: "INR",
      notes: { orderId: boundOrderId, walletCreditUsed: "0" },
    });
    mockRazorpayPaymentsFetch.mockResolvedValueOnce({
      id: rzpPaymentId,
      order_id: rzpOrderId,
      status: "captured",
      amount: 5000,
      currency: "INR",
    });
    mockRazorpayPaymentsRefund.mockResolvedValueOnce({ id: "rfnd_quote_drift", status: "processed" });

    await verifyPayment(req, res, next);

    expect(mockOrderCreate).not.toHaveBeenCalled();
    expect(mockRazorpayPaymentsRefund).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 400,
        message: "Order total no longer matches the checkout quote",
      }),
    );
  });

  it("reconcilePendingPaymentRefunds resolves or submits stuck requested refunds without double-refunding committed orders", async () => {
    mockReservationFind.mockReturnValueOnce({
      limit: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue([
          {
            _id: "ORD261205123921",
            status: "needs_reconciliation",
            refundStatus: "requested",
            refundId: null,
            razorpayOrderId: "order_batch_1",
            razorpayPaymentId: "pay_batch_1",
            failureReason: "Item removed",
          },
          {
            _id: "ORD261205123922",
            status: "needs_reconciliation",
            refundStatus: "requested",
            refundId: null,
            razorpayOrderId: "order_batch_2",
            razorpayPaymentId: "pay_batch_2",
            failureReason: "Transient error",
          },
        ]),
      }),
    });

    mockOrderFindOne
      .mockReturnValueOnce({ lean: jest.fn().mockResolvedValue(null) })
      .mockReturnValueOnce({
        lean: jest.fn().mockResolvedValue({ _id: "ord_already_committed" }),
      });

    mockRazorpayFetchMultipleRefund.mockResolvedValueOnce({ items: [] });
    mockReservationFindOneAndUpdate
      .mockResolvedValueOnce({
        _id: "ORD261205123921",
        status: "needs_reconciliation",
        refundStatus: "submitting",
      })
      .mockResolvedValueOnce({
        _id: "ORD261205123921",
        status: "refunded",
        refundStatus: "processed",
      });
    mockRazorpayPaymentsRefund.mockResolvedValueOnce({
      id: "rfnd_batch_1",
      status: "processed",
    });

    const results = await reconcilePendingPaymentRefunds({ limit: 10 });

    expect(mockRazorpayPaymentsRefund).toHaveBeenCalledTimes(1);
    expect(mockRazorpayPaymentsRefund).toHaveBeenCalledWith("pay_batch_1", {
      notes: {
        orderId: "ORD261205123921",
        razorpayOrderId: "order_batch_1",
        reason: "Item removed",
      },
    });
    expect(results).toEqual([
      {
        orderId: "ORD261205123921",
        paymentAlreadyResolved: true,
        refundProcessed: true,
        reconciliationRequired: false,
      },
    ]);
  });
});
