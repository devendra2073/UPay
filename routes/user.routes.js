import { Router } from "express";
import { auth, order, resendOtp } from "../middlewares/auth.middleware.js";
import recaptcha from "../middlewares/recaptcha.middleware.js";
import pay from "../controllers/payment.controller.js";
import unauth from "../middlewares/unauth.middleware.js";
import { createRateLimiter } from "../utils/security.js";
import {
  loginPage,
  register,
  login,
  verify,
  verifyPage,
  dashboard,
  bank,
  transections,
  balance,
  profile,
  updateLogo,
  callback,
  forgot,
  sendResetMail,
  reset,
  updatePassword,
  resend,
  logout,
  paytmconf,
  paytmcnf,
  paytmExtractQr,
  paytmGmailDisconnect,
  paytmSaveImap,
  paytmTestLatestEmail,
  transaction,
  transactionApi,
  saveThemeConfig,
  saveUpiAppsConfig,
  manageCoupons,
  managePaymentLinks,
  sendPaymentLinkEmail,
  manageRefunds,
  rotateApiKey,
  saveSecurityConfig,
  testWebhook,
  withdrawFunds,
  getCustomersList,
  simulateSandboxPayment,
  getAnalyticsSummary,
  getLiveMonitorSnapshot,
  streamLiveMonitor
} from "../controllers/user.controller.js";
import {
  get2FAStatus,
  toggle2FA,
  setupAppAuth,
  verifyAppAuthSetup,
  disableAppAuth,
  passkeyRegisterOptions,
  passkeyRegisterVerify,
  deletePasskey,
  revokeTrustedDevice,
  verifyLoginTotp,
  loginPasskeyOptions,
  verifyLoginPasskey,
  cancelLogin2FA
} from "../controllers/twoFactor.controller.js";
import { PENDING_2FA_COOKIE } from "../utils/twoFactor.js";
import SignIn from "../controllers/GOauth.js";

const router = Router();
const authLimiter = createRateLimiter({ windowMs: 15 * 60_000, max: 30, keyPrefix: "user-auth" });

router.get("/login", unauth, loginPage);
router.post("/login", authLimiter, unauth, recaptcha, login);

// 2FA Login Challenge Routes
router.post("/2fa/verify-totp", authLimiter, verifyLoginTotp);
router.post("/2fa/passkey-options", authLimiter, loginPasskeyOptions);
router.post("/2fa/verify-passkey", authLimiter, verifyLoginPasskey);
router.post("/2fa/cancel", cancelLogin2FA);

router.get("/verify", verifyPage);
router.post("/verify", authLimiter, verify);
router.get("/logout", logout);
router.post("/logout", (req, res) => {
  res.clearCookie("session", { path: "/" });
  res.clearCookie(PENDING_2FA_COOKIE, { path: "/" });
  res.json({ status: true, redirect: "/user/login" });
});
router.post("/SignInWithGoogle", authLimiter, SignIn);
router.get("/reset/:token", reset);
router.use("/register", authLimiter, recaptcha);
router.post("/register", register);
router.post("/reset-password-action", authLimiter, updatePassword);
router.use("/resend-otp", authLimiter, resendOtp);
router.post("/resend-otp", resend);

// Authenticated Admin Dashboard & SPA API Endpoints
router.use("/dashboard", auth);
router.get("/dashboard", dashboard);
router.get("/dashboard/live-monitor", getLiveMonitorSnapshot);
router.get("/dashboard/live-stream", streamLiveMonitor);
router.get("/dashboard/transections", transections);
router.get("/dashboard/paytm", paytmconf);
router.post("/dashboard/paytm", paytmcnf);
router.post("/dashboard/paytm/extract-qr", paytmExtractQr);
router.post("/dashboard/paytm/gmail/save-imap", paytmSaveImap);
router.post("/dashboard/paytm/gmail/disconnect", paytmGmailDisconnect);
router.post("/dashboard/paytm/gmail/test-latest", paytmTestLatestEmail);
router.get("/dashboard/balance", balance);
router.post("/dashboard/bank", bank);
router.get("/dashboard/transaction/:upaytr", transaction);
router.get("/dashboard/api/transaction/:upaytr", transactionApi);
router.post("/dashboard/profile", profile);
router.post("/dashboard/logo", updateLogo);
router.post("/dashboard/callback", callback);

// Admin Panel APIs (Zero Page Reload)
router.post("/dashboard/theme-config", saveThemeConfig);
router.post("/dashboard/upi-apps-config", saveUpiAppsConfig);
router.post("/dashboard/coupons", manageCoupons);
router.get("/dashboard/payment-links", managePaymentLinks);
router.post("/dashboard/payment-links", managePaymentLinks);
router.post("/dashboard/payment-links/send-email", sendPaymentLinkEmail);
router.post("/dashboard/refunds", manageRefunds);
router.post("/dashboard/rotate-api-key", rotateApiKey);
router.post("/dashboard/security", saveSecurityConfig);
router.post("/dashboard/test-webhook", testWebhook);
router.post("/dashboard/withdraw", withdrawFunds);
router.get("/dashboard/customers", getCustomersList);
router.post("/dashboard/simulate-payment", simulateSandboxPayment);
router.get("/dashboard/analytics", getAnalyticsSummary);

// Two-Factor Authentication
router.get("/dashboard/2fa/status", get2FAStatus);
router.post("/dashboard/2fa/toggle", toggle2FA);
router.post("/dashboard/2fa/app/setup", setupAppAuth);
router.post("/dashboard/2fa/app/verify", verifyAppAuthSetup);
router.post("/dashboard/2fa/app/disable", disableAppAuth);
router.post("/dashboard/2fa/passkey/register-options", passkeyRegisterOptions);
router.post("/dashboard/2fa/passkey/register-verify", passkeyRegisterVerify);
router.post("/dashboard/2fa/passkey/delete", deletePasskey);
router.post("/dashboard/2fa/trusted-devices/revoke", revokeTrustedDevice);

router.use("/dashboard/create-order", order);
router.post("/dashboard/create-order", pay);

router.get("/forgot-password", forgot);
router.use("/forgot-password/submit", authLimiter, recaptcha);
router.use("/forgot-password/submit", sendResetMail);

export default router;
