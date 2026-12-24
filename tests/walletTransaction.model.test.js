import { jest } from "@jest/globals";
import mongoose from "mongoose";
import WalletTransaction from "../src/Model/walletTransaction.model.js";

describe("walletTransaction.model - wallet serialization with and without session", () => {
  const walletId = new mongoose.Types.ObjectId();

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("serializes createCreditTransaction without a session via owned transaction and wallet lock", async () => {
    const ownedSession = {
      withTransaction: jest.fn(async (cb) => cb()),
      endSession: jest.fn().mockResolvedValue(undefined),
    };
    jest.spyOn(mongoose, "startSession").mockResolvedValueOnce(ownedSession);

    const mockWalletFindOneAndUpdate = jest
      .fn()
      .mockResolvedValueOnce({ _id: walletId, status: "active", balanceVersion: 1 });
    jest.spyOn(mongoose, "model").mockReturnValueOnce({
      findOneAndUpdate: mockWalletFindOneAndUpdate,
    });

    const getBalanceSpy = jest
      .spyOn(WalletTransaction, "getCurrentBalance")
      .mockResolvedValueOnce(5000);
    const createSpy = jest
      .spyOn(WalletTransaction, "create")
      .mockResolvedValueOnce([
        {
          _id: new mongoose.Types.ObjectId(),
          walletId,
          type: "credit",
          source: "cashback",
          referenceId: "CASH_ORD1",
          amount: 1000,
          openingBalance: 5000,
          closingBalance: 6000,
          status: "success",
        },
      ]);

    const res = await WalletTransaction.createCreditTransaction(
      walletId,
      "cashback",
      "CASH_ORD1",
      1000,
      "Cashback credit",
    );

    expect(ownedSession.withTransaction).toHaveBeenCalledTimes(1);
    expect(ownedSession.endSession).toHaveBeenCalledTimes(1);
    expect(mockWalletFindOneAndUpdate).toHaveBeenCalledWith(
      { _id: walletId },
      { $inc: { balanceVersion: 1 } },
      { returnDocument: "after", session: ownedSession },
    );
    expect(getBalanceSpy).toHaveBeenCalledWith(walletId, ownedSession);
    expect(createSpy).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          walletId,
          type: "credit",
          openingBalance: 5000,
          closingBalance: 6000,
        }),
      ],
      { session: ownedSession },
    );
    expect(res).toHaveLength(1);
  });

  it("serializes createDebitTransaction without a session and enforces active wallet lock", async () => {
    const ownedSession = {
      withTransaction: jest.fn(async (cb) => cb()),
      endSession: jest.fn().mockResolvedValue(undefined),
    };
    jest.spyOn(mongoose, "startSession").mockResolvedValueOnce(ownedSession);

    const mockWalletFindOneAndUpdate = jest.fn().mockResolvedValueOnce(null);
    jest.spyOn(mongoose, "model").mockReturnValueOnce({
      findOneAndUpdate: mockWalletFindOneAndUpdate,
    });

    await expect(
      WalletTransaction.createDebitTransaction(
        walletId,
        "order_payment",
        "ORD_1",
        500,
        "Debit without session",
      ),
    ).rejects.toThrow("Wallet is not active or not found");

    expect(mockWalletFindOneAndUpdate).toHaveBeenCalledWith(
      { _id: walletId, status: "active" },
      { $inc: { balanceVersion: 1 } },
      { returnDocument: "after", session: ownedSession },
    );
    expect(ownedSession.endSession).toHaveBeenCalledTimes(1);
  });

  it("serializes reverse() using the wallet lock and updates instance status after commit", async () => {
    const ownedSession = {
      withTransaction: jest.fn(async (cb) => cb()),
      endSession: jest.fn().mockResolvedValue(undefined),
    };
    jest.spyOn(mongoose, "startSession").mockResolvedValueOnce(ownedSession);

    const mockWalletFindOneAndUpdate = jest
      .fn()
      .mockResolvedValueOnce({ _id: walletId, balanceVersion: 2 });
    jest.spyOn(mongoose, "model").mockReturnValueOnce({
      findOneAndUpdate: mockWalletFindOneAndUpdate,
    });

    const txn = new WalletTransaction({
      walletId,
      type: "debit",
      source: "order_payment",
      referenceId: "ORD_REV_1",
      amount: 1500,
      openingBalance: 3000,
      closingBalance: 1500,
      status: "success",
    });

    const findUpdateSpy = jest
      .spyOn(WalletTransaction, "findOneAndUpdate")
      .mockResolvedValueOnce({ _id: txn._id, status: "reversed" });
    jest.spyOn(WalletTransaction, "getCurrentBalance").mockResolvedValueOnce(1500);
    const reversalDoc = {
      _id: new mongoose.Types.ObjectId(),
      type: "credit",
      source: "reversal",
      referenceId: "REV_ORD_REV_1",
      amount: 1500,
      openingBalance: 1500,
      closingBalance: 3000,
    };
    jest.spyOn(WalletTransaction, "create").mockResolvedValueOnce([reversalDoc]);

    const res = await txn.reverse();

    expect(mockWalletFindOneAndUpdate).toHaveBeenCalledWith(
      { _id: walletId },
      { $inc: { balanceVersion: 1 } },
      { returnDocument: "after", session: ownedSession },
    );
    expect(findUpdateSpy).toHaveBeenCalledWith(
      { _id: txn._id, type: "debit", status: { $ne: "reversed" } },
      { $set: { status: "reversed" } },
      { returnDocument: "after", session: ownedSession },
    );
    expect(txn.status).toBe("reversed");
    expect(res).toBe(reversalDoc);
  });
});
