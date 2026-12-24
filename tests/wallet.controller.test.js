import { jest } from "@jest/globals";
import mongoose from "mongoose";

const mockFindOneAndUpdate = jest.fn();
const mockFindByUserId = jest.fn();
const mockGetCurrentBalance = jest.fn();
const mockCreateDebitTransaction = jest.fn();

jest.unstable_mockModule("../src/Model/wallet.model.js", () => ({
  default: {
    findOneAndUpdate: mockFindOneAndUpdate,
    findByUserId: mockFindByUserId,
  },
}));

jest.unstable_mockModule("../src/Model/walletTransaction.model.js", () => ({
  default: {
    getCurrentBalance: mockGetCurrentBalance,
    createDebitTransaction: mockCreateDebitTransaction,
  },
}));

const { getWallet, debitWallet } = await import("../src/controller/wallet.controller.js");

describe("wallet.controller - getWallet", () => {
  let req, res, next;

  beforeEach(() => {
    jest.clearAllMocks();
    req = { user: { id: "user123" } };
    res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
    next = jest.fn();
  });

  it("preserves the direct debit endpoint's 400 response for an insufficient balance", async () => {
    const session = {
      startTransaction: jest.fn(),
      commitTransaction: jest.fn(),
      abortTransaction: jest.fn(),
      endSession: jest.fn(),
      inTransaction: jest.fn(() => true),
    };
    jest.spyOn(mongoose, "startSession").mockResolvedValueOnce(session);
    mockFindByUserId.mockResolvedValueOnce({
      _id: "wallet123",
      isActive: () => true,
    });
    mockFindOneAndUpdate.mockResolvedValueOnce({
      _id: "wallet123",
      status: "active",
    });
    mockGetCurrentBalance.mockResolvedValueOnce(500);
    req.body = {
      userId: "user123",
      source: "order_payment",
      referenceId: "ORDER_1",
      amount: 10,
    };

    await debitWallet(req, res, next);

    expect(session.abortTransaction).toHaveBeenCalledTimes(1);
    expect(mockCreateDebitTransaction).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 400, message: "Insufficient wallet balance" }),
    );
    jest.restoreAllMocks();
  });

  it("retries direct debit on TransientTransactionError in a fresh session and re-reads balance", async () => {
    const makeTxSession = () => {
      let active = false;
      return {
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
    };
    const firstSession = makeTxSession();
    const secondSession = makeTxSession();
    jest
      .spyOn(mongoose, "startSession")
      .mockResolvedValueOnce(firstSession)
      .mockResolvedValueOnce(secondSession);

    const writeConflict = Object.assign(new Error("WriteConflict"), {
      code: 112,
      errorLabels: ["TransientTransactionError"],
    });
    mockFindByUserId.mockResolvedValueOnce({
      _id: "wallet123",
      isActive: () => true,
    });
    mockFindOneAndUpdate
      .mockRejectedValueOnce(writeConflict)
      .mockResolvedValueOnce({ _id: "wallet123", status: "active" });
    mockGetCurrentBalance.mockResolvedValueOnce(5000);
    mockCreateDebitTransaction.mockResolvedValueOnce([
      {
        _id: "txn_retry_1",
        type: "debit",
        source: "order_payment",
        referenceId: "ORDER_RETRY",
        amount: 1000,
        openingBalance: 5000,
        closingBalance: 4000,
        status: "success",
      },
    ]);

    req.body = {
      userId: "user123",
      source: "order_payment",
      referenceId: "ORDER_RETRY",
      amount: 10,
      description: "Retry debit",
    };

    await debitWallet(req, res, next);

    expect(firstSession.abortTransaction).toHaveBeenCalledTimes(1);
    expect(firstSession.endSession).toHaveBeenCalledTimes(1);
    expect(secondSession.startTransaction).toHaveBeenCalledTimes(1);
    expect(secondSession.commitTransaction).toHaveBeenCalledTimes(1);
    expect(secondSession.endSession).toHaveBeenCalledTimes(1);
    expect(mockGetCurrentBalance).toHaveBeenCalledTimes(1);
    expect(mockGetCurrentBalance).toHaveBeenCalledWith("wallet123", secondSession);
    expect(mockCreateDebitTransaction).toHaveBeenCalledWith(
      "wallet123",
      "order_payment",
      "ORDER_RETRY",
      1000,
      "Retry debit",
      secondSession,
    );
    expect(res.status).toHaveBeenCalledWith(201);
    expect(next).not.toHaveBeenCalled();
    jest.restoreAllMocks();
  });

  it("does not replay direct debit when commit throws UnknownTransactionCommitResult", async () => {
    const unknownCommitErr = Object.assign(new Error("Commit outcome unknown"), {
      errorLabels: ["UnknownTransactionCommitResult"],
    });
    const session = {
      startTransaction: jest.fn(),
      commitTransaction: jest.fn().mockRejectedValueOnce(unknownCommitErr),
      abortTransaction: jest.fn().mockRejectedValueOnce(new Error("Cannot abort after commit")),
      endSession: jest.fn(),
      inTransaction: jest.fn(() => false),
    };
    const startSessionSpy = jest
      .spyOn(mongoose, "startSession")
      .mockResolvedValueOnce(session);

    mockFindByUserId.mockResolvedValueOnce({
      _id: "wallet123",
      isActive: () => true,
    });
    mockFindOneAndUpdate.mockResolvedValueOnce({ _id: "wallet123", status: "active" });
    mockGetCurrentBalance.mockResolvedValueOnce(5000);
    mockCreateDebitTransaction.mockResolvedValueOnce([
      {
        _id: "txn_unknown",
        type: "debit",
        source: "order_payment",
        referenceId: "ORDER_UNKNOWN",
        amount: 1000,
        openingBalance: 5000,
        closingBalance: 4000,
        status: "success",
      },
    ]);

    req.body = {
      userId: "user123",
      source: "order_payment",
      referenceId: "ORDER_UNKNOWN",
      amount: 10,
    };

    await debitWallet(req, res, next);

    expect(startSessionSpy).toHaveBeenCalledTimes(1);
    expect(mockCreateDebitTransaction).toHaveBeenCalledTimes(1);
    expect(session.endSession).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledWith(unknownCommitErr);
    jest.restoreAllMocks();
  });

  it("upserts wallet and returns zero balance when user has no transactions", async () => {
    const walletDoc = {
      _id: "wallet123",
      userId: "user123",
      status: "active",
      createdAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
    };
    mockFindOneAndUpdate.mockResolvedValueOnce(walletDoc);
    mockGetCurrentBalance.mockResolvedValueOnce(0);

    await getWallet(req, res, next);

    expect(mockFindOneAndUpdate).toHaveBeenCalledWith(
      { userId: "user123" },
      { $setOnInsert: { userId: "user123" } },
      { returnDocument: "after", upsert: true, setDefaultsOnInsert: true },
    );
    expect(mockGetCurrentBalance).toHaveBeenCalledWith("wallet123");
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 200,
        data: {
          wallet: {
            id: "wallet123",
            userId: "user123",
            balance: 0,
            status: "active",
            createdAt: walletDoc.createdAt,
            updatedAt: walletDoc.updatedAt,
          },
        },
      }),
    );
    expect(next).not.toHaveBeenCalled();
  });

  it("recovers from duplicate-key error (11000) during concurrent first-time requests", async () => {
    const winningWallet = {
      _id: "wallet_winner",
      userId: "user123",
      status: "active",
      createdAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
    };
    const dupErr = Object.assign(new Error("E11000 duplicate key error"), { code: 11000 });
    mockFindOneAndUpdate.mockRejectedValueOnce(dupErr);
    mockFindByUserId.mockResolvedValueOnce(winningWallet);
    mockGetCurrentBalance.mockResolvedValueOnce(0);

    await getWallet(req, res, next);

    expect(mockFindByUserId).toHaveBeenCalledWith("user123");
    expect(mockGetCurrentBalance).toHaveBeenCalledWith("wallet_winner");
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          wallet: expect.objectContaining({
            id: "wallet_winner",
            userId: "user123",
            balance: 0,
            status: "active",
          }),
        },
      }),
    );
    expect(next).not.toHaveBeenCalled();
  });

  it("forwards non-11000 errors to error middleware", async () => {
    const dbErr = new Error("Connection lost");
    mockFindOneAndUpdate.mockRejectedValueOnce(dbErr);

    await getWallet(req, res, next);

    expect(mockFindByUserId).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(dbErr);
  });
});
