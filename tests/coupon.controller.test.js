import { jest } from "@jest/globals";
import mongoose from "mongoose";

const mockFindOneAndUpdate = jest.fn();
const mockFindOne = jest.fn();
const mockCreate = jest.fn();

jest.unstable_mockModule("../src/Model/coupon.model.js", () => ({
  default: {
    findOneAndUpdate: mockFindOneAndUpdate,
    findOne: mockFindOne,
    create: mockCreate,
  },
}));

const { incrementCouponUsage, createCoupon } = await import("../src/controller/coupon.controller.js");

describe("coupon.controller - incrementCouponUsage", () => {
  const couponId = "64b000000000000000000010";
  const customerId = "64b000000000000000000020";

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("includes perUserLimit condition in atomic findOneAndUpdate filter and preserves usedCount/usedBy updates", async () => {
    const updatedCoupon = {
      _id: couponId,
      usedCount: 2,
      perUserLimit: 2,
      usedBy: [new mongoose.Types.ObjectId(customerId), new mongoose.Types.ObjectId(customerId)],
    };
    mockFindOneAndUpdate.mockResolvedValueOnce(updatedCoupon);

    const session = { id: "sess1" };
    const res = await incrementCouponUsage(couponId, customerId, session);

    expect(res).toBe(updatedCoupon);
    expect(mockFindOneAndUpdate).toHaveBeenCalledTimes(1);

    const [filter, updateData, options] = mockFindOneAndUpdate.mock.calls[0];
    expect(filter._id).toBe(couponId);
    expect(filter.isActive).toBe(true);
    expect(filter.$and).toHaveLength(3);
    const usageLimitClause = filter.$and[1];
    expect(usageLimitClause.$or).not.toEqual(
      expect.arrayContaining([{ usageLimit: 0 }]),
    );
    // 3rd $and clause enforces perUserLimit before writing
    const perUserClause = filter.$and[2];
    expect(perUserClause.$or).not.toEqual(
      expect.arrayContaining([{ perUserLimit: 0 }]),
    );
    expect(perUserClause.$or).toEqual(
      expect.arrayContaining([
        { perUserLimit: null },
        { perUserLimit: { $exists: false } },
        expect.objectContaining({
          $expr: {
            $lt: [
              expect.objectContaining({
                $size: expect.objectContaining({
                  $filter: expect.objectContaining({
                    cond: { $eq: ["$$uid", new mongoose.Types.ObjectId(customerId)] },
                  }),
                }),
              }),
              "$perUserLimit",
            ],
          },
        }),
      ]),
    );

    expect(updateData).toEqual({
      $inc: { usedCount: 1 },
      $push: { usedBy: new mongoose.Types.ObjectId(customerId) },
    });
    expect(options).toEqual({ returnDocument: "after", session });
  });

  it("rejects without modifying when atomic filter returns null (usageLimit or perUserLimit exhausted)", async () => {
    mockFindOneAndUpdate.mockResolvedValueOnce(null);

    await expect(incrementCouponUsage(couponId, customerId)).rejects.toMatchObject({
      message: "Coupon usage limit reached",
      statusCode: 400,
      code: "COUPON_LIMIT_EXCEEDED",
    });
  });

  it("coerces zero usageLimit and perUserLimit to null in createCoupon", async () => {
    mockFindOne.mockResolvedValueOnce(null);
    mockCreate.mockResolvedValueOnce({ code: "ZERO0", usageLimit: null, perUserLimit: null });

    const req = {
      body: {
        code: "zero0",
        discountType: "fixed",
        discountValue: 10,
        usageLimit: 0,
        perUserLimit: 0,
      },
    };
    const res = { json: jest.fn() };
    const next = jest.fn();

    await createCoupon(req, res, next);

    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        code: "ZERO0",
        usageLimit: null,
        perUserLimit: null,
      }),
    );
    expect(next).not.toHaveBeenCalled();
  });
});
