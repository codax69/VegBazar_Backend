/**
 * Lightweight structured alerting hook (logs JSON + optional webhook POST).
 * Thresholds aligned with payment-reliability-plan-v2.md Section 8.
 */
export const ALERT_THRESHOLDS = Object.freeze({
  webhookErrorRatePct: 1,
  webhookConsecutiveErrors: 5,
  maxPendingLagMs: 2 * 60 * 1000,
  maxUnknownRefundAgeMs: 15 * 60 * 1000,
  disputeRespondByWarnMs: 48 * 60 * 60 * 1000,
});

const webhookCounters = {
  total: 0,
  errors: 0,
  consecutiveErrors: 0,
};

export const emitAlert = async ({ level = "high", code, message, meta = {} }) => {
  const payload = {
    alert: true,
    level,
    code,
    message,
    meta,
    at: new Date().toISOString(),
  };

  if (level === "critical" || level === "high") {
    console.error("[ALERT]", JSON.stringify(payload));
  } else {
    console.warn("[ALERT]", JSON.stringify(payload));
  }

  const webhookUrl = process.env.ALERT_WEBHOOK_URL;
  if (webhookUrl && typeof fetch === "function") {
    try {
      await fetch(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      console.error("[ALERT] Failed to dispatch external alert:", err.message);
    }
  }
  return payload;
};

export const recordWebhookOutcome = async (ok) => {
  webhookCounters.total += 1;
  if (ok) {
    webhookCounters.consecutiveErrors = 0;
    return;
  }
  webhookCounters.errors += 1;
  webhookCounters.consecutiveErrors += 1;
  if (webhookCounters.consecutiveErrors >= ALERT_THRESHOLDS.webhookConsecutiveErrors) {
    await emitAlert({
      level: "critical",
      code: "WEBHOOK_CONSECUTIVE_FAILURES",
      message: `${webhookCounters.consecutiveErrors} consecutive webhook failures — risk of 24h Razorpay auto-disable`,
      meta: { ...webhookCounters },
    });
  }
};

export const getWebhookMetrics = () => ({ ...webhookCounters });
export const resetWebhookMetrics = () => {
  webhookCounters.total = 0;
  webhookCounters.errors = 0;
  webhookCounters.consecutiveErrors = 0;
};
