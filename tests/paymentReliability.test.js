import crypto from "crypto";
import { jest } from "@jest/globals";

const {
  canTransition,
  assertTransition,
  computeDeliverySchedule,
  toIstDateString,
  isSlotStillAchievable,
} = await import("../src/utility/paymentStateMachine.utility.js");

const { verifyRazorpayWebhookSignature } = await import("../src/services/webhookInbox.service.js");
const { planRefundSplit, createIdempotentRazorpayClient } = await import("../src/services/refund.service.js");
const { verifySettlementMath } = await import("../src/services/reconciliation.service.js");
const { toBaseUnitItem } = await import("../src/services/inventoryReservation.service.js");

describe("Payment reliability v2 core invariants", () => {
  describe("State machine transitions", () => {
    it("allows valid order, payment, refund, reservation, and dispute transitions", () => {
      expect(canTransition("order", "pending_payment", "confirmed")).toBe(true);
      expect(canTransition("order", "pending_payment", "expired")).toBe(true);
      expect(canTransition("order", "expired", "confirmed")).toBe(true); // late capture re-reserve
      expect(canTransition("payment", "failed", "captured")).toBe(true); // failure then success
      expect(canTransition("refund", "unknown", "processed")).toBe(true);
      expect(canTransition("reservation", "held", "consumed")).toBe(true);
      expect(canTransition("dispute", "created", "action_required")).toBe(true);
    });

    it("blocks illegal transitions (terminal captured, cancelled revive, delivered rewind)", () => {
      expect(canTransition("payment", "captured", "failed")).toBe(false);
      expect(canTransition("payment", "captured", "created")).toBe(false);
      expect(canTransition("order", "cancelled", "confirmed")).toBe(false);
      expect(canTransition("order", "delivered", "packing")).toBe(false);
      expect(canTransition("refund", "processed", "failed")).toBe(false);
      expect(() => assertTransition("payment", "captured", "failed")).toThrow(/Invalid payment transition/);
    });
  });

  describe("IST delivery date & cutoff rules (D13)", () => {
    it("formats UTC timestamps accurately into IST calendar date across midnight boundary", () => {
      // 2026-12-24 18:29 UTC = 2026-12-24 23:59 IST
      expect(toIstDateString(new Date("2026-12-24T18:29:00Z"))).toBe("2026-12-24");
      // 2026-12-24 18:31 UTC = 2026-12-25 00:01 IST
      expect(toIstDateString(new Date("2026-12-24T18:31:00Z"))).toBe("2026-12-25");
    });

    it("assigns same-day delivery before cutoff and next-day after cutoff in IST", () => {
      const beforeMorning = computeDeliverySchedule({
        placementTime: new Date("2026-12-25T06:59:00+05:30"),
        deliverySlot: "8AM-10AM",
      });
      expect(beforeMorning.deliveryDate).toBe("2026-12-25");

      const afterMorning = computeDeliverySchedule({
        placementTime: new Date("2026-12-25T07:01:00+05:30"),
        deliverySlot: "8AM-10AM",
      });
      expect(afterMorning.deliveryDate).toBe("2026-12-26");

      const beforeEvening = computeDeliverySchedule({
        placementTime: new Date("2026-12-25T14:59:00+05:30"),
        deliverySlot: "4PM-6PM",
      });
      expect(beforeEvening.deliveryDate).toBe("2026-12-25");

      const afterEvening = computeDeliverySchedule({
        placementTime: new Date("2026-12-25T15:01:00+05:30"),
        deliverySlot: "4PM-6PM",
      });
      expect(afterEvening.deliveryDate).toBe("2026-12-26");
    });

    it("caps reservation expiry at 15 minutes or cutoff if nearer", () => {
      const nearCutoff = computeDeliverySchedule({
        placementTime: new Date("2026-12-25T06:55:00+05:30"),
        deliverySlot: "8AM-10AM",
      });
      expect(nearCutoff.expiresAt.toISOString()).toBe(new Date("2026-12-25T07:00:00+05:30").toISOString());
      expect(isSlotStillAchievable(nearCutoff, new Date("2026-12-25T09:59:00+05:30"))).toBe(true);
      expect(isSlotStillAchievable(nearCutoff, new Date("2026-12-25T10:01:00+05:30"))).toBe(false);
    });
  });

  describe("Webhook signature verification", () => {
    it("accepts valid raw-body HMAC signature and rejects tampered/malformed signatures", () => {
      const secret = "whsec_test_123";
      const raw = Buffer.from(JSON.stringify({ event: "payment.captured" }), "utf8");
      const validSig = crypto.createHmac("sha256", secret).update(raw).digest("hex");

      expect(verifyRazorpayWebhookSignature(raw, validSig, secret)).toBe(true);
      expect(verifyRazorpayWebhookSignature(Buffer.from("tampered"), validSig, secret)).toBe(false);
      expect(verifyRazorpayWebhookSignature(raw, "not-hex", secret)).toBe(false);
      expect(verifyRazorpayWebhookSignature(raw, validSig.slice(0, -2), secret)).toBe(false);
      expect(verifyRazorpayWebhookSignature(raw, validSig, "")).toBe(false);
    });
  });

  describe("Refund split (D8) & idempotency key rules", () => {
    it("splits WALLET_ONLINE partial refunds Razorpay-first then wallet", () => {
      expect(
        planRefundSplit({ requestedPaise: 5000, remainingRazorpayPaise: 8000, remainingWalletPaise: 3000 }),
      ).toEqual({ razorpayPaise: 5000, walletPaise: 0, shortfallPaise: 0 });

      expect(
        planRefundSplit({ requestedPaise: 10000, remainingRazorpayPaise: 8000, remainingWalletPaise: 3000 }),
      ).toEqual({ razorpayPaise: 8000, walletPaise: 2000, shortfallPaise: 0 });

      expect(
        planRefundSplit({ requestedPaise: 12000, remainingRazorpayPaise: 8000, remainingWalletPaise: 3000 }),
      ).toEqual({ razorpayPaise: 8000, walletPaise: 3000, shortfallPaise: 1000 });
    });

    it("rejects malformed X-Refund-Idempotency keys", () => {
      process.env.RAZORPAY_KEY_ID = "rzp_test_1";
      process.env.RAZORPAY_SECRET = "secret_1";
      expect(() => createIdempotentRazorpayClient("short")).toThrow(/Invalid X-Refund-Idempotency/);
      expect(() => createIdempotentRazorpayClient("bad key with spaces!")).toThrow(/Invalid X-Refund-Idempotency/);
      expect(() => createIdempotentRazorpayClient("rfnd_550e8400e29b41d4")).not.toThrow();
    });
  });

  describe("Base unit inventory conversion", () => {
    it("converts weight and set items cleanly into integer grams/pieces", () => {
      expect(toBaseUnitItem({ _id: "v1", setPricing: { enabled: false } }, { weight: "250g", quantity: 3 })).toEqual({
        vegetableId: "v1",
        unitType: "grams",
        baseQty: 750,
      });
      expect(toBaseUnitItem({ _id: "v2", setPricing: { enabled: true, sets: [{ quantity: 6 }] } }, { weight: "set0", quantity: 2 })).toEqual({
        vegetableId: "v2",
        unitType: "pieces",
        baseQty: 12,
      });
    });
  });

  describe("Settlement math reconciliation", () => {
    it("matches exact settlement math including fees, tax, disputes, and negative nets", () => {
      const ok = verifySettlementMath({
        settlementId: "setl_1",
        capturedPaise: 10000,
        refundedPaise: 2000,
        feePaise: 200,
        taxPaise: 36,
        disputeDebitsPaise: 0,
        disputeCreditsPaise: 0,
        reportedNetPaise: 7764,
      });
      expect(ok.matched).toBe(true);

      const neg = verifySettlementMath({
        settlementId: "setl_2",
        capturedPaise: 1000,
        refundedPaise: 0,
        feePaise: 20,
        taxPaise: 4,
        disputeDebitsPaise: 5000,
        disputeCreditsPaise: 0,
        reportedNetPaise: -4000, // 24 paise variance
      });
      expect(neg.matched).toBe(false);
      expect(neg.expectedNetPaise).toBe(-4024);
      expect(neg.variancePaise).toBe(24);
    });
  });
});
