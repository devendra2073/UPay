import { Router } from "express";
import { auth, order, resendOtp } from "../middlewares/auth.middleware.js";
import recaptcha from "../middlewares/recaptcha.middleware.js";
import pay from "../controllers/payment.controller.js";
import unauth from "../middlewares/unauth.middleware.js";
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
  paytmGmailAuth,
  paytmGmailCallback,
  paytmGmailDisconnect,
  paytmSaveImap,
  paytmSaveForward,
  paytmFetchForwardCode,
  paytmTestLatestEmail,
  transaction,
  transactionApi,
  saveThemeConfig,
  manageCoupons,
  managePaymentLinks,
  manageRefunds,
  rotateApiKey,
  saveSecurityConfig,
  testWebhook,
  withdrawFunds,
  getCustomersList,
  simulateSandboxPayment,
  getAnalyticsSummary,
  bharatpeSendOtp,
  bharatpeRefreshCaptcha,
  bharatpeVerifyOtp,
  bharatpeSaveUpi,
  bharatpeDisconnect,
  setActiveProvider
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

router.get("/login", unauth, loginPage);
router.post("/login", unauth, recaptcha, login);

// 2FA Login Challenge Routes (no recaptcha needed; gated by signed upay_2fa_pending cookie)
router.post("/2fa/verify-totp", verifyLoginTotp);
router.post("/2fa/passkey-options", loginPasskeyOptions);
router.post("/2fa/verify-passkey", verifyLoginPasskey);
router.post("/2fa/cancel", cancelLogin2FA);

router.get("/verify", verifyPage);
router.post("/verify", verify);
router.get("/logout", logout);
router.post("/logout", (req, res) => {
  res.clearCookie("session", { path: "/" });
  res.clearCookie(PENDING_2FA_COOKIE, { path: "/" });
  res.json({ status: true, redirect: "/user/login" });
});
router.post("/SignInWithGoogle", SignIn);
router.get("/reset/:token", reset);
router.use("/register", recaptcha);
router.post("/register", register);
router.post("/reset-password-action", updatePassword);
router.use("/resend-otp", resendOtp);
router.post("/resend-otp", resend);

// Authenticated Admin Dashboard & SPA API Endpoints
router.use("/dashboard", auth);
router.get("/dashboard", dashboard);
router.get("/dashboard/transections", transections);
router.get("/dashboard/paytm", paytmconf);
router.post("/dashboard/paytm", paytmcnf);
router.post("/dashboard/paytm/extract-qr", paytmExtractQr);
router.get("/dashboard/paytm/gmail/auth", paytmGmailAuth);
router.get("/dashboard/paytm/gmail/callback", paytmGmailCallback);
router.post("/dashboard/paytm/gmail/disconnect", paytmGmailDisconnect);
router.post("/dashboard/paytm/gmail/save-imap", paytmSaveImap);
router.post("/dashboard/paytm/gmail/save-forward", paytmSaveForward);
router.post("/dashboard/paytm/gmail/forward-code", paytmFetchForwardCode);
router.post("/dashboard/paytm/gmail/test-latest", paytmTestLatestEmail);
router.post("/dashboard/provider", setActiveProvider);
router.post("/dashboard/bharatpe/send-otp", bharatpeSendOtp);
router.post("/dashboard/bharatpe/refresh-captcha", bharatpeRefreshCaptcha);
router.post("/dashboard/bharatpe/verify-otp", bharatpeVerifyOtp);
router.post("/dashboard/bharatpe/save-upi", bharatpeSaveUpi);
router.post("/dashboard/bharatpe/disconnect", bharatpeDisconnect);
router.get("/dashboard/balance", balance);
router.post("/dashboard/bank", bank);
router.get("/dashboard/transaction/:upaytr", transaction);
router.get("/dashboard/api/transaction/:upaytr", transactionApi);
router.post("/dashboard/profile", profile);
router.post("/dashboard/logo", updateLogo);
router.post("/dashboard/callback", callback);

// Admin Panel APIs (Zero Page Reload)
router.post("/dashboard/theme-config", saveThemeConfig);
router.post("/dashboard/coupons", manageCoupons);
router.get("/dashboard/payment-links", managePaymentLinks);
router.post("/dashboard/payment-links", managePaymentLinks);
router.post("/dashboard/refunds", manageRefunds);
router.post("/dashboard/rotate-api-key", rotateApiKey);
router.post("/dashboard/security", saveSecurityConfig);
router.post("/dashboard/test-webhook", testWebhook);
router.post("/dashboard/withdraw", withdrawFunds);
router.get("/dashboard/customers", getCustomersList);
router.post("/dashboard/simulate-payment", simulateSandboxPayment);
router.get("/dashboard/analytics", getAnalyticsSummary);

// Two-Factor Authentication (Authenticator App + Passkeys + Trusted Devices)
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
router.use("/forgot-password/submit", recaptcha);
router.use("/forgot-password/submit", sendResetMail);

export default router;
