import crypto from "crypto";
import OutboxJob from "../Model/outboxJob.model.js";
import { emitAlert } from "./alerting.service.js";

const DEFAULT_LEASE_MS = 60 * 1000;
const BASE_BACKOFF_MS = 1000;

export const enqueueOutboxJob = async ({ dedupeKey, jobType, payload, runAt = new Date() }, session = null) => {
  try {
    const [doc] = await OutboxJob.create(
      [
        {
          dedupeKey,
          jobType,
          payload,
          status: "pending",
          nextAttemptAt: runAt,
        },
      ],
      session ? { session } : {},
    );
    return { created: true, job: doc };
  } catch (err) {
    if (err?.code === 11000) {
      return { created: false, duplicate: true };
    }
    throw err;
  }
};

export const claimNextOutboxJob = async ({
  workerId = `outbox-${process.pid}`,
  leaseMs = DEFAULT_LEASE_MS,
  now = new Date(),
  jobTypes = null,
} = {}) => {
  const leaseToken = crypto.randomUUID();
  const leaseExpiresAt = new Date(now.getTime() + leaseMs);

  const typeFilter = Array.isArray(jobTypes) && jobTypes.length > 0 ? { jobType: { $in: jobTypes } } : {};

  return OutboxJob.findOneAndUpdate(
    {
      ...typeFilter,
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
};

export const completeOutboxJob = async ({ jobId, leaseToken }) => {
  return OutboxJob.findOneAndUpdate(
    { _id: jobId, status: "processing", leaseToken },
    {
      $set: {
        status: "completed",
        completedAt: new Date(),
        leaseOwner: null,
        leaseToken: null,
        leaseExpiresAt: null,
        lastError: null,
      },
    },
    { returnDocument: "after" },
  );
};

export const failOutboxJob = async ({ job, leaseToken, error }) => {
  const message = error?.message || String(error);
  const exhausted = job.attempts >= (job.maxAttempts || 6);

  const updated = await OutboxJob.findOneAndUpdate(
    { _id: job._id, status: "processing", leaseToken },
    {
      $set: exhausted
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
            nextAttemptAt: new Date(Date.now() + BASE_BACKOFF_MS * Math.pow(2, Math.min(job.attempts, 8))),
            leaseOwner: null,
            leaseToken: null,
            leaseExpiresAt: null,
          },
    },
    { returnDocument: "after" },
  );

  if (exhausted && updated) {
    await emitAlert({
      level: "high",
      code: "OUTBOX_DEAD_LETTER",
      message: `Outbox job ${job.dedupeKey} (${job.jobType}) moved to dead_letter`,
      meta: { jobType: job.jobType, dedupeKey: job.dedupeKey, error: message },
    });
  }

  return updated;
};

export const processOutboxBatch = async ({
  handlers,
  limit = 10,
  workerId = `outbox-${process.pid}`,
} = {}) => {
  const results = [];
  for (let i = 0; i < limit; i++) {
    const job = await claimNextOutboxJob({ workerId });
    if (!job) break;
    const leaseToken = job.leaseToken;
    try {
      const handler = handlers[job.jobType];
      if (!handler) throw new Error(`No outbox handler registered for ${job.jobType}`);
      await handler(job);
      const completed = await completeOutboxJob({ jobId: job._id, leaseToken });
      results.push({ dedupeKey: job.dedupeKey, status: completed ? "completed" : "stale_lease" });
    } catch (err) {
      const failed = await failOutboxJob({ job, leaseToken, error: err });
      results.push({ dedupeKey: job.dedupeKey, status: failed?.status || "stale_lease", error: err.message });
    }
  }
  return results;
};
