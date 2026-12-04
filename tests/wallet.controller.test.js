import { jest } from "@jest/globals";

const mockFindOneAndUpdate = jest.fn();
const mockFindByUserId = jest.fn();
const mockGetCurrentBalance = jest.fn();

jest.unstable_mockModule("../src/Model/wallet.model.js", () => ({
  default: {
    findOneAndUpdate: mockFindOneAndUpdate,
    findByUserId: mockFindByUserId,
  },
}));

jest.unstable_mockModule("../src/Model/walletTransaction.model.js", () => ({
  default: {
    getCurrentBalance: mockGetCurrentBalance,
  },
}));

const { getWallet } = await import("../src/controller/wallet.controller.js");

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
      { new: true, upsert: true, setDefaultsOnInsert: true },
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
