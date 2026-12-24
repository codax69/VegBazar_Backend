import { Router } from "express";
import {
  getOrders,
  getOrderById,
  addOrder,
  verifyPayment,
  handleRazorpayWebhook,
  getRazorpayKey,
  calculateTodayOrderTotal,
  calculatePrice,
  updateOrderStatus,
  validateCouponForBasket,
  getOrdersByDateTimeRange,
  getOrdersByStatus,
  getOrdersByMultipleStatuses,
  getOrderStatusStats,
} from "../controller/order.controller.js";

import { verifyJWT, isAdmin, optionalAuth } from "../middleware/auth.middleware.js";
import { majorLimiter } from "../middleware/rateLimiter.middleware.js";
import { ApiError } from "../utility/ApiError.utility.js";

// Custom role-based authorization middleware
const authorizeRoles = (...allowedRoles) => {
  return (req, res, next) => {
    if (!req.user) {
      throw new ApiError(401, "Authentication required");
    }

    if (!allowedRoles.includes(req.user.role)) {
      throw new ApiError(
        403,
        `Access denied. Required roles: ${allowedRoles.join(", ")}`,
      );
    }

    next();
  };
};

const router = Router();

// ============= PUBLIC ROUTES =============
// No authentication required; never rate-limit Razorpay webhook retries
router.post("/razorpay-webhook", handleRazorpayWebhook);
router.get("/get-key", getRazorpayKey);
router.post("/calculate-price", calculatePrice);
router.post("/validate-coupon-basket", validateCouponForBasket);

// ============= AUTHENTICATED USER ROUTES =============
// Any logged-in user can access
router.post("/create-order", verifyJWT, majorLimiter, addOrder);
router.post("/verify-payment", verifyJWT, majorLimiter, verifyPayment);

router.get(
  "/all",
  verifyJWT,
  authorizeRoles("admin", "editor", "packaging", "delivery_partner"),
  getOrders,
);

// ============= ADMIN & EDITOR ROUTES =============
// Admin and Editor roles only
router.get("/today/total", calculateTodayOrderTotal);

router.get(
  "/date-range",
  verifyJWT,
  authorizeRoles("admin", "editor"),
  getOrdersByDateTimeRange,
);

router.get(
  "/statuses/multiple",
  verifyJWT,
  authorizeRoles("admin", "editor"),
  getOrdersByMultipleStatuses,
);

router.get(
  "/stats/status",
  verifyJWT,
  authorizeRoles("admin", "editor"),
  getOrderStatusStats,
);

// ============= MULTI-ROLE ACCESS ROUTES =============
// Admin, Editor, Packaging, Delivery Partner
router.get(
  "/status/:status",
  verifyJWT,
  authorizeRoles("admin", "editor", "packaging", "delivery_partner"),
  getOrdersByStatus,
);

// ============= STATUS UPDATE ROUTES =============
// Admin, Packaging, Delivery Partner
router.patch(
  "/:_id/status",
  verifyJWT,
  authorizeRoles("admin", "delivery_partner", "packaging"),
  updateOrderStatus,
);

// ============= ADMIN ONLY ROUTES =============
// Direct arbitrary edit/delete of orders disabled; use status/refund endpoints
const blockDirectOrderMutation = (_req, res) => {
  res.status(405).json({
    success: false,
    message: "Direct order mutation is disabled. Use canonical status or refund endpoints.",
  });
};
router.patch("/:id", verifyJWT, isAdmin, blockDirectOrderMutation);
router.delete("/:id", verifyJWT, isAdmin, blockDirectOrderMutation);
router.get("/:orderId", verifyJWT, getOrderById);
export default router;
