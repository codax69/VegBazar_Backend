import "dotenv/config";
import express, { json, urlencoded } from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import compression from "compression";
import {
  generalLimiter,
  sensitiveLimiter,
  majorLimiter,
} from "./src/middleware/rateLimiter.middleware.js";

const allowedOrigins = [
  "https://admin.vegbazar.cloud",
  "https://vegbazar.store",
  "https://vegbazar.pritesh.site",
  "https://api.vegbazar.pritesh.site",
  "http://localhost:5173",
  "http://localhost:8042",
  "http://127.0.0.1:8042",
  "http://localhost:8001",
  "http://127.0.0.1:8001",
  ...(process.env.FRONTEND_URL ? process.env.FRONTEND_URL.split(",") : []),
  ...(process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(",") : []),
].filter(Boolean);

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
/* ================= CORE MIDDLEWARE ================= */
app.use(compression());
// Capture raw body for Razorpay webhook routes BEFORE global JSON parser so malformed
// JSON or content-type quirks still reach signature verification and logging.
const rawWebhookMiddleware = [
  express.raw({ type: "application/json", limit: "2mb" }),
  (req, _res, next) => {
    if (Buffer.isBuffer(req.body)) {
      req.rawBody = req.body;
      try {
        req.body = JSON.parse(req.body.toString("utf8"));
      } catch {
        req.rawBodyMalformedJson = true;
        req.body = null;
      }
    }
    next();
  },
];
app.use("/api/orders/razorpay-webhook", ...rawWebhookMiddleware);
app.use("/api/payments/webhook", ...rawWebhookMiddleware);
app.use(json({
  limit: "2mb",
  verify: (req, _res, buffer) => {
    if (!req.rawBody) req.rawBody = Buffer.from(buffer);
  },
}));
app.use(urlencoded({ limit: "2mb", extended: true }));
app.use(cookieParser());
app.use(express.static("public"));

/* ================= CORS ================= */
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (allowedOrigins.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }
  res.setHeader("Access-Control-Allow-Credentials", "true");
  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET,POST,PATCH,PUT,DELETE,OPTIONS",
  );
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, X-Requested-With, Idempotency-Key, X-Idempotency-Key",
  );

  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }
  next();
});


// Public / utility routes
import otpRoutes from "./src/routes/otp.routes.js";

app.use("/api/otp", sensitiveLimiter, otpRoutes);

// Health check endpoint
app.get("/health", (req, res) => {
  res.status(200).json({
    status: "healthy",
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
  });
});

// Application routes
import vegetableRoutes from "./src/routes/vegetable.routes.js";
import orderRoutes from "./src/routes/order.routes.js";
import authRoutes from "./src/routes/auth.routes.js";
import cityRoutes from "./src/routes/City.routes.js";
import invoiceRoutes from "./src/routes/invoice.routes.js";
import testimonialRoutes from "./src/routes/testimonial.routes.js";
import couponRoutes from "./src/routes/coupon.routes.js";
import userRoutes from "./src/routes/user.routes.js";
import addressRoutes from "./src/routes/address.routes.js";
import cartRoutes from "./src/routes/cart.routes.js";
import orderReportsRoutes from "./src/routes/OrderReport.routes.js";
import exportRoutes from "./src/routes/export.routes.js";
import reportRoutes from "./src/routes/report.routes.js";
import basketRoutes from "./src/routes/basket.routes.js";
import walletRoutes from "./src/routes/wallet.routes.js";
import aiRoutes from "./src/routes/ai.routes.js";
import paymentReliabilityRoutes from "./src/routes/paymentReliability.routes.js";

// Sensitive
app.use("/api/auth", authRoutes);

app.use("/api/vegetables", vegetableRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/payments", paymentReliabilityRoutes);
app.use("/api/cart", cartRoutes);
app.use("/api/wallet", walletRoutes);
app.use("/api/coupons", couponRoutes);
app.use("/api/ai", aiRoutes);

// Normal (read-heavy / low-risk)
app.use("/api/cities", cityRoutes);
app.use("/api/testimonials", testimonialRoutes);
app.use("/api/invoice", invoiceRoutes);
app.use("/api/user", userRoutes);
app.use("/api/addresses", addressRoutes);
app.use("/api/reports", orderReportsRoutes);
app.use("/api/report", reportRoutes);
app.use("/api/export", exportRoutes);
app.use("/api/baskets", basketRoutes);

/* ================= GLOBAL ERROR HANDLER ================= */
app.use((err, req, res, next) => {
  console.error(err);
  res.status(err.status || 500).json({
    success: false,
    error: err.name || "InternalServerError",
    message:
      process.env.NODE_ENV === "development"
        ? err.message
        : "Something went wrong",
  });
});

export { app };
