import express from "express";
import {
  paymentPage,
  paymentStatus,
  thanks,
  applyCoupon,
  applyTip,
  submitManualUtr,
  refreshPaymentQr,
  expireOrder,
  updateCustomerInfo,
  submitPaymentFeedback,
  raisePaymentDispute,
  setPaymentTheme,
  createUpiIntent,
  captureClientTelemetry
} from "../controllers/pay.controller.js";
import { createRateLimiter } from "../utils/security.js";

const router = express.Router();
const apiLimiter = createRateLimiter({ windowMs: 60_000, max: 60, keyPrefix: "pay-api" });

router.get("/thanks", thanks);
router.get("/:tid", paymentPage);
router.get("/status/:ORDERID", paymentStatus);

// Customer Checkout Interactive APIs (Zero Page Reload)
router.post("/api/:tid/telemetry", apiLimiter, captureClientTelemetry);
router.post("/api/:tid/coupon", apiLimiter, applyCoupon);
router.post("/api/:tid/tip", apiLimiter, applyTip);
router.post("/api/:tid/verify-utr", apiLimiter, submitManualUtr);
router.post("/api/:tid/refresh-qr", apiLimiter, refreshPaymentQr);
router.post("/api/:tid/expire", apiLimiter, expireOrder);
router.post("/api/:tid/customer-info", apiLimiter, updateCustomerInfo);
router.post("/api/:tid/feedback", apiLimiter, submitPaymentFeedback);
router.post("/api/:tid/dispute", apiLimiter, raisePaymentDispute);
router.post("/api/:tid/theme", apiLimiter, setPaymentTheme);
router.post("/api/:tid/create-upi-intent", apiLimiter, createUpiIntent);

export default router;