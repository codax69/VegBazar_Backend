import mongoose from "mongoose";
import Coupon from "../src/Model/coupon.model.js";

describe("coupon.model - schema contract for limits and usedBy", () => {
  it("rejects zero for usageLimit and perUserLimit so only null, omitted, or >= 1 are valid", () => {
    const coupon = new Coupon({
      code: "ZERO10",
      discountType: "fixed",
      discountValue: 10,
      usageLimit: 0,
      perUserLimit: 0,
    });

    const validationError = coupon.validateSync();
    expect(validationError?.errors?.usageLimit?.message).toBe(
      "Usage limit must be at least 1",
    );
    expect(validationError?.errors?.perUserLimit?.message).toBe(
      "Per user limit must be at least 1",
    );
  });

  it("casts hex string entries in usedBy to ObjectId", () => {
    const hexId = "64b000000000000000000020";
    const coupon = new Coupon({
      code: "OBJID10",
      discountType: "fixed",
      discountValue: 10,
      perUserLimit: 1,
      usedBy: [hexId],
    });

    expect(coupon.validateSync()).toBeUndefined();
    expect(coupon.usedBy[0]).toBeInstanceOf(mongoose.Types.ObjectId);
    expect(coupon.usedBy[0].toString()).toBe(hexId);
  });
});
