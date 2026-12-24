import crypto from "crypto";
import WebhookEvent from "../Model/webhookEvent.model.js";
import { emitAlert, recordWebhookOutcome } from "./alerting.service.js";

const DEFAULT_LEASE_MS = 60 * 1000;
const BASE_BACKOFF_MS = 1000;

export const verifyRazorpayWebhookSignature = (rawBody, signatureHeader, secret) => {
  if (!secret || !Buffer.isBuffer(rawBody) || typeof signatureHeader !== "string") {
    return false;
  }
  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest();
  if (!/^[0-9a-fA-F]+$/.test(signatureHeader) || signatureHeader.length !== expected.length * 2) {
    return false;
  }
  const received = Buffer.from(signatureHeader, "hex");
  return received.length === expected.length && crypto.timingSafeEqual(received, expected);
};

/**
 * Persists a verified Razorpay webhook event into the durable inbox.
 * Duplicate x-razorpay-event-id returns { duplicate: true } so caller responds 200.
 */
export const ingestWebhookEvent = async ({ eventId, eventType, payload }) => {
  if (!eventId || !eventType) {
    const err = new Error("Missing x-razorpay-event-id or event type");
    err.statusCode = 400;
    throw err;
  }

  try {
    const doc = await WebhookEvent.create({
      eventId,
      eventType,
      payload,
      status: "pending",
      nextAttemptAt: new Date(),
    });
    await recordWebhookOutcome(true);
    return { stored: true, duplicate: false, id: doc._id };
  } catch (err) {
    if (err?.code === 11000) {
      await recordWebhookOutcome(true);
      return { stored: false, duplicate: true };
    }
    await recordWebhookOutcome(false);
    throw err;
  }
};

/**
 * Claims one webhook event with an expiring lease + fencing token.
 */
export const claimNextWebhookEvent = async ({
  workerId = `worker-${process.pid}`,
  leaseMs = DEFAULT_LEASE_MS,
  now = new Date(),
} = {}) => {
  const leaseToken = crypto.randomUUID();
  const leaseExpiresAt = new Date(now.getTime() + leaseMs);

  const event = await WebhookEvent.findOneAndUpdate(
    {
      $or: [
        { status: "pending", nextAttemptAt: { $lte: now } },
        { status: "processing", leaseExpiresAt: { $lte: now } },
      ],
    },
    {
      $set: {
        status: "processing",
        leaseOwner: workerId,
        leaseToken,
        leaseExpiresAt,
      },
      $inc: { attempts: 1 },
    },
    { sort: { nextAttemptAt: 1, createdAt: 1 }, returnDocument: "after" },
  );

  return event;
};

/**
 * Completes a claimed event ONLY if fencing leaseToken still matches.
 */
export const completeWebhookEvent = async ({ eventId, leaseToken }) => {
  return WebhookEvent.findOneAndUpdate(
    { _id: eventId, status: "processing", leaseToken },
    {
      $set: {
        status: "processed",
        processedAt: new Date(),
        leaseOwner: null,
        leaseToken: null,
        leaseExpiresAt: null,
        lastError: null,
      },
    },
    { returnDocument: "after" },
  );
};

/**
 * Releases failed event with exponential backoff, or moves to dead_letter when maxAttempts hit.
 */
export const failWebhookEvent = async ({ event, leaseToken, error }) => {
  const message = error?.message || String(error);
  const exhausted = event.attempts >= (event.maxAttempts || 6);

  const update = exhausted
    ? {
        status: "dead_letter",
        lastError: message,
        leaseOwner: null,
        leaseToken: null,
        leaseExpiresAt: null,
      }
    : {
        status: "pending",
        lastError: message,
        nextAttemptAt: new Date(Date.now() + BASE_BACKOFF_MS * Math.pow(2, Math.min(event.attempts, 8))),
        leaseOwner: null,
        leaseToken: null,
        leaseExpiresAt: null,
      };

  const updated = await WebhookEvent.findOneAndUpdate(
    { _id: event._id, status: "processing", leaseToken },
    { $set: update },
    { returnDocument: "after" },
  );

  if (exhausted && updated) {
    await emitAlert({
      level: "high",
      code: "WEBHOOK_DEAD_LETTER",
      message: `Webhook event ${event.eventId} (${event.eventType}) moved to dead_letter`,
      meta: { eventId: event.eventId, eventType: event.eventType, error: message },
    });
  }

  return updated;
};

export const replayDeadLetterWebhook = async (id) => {
  return WebhookEvent.findOneAndUpdate(
    { _id: id, status: "dead_letter" },
    {
      $set: {
        status: "pending",
        attempts: 0,
        nextAttemptAt: new Date(),
        lastError: null,
        leaseOwner: null,
        leaseToken: null,
        leaseExpiresAt: null,
      },
    },
    { returnDocument: "after" },
  );
};

/**
 * Processes up to `limit` webhook events using conservative batching (384MB heap safe).
 */
export const processWebhookBatch = async ({
  handlers,
  limit = 10,
  workerId = `worker-${process.pid}`,
} = {}) => {
  const results = [];
  for (let i = 0; i < limit; i++) {
    const event = await claimNextWebhookEvent({ workerId });
    if (!event) break;
    const leaseToken = event.leaseToken;
    try {
      const handler = handlers[event.eventType];
      if (typeof handler === "function") {
        await handler(event);
      }
      const completed = await completeWebhookEvent({ eventId: event._id, leaseToken });
      results.push({ eventId: event.eventId, status: completed ? "processed" : "stale_lease" });
    } catch (err) {
      const failed = await failWebhookEvent({ event, leaseToken, error: err });
      results.push({ eventId: event.eventId, status: failed?.status || "stale_lease", error: err.message });
    }
  }
  return results;
};
