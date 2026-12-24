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

const mockOrderFindOne = jest.fn();
const mockOrderFindOneAndUpdate = jest.fn();
const mockOrderFind = jest.fn();
const mockOrderFindById = jest.fn();
const mockOrderUpdateOne = jest.fn();

const mockPaymentFindOne = jest.fn();
const mockPaymentCreate = jest.fn();
const mockPaymentFindOneAndUpdate = jest.fn();
const mockPaymentUpdateOne = jest.fn();

const mockRefundCreate = jest.fn();
const mockRefundFindOne = jest.fn();
const mockRefundFind = jest.fn();

const mockDisputeFindOne = jest.fn();
const mockDisputeCreate = jest.fn();
const mockDisputeCountDocuments = jest.fn();

const mockWebhookCreate = jest.fn();
const mockWebhookFindOneAndUpdate = jest.fn();

const mockOutboxCreate = jest.fn();
const mockOutboxUpdateMany = jest.fn();

const mockRefundUpdateMany = jest.fn();
const mockAuditCreate = jest.fn().mockResolvedValue([{}]);

const mockReconFindOneAndUpdate = jest.fn();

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

jest.unstable_mockModule("../src/Model/order.model.js", () => ({
  default: {
    findOne: mockOrderFindOne,
    findOneAndUpdate: mockOrderFindOneAndUpdate,
    find: mockOrderFind,
    findById: mockOrderFindById,
    updateOne: mockOrderUpdateOne,
  },
}));

jest.unstable_mockModule("../src/Model/payment.model.js", () => ({
  default: {
    findOne: mockPaymentFindOne,
    create: mockPaymentCreate,
    findOneAndUpdate: mockPaymentFindOneAndUpdate,
    updateOne: mockPaymentUpdateOne,
  },
}));

jest.unstable_mockModule("../src/Model/refund.model.js", () => ({
  default: {
    create: mockRefundCreate,
    findOne: mockRefundFindOne,
    find: mockRefundFind,
    updateMany: mockRefundUpdateMany,
  },
}));

jest.unstable_mockModule("../src/Model/dispute.model.js", () => ({
  default: {
    findOne: mockDisputeFindOne,
    create: mockDisputeCreate,
    countDocuments: mockDisputeCountDocuments,
  },
}));

jest.unstable_mockModule("../src/Model/webhookEvent.model.js", () => ({
  default: {
    create: mockWebhookCreate,
    findOneAndUpdate: mockWebhookFindOneAndUpdate,
  },
}));

jest.unstable_mockModule("../src/Model/outboxJob.model.js", () => ({
  default: {
    create: mockOutboxCreate,
    updateMany: mockOutboxUpdateMany,
  },
}));

jest.unstable_mockModule("../src/Model/auditLog.model.js", () => ({
  default: { create: mockAuditCreate },
}));

jest.unstable_mockModule("../src/Model/reconciliationIssue.model.js", () => ({
  default: { findOneAndUpdate: mockReconFindOneAndUpdate },
}));

const { applyPayment } = await import("../src/services/paymentApplicator.service.js");
const {
  ingestWebhookEvent,
  completeWebhookEvent,
  failWebhookEvent,
  replayDeadLetterWebhook,
} = await import("../src/services/webhookInbox.service.js");
const { applyDisputeWebhook } = await import("../src/services/dispute.service.js");
const { runTwoWayReconciliation } = await import("../src/services/reconciliation.service.js");

const sessionChain = (val) => ({
  session: jest.fn().mockResolvedValue(val),
});
const leanChain = (val) => ({
  lean: jest.fn().mockResolvedValue(val),
});

