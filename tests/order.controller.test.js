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

const mockOrderCreate = jest.fn();
const mockOrderExists = jest.fn();
const mockOrderCountDocuments = jest.fn();
const mockOrderFindById = jest.fn();

const mockUserExists = jest.fn();
const mockUserFindByIdAndUpdate = jest.fn();

const mockVegFind = jest.fn();
const mockVegFindOneAndUpdate = jest.fn();

const mockWalletFindByUserId = jest.fn();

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
    findOne: jest.fn(),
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
  default: { find: jest.fn() },
}));

jest.unstable_mockModule("../src/Model/address.model.js", () => ({
  default: {},
}));

jest.unstable_mockModule("../src/Model/wallet.model.js", () => ({
  default: {
    findByUserId: mockWalletFindByUserId,
  },
}));

jest.unstable_mockModule("../src/Model/walletTransaction.model.js", () => ({
  default: {
    getCurrentBalance: jest.fn(),
    createDebitTransaction: jest.fn(),
  },
}));

jest.unstable_mockModule("../src/controller/coupon.controller.js", () => ({
  incrementCouponUsage: jest.fn(),
}));

jest.unstable_mockModule("../src/controller/invoice.controller.js", () => ({
  processOrderInvoice: jest.fn().mockResolvedValue(undefined),
  sendInvoiceEmail: jest.fn().mockResolvedValue(undefined),
}));

const { addOrder } = await import("../src/controller/order.controller.js");

const makePopulateChain = (doc) => ({
  populate: jest.fn().mockReturnThis(),
  lean: jest.fn().mockResolvedValue(doc),
});

describe("order.controller - transaction retry on aborted/duplicate order", () => {
  const userId = "64b000000000000000000001";
  const vegId = "64b000000000000000000002";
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
    mockUserFindByIdAndUpdate.mockResolvedValue({});
  });

  it("aborts failed session and retries in a new session with new orderId on TransientTransactionError (code 251)", async () => {
    const transientErr = Object.assign(
      new Error("Transaction with { txnNumber: 1 } has been aborted."),
      { code: 251, errorLabels: ["TransientTransactionError"] },
    );
    const createdDoc = { _id: "ord_mongo_1", orderId: "ORD261205123456" };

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
    expect(mockOrderCreate.mock.calls[0][1].session).toBe(sessions[0]);
    expect(mockOrderCreate.mock.calls[1][1].session).toBe(sessions[1]);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 201, message: "Order placed with COD" }),
    );
    expect(next).not.toHaveBeenCalled();
  });

  it("aborts session and retries in a new session with fresh orderId on duplicate orderId (code 11000) without retrying inside the aborted session", async () => {
    const dupErr = Object.assign(new Error("E11000 duplicate key error"), {
      code: 11000,
      keyPattern: { orderId: 1 },
    });
    const createdDoc = { _id: "ord_mongo_2", orderId: "ORD261205999999" };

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
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 201, message: "Order placed with COD" }),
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
});