describe("Payment reliability v2 scenarios", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRefundCreate.mockImplementation(async ([doc]) => [{ _id: "rfnd_doc_1", ...doc }]);
    mockOutboxCreate.mockImplementation(async ([doc]) => [{ _id: "job_doc_1", ...doc }]);
    mockReconFindOneAndUpdate.mockImplementation(async (_f, u) => u.$setOnInsert);
  });

  describe("Webhook inbox idempotency & fencing tokens", () => {
    it("acknowledges duplicate x-razorpay-event-id without error", async () => {
      mockWebhookCreate.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: 11000 }));
      const res = await ingestWebhookEvent({
        eventId: "evt_dup_1",
        eventType: "payment.captured",
        payload: {},
      });
      expect(res).toEqual({ stored: false, duplicate: true });
    });

    it("blocks stale worker completing event after lease token changed", async () => {
      mockWebhookFindOneAndUpdate.mockResolvedValueOnce(null);
      const res = await completeWebhookEvent({ eventId: "w1", leaseToken: "stale-token" });
      expect(res).toBeNull();
      expect(mockWebhookFindOneAndUpdate).toHaveBeenCalledWith(
        { _id: "w1", status: "processing", leaseToken: "stale-token" },
        expect.anything(),
        { returnDocument: "after" },
      );
    });

    it("escalates exhausted event to dead_letter and supports replay", async () => {
      const consoleErr = jest.spyOn(console, "error").mockImplementation(() => {});
      mockWebhookFindOneAndUpdate.mockResolvedValueOnce({ _id: "w2", status: "dead_letter" });
      const failed = await failWebhookEvent({
        event: { _id: "w2", eventId: "evt_2", eventType: "payment.captured", attempts: 6, maxAttempts: 6 },
        leaseToken: "tok_2",
        error: new Error("DB down"),
      });
      consoleErr.mockRestore();
      expect(failed.status).toBe("dead_letter");

      mockWebhookFindOneAndUpdate.mockResolvedValueOnce({ _id: "w2", status: "pending", attempts: 0 });
      const replayed = await replayDeadLetterWebhook("w2");
      expect(replayed.status).toBe("pending");
    });
  });

  describe("applyPayment canonical edge cases", () => {
    it("logs reconciliation issue when Order is missing (legacy pre-v2 Razorpay order)", async () => {
      mockOrderFindOne.mockReturnValueOnce(sessionChain(null));
      const res = await applyPayment({
        razorpayOrderId: "order_missing",
        razorpayPaymentId: "pay_missing",
        status: "captured",
        amountPaise: 8000,
      });
      expect(res.outcome).toBe("order_missing");
      expect(mockReconFindOneAndUpdate).toHaveBeenCalledWith(
        { fingerprint: "legacy_missing_order:pay_missing" },
        expect.objectContaining({
          $setOnInsert: expect.objectContaining({ type: "captured_without_confirmed_order" }),
        }),
        expect.anything(),
      );
    });

    it("logs critical amount_mismatch and refuses to confirm order", async () => {
      mockOrderFindOne.mockReturnValueOnce(
        sessionChain({ _id: "o1", orderId: "ORD1", onlinePayablePaise: 8000, canonicalStatus: "pending_payment" }),
      );
      const res = await applyPayment({
        razorpayOrderId: "order_1",
        razorpayPaymentId: "pay_1",
        status: "captured",
        amountPaise: 5000,
      });
      expect(res.outcome).toBe("amount_mismatch");
      expect(mockOrderFindOneAndUpdate).not.toHaveBeenCalled();
    });

    it("never reverts captured payment when late payment.failed arrives", async () => {
      mockOrderFindOne.mockReturnValueOnce(
        sessionChain({ _id: "o1", orderId: "ORD1", onlinePayablePaise: 8000 }),
      );
      mockPaymentFindOne.mockReturnValueOnce(
        sessionChain({ _id: "p1", status: "captured" }),
      );
      const res = await applyPayment({
        razorpayOrderId: "order_1",
        razorpayPaymentId: "pay_1",
        status: "failed",
        amountPaise: 8000,
      });
      expect(res.outcome).toBe("already_captured");
    });

    it("records second capture on already-paid order, never fulfils, queues refund once", async () => {
      mockOrderFindOne.mockReturnValueOnce(
        sessionChain({
          _id: "o1",
          orderId: "ORD1",
          onlinePayablePaise: 8000,
          canonicalStatus: "confirmed",
          appliedPaymentId: "existing_pay_id",
        }),
      );
      mockPaymentFindOne.mockReturnValueOnce(sessionChain(null));
      const newPay = {
        _id: "second_pay_id",
        razorpayPaymentId: "pay_2",
        status: "created",
        currency: "INR",
        save: jest.fn().mockResolvedValue(true),
      };
      mockPaymentCreate.mockResolvedValueOnce([newPay]);
      mockPaymentFindOneAndUpdate.mockResolvedValueOnce({ ...newPay, pendingRefundPaise: 8000 });

      const res = await applyPayment({
        razorpayOrderId: "order_1",
        razorpayPaymentId: "pay_2",
        status: "captured",
        amountPaise: 8000,
      });

      expect(res.outcome).toBe("duplicate_capture_refund_queued");
      expect(newPay.isApplied).toBe(false);
      expect(mockRefundCreate).toHaveBeenCalledTimes(1);
      expect(mockOutboxCreate).toHaveBeenCalledWith(
        [expect.objectContaining({ jobType: "submit_refund" })],
        expect.anything(),
      );
    });

    it("refunds captured payment after customer cancellation without reviving order", async () => {
      mockOrderFindOne.mockReturnValueOnce(
        sessionChain({
          _id: "o1",
          orderId: "ORD1",
          onlinePayablePaise: 8000,
          canonicalStatus: "cancelled",
          appliedPaymentId: null,
          slotEndAtUtc: new Date(Date.now() + 3600_000),
        }),
      );
      mockPaymentFindOne.mockReturnValueOnce(sessionChain(null));
      const pay = {
        _id: "p_cancel",
        razorpayPaymentId: "pay_cancel",
        status: "created",
        currency: "INR",
        save: jest.fn().mockResolvedValue(true),
      };
      mockPaymentCreate.mockResolvedValueOnce([pay]);
      mockPaymentFindOneAndUpdate.mockResolvedValueOnce({ ...pay, pendingRefundPaise: 8000 });

      const res = await applyPayment({
        razorpayOrderId: "order_cancel",
        razorpayPaymentId: "pay_cancel",
        status: "captured",
        amountPaise: 8000,
      });

      expect(res.outcome).toBe("cancelled_refund_queued");
      expect(mockOrderFindOneAndUpdate).not.toHaveBeenCalled();
      expect(mockRefundCreate).toHaveBeenCalledTimes(1);
    });

    it("moves order to needs_review when delivery slot has already passed", async () => {
      mockOrderFindOne.mockReturnValueOnce(
        sessionChain({
          _id: "o_past",
          orderId: "ORD_PAST",
          onlinePayablePaise: 8000,
          canonicalStatus: "pending_payment",
          appliedPaymentId: null,
          slotEndAtUtc: new Date(Date.now() - 3600_000),
        }),
      );
      mockPaymentFindOne.mockReturnValueOnce(sessionChain(null));
      const pay = {
        _id: "p_past",
        razorpayPaymentId: "pay_past",
        status: "created",
        currency: "INR",
        save: jest.fn().mockResolvedValue(true),
      };
      mockPaymentCreate.mockResolvedValueOnce([pay]);
      mockOrderFindOneAndUpdate.mockResolvedValueOnce({ _id: "o_past", canonicalStatus: "needs_review" });

      const res = await applyPayment({
        razorpayOrderId: "order_past",
        razorpayPaymentId: "pay_past",
        status: "captured",
        amountPaise: 8000,
      });

      expect(res.outcome).toBe("needs_review_slot_passed");
      expect(mockOrderFindOneAndUpdate).toHaveBeenCalledWith(
        { _id: "o_past", appliedPaymentId: null },
        expect.objectContaining({ $set: expect.objectContaining({ canonicalStatus: "needs_review" }) }),
        expect.anything(),
      );
    });

    it("confirms expired order when stock re-reserves and slot still achievable", async () => {
      mockOrderFindOne.mockReturnValueOnce(
        sessionChain({
          _id: "o_exp",
          orderId: "ORD_EXP",
          onlinePayablePaise: 8000,
          canonicalStatus: "expired",
          appliedPaymentId: null,
          slotEndAtUtc: new Date(Date.now() + 3600_000),
        }),
      );
      mockPaymentFindOne.mockReturnValueOnce(sessionChain(null));
      const pay = {
        _id: "p_exp",
        razorpayPaymentId: "pay_exp",
        status: "created",
        currency: "INR",
        save: jest.fn().mockResolvedValue(true),
      };
      mockPaymentCreate.mockResolvedValueOnce([pay]);
      mockOrderFindOneAndUpdate.mockResolvedValueOnce({ _id: "o_exp", canonicalStatus: "confirmed" });

      const res = await applyPayment({
        razorpayOrderId: "order_exp",
        razorpayPaymentId: "pay_exp",
        status: "captured",
        amountPaise: 8000,
        tryReReserve: async () => ({ reserved: true }),
        consumeReservation: async () => ({ consumed: true }),
      });

      expect(res.outcome).toBe("confirmed");
      expect(pay.isApplied).toBe(true);
    });
  });

  describe("Dispute lifecycle", () => {
    it("sets disputeHold and freezes pending refund jobs on dispute.created", async () => {
      const consoleErr = jest.spyOn(console, "error").mockImplementation(() => {});
      mockPaymentFindOne.mockResolvedValueOnce({ _id: "pay_doc_1", orderId: "o1" });
      mockDisputeFindOne.mockResolvedValueOnce(null);
      mockDisputeCreate.mockResolvedValueOnce({
        razorpayDisputeId: "disp_1",
        status: "created",
        amountPaise: 8000,
      });
      mockOutboxUpdateMany.mockResolvedValueOnce({ modifiedCount: 1 });
      mockPaymentUpdateOne.mockResolvedValueOnce({});
      mockRefundUpdateMany.mockResolvedValueOnce({});

      await applyDisputeWebhook({
        eventType: "payment.dispute.created",
        disputeEntity: { id: "disp_1", payment_id: "pay_d1", amount: 8000, respond_by: Math.floor(Date.now() / 1000) + 86400 },
      });
      consoleErr.mockRestore();

      expect(mockPaymentUpdateOne).toHaveBeenCalledWith({ _id: "pay_doc_1" }, { $set: { disputeHold: true } });
      expect(mockRefundUpdateMany).toHaveBeenCalledWith(
        { paymentId: "pay_doc_1", status: "requested" },
        { $set: { status: "frozen_dispute" } },
      );
    });
  });

  describe("Two-way reconciliation", () => {
    it("detects seeded missing payment, amount mismatch, paid without capture, missing refund, stuck refund, and settlement variance", async () => {
      const consoleErr = jest.spyOn(console, "error").mockImplementation(() => {});
      mockPaymentFindOne
        .mockReturnValueOnce(leanChain(null)) // pay_orphan missing locally
        .mockReturnValueOnce(leanChain({ _id: "p_bad", orderCode: "ORD_BAD", amountPaise: 8000, capturedPaise: 5000, status: "captured", isApplied: true })); // amount mismatch
      mockOrderFind.mockReturnValueOnce(
        leanChain([{ orderId: "ORD_NO_PAY", paymentMethod: "ONLINE", paymentStatus: "completed", razorpayPaymentId: null, onlinePayablePaise: 8000 }]),
      );
      mockRefundFindOne.mockReturnValueOnce(leanChain(null)); // missing dashboard refund
      mockRefundFind.mockReturnValueOnce(
        leanChain([{ _id: "r_stuck", orderCode: "ORD_STUCK", razorpayPaymentId: "pay_s", amountPaise: 2000, idempotencyKey: "rfnd_stuck_12345" }]),
      );

      const res = await runTwoWayReconciliation({
        rzpPayments: [
          { id: "pay_orphan", order_id: "order_o", status: "captured", amount: 8000 },
          { id: "pay_bad", order_id: "order_b", status: "captured", amount: 8000 },
        ],
        rzpRefunds: [
          { id: "rfnd_dash_1", payment_id: "pay_dash", amount: 1500, status: "processed" },
        ],
        rzpSettlements: [
          { settlementId: "setl_bad", capturedPaise: 10000, refundedPaise: 0, feePaise: 200, taxPaise: 36, reportedNetPaise: 9000 },
        ],
      });
      consoleErr.mockRestore();

      const types = res.issues.map((i) => i.type);
      expect(types).toEqual(
        expect.arrayContaining([
          "captured_without_confirmed_order",
          "amount_mismatch",
          "paid_order_without_capture",
          "missing_dashboard_refund",
          "stuck_unknown_refund",
          "settlement_variance",
        ]),
      );
    });
  });
});
