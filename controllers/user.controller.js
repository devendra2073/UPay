import bcrypt from "bcryptjs";
import crypto from "crypto";
import QRCode from "qrcode";
import mailer from "../utils/mailer.js";
import parser from "../utils/templateParser.js";
import upload from "../utils/cloud.js";
import payment from "../schema/payment.model.js";
import client from "../schema/clientModel.js";
import banks from "../utils/getBanks.js";
import jwt from "jsonwebtoken";
import user from "../schema/user.model.js";
import {
  encryptToken,
  extractUpiFromQrImage,
  parseUpiUri,
  isPaytmEmailVerificationReady,
  decryptToken
} from "../utils/paytmGmail.js";
import {
  testImapConnection,
  fetchLatestPaytmEmailViaImap
} from "../utils/paytmImap.js";
import { DEFAULT_UPI_APPS, mergeUpiAppsConfig } from "../utils/upiAppsCatalog.js";
import {
  asCleanString,
  getTrustedBaseUrl,
  isSafeExternalUrl,
  isSafeRedirectUrl,
  safeJsonForScript
} from "../utils/security.js";

const ORDER_QR_TTL_MS = 5 * 60 * 1000;
import {
  JWT_SECRET,
  PENDING_2FA_COOKIE,
  PENDING_2FA_TTL_MS,
  SESSION_DEFAULT_TTL_MS,
  SESSION_REMEMBER_TTL_MS,
  getCookieOptions,
  isTwoFactorActive,
  findValidTrustedDevice,
  signShortToken
} from "../utils/twoFactor.js";

export const genMID = (len = 8) => {
  let uid = "";
  const list = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0", "A", "B", "C", "D", "E", "F", "G", "H", "K", "J"];
  for (let i = 0; i < len; i++) {
    const index = Math.floor(Math.random() * list.length);
    uid += list[index];
  }
  return uid;
};

export const register = async (req, res) => {
  try {
    const firstname = asCleanString(req.body?.firstname, 80);
    const lastname = asCleanString(req.body?.lastname, 80);
    const email = asCleanString(req.body?.email, 160).toLowerCase();
    const password = asCleanString(req.body?.password, 128);
    if (!email || !email.includes("@")) return res.json({ status: false, message: "Invalid Email Address" });
    const check = await user.findOne({ email });
    if (check) return res.json({ status: false, success: false, message: "Email already exists. Kindly login" });
    if (!firstname) return res.json({ status: false, message: "Invalid Firstname" });
    if (!lastname) return res.json({ status: false, message: "Invalid Lastname" });
    if (!password || password.length < 8) return res.json({ status: false, message: "Password should be at least 8 characters" });

    const MID = genMID();
    const api = crypto.randomBytes(16).toString("hex");
    const hashedPassword = await bcrypt.hash(password, 10);
    const activationotp = crypto.randomInt(100000, 1000000);

    const usr = new user({
      firstname,
      lastname,
      email,
      MID,
      api,
      activationotp,
      activationotpexpireat: Date.now() + 10 * 60 * 1000,
      company: `${firstname} Enterprises`,
      password: hashedPassword
    });

    const token = jwt.sign({ MID, email }, JWT_SECRET(), { expiresIn: "24h" });
    await usr.save();

    try {
      const html = await parser("otp", { firstname, otp: activationotp });
      await mailer({ email, firstname, html, subject: "OTP for UPay Account Activation" });
    } catch (mailErr) {
      console.warn("Mail send warning:", mailErr.message);
    }

    res.cookie("session", token, getCookieOptions(req, SESSION_DEFAULT_TTL_MS));
    return res.json({ status: true, message: "Registration successful", redirect: "/user/verify" });
  } catch (e) {
    return res.json({ status: false, message: "Registration failed" });
  }
};

export const loginPage = (req, res) => {
  res.render("login");
};

export const login = async (req, res) => {
  try {
    const email = asCleanString(req.body?.email, 160).toLowerCase();
    const password = asCleanString(req.body?.password, 128);
    const remember = req.body?.remember;
    if (!email || !password) return res.json({ status: false, message: "Invalid email or password" });
    const rememberBool = Boolean(remember && remember !== "false" && remember !== "off");
    const data = await user.findOne({ email });
    if (!data) return res.json({ status: false, message: "Invalid email or password" });
    const passcheck = await bcrypt.compare(password, data.password || "");
    if (!passcheck) return res.json({ status: false, message: "Invalid email or password" });

    if (!data.emailverified) {
      const verifyToken = jwt.sign({ MID: data.MID, email }, JWT_SECRET(), { expiresIn: "24h" });
      res.cookie("session", verifyToken, getCookieOptions(req, SESSION_DEFAULT_TTL_MS));
      return res.json({ status: false, rdr: "/user/verify", message: "Please verify your account" });
    }

    // Check Two-Factor Authentication (off by default)
    if (isTwoFactorActive(data)) {
      const trustedDevice = findValidTrustedDevice(data, req);
      if (trustedDevice) {
        trustedDevice.lastUsedAt = new Date();
        await data.save();
        const token = jwt.sign({ MID: data.MID, email }, JWT_SECRET(), {
          expiresIn: rememberBool ? "30d" : "24h"
        });
        res.cookie(
          "session",
          token,
          getCookieOptions(req, rememberBool ? SESSION_REMEMBER_TTL_MS : SESSION_DEFAULT_TTL_MS)
        );
        return res.json({
          status: true,
          message: "Login successful (Trusted Device)",
          redirect: "/user/dashboard"
        });
      }

      // Require 2FA challenge before issuing session cookie
      const pendingToken = signShortToken(
        {
          MID: data.MID,
          email: data.email,
          remember: rememberBool,
          purpose: "2fa_login"
        },
        "5m"
      );
      res.cookie(PENDING_2FA_COOKIE, pendingToken, getCookieOptions(req, PENDING_2FA_TTL_MS));
      return res.json({
        status: true,
        requires2FA: true,
        remember: rememberBool,
        methods: {
          app: Boolean(data.twoFactor?.appEnabled && data.twoFactor?.totpSecret),
          passkey: Array.isArray(data.twoFactor?.passkeys) && data.twoFactor.passkeys.length > 0
        },
        message: "Two-Factor Authentication required"
      });
    }

    const token = jwt.sign({ MID: data.MID, email }, JWT_SECRET(), {
      expiresIn: rememberBool ? "30d" : "24h"
    });
    res.cookie(
      "session",
      token,
      getCookieOptions(req, rememberBool ? SESSION_REMEMBER_TTL_MS : SESSION_DEFAULT_TTL_MS)
    );
    return res.json({ status: true, message: "Login successful", redirect: "/user/dashboard" });
  } catch (e) {
    return res.json({ status: false, message: "Login failed" });
  }
};

export const verify = async (req, res) => {
  try {
    const { session } = req.cookies;
    if (!session) return res.json({ status: false, message: "Token expired or invalid" });
    const info = jwt.verify(session, JWT_SECRET());
    if (!info) return res.json({ status: false, message: "Token expired or invalid" });

    const usr = await user.findOne({ MID: info.MID, email: info.email });
    if (!usr) return res.json({ status: false, message: "User doesn't exist. Contact support" });
    if (usr.emailverified) return res.json({ status: true, message: "Already verified" });

    if (usr.activationotpexpireat && usr.activationotpexpireat < Date.now()) {
      return res.json({ status: false, message: "OTP has expired. Please request a new OTP." });
    }

    const otp = asCleanString(req.body?.otp, 10);
    const expected = String(usr.activationotp || "");
    if (
      otp.length === 6 &&
      expected.length === 6 &&
      crypto.timingSafeEqual(Buffer.from(otp), Buffer.from(expected))
    ) {
      usr.emailverified = true;
      usr.activationotp = -1;
      usr.activationotpexpireat = 0;
      await usr.save();
      return res.json({ status: true, message: "Identity Verified!" });
    }
    return res.json({ status: false, message: "Invalid 6-digit OTP" });
  } catch (e) {
    return res.json({ status: false, message: "Verification failed" });
  }
};

export const verifyPage = async (req, res) => {
  try {
    const { session } = req.cookies;
    if (!session) return res.redirect("/user/login");
    const info = jwt.verify(session, JWT_SECRET());
    if (!info) return res.redirect("/user/login");

    const usr = await user.findOne({ MID: info.MID, email: info.email });
    if (!usr) {
      res.clearCookie("session");
      return res.redirect("/user/login");
    }
    if (usr.emailverified) return res.redirect(301, "/user/dashboard");
    return res.render("verify");
  } catch (e) {
    return res.redirect("/user/login");
  }
};

export const dashboard = async (req, res) => {
  const list = await banks();
  const upiAppsCatalog = mergeUpiAppsConfig(req.user?.checkoutConfig?.upiApps);
  res.render("dashboard", {
    user: req.user,
    list: Array.isArray(list) ? list : [],
    upiAppsCatalog
  });
};

export const bank = async (req, res) => {
  try {
    if (!req.user) return res.json({ status: false, message: "Unauthorized" });
    const usr = await user.findOne({ email: req.user.email });
    if (!usr) return res.json({ status: false, message: "Account not found" });

    let { account, bank: bankName, ifsc, holder } = req.body;
    account = String(account || "").trim();
    ifsc = String(ifsc || "").trim().toUpperCase();
    bankName = String(bankName || "").trim();
    const tholder = String(holder || "").trim();

    if (!account || !bankName || !ifsc || !tholder) {
      return res.json({ status: false, message: "Please enter all required bank details" });
    }
    if (ifsc.length !== 11) return res.json({ status: false, message: "IFSC Code must be 11 characters" });
    if (account.length < 9) return res.json({ status: false, message: "Invalid Bank Account Number" });

    const blist = await banks();
    const matchedBank = Array.isArray(blist) ? blist.find((bnk) => bnk.name === bankName) : null;
    const logo = matchedBank?.icon || "/assets/bank.jpeg";

    usr.bank = {
      bank: bankName,
      account,
      ifsc,
      holder: tholder,
      logo
    };
    await usr.save();
    return res.json({ status: true, message: "Settlement Bank Rails Updated!", bank: usr.bank });
  } catch (e) {
    return res.json({ status: false, message: "Could not save bank details" });
  }
};

export const transections = async (req, res) => {
  try {
    if (!req.user) return res.json({ status: false, message: "Unauthorized" });
    const MID = req.user.MID;
    const filter = { MID };
    if (req.query.status === "PAID") filter.isPaid = true;
    else if (req.query.status === "PENDING") filter.isPaid = false;
    else if (req.query.status === "DISPUTED") filter["dispute.raised"] = true;
    else if (!req.query.all) filter.isPaid = true;

    const trans = await payment
      .find(filter)
      .select(
        "order amount baseAmount discountAmount tipAmount feeAmount utr submittedUtr mode upaytr MID isPaid status redirect customerName customerEmail customerPhone customerNote created_at paymentDate selectedTheme feedback dispute -_id"
      )
      .sort({ _id: -1 })
      .limit(200);
    return res.json(trans);
  } catch (e) {
    return res.json([]);
  }
};

export const balance = async (req, res) => {
  const usr = await user.findOne({ email: req.user.email });
  return res.json({ status: true, wallet: usr ? usr.wallet : 0 });
};

export const profile = async (req, res) => {
  try {
    let { company, firstname, lastname, mobile } = req.body;
    company = String(company || "").trim();
    firstname = String(firstname || "").trim();
    lastname = String(lastname || "").trim();
    const nm = String(mobile || "").replace(/\s+/g, "").replace(/^\+91/, "").trim();

    if (!firstname || !lastname || !company || !nm) {
      return res.json({ status: false, message: "Please fill in all profile fields" });
    }
    if (nm.length < 10 || nm.length > 13) {
      return res.json({ status: false, message: "Invalid 10-digit Mobile Number" });
    }
    const usr = await user.findOne({ email: req.user.email });
    usr.mobile = nm;
    usr.firstname = firstname;
    usr.lastname = lastname;
    usr.company = company;
    await usr.save();
    return res.json({ status: true, message: "Merchant Profile Updated!", user: { firstname, lastname, company, mobile: nm } });
  } catch (e) {
    return res.json({ status: false, message: "Failed to update profile" });
  }
};

// Admin Feature: Change Merchant Logo / Profile Picture
export const updateLogo = async (req, res) => {
  try {
    const { image } = req.body;
    if (!image || typeof image !== "string") {
      return res.json({ status: false, message: "Please select a valid image or logo URL" });
    }

    let finalLogoUrl = image.trim();
    if (finalLogoUrl.startsWith("data:image/") && process.env.my_cloud_name && process.env.my_key && process.env.my_secret) {
      try {
        const base64Data = finalLogoUrl.split(",")[1];
        if (base64Data) {
          const buff = Buffer.from(base64Data, "base64");
          const uploaded = await upload(buff);
          if (uploaded && uploaded.secure_url) {
            finalLogoUrl = uploaded.secure_url;
          }
        }
      } catch (cloudErr) {
        console.warn("Cloudinary logo upload fallback to inline data URI:", cloudErr.message);
      }
    }

    const usr = await user.findOneAndUpdate(
      { email: req.user.email },
      { $set: { pic: finalLogoUrl } },
      { new: true }
    );

    // Also update logo on unpaid orders for this merchant so checkout pages reflect new logo immediately
    await payment.updateMany({ MID: usr.MID, isPaid: false }, { $set: { logo: finalLogoUrl } });

    return res.json({
      status: true,
      pic: finalLogoUrl,
      message: "Merchant Logo & Profile Picture Updated!"
    });
  } catch (e) {
    console.error("updateLogo error:", e);
    return res.status(500).json({ status: false, message: "Failed to update logo" });
  }
};

export const callback = async (req, res) => {
  try {
    const cbUrl = asCleanString(req.body?.callback, 1000);
    const redirect = asCleanString(req.body?.redirect, 1000);
    if (cbUrl && !isSafeExternalUrl(cbUrl)) {
      return res.json({ status: false, message: "Invalid or blocked Callback URL (must be public HTTP/HTTPS)" });
    }
    if (redirect && !isSafeRedirectUrl(redirect)) {
      return res.json({ status: false, message: "Invalid Redirect URL" });
    }
    const usr = await user.findOne({ email: req.user.email });
    usr.callback = cbUrl;
    usr.redirect = redirect || "/pay/thanks";
    await usr.save();
    return res.json({ status: true, message: "API Webhook & Redirect Endpoints Deployed!" });
  } catch (e) {
    return res.json({ status: false, message: "Something went wrong" });
  }
};

// Admin Feature 1: Save Payment Page Theme Studio, Payment Methods & Checkout Experience Config
export const saveThemeConfig = async (req, res) => {
  try {
    const usr = await user.findOne({ email: req.user.email });
    if (!usr) return res.json({ status: false, message: "Merchant not found" });

    const {
      defaultTheme,
      allowCustomerThemeChange,
      allowCustomTheme,
      customTheme,
      tagline,
      enableTips,
      enableCoupons,
      enableSplitBill,
      passFeeToCustomer,
      convenienceFeePercent,
      supportEmail,
      supportWhatsapp,
      paymentMethods,
      upiApps
    } = req.body || {};

    const allowedThemes = new Set(["upay2", "midnight", "emerald", "gold", "ocean", "rose", "monochrome", "custom"]);
    const rawTheme = asCleanString(defaultTheme || usr.checkoutConfig?.defaultTheme || "upay2", 30).toLowerCase();
    const resolvedTheme = allowedThemes.has(rawTheme) ? rawTheme : "upay2";

    const existingPm = usr.checkoutConfig?.paymentMethods || {};
    const incomingPm = paymentMethods && typeof paymentMethods === "object" ? paymentMethods : {};
    const resolvedPaymentMethods = {
      upiApps: incomingPm.upiApps !== undefined ? Boolean(incomingPm.upiApps) : (existingPm.upiApps !== false),
      upiQr: incomingPm.upiQr !== undefined ? Boolean(incomingPm.upiQr) : (existingPm.upiQr !== false),
      cards: incomingPm.cards !== undefined ? Boolean(incomingPm.cards) : (existingPm.cards !== false),
      netbanking: incomingPm.netbanking !== undefined ? Boolean(incomingPm.netbanking) : (existingPm.netbanking !== false),
      wallet: incomingPm.wallet !== undefined ? Boolean(incomingPm.wallet) : Boolean(existingPm.wallet),
      crypto: incomingPm.crypto !== undefined ? Boolean(incomingPm.crypto) : Boolean(existingPm.crypto)
    };

    let resolvedUpiApps = Array.isArray(usr.checkoutConfig?.upiApps) ? usr.checkoutConfig.upiApps : [];
    if (Array.isArray(upiApps)) {
      const validIds = new Set(DEFAULT_UPI_APPS.map((a) => a.id));
      resolvedUpiApps = upiApps
        .filter((item) => item && validIds.has(String(item.id)))
        .map((item) => ({
          id: String(item.id),
          enabled: Boolean(item.enabled),
          recommended: Boolean(item.enabled) ? Boolean(item.recommended) : false
        }));
    }

    usr.checkoutConfig = {
      defaultTheme: resolvedTheme,
      allowCustomerThemeChange: allowCustomerThemeChange !== undefined ? Boolean(allowCustomerThemeChange) : false,
      allowCustomTheme: allowCustomTheme !== undefined ? Boolean(allowCustomTheme) : true,
      customTheme: {
        primary: asCleanString(customTheme?.primary || usr.checkoutConfig?.customTheme?.primary || "#0760F0", 20),
        secondary: asCleanString(customTheme?.secondary || usr.checkoutConfig?.customTheme?.secondary || "#2B5AE2", 20),
        surface: asCleanString(customTheme?.surface || usr.checkoutConfig?.customTheme?.surface || "#ffffff", 20),
        background: asCleanString(customTheme?.background || usr.checkoutConfig?.customTheme?.background || "#F4F6FA", 20),
        text: asCleanString(customTheme?.text || usr.checkoutConfig?.customTheme?.text || "#0A1128", 20),
        radius: asCleanString(customTheme?.radius || usr.checkoutConfig?.customTheme?.radius || "18px", 12)
      },
      tagline: tagline !== undefined ? asCleanString(tagline, 120) : (usr.checkoutConfig?.tagline || "UPay Trusted Business"),
      enableTips: enableTips !== undefined ? Boolean(enableTips) : true,
      enableCoupons: enableCoupons !== undefined ? Boolean(enableCoupons) : true,
      enableSplitBill: enableSplitBill !== undefined ? Boolean(enableSplitBill) : true,
      passFeeToCustomer: passFeeToCustomer !== undefined ? Boolean(passFeeToCustomer) : false,
      convenienceFeePercent: Math.min(10, Math.max(0, parseFloat(convenienceFeePercent || 0) || 0)),
      supportEmail: asCleanString(supportEmail || "", 120),
      supportWhatsapp: asCleanString(supportWhatsapp || "", 30),
      paymentMethods: resolvedPaymentMethods,
      upiApps: resolvedUpiApps
    };

    usr.markModified("checkoutConfig");
    await usr.save();

    // Propagate updated default theme to active unpaid orders immediately
    await payment.updateMany({ MID: usr.MID, isPaid: false }, { $set: { selectedTheme: resolvedTheme } });

    return res.json({
      status: true,
      message: "Payment Page Settings, Theme, Methods & UPI Apps Saved!",
      checkoutConfig: usr.checkoutConfig,
      upiApps: mergeUpiAppsConfig(usr.checkoutConfig.upiApps)
    });
  } catch (e) {
    console.error("saveThemeConfig error:", e);
    return res.status(500).json({ status: false, message: "Failed to save payment page configuration" });
  }
};

// Admin Feature 2: Manage Discount Coupons (Create / Toggle / Delete)
export const manageCoupons = async (req, res) => {
  try {
    const usr = await user.findOne({ email: req.user.email });
    const { action, code, type, value, minOrder, maxDiscount } = req.body;

    if (action === "CREATE") {
      const cleanCode = String(code || "").trim().toUpperCase();
      if (!cleanCode || !value) {
        return res.json({ status: false, message: "Coupon code and discount value are required" });
      }
      usr.coupons = (usr.coupons || []).filter((c) => c.code !== cleanCode);
      usr.coupons.unshift({
        code: cleanCode,
        type: type === "FLAT" ? "FLAT" : "PERCENT",
        value: Number(value),
        minOrder: Number(minOrder || 0),
        maxDiscount: Number(maxDiscount || 500),
        active: true
      });
      await usr.save();
      return res.json({ status: true, message: `Coupon ${cleanCode} created!`, coupons: usr.coupons });
    }

    if (action === "TOGGLE") {
      const target = usr.coupons.find((c) => c.code === code);
      if (target) target.active = !target.active;
      await usr.save();
      return res.json({ status: true, message: `Coupon ${code} updated`, coupons: usr.coupons });
    }

    if (action === "DELETE") {
      usr.coupons = usr.coupons.filter((c) => c.code !== code);
      await usr.save();
      return res.json({ status: true, message: `Coupon ${code} deleted`, coupons: usr.coupons });
    }

    return res.json({ status: true, coupons: usr.coupons || [] });
  } catch (e) {
    return res.status(500).json({ status: false, message: "Coupon operation failed" });
  }
};

const escapeHtmlText = (str = "") =>
  String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const isValidEmailAddress = (email = "") => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim());

// Helper to enrich payment links with live order details (UTR, status, customer info, link open & email tracking)
const enrichPaymentLinks = async (usr) => {
  const links = usr.paymentLinks || [];
  const orderIds = links.map((l) => l.orderId).filter(Boolean);
  const orders = await payment.find({ MID: usr.MID, order: { $in: orderIds } }).lean();
  const orderMap = new Map(orders.map((o) => [o.order, o]));

  return links.map((l) => {
    const plain = l.toObject ? l.toObject() : l;
    const ord = orderMap.get(plain.orderId) || {};
    const openCount = Math.max(Number(plain.openCount || 0), Number(ord.linkOpenCount || 0), Number(plain.clicks || 0));
    const opened = Boolean(plain.opened || ord.linkOpened || openCount > 0);
    const openedAtRaw = plain.openedAt || ord.linkOpenedAt || null;
    const lastOpenedAtRaw = plain.lastOpenedAt || ord.linkLastOpenedAt || openedAtRaw;
    const emailSentCount = Math.max(Number(plain.emailSentCount || 0), Number(ord.emailSentCount || 0));
    const emailSentAtRaw = plain.emailSentAt || ord.emailSentAt || null;
    const emailSent = Boolean(plain.emailSent || emailSentCount > 0 || emailSentAtRaw);
    const resolvedCustomerName = plain.customerName || ord.customerName || plain.title;
    const resolvedCustomerEmail = plain.customerEmail || (ord.customerEmail && ord.customerEmail !== "Not Given" ? ord.customerEmail : "");
    const resolvedCustomerMobile = plain.customerMobile || (ord.customerPhone && ord.customerPhone !== "Not Given" ? ord.customerPhone : "Not Given");

    return {
      ...plain,
      redirect: "/pay/thanks",
      isPaid: Boolean(ord.isPaid),
      orderStatus: ord.status || (ord.isPaid ? "PAID" : "PENDING"),
      utr: ord.utr || "",
      submittedUtr: ord.submittedUtr || "",
      upaytr: ord.upaytr || "",
      customerName: resolvedCustomerName,
      customerEmail: resolvedCustomerEmail,
      customerMobile: resolvedCustomerMobile,
      customerPhone: resolvedCustomerMobile,
      customerNote: ord.customerNote || plain.description || "",
      finalAmount: ord.amount || plain.amount,
      discountAmount: ord.discountAmount || 0,
      tipAmount: ord.tipAmount || 0,
      opened,
      openCount,
      openedAt: openedAtRaw ? new Date(openedAtRaw).toLocaleString() : null,
      openedAtIso: openedAtRaw ? new Date(openedAtRaw).toISOString() : null,
      lastOpenedAt: lastOpenedAtRaw ? new Date(lastOpenedAtRaw).toLocaleString() : null,
      lastOpenedSource: plain.lastOpenedSource || ord.linkLastOpenedSource || "",
      lastOpenedIp: plain.lastOpenedIp || "",
      emailSent,
      emailSentCount,
      emailSentAt: emailSentAtRaw ? new Date(emailSentAtRaw).toLocaleString() : null,
      lastEmailTo: plain.lastEmailTo || resolvedCustomerEmail,
      paymentDate: ord.paymentDate ? new Date(ord.paymentDate).toLocaleString() : null,
      orderCreatedAt: ord.created_at ? new Date(ord.created_at).toLocaleString() : new Date(plain.createdAt).toLocaleString(),
      dispute: ord.dispute || { raised: false, status: "NONE" }
    };
  });
};

const sendBeautifulPaymentLinkEmail = async ({ req, usr, linkDoc, overrideEmail = "" }) => {
  const targetEmail = asCleanString(overrideEmail || linkDoc.customerEmail || "", 160).toLowerCase();
  if (!targetEmail || !isValidEmailAddress(targetEmail)) {
    return { ok: false, message: "Valid customer email is required to send payment link email." };
  }
  if (!process.env.EMAIL || !process.env.GOOGLE_APP_PASSWORD) {
    return {
      ok: false,
      message: "Email service is not configured on the server (missing EMAIL or GOOGLE_APP_PASSWORD env vars)."
    };
  }

  const baseUrl = getTrustedBaseUrl(req) || "https://u-pay-seven.vercel.app";
  const payUrl = `${baseUrl}/pay/${encodeURIComponent(linkDoc.orderId)}?src=email`;
  const merchantName = usr.company || `${usr.firstname || "UPay"} Merchant`;
  const merchantLogo =
    usr.pic ||
    `https://ui-avatars.com/api/?background=0760F0&color=fff&size=128&name=${encodeURIComponent(merchantName)}`;
  const customerName = asCleanString(linkDoc.customerName || linkDoc.title || "Valued Customer", 120);
  const customerMobile = asCleanString(linkDoc.customerMobile || "Not Provided", 30) || "Not Provided";
  const formattedAmount = Number(linkDoc.amount || 0).toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
  const description = asCleanString(linkDoc.description || "Secure UPI payment request", 300);
  const supportEmail = asCleanString(usr.checkoutConfig?.supportEmail || usr.email || process.env.EMAIL, 160);
  const createdDate = new Date(linkDoc.createdAt || Date.now()).toLocaleString("en-IN", {
    dateStyle: "medium",
    timeStyle: "short"
  });

  const html = await parser("paymentLink", {
    merchant_name: escapeHtmlText(merchantName),
    merchant_logo: merchantLogo,
    customer_name: escapeHtmlText(customerName),
    customer_email: escapeHtmlText(targetEmail),
    customer_mobile: escapeHtmlText(customerMobile),
    amount: formattedAmount,
    title: escapeHtmlText(linkDoc.title || "Payment Request"),
    description: escapeHtmlText(description),
    order_id: escapeHtmlText(linkDoc.orderId || ""),
    link_id: escapeHtmlText(linkDoc.linkId || ""),
    created_date: escapeHtmlText(createdDate),
    support_email: escapeHtmlText(supportEmail),
    pay_url: payUrl
  });

  if (html === -5 || !html) {
    return { ok: false, message: "Could not load payment link email template." };
  }

  const subject = `Payment Request of ₹${formattedAmount} from ${merchantName} (${linkDoc.title})`;
  const text = `Hi ${customerName},\n\n${merchantName} has sent you a secure payment request of ₹${formattedAmount} for ${linkDoc.title}.\n\nPay securely here: ${payUrl}\nOrder ID: ${linkDoc.orderId}\n`;

  await mailer({
    firstname: customerName,
    email: targetEmail,
    subject,
    html,
    text
  });

  const now = new Date();
  linkDoc.emailSent = true;
  linkDoc.emailSentAt = now;
  linkDoc.emailSentCount = Number(linkDoc.emailSentCount || 0) + 1;
  linkDoc.lastEmailTo = targetEmail;
  if (!linkDoc.customerEmail) linkDoc.customerEmail = targetEmail;
  await usr.save();

  if (linkDoc.orderId) {
    await payment.updateOne(
      { order: linkDoc.orderId, MID: usr.MID },
      {
        $set: { emailSentAt: now },
        $inc: { emailSentCount: 1 },
        $push: {
          auditEvents: {
            $each: [
              {
                event: "PAYMENT_LINK_EMAILED",
                detail: `Payment link email sent to ${targetEmail}`,
                ip: "",
                at: now
              }
            ],
            $slice: -30
          }
        }
      }
    );
  }

  return { ok: true, targetEmail };
};

// Admin Feature 3: Manage Shareable Payment Links & Quick Collect (Always Redirects to /pay/thanks + Full Order Details)
export const managePaymentLinks = async (req, res) => {
  try {
    const usr = await user.findOne({ email: req.user.email });
    const {
      action,
      title,
      amount,
      description,
      linkId,
      customerName,
      customerEmail,
      customerMobile,
      customerPhone,
      sendEmailNow
    } = req.body || {};

    if (action === "CREATE") {
      const cleanTitle = asCleanString(title, 140);
      const amt = parseFloat(amount);
      const cleanCustomerName = asCleanString(customerName, 120);
      const cleanCustomerEmail = asCleanString(customerEmail, 160).toLowerCase();
      const cleanCustomerMobile = asCleanString(customerMobile || customerPhone || "", 30);
      const cleanDescription = asCleanString(description || "", 300);

      if (!cleanTitle || !amt || amt <= 0) {
        return res.json({ status: false, message: "Please provide a valid title and amount" });
      }
      if (!cleanCustomerName) {
        return res.json({ status: false, message: "Please enter customer name" });
      }
      if (!cleanCustomerEmail || !isValidEmailAddress(cleanCustomerEmail)) {
        return res.json({ status: false, message: "Please enter a valid customer email address" });
      }
      if (!cleanCustomerMobile || cleanCustomerMobile.replace(/\D/g, "").length < 7) {
        return res.json({ status: false, message: "Please enter a valid customer mobile number" });
      }

      const orderId = `ORDER${Date.now()}${Math.floor(Math.random() * 900 + 100)}`;
      const upaytr = crypto.randomBytes(10).toString("hex");
      const newLinkId = `PL-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;
      const logo = usr.pic || `https://ui-avatars.com/api/?background=5f259f&color=fff&size=128&name=${encodeURIComponent(usr.company)}`;

      const finalAmt = amt;
      const uniqueOffset = 0;
      const expiresAt = new Date(Date.now() + ORDER_QR_TTL_MS);

      if (!usr.paytm?.UPI) {
        return res.json({ status: false, message: "Paytm UPI ID is not configured. Enter your UPI ID or upload Paytm QR in Dashboard." });
      }
      if (!isPaytmEmailVerificationReady(usr.paytm)) {
        return res.json({ status: false, message: "Paytm Gmail App Password (IMAP) is not connected. Configure your 16-digit App Password in Dashboard." });
      }

      // Admin-created Payment Links are manual payments and MUST always redirect to /pay/thanks
      const payOrder = new payment({
        order: orderId,
        logo,
        baseAmount: amt,
        amount: finalAmt,
        uniqueAmountOffset: uniqueOffset,
        provider: "PAYTM",
        MID: usr.MID,
        mode: "PAYMENT LINK",
        company: usr.company,
        redirect: "/pay/thanks",
        callback: usr.callback,
        customerName: cleanCustomerName,
        customerEmail: cleanCustomerEmail,
        customerPhone: cleanCustomerMobile,
        customerNote: cleanDescription || cleanTitle,
        upaytr,
        expiresAt,
        paytm: {
          MID: usr.paytm?.MID || process.env.mid,
          UPI: usr.paytm?.UPI || process.env.upi
        },
        selectedTheme: usr.checkoutConfig?.defaultTheme || "upay2"
      });
      await payOrder.save();

      const payUrl = `/pay/${orderId}`;
      usr.paymentLinks.unshift({
        linkId: newLinkId,
        title: cleanTitle,
        amount: amt,
        description: cleanDescription,
        customerName: cleanCustomerName,
        customerEmail: cleanCustomerEmail,
        customerMobile: cleanCustomerMobile,
        orderId,
        url: payUrl,
        redirect: "/pay/thanks",
        active: true,
        clicks: 0,
        opened: false,
        openedAt: null,
        lastOpenedAt: null,
        openCount: 0,
        emailSent: false,
        emailSentAt: null,
        emailSentCount: 0,
        lastEmailTo: ""
      });
      await usr.save();

      let message = "Payment Link Created with customer details!";
      const shouldSendNow = sendEmailNow === true || sendEmailNow === "true" || sendEmailNow === "on";
      if (shouldSendNow) {
        try {
          const emailRes = await sendBeautifulPaymentLinkEmail({
            req,
            usr,
            linkDoc: usr.paymentLinks[0]
          });
          if (emailRes.ok) {
            message = `Payment Link Created & email sent to ${emailRes.targetEmail}!`;
          } else {
            message = `Payment Link Created, but email failed: ${emailRes.message}`;
          }
        } catch (mailErr) {
          console.error("Auto-send payment link email error:", mailErr);
          message = "Payment Link Created, but email could not be sent right now. You can retry with the Send Email button.";
        }
      }

      const enriched = await enrichPaymentLinks(usr);
      return res.json({
        status: true,
        message,
        paymentLinks: enriched,
        createdLink: enriched[0]
      });
    }

    if (action === "SEND_EMAIL") {
      const cleanLinkId = asCleanString(linkId, 60);
      const linkDoc = (usr.paymentLinks || []).find((l) => l.linkId === cleanLinkId);
      if (!linkDoc) {
        return res.json({ status: false, message: "Payment link not found" });
      }
      const emailResult = await sendBeautifulPaymentLinkEmail({
        req,
        usr,
        linkDoc,
        overrideEmail: customerEmail || ""
      });
      if (!emailResult.ok) {
        return res.json({ status: false, message: emailResult.message });
      }
      const enriched = await enrichPaymentLinks(usr);
      return res.json({
        status: true,
        message: `Payment link email sent to ${emailResult.targetEmail}`,
        paymentLinks: enriched
      });
    }

    if (action === "DELETE") {
      usr.paymentLinks = (usr.paymentLinks || []).filter((l) => l.linkId !== linkId);
      await usr.save();
      const enriched = await enrichPaymentLinks(usr);
      return res.json({ status: true, message: "Payment Link Removed", paymentLinks: enriched });
    }

    const enriched = await enrichPaymentLinks(usr);
    return res.json({ status: true, paymentLinks: enriched });
  } catch (e) {
    console.error("managePaymentLinks error:", e);
    return res.status(500).json({ status: false, message: "Payment link error" });
  }
};

export const sendPaymentLinkEmail = async (req, res) => {
  req.body = { ...(req.body || {}), action: "SEND_EMAIL" };
  return managePaymentLinks(req, res);
};

// Admin Feature 4: Refunds & Dispute Resolution Center (Manual Admin Intervention Required)
export const manageRefunds = async (req, res) => {
  try {
    const { action, order, resolutionNote } = req.body;
    const MID = req.user.MID;

    if (action === "LIST") {
      const items = await payment
        .find({
          MID,
          $or: [{ "dispute.raised": true }, { status: { $in: ["REFUND_REQUESTED", "REFUNDED"] } }, { submittedUtr: { $ne: "" } }]
        })
        .sort({ _id: -1 })
        .limit(50);
      return res.json({ status: true, items });
    }

    const tx = await payment.findOne({ MID, order });
    if (!tx) return res.json({ status: false, message: "Transaction not found" });

    if (action === "REFUND") {
      if (tx.status === "REFUNDED") {
        return res.json({ status: false, message: `Order ${order} is already refunded` });
      }
      const wasPaid = Boolean(tx.isPaid);
      tx.status = "REFUNDED";
      tx.dispute = {
        raised: tx.dispute?.raised || true,
        utr: tx.dispute?.utr || tx.submittedUtr || tx.utr || "",
        reason: tx.dispute?.reason || "Merchant initiated refund",
        screenshot: tx.dispute?.screenshot || "",
        status: "REFUNDED",
        adminNote: asCleanString(resolutionNote || "Refund approved and processed by Admin", 300),
        createdAt: tx.dispute?.createdAt || new Date()
      };
      await tx.save();
      if (wasPaid) {
        await user.updateOne({ MID }, { $inc: { wallet: -tx.amount } });
      }
      return res.json({ status: true, message: `Order ${order} marked as Refunded` });
    }

    if (action === "RESOLVE") {
      const verifiedUtr = tx.dispute?.utr || tx.submittedUtr || tx.utr || `ADM${Date.now().toString().slice(-9)}`;
      if (tx.dispute) {
        tx.dispute.status = "RESOLVED";
        tx.dispute.adminNote = resolutionNote || "Manually verified & approved by Admin";
      }
      if (!tx.isPaid) {
        tx.isPaid = true;
        tx.status = "PAID";
        tx.utr = verifiedUtr;
        tx.paymentDate = new Date();
        await user.updateOne({ MID }, { $inc: { wallet: tx.amount } });
      }
      await tx.save();
      return res.json({ status: true, message: `Order ${order} manually verified & settled (UTR: ${verifiedUtr})!` });
    }

    if (action === "REJECT") {
      if (tx.dispute) {
        tx.dispute.status = "REJECTED";
        tx.dispute.adminNote = resolutionNote || "Claim rejected after manual bank verification";
      }
      await tx.save();
      return res.json({ status: true, message: `Dispute on ${order} rejected by Admin` });
    }

    return res.json({ status: false, message: "Unknown action" });
  } catch (e) {
    return res.status(500).json({ status: false, message: "Refund operation failed" });
  }
};

// Admin Feature 5: One-Click API Secret Key Rotation
export const rotateApiKey = async (req, res) => {
  try {
    const newApi = crypto.randomBytes(16).toString("hex");
    const usr = await user.findOneAndUpdate(
      { email: req.user.email },
      { $set: { api: newApi } },
      { new: true }
    );
    return res.json({
      status: true,
      api: usr.api,
      message: "API Secret Key rotated! Update your backend env immediately."
    });
  } catch (e) {
    return res.status(500).json({ status: false, message: "Key rotation failed" });
  }
};

// Admin Feature 6: Save Security & Operational Controls
export const saveSecurityConfig = async (req, res) => {
  try {
    const {
      maintenanceMode,
      ipWhitelist,
      minOrderAmount,
      maxOrderAmount,
      autoSettleEnabled,
      autoSettleThreshold
    } = req.body;

    const usr = await user.findOne({ email: req.user.email });
    usr.securityConfig = {
      maintenanceMode: Boolean(maintenanceMode),
      ipWhitelist: String(ipWhitelist || "").trim(),
      minOrderAmount: Math.max(1, Number(minOrderAmount || 1)),
      maxOrderAmount: Math.max(10, Number(maxOrderAmount || 100000)),
      autoSettleEnabled: Boolean(autoSettleEnabled),
      autoSettleThreshold: Math.max(100, Number(autoSettleThreshold || 5000))
    };
    await usr.save();
    return res.json({
      status: true,
      message: "Security & Risk Controls Updated!",
      securityConfig: usr.securityConfig
    });
  } catch (e) {
    return res.status(500).json({ status: false, message: "Failed to save security controls" });
  }
};

// Admin Feature 7: Live Webhook Simulator & HMAC Debugger
export const testWebhook = async (req, res) => {
  try {
    const usr = await user.findOne({ email: req.user.email });
    const targetUrl = req.body.callback || usr.callback;
    const samplePayload = {
      ORDERID: `ORDER_TEST_${Date.now()}`,
      amount: Number(req.body.amount || 499),
      UTR: `412890${Math.floor(100000 + Math.random() * 899999)}`,
      status: "SUCCESS"
    };
    const signature = crypto
      .createHmac("sha256", usr.api)
      .update(JSON.stringify(samplePayload))
      .digest("hex");

    const signedBody = { ...samplePayload, signature };

    if (!targetUrl || !isSafeExternalUrl(targetUrl)) {
      return res.json({
        status: true,
        simulatedOnly: true,
        httpStatus: 200,
        latencyMs: 18,
        payload: signedBody,
        message: "HMAC-SHA256 Payload generated (Configure a live HTTPS URL to dispatch)"
      });
    }

    const start = Date.now();
    try {
      const resp = await fetch(targetUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-UPay-Signature": signature },
        body: JSON.stringify(signedBody),
        signal: AbortSignal.timeout(4000)
      });
      const latencyMs = Date.now() - start;
      return res.json({
        status: true,
        httpStatus: resp.status,
        latencyMs,
        payload: signedBody,
        message: `Webhook delivered (${resp.status}) in ${latencyMs}ms`
      });
    } catch (netErr) {
      const latencyMs = Date.now() - start;
      return res.json({
        status: true,
        httpStatus: 502,
        latencyMs,
        payload: signedBody,
        message: `Signed payload generated (Endpoint unreachable: ${netErr.message})`
      });
    }
  } catch (e) {
    return res.status(500).json({ status: false, message: "Webhook test error" });
  }
};

// Admin Feature 8: Instant Settlement / Bank Withdrawal API
export const withdrawFunds = async (req, res) => {
  try {
    const usr = await user.findOne({ email: req.user.email });
    if (!usr || !usr.bank || !usr.bank.account) {
      return res.json({ status: false, message: "Please configure your Settlement Bank Account first" });
    }
    const amount = Number(parseFloat(req.body?.amount || usr.wallet || 0).toFixed(2));
    const mode = asCleanString(req.body?.mode || "IMPS", 20);
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.json({ status: false, message: "Invalid withdrawal amount" });
    }

    const wid = `SETL-${Date.now().toString().slice(-6)}`;
    const updated = await user.findOneAndUpdate(
      { email: req.user.email, wallet: { $gte: amount } },
      {
        $inc: { wallet: -amount },
        $push: {
          withdrawals: {
            $each: [
              {
                wid,
                amount,
                bankName: usr.bank.bank,
                accountLast4: usr.bank.account.slice(-4),
                mode,
                status: "COMPLETED",
                createdAt: new Date()
              }
            ],
            $position: 0
          }
        }
      },
      { new: true }
    );

    if (!updated) {
      return res.json({ status: false, message: "Insufficient settlement balance" });
    }

    return res.json({
      status: true,
      message: `₹${amount.toLocaleString("en-IN")} settled via ${mode} to ${usr.bank.bank} (••${usr.bank.account.slice(-4)})`,
      wallet: Number(updated.wallet.toFixed(2)),
      withdrawals: updated.withdrawals
    });
  } catch (e) {
    return res.status(500).json({ status: false, message: "Settlement request failed" });
  }
};

// Admin Feature 9: Customer Directory & Loyalty Insights API
export const getCustomersList = async (req, res) => {
  try {
    const MID = req.user.MID;
    const orders = await payment.find({ MID }).sort({ _id: -1 }).limit(300);
    const map = new Map();

    for (const o of orders) {
      const key = (o.customerEmail && o.customerEmail !== "Not Given" ? o.customerEmail : o.customerName) || "Guest";
      if (!map.has(key)) {
        map.set(key, {
          name: o.customerName || "Guest Customer",
          email: o.customerEmail || "Not Given",
          phone: o.customerPhone || "Not Given",
          totalSpend: 0,
          txCount: 0,
          paidCount: 0,
          lastOrder: o.created_at,
          lastRating: 0
        });
      }
      const entry = map.get(key);
      entry.txCount++;
      if (o.isPaid) {
        entry.totalSpend = Number((entry.totalSpend + (o.amount || 0)).toFixed(2));
        entry.paidCount++;
      }
      if (o.feedback?.rating) entry.lastRating = o.feedback.rating;
    }

    return res.json({ status: true, customers: Array.from(map.values()) });
  } catch (e) {
    return res.json({ status: false, customers: [] });
  }
};

// Admin Feature 10: Sandbox Payment Simulator
export const simulateSandboxPayment = async (req, res) => {
  try {
    const { order } = req.body;
    const MID = req.user.MID;
    const tx = await payment.findOne({ MID, order });
    if (!tx) return res.json({ status: false, message: "Order not found" });
    if (tx.isPaid) return res.json({ status: true, message: "Order is already marked as Paid", utr: tx.utr });

    const mockUtr = `4190${Math.floor(10000000 + Math.random() * 89999999)}`;
    tx.isPaid = true;
    tx.status = "PAID";
    tx.utr = mockUtr;
    tx.paymentDate = new Date();
    await tx.save();

    const usr = await user.findOneAndUpdate({ MID }, { $inc: { wallet: tx.amount } }, { new: true });

    return res.json({
      status: true,
      message: `Order ${order} simulated as PAID (UTR: ${mockUtr})!`,
      utr: mockUtr,
      wallet: usr?.wallet || 0
    });
  } catch (e) {
    return res.status(500).json({ status: false, message: "Simulation failed" });
  }
};

// Admin Feature 11: Real-Time Analytics Summary & Multi-Chart Data (100% DB-backed)
export const getAnalyticsSummary = async (req, res) => {
  try {
    const MID = req.user.MID;
    const range = String(req.query.range || "30D").toUpperCase();
    const statusFilter = String(req.query.status || "ALL").toUpperCase();
    const modeFilter = String(req.query.mode || "ALL").toUpperCase();

    const now = new Date();
    let daysBack = 30;
    if (range === "7D") daysBack = 7;
    else if (range === "14D") daysBack = 14;
    else if (range === "30D") daysBack = 30;
    else if (range === "90D") daysBack = 90;
    else if (range === "12M" || range === "365D") daysBack = 365;
    else if (range === "ALL") daysBack = 3650;

    const rangeStart = new Date(now);
    rangeStart.setHours(0, 0, 0, 0);
    rangeStart.setDate(rangeStart.getDate() - (daysBack - 1));

    // Fetch all merchant payments for full-history monthly & mode discovery, lean for speed
    const [allMerchantTx, usr] = await Promise.all([
      payment
        .find({ MID })
        .select("amount baseAmount discountAmount tipAmount feeAmount isPaid status mode created_at paymentDate expiresAt dispute feedback")
        .sort({ created_at: 1 })
        .lean(),
      user.findOne({ email: req.user.email }).select("withdrawals wallet").lean()
    ]);

    // Distinct payment modes available for filter dropdown
    const availableModes = Array.from(
      new Set(allMerchantTx.map((t) => (t.mode || "UPI").trim().toUpperCase()).filter(Boolean))
    );

    // Helper to normalize effective status
    const getEffectiveStatus = (t) => {
      if (t.status === "REFUNDED" || t.status === "REFUND_REQUESTED") return t.status;
      if (t.isPaid || t.status === "PAID") return "PAID";
      if (t.status === "FAILED") return "FAILED";
      return "PENDING";
    };

    // Apply range, status, and mode filters
    const filteredTx = allMerchantTx.filter((t) => {
      const created = t.created_at ? new Date(t.created_at) : null;
      if (range !== "ALL" && created && created < rangeStart) return false;
      const effStatus = getEffectiveStatus(t);
      if (statusFilter !== "ALL") {
        if (statusFilter === "REFUNDED" && effStatus !== "REFUNDED" && effStatus !== "REFUND_REQUESTED") return false;
        else if (statusFilter !== "REFUNDED" && effStatus !== statusFilter) return false;
      }
      const tMode = (t.mode || "UPI").trim().toUpperCase();
      if (modeFilter !== "ALL" && tMode !== modeFilter) return false;
      return true;
    });

    // Core KPIs (100% real)
    let totalVolume = 0;
    let paidCount = 0;
    let pendingCount = 0;
    let failedCount = 0;
    let expiredPendingCount = 0;
    let refundRequestedCount = 0;
    let refundedCount = 0;
    let disputedCount = 0;
    let totalTips = 0;
    let totalDiscounts = 0;
    let totalFees = 0;

    for (const t of filteredTx) {
      const eff = getEffectiveStatus(t);
      const amt = Number(t.amount || 0);
      if (eff === "PAID") {
        totalVolume += amt;
        paidCount++;
        totalTips += Number(t.tipAmount || 0);
        totalDiscounts += Number(t.discountAmount || 0);
        totalFees += Number(t.feeAmount || 0);
      } else if (eff === "FAILED") {
        failedCount++;
      } else if (eff === "REFUND_REQUESTED") {
        refundRequestedCount++;
      } else if (eff === "REFUNDED") {
        refundedCount++;
      } else {
        pendingCount++;
        if (t.expiresAt && new Date(t.expiresAt) < now) {
          expiredPendingCount++;
        }
      }
      if (t.dispute?.raised) disputedCount++;
    }

    totalVolume = Number(totalVolume.toFixed(2));
    const totalOrders = filteredTx.length;
    const avgTicket = paidCount > 0 ? Number((totalVolume / paidCount).toFixed(2)) : 0;
    const conversionRate = totalOrders > 0 ? Number(((paidCount / totalOrders) * 100).toFixed(1)) : 0;
    const failureRate = totalOrders > 0 ? Number((((failedCount + expiredPendingCount) / totalOrders) * 100).toFixed(1)) : 0;

    // 1. DAILY STATISTICS (Continuous day-by-day series)
    const dailyWindowDays = range === "ALL" ? 30 : Math.min(daysBack, 90);
    const dailyStart = new Date(now);
    dailyStart.setHours(0, 0, 0, 0);
    dailyStart.setDate(dailyStart.getDate() - (dailyWindowDays - 1));

    const dailyMap = new Map();
    for (let i = 0; i < dailyWindowDays; i++) {
      const d = new Date(dailyStart);
      d.setDate(dailyStart.getDate() + i);
      const key = d.toISOString().slice(0, 10);
      const label = d.toLocaleDateString("en-IN", { day: "2-digit", month: "short" });
      dailyMap.set(key, { label, volume: 0, paidCount: 0, failedCount: 0, pendingCount: 0 });
    }

    for (const t of filteredTx) {
      if (!t.created_at) continue;
      const key = new Date(t.created_at).toISOString().slice(0, 10);
      const bucket = dailyMap.get(key);
      if (!bucket) continue;
      const eff = getEffectiveStatus(t);
      if (eff === "PAID") {
        bucket.volume = Number((bucket.volume + Number(t.amount || 0)).toFixed(2));
        bucket.paidCount++;
      } else if (eff === "FAILED") {
        bucket.failedCount++;
      } else if (eff === "PENDING") {
        bucket.pendingCount++;
      }
    }

    const dailyLabels = [];
    const dailyVolume = [];
    const dailyPaidCount = [];
    const dailyFailedCount = [];
    const dailyPendingCount = [];
    for (const b of dailyMap.values()) {
      dailyLabels.push(b.label);
      dailyVolume.push(b.volume);
      dailyPaidCount.push(b.paidCount);
      dailyFailedCount.push(b.failedCount);
      dailyPendingCount.push(b.pendingCount);
    }

    // 2. MONTHLY STATISTICS (Last 12 Months: Gross Volume, Withdrawals/Settlements, Refunds)
    const monthlyMap = new Map();
    for (let m = 11; m >= 0; m--) {
      const d = new Date(now.getFullYear(), now.getMonth() - m, 1);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
      const label = d.toLocaleDateString("en-IN", { month: "short", year: "2-digit" });
      monthlyMap.set(key, { label, paidVolume: 0, withdrawnVolume: 0, refundedVolume: 0, txCount: 0 });
    }

    for (const t of allMerchantTx) {
      if (!t.created_at) continue;
      const tMode = (t.mode || "UPI").trim().toUpperCase();
      if (modeFilter !== "ALL" && tMode !== modeFilter) continue;
      const d = new Date(t.created_at);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
      const bucket = monthlyMap.get(key);
      if (!bucket) continue;
      const eff = getEffectiveStatus(t);
      bucket.txCount++;
      if (eff === "PAID") bucket.paidVolume = Number((bucket.paidVolume + Number(t.amount || 0)).toFixed(2));
      else if (eff === "REFUNDED" || eff === "REFUND_REQUESTED") {
        bucket.refundedVolume = Number((bucket.refundedVolume + Number(t.amount || 0)).toFixed(2));
      }
    }

    const withdrawals = usr?.withdrawals || [];
    let totalWithdrawn = 0;
    for (const w of withdrawals) {
      if (!w.createdAt) continue;
      const wd = new Date(w.createdAt);
      if (range === "ALL" || wd >= rangeStart) {
        totalWithdrawn += Number(w.amount || 0);
      }
      const key = `${wd.getFullYear()}-${String(wd.getMonth() + 1).padStart(2, "0")}`;
      const bucket = monthlyMap.get(key);
      if (bucket && w.status === "COMPLETED") {
        bucket.withdrawnVolume = Number((bucket.withdrawnVolume + Number(w.amount || 0)).toFixed(2));
      }
    }
    totalWithdrawn = Number(totalWithdrawn.toFixed(2));

    const monthlyLabels = [];
    const monthlyPaidVolume = [];
    const monthlyWithdrawnVolume = [];
    const monthlyRefundedVolume = [];
    const monthlyTxCount = [];
    for (const b of monthlyMap.values()) {
      monthlyLabels.push(b.label);
      monthlyPaidVolume.push(b.paidVolume);
      monthlyWithdrawnVolume.push(b.withdrawnVolume);
      monthlyRefundedVolume.push(b.refundedVolume);
      monthlyTxCount.push(b.txCount);
    }

    // 3. DELIVERY & FAILURE BREAKDOWN
    const deliveryBreakdown = {
      labels: ["Paid / Delivered", "Pending", "Failed", "Refunded / Req"],
      counts: [paidCount, pendingCount, failedCount, refundedCount + refundRequestedCount]
    };

    const failureDiagnostics = {
      labels: ["Failed Orders", "Expired Unpaid", "Active Pending", "Disputes Raised", "Refunds"],
      counts: [
        failedCount,
        expiredPendingCount,
        Math.max(0, pendingCount - expiredPendingCount),
        disputedCount,
        refundedCount + refundRequestedCount
      ]
    };

    // 4. PAYMENT MODE & TICKET SIZE DISTRIBUTION
    const modeStatsMap = new Map();
    const ticketBuckets = [0, 0, 0, 0]; // <100, 100-500, 500-2000, 2000+
    for (const t of filteredTx) {
      const mName = (t.mode || "UPI").trim().toUpperCase();
      if (!modeStatsMap.has(mName)) modeStatsMap.set(mName, { count: 0, volume: 0 });
      const ms = modeStatsMap.get(mName);
      ms.count++;
      if (getEffectiveStatus(t) === "PAID") {
        const amt = Number(t.amount || 0);
        ms.volume = Number((ms.volume + amt).toFixed(2));
        if (amt < 100) ticketBuckets[0]++;
        else if (amt <= 500) ticketBuckets[1]++;
        else if (amt <= 2000) ticketBuckets[2]++;
        else ticketBuckets[3]++;
      }
    }

    const modeLabels = Array.from(modeStatsMap.keys());
    const modeCounts = modeLabels.map((k) => modeStatsMap.get(k).count);
    const modeVolumes = modeLabels.map((k) => modeStatsMap.get(k).volume);

    // 5. HOURLY VELOCITY (IST 00:00 - 23:00)
    const hourlyPaid = new Array(24).fill(0);
    const hourlyFailed = new Array(24).fill(0);
    for (const t of filteredTx) {
      if (!t.created_at) continue;
      const istStr = new Date(t.created_at).toLocaleString("en-US", { timeZone: "Asia/Kolkata", hour: "numeric", hour12: false });
      const hr = Math.min(23, Math.max(0, parseInt(istStr, 10) % 24));
      const eff = getEffectiveStatus(t);
      if (eff === "PAID") hourlyPaid[hr]++;
      else if (eff === "FAILED" || eff === "PENDING") hourlyFailed[hr]++;
    }
    const hourlyLabels = Array.from({ length: 24 }, (_, i) => `${String(i).padStart(2, "0")}:00`);

    return res.json({
      status: true,
      range,
      filters: { status: statusFilter, mode: modeFilter, availableModes },
      kpis: {
        totalVolume,
        totalOrders,
        paidCount,
        pendingCount,
        failedCount,
        expiredPendingCount,
        refundedCount: refundedCount + refundRequestedCount,
        disputedCount,
        avgTicket,
        conversionRate,
        failureRate,
        totalWithdrawn,
        totalTips: Number(totalTips.toFixed(2)),
        totalDiscounts: Number(totalDiscounts.toFixed(2)),
        totalFees: Number(totalFees.toFixed(2))
      },
      daily: {
        labels: dailyLabels,
        volume: dailyVolume,
        paidCount: dailyPaidCount,
        failedCount: dailyFailedCount,
        pendingCount: dailyPendingCount
      },
      monthly: {
        labels: monthlyLabels,
        paidVolume: monthlyPaidVolume,
        withdrawnVolume: monthlyWithdrawnVolume,
        refundedVolume: monthlyRefundedVolume,
        txCount: monthlyTxCount
      },
      deliveryBreakdown,
      failureDiagnostics,
      modeDistribution: {
        labels: modeLabels,
        counts: modeCounts,
        volumes: modeVolumes
      },
      ticketDistribution: {
        labels: ["< ₹100", "₹100 – ₹500", "₹500 – ₹2,000", "₹2,000+"],
        counts: ticketBuckets
      },
      hourlyVelocity: {
        labels: hourlyLabels,
        paid: hourlyPaid,
        nonPaid: hourlyFailed
      }
    });
  } catch (e) {
    console.error("getAnalyticsSummary error:", e);
    return res.status(500).json({ status: false, message: "Analytics aggregation failed" });
  }
};

export const forgot = (req, res) => {
  res.render("forgot");
};

export const sendResetMail = async (req, res) => {
  try {
    const email = asCleanString(req.body?.email, 160).toLowerCase();
    if (!email) return res.json({ status: false, message: "Missing Details" });
    const usr = await user.findOne({ email });
    if (!usr) return res.json({ status: false, message: "Account not found" });
    usr.resettokenexpireat = Date.now() + 60 * 60 * 1000;
    const token = crypto.randomBytes(25).toString("hex");
    const hostUrl = getTrustedBaseUrl(req);
    const link = `${hostUrl}/user/reset/${token}`;
    usr.resettoken = token;
    const html = await parser("reset", { firstname: usr.firstname, link });
    await mailer({ email: usr.email, firstname: usr.firstname, html, subject: "Reset your UPay 2.0 password" });
    await usr.save();
    return res.json({ status: true, message: "Recovery link sent to your email!" });
  } catch (e) {
    return res.json({ status: false, message: "Could not send recovery email" });
  }
};

export const reset = async (req, res) => {
  const { token } = req.params;
  if (!token) return res.render("invalid");
  const usr = await user.findOne({ resettoken: token });
  if (!usr) return res.render("invalid");
  if (usr.resettokenexpireat > Date.now()) {
    const data = jwt.sign({ token }, JWT_SECRET(), { expiresIn: "1h" });
    return res.render("reset",{ data });
  }
  return res.render("invalid");
};

export const updatePassword = async (req, res) => {
  try {
    const { password, confirmPassword, token } = req.body;
    const wantsJson = req.headers["content-type"]?.includes("application/json") || req.headers.accept?.includes("application/json");
    if (!password || !confirmPassword || !token) {
      return wantsJson ? res.json({ status: false, message: "Missing required fields" }) : res.render("wrong");
    }
    if (password.length < 8) {
      return res.json({ status: false, message: "Password must be at least 8 characters" });
    }
    if (password !== confirmPassword) {
      return res.json({ status: false, message: "Passwords do not match" });
    }
    const decode = jwt.verify(token, JWT_SECRET());
    if (!decode) return wantsJson ? res.json({ status: false, message: "Token expired" }) : res.render("wrong");

    const usr = await user.findOne({ resettoken: decode.token });
    if (!usr) return wantsJson ? res.json({ status: false, message: "Invalid reset token" }) : res.render("wrong");

    if (usr.resettokenexpireat > Date.now()) {
      usr.resettokenexpireat = 0;
      usr.resettoken = "";
      usr.password = await bcrypt.hash(password, 10);
      await usr.save();
      if (wantsJson) {
        return res.json({ status: true, message: "Password updated successfully!", redirect: "/user/login" });
      }
      return res.render("passupdated");
    }
    return wantsJson ? res.json({ status: false, message: "Reset token expired" }) : res.render("wrong");
  } catch (e) {
    return res.json({ status: false, message: "Could not update password" });
  }
};

export const resend = async (req, res) => {
  try {
    const { email } = req.user;
    if (!email) return res.json({ status: false, message: "Unauthorized" });
    const usr = await user.findOne({ email });
    if (!usr) return res.json({ status: false, message: "Unauthorized" });
    const activationotp = 100000 + Math.floor(Math.random() * 900000);
    usr.activationotp = activationotp;
    usr.activationotpexpireat = Date.now() + 600000;
    const { firstname } = usr;
    const html = await parser("otp", { firstname, otp: usr.activationotp });
    await mailer({ email, firstname, html, subject: "OTP for UPay 2.0 Account Activation" });
    await usr.save();
    const firstp = usr.email.split("@")[0];
    const msk = `${firstp.slice(0, 3)}xxxxx${firstp.slice(-1)}`;
    const maskmail = `${msk}@${usr.email.split("@")[1]}`;
    return res.json({ status: true, message: `OTP sent to ${maskmail}` });
  } catch (e) {
    return res.json({ status: false, message: "Failed to resend OTP" });
  }
};

export const logout = async (req, res) => {
  res.clearCookie("session", { path: "/" });
  res.clearCookie(PENDING_2FA_COOKIE, { path: "/" });
  res.status(301).redirect("/user/login");
};

export const paytmconf = async (req, res) => {
  return res.render("paytmconf", {
    paytm: req.user?.paytm,
  });
};

// Helper to build structured, real audit payload (zero fabricated fallback data)
const buildAuditPayload = (order, clientInfo, merchantDoc) => {
  const c = clientInfo || {};
  const dev = c.device || {};
  const osInfo = c.os || {};
  const br = c.browser || {};
  const scr = c.screen || {};
  const net = c.network || {};
  const loc = c.location || {};
  const env = c.environment || {};

  // Build real lifecycle timeline from auditEvents + client interactions
  const events = [];
  if (Array.isArray(order.auditEvents) && order.auditEvents.length > 0) {
    for (const ev of order.auditEvents) {
      events.push({
        event: ev.event,
        detail: ev.detail || "",
        ip: ev.ip || "",
        at: ev.at || order.created_at
      });
    }
  } else {
    events.push({
      event: "ORDER_CREATED",
      detail: `Order initialized (${order.mode || "UPI"}) for ₹${Number(order.amount || 0).toFixed(2)}`,
      ip: c.ip || "",
      at: order.created_at
    });
    if (order.isPaid && order.paymentDate) {
      events.push({
        event: "PAYMENT_VERIFIED",
        detail: `Payment confirmed (UTR: ${order.utr || "Verified"})`,
        ip: c.ip || "",
        at: order.paymentDate
      });
    }
  }

  // Compute transparent risk signals from real telemetry
  let riskScore = 100;
  const riskFlags = [];
  if (net.isProxy) {
    riskScore -= 25;
    riskFlags.push("Proxy / VPN Detected");
  }
  if (net.isHosting) {
    riskScore -= 20;
    riskFlags.push("Datacenter / Hosting IP");
  }
  if (br.webdriver) {
    riskScore -= 30;
    riskFlags.push("Automated Browser (WebDriver)");
  }
  if (loc.timezone && loc.clientTimezone && loc.timezone !== "Unknown" && loc.clientTimezone !== "Unknown" && loc.timezone !== loc.clientTimezone) {
    riskScore -= 15;
    riskFlags.push(`Timezone Mismatch (IP: ${loc.timezone} vs Device: ${loc.clientTimezone})`);
  }
  if (order.dispute?.raised) {
    riskScore -= 15;
    riskFlags.push(`Dispute ${order.dispute.status || "OPEN"}`);
  }
  riskScore = Math.max(5, Math.min(100, riskScore));
  const riskLabel = riskScore >= 80 ? "Low Risk" : riskScore >= 50 ? "Medium Risk" : "High Risk";

  return {
    status: true,
    hasClientTelemetry: Boolean(clientInfo),
    amount: order.amount,
    baseAmount: order.baseAmount || order.amount,
    discountAmount: order.discountAmount || 0,
    tipAmount: order.tipAmount || 0,
    feeAmount: order.feeAmount || 0,
    order: order.order,
    mode: order.mode || "UPI",
    redirect: order.redirect || "/pay/thanks",
    utr: order.utr || order.submittedUtr || "Pending",
    submittedUtr: order.submittedUtr || "",
    isPaid: Boolean(order.isPaid),
    orderStatus: order.status || (order.isPaid ? "PAID" : "PENDING"),
    payment_date: order.paymentDate ? new Date(order.paymentDate).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) : "Awaiting Settlement",
    created_at: new Date(order.created_at).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }),
    customerName: order.customerName || "Not Given",
    customerEmail: order.customerEmail || "Not Given",
    customerPhone: order.customerPhone || "Not Given",
    customerNote: order.customerNote || "",
    merchant: order.company || merchantDoc?.company || "Merchant",
    provider: order.provider || "PAYTM",
    upi: order.paytm?.UPI || merchantDoc?.paytm?.UPI || "Not Configured",
    payerUpi: order.upi_address || "",
    settlementBank: merchantDoc?.bank?.bank
      ? `${merchantDoc.bank.bank} •••• ${String(merchantDoc.bank.account || "").slice(-4)}`
      : (order.paytm?.UPI || "Direct UPI Settlement"),
    upaytr: order.upaytr,
    feedback: order.feedback || {},
    dispute: order.dispute || {},
    risk: {
      score: riskScore,
      label: riskLabel,
      flags: riskFlags
    },
    telemetry: {
      ip: c.ip || "Not Captured Yet",
      forwardedIps: c.forwardedIps || "",
      userAgent: c.userAgent || "",
      acceptLanguage: c.acceptLanguage || "",
      referrer: c.referrer || "",
      protocol: c.protocol || "https",
      isSecure: c.isSecure !== false,
      deviceType: dev.type || "Unknown",
      deviceBrand: dev.brand || "Unknown",
      deviceModel: dev.model || "Unknown",
      platform: dev.platform || "Unknown",
      cpuArch: dev.cpuArch || "Unknown",
      hardwareConcurrency: dev.hardwareConcurrency ?? null,
      deviceMemoryGb: dev.deviceMemoryGb ?? null,
      maxTouchPoints: dev.maxTouchPoints ?? null,
      osName: osInfo.name || "Unknown",
      osVersion: osInfo.version || "",
      browserName: br.name || "Unknown",
      browserVersion: br.version || "",
      browserEngine: br.engine || "Unknown",
      language: br.language || "Unknown",
      languages: Array.isArray(br.languages) ? br.languages : [],
      cookieEnabled: br.cookieEnabled ?? null,
      doNotTrack: br.doNotTrack || "Unknown",
      pdfViewerEnabled: br.pdfViewerEnabled ?? null,
      webdriver: br.webdriver ?? null,
      screenWidth: scr.width ?? null,
      screenHeight: scr.height ?? null,
      availWidth: scr.availWidth ?? null,
      availHeight: scr.availHeight ?? null,
      viewportWidth: scr.viewportWidth ?? null,
      viewportHeight: scr.viewportHeight ?? null,
      colorDepth: scr.colorDepth ?? null,
      pixelRatio: scr.pixelRatio ?? null,
      orientation: scr.orientation || "Unknown",
      isp: net.isp || loc.isp || "Unknown",
      org: net.org || "Unknown",
      asn: net.asn || "Unknown",
      effectiveType: net.effectiveType || "Unknown",
      downlinkMbps: net.downlinkMbps ?? null,
      rttMs: net.rttMs ?? null,
      saveData: net.saveData ?? null,
      online: net.online ?? null,
      isProxy: net.isProxy ?? null,
      isHosting: net.isHosting ?? null,
      isMobileNet: net.isMobileNet ?? null,
      country: loc.country || "Unknown",
      countryCode: loc.countryCode || "",
      region: loc.region || "Unknown",
      city: loc.city || "Unknown",
      zip: loc.zip || "",
      lat: loc.latitude ?? null,
      longt: loc.longitude ?? null,
      timezone: loc.timezone || "Unknown",
      clientTimezone: loc.clientTimezone || "Unknown",
      utcOffsetMinutes: loc.utcOffsetMinutes ?? null,
      colorScheme: env.colorScheme || "Unknown",
      reducedMotion: env.reducedMotion ?? null,
      entryUrl: env.entryUrl || "",
      pageLoadMs: env.pageLoadMs ?? null,
      sessionHash: env.sessionHash || "",
      visitCount: env.visitCount || 0,
      lastSeenAt: env.lastSeenAt ? new Date(env.lastSeenAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) : ""
    },
    interactions: Array.isArray(c.interactions) ? c.interactions : [],
    auditEvents: events
  };
};

// Admin Feature 12: JSON Transaction Telemetry API (100% Real Telemetry)
export const transactionApi = async (req, res) => {
  try {
    const MID = req.user.MID;
    const upaytr = asCleanString(req.params?.upaytr, 80);
    const order = await payment.findOne({ MID, upaytr }).lean();
    if (!order) return res.status(404).json({ status: false, message: "Order not found" });

    const clientInfo = await client.findOne({ upaytr }).lean();
    return res.json(buildAuditPayload(order, clientInfo, req.user));
  } catch (e) {
    return res.status(500).json({ status: false, message: "Error fetching transaction telemetry" });
  }
};

export const transaction = async (req, res) => {
  try {
    const MID = req.user.MID;
    const upaytr = asCleanString(req.params?.upaytr, 80);
    const order = await payment.findOne({ MID, upaytr }).lean();
    if (!order) return res.status(404).send("Order not found");
    const clientInfo = await client.findOne({ upaytr }).lean();
    const auditPayload = buildAuditPayload(order, clientInfo, req.user);

    return res.render("transactioninfo", {
      auditPayload,
      safeAuditJson: safeJsonForScript(auditPayload),
      upaytr
    });
  } catch (e) {
    return res.status(500).send("Unable to load transaction audit");
  }
};

// Admin Feature 13: Real-Time Live Monitoring Snapshot (Zero Page Reload)
const buildLiveSnapshot = async (usr) => {
  const MID = usr.MID;
  const now = new Date();
  const startOfDay = new Date(now);
  startOfDay.setHours(0, 0, 0, 0);

  const [freshUser, recentOrders, recentClients] = await Promise.all([
    user.findOne({ MID }).select("wallet").lean(),
    payment
      .find({ MID })
      .select("order upaytr amount baseAmount isPaid status mode utr submittedUtr customerName customerEmail customerPhone created_at paymentDate expiresAt dispute")
      .sort({ _id: -1 })
      .limit(25)
      .lean(),
    client
      .find({ MID })
      .sort({ updatedAt: -1 })
      .limit(15)
      .lean()
  ]);

  let paidToday = 0;
  let todayVolume = 0;
  let activePending = 0;
  let disputedOpen = 0;

  for (const o of recentOrders) {
    const created = o.created_at ? new Date(o.created_at) : null;
    if (o.isPaid) {
      if (created && created >= startOfDay) {
        paidToday += 1;
        todayVolume += Number(o.amount || 0);
      }
    } else if (o.status !== "EXPIRED" && (!o.expiresAt || new Date(o.expiresAt) > now)) {
      activePending += 1;
    }
    if (o.dispute?.raised && o.dispute?.status === "OPEN") {
      disputedOpen += 1;
    }
  }

  const orderMap = new Map(recentOrders.map((o) => [o.upaytr, o]));
  const liveSessions = recentClients.map((c) => {
    const ord = orderMap.get(c.upaytr);
    return {
      upaytr: c.upaytr,
      order: c.order || ord?.order || "",
      amount: ord?.amount || 0,
      orderStatus: ord ? (ord.isPaid ? "PAID" : ord.status || "PENDING") : "ACTIVE",
      ip: c.ip,
      city: c.location?.city || "Unknown",
      country: c.location?.country || "Unknown",
      isp: c.network?.isp || c.location?.isp || "Unknown",
      isProxy: Boolean(c.network?.isProxy),
      device: `${c.device?.brand !== "Unknown" ? c.device?.brand + " " : ""}${c.device?.model !== "Unknown" ? c.device?.model : c.device?.type || "Device"}`.trim(),
      os: `${c.os?.name || "Unknown"}${c.os?.version ? " " + c.os.version : ""}`,
      browser: `${c.browser?.name || "Unknown"}`,
      screen: c.screen?.width && c.screen?.height ? `${c.screen.width}×${c.screen.height}` : "",
      networkType: c.network?.effectiveType && c.network.effectiveType !== "Unknown" ? c.network.effectiveType : "",
      visitCount: c.environment?.visitCount || 1,
      lastAction: Array.isArray(c.interactions) && c.interactions.length ? c.interactions[c.interactions.length - 1].action : "CHECKOUT_OPENED",
      lastSeenAt: c.environment?.lastSeenAt || c.updatedAt || c.createdAt
    };
  });

  return {
    status: true,
    serverTime: now.toISOString(),
    wallet: Number((freshUser?.wallet || 0).toFixed(2)),
    metrics: {
      paidToday,
      todayVolume: Number(todayVolume.toFixed(2)),
      activePending,
      disputedOpen,
      activeClients: liveSessions.filter((s) => s.lastSeenAt && Date.now() - new Date(s.lastSeenAt).getTime() < 5 * 60 * 1000).length
    },
    recentOrders,
    liveSessions
  };
};

export const getLiveMonitorSnapshot = async (req, res) => {
  try {
    const snapshot = await buildLiveSnapshot(req.user);
    return res.json(snapshot);
  } catch (e) {
    return res.status(500).json({ status: false, message: "Live monitor unavailable" });
  }
};

export const streamLiveMonitor = async (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  if (typeof res.flushHeaders === "function") res.flushHeaders();

  let closed = false;
  const startedAt = Date.now();
  const MAX_STREAM_MS = 25000; // Safe for Vercel serverless; browser EventSource auto-reconnects seamlessly

  const pushSnapshot = async () => {
    if (closed) return;
    try {
      const snap = await buildLiveSnapshot(req.user);
      if (!closed) {
        res.write(`event: snapshot
data: ${JSON.stringify(snap)}

`);
      }
    } catch {
      // Ignore transient DB tick error
    }
    if (!closed && Date.now() - startedAt >= MAX_STREAM_MS) {
      closed = true;
      clearInterval(timer);
      res.end();
    }
  };

  await pushSnapshot();
  const timer = setInterval(pushSnapshot, 3500);

  req.on("close", () => {
    closed = true;
    clearInterval(timer);
  });
};

export const paytmcnf = async (req, res) => {
  try {
    let { MID, UPI, payeeName, fallbackUPI, autoFailover, qrImage } = req.body;

    // Allow direct QR upload during save if UPI wasn't typed manually
    if ((!UPI || !String(UPI).trim()) && qrImage) {
      try {
        const extracted = extractUpiFromQrImage(qrImage);
        UPI = extracted.upiId;
        if (!payeeName && extracted.payeeName) payeeName = extracted.payeeName;
        if (!MID && extracted.merchantCode) MID = extracted.merchantCode;
      } catch (qrErr) {
        return res.json({ status: false, message: qrErr.message || "Could not read UPI ID from QR code" });
      }
    }

    const parsedInput = parseUpiUri(UPI);
    const resolvedUpi = parsedInput?.upiId || String(UPI || "").trim();
    if (!resolvedUpi || !/^[a-zA-Z0-9._-]{2,256}@[a-zA-Z]{2,64}$/.test(resolvedUpi)) {
      return res.json({ status: false, message: "Please provide a valid Paytm UPI ID (or upload your Paytm QR code)" });
    }

    const usr = await user.findOne({ email: req.user.email });
    const existingGmail = usr.paytm?.gmail ? (usr.paytm.gmail.toObject ? usr.paytm.gmail.toObject() : usr.paytm.gmail) : undefined;
    const resolvedMid = String(MID || parsedInput?.merchantCode || usr.paytm?.MID || "").trim();
    const resolvedPayee = String(payeeName || parsedInput?.payeeName || usr.paytm?.payeeName || usr.company || "Merchant").trim();

    usr.paytm = {
      MID: resolvedMid,
      UPI: resolvedUpi,
      payeeName: resolvedPayee,
      fallbackUPI: (fallbackUPI || "").trim(),
      autoFailover: autoFailover !== undefined ? Boolean(autoFailover) : true,
      gmail: existingGmail || {
        email: "",
        appPassword: "",
        isConnected: false,
        connectedAt: null
      }
    };
    await usr.save();

    const upiData = `upi://pay?pa=${encodeURIComponent(resolvedUpi)}&pn=${encodeURIComponent(resolvedPayee)}&mode=02&purpose=00`;
    const qrDataUrl = await QRCode.toDataURL(upiData, { width: 260, margin: 2 });

    return res.json({
      status: true,
      qrDataUrl,
      paytm: {
        UPI: usr.paytm.UPI,
        MID: usr.paytm.MID,
        payeeName: usr.paytm.payeeName,
        fallbackUPI: usr.paytm.fallbackUPI,
        autoFailover: usr.paytm.autoFailover,
        gmailConnected: Boolean(usr.paytm.gmail?.isConnected),
        gmailEmail: usr.paytm.gmail?.email || ""
      },
      message: "Paytm UPI ID saved! Connect Paytm-registered Gmail to enable automatic email verification."
    });
  } catch (e) {
    console.error("paytmcnf error:", e);
    return res.status(500).json({ status: false, message: "Failed to configure Paytm UPI" });
  }
};

export const paytmExtractQr = async (req, res) => {
  try {
    const { qrImage } = req.body || {};
    if (!qrImage) {
      return res.json({ status: false, message: "Please select a Paytm QR code image" });
    }
    const extracted = extractUpiFromQrImage(qrImage);
    return res.json({
      status: true,
      upiId: extracted.upiId,
      payeeName: extracted.payeeName || "",
      merchantCode: extracted.merchantCode || "",
      message: `UPI ID extracted: ${extracted.upiId}`
    });
  } catch (err) {
    return res.json({ status: false, message: err.message || "Could not decode QR code" });
  }
};

export const paytmGmailDisconnect = async (req, res) => {
  try {
    const usr = await user.findOne({ email: req.user.email });
    if (!usr.paytm) usr.paytm = {};
    usr.paytm.gmail = {
      email: "",
      appPassword: "",
      isConnected: false,
      connectedAt: null
    };
    await usr.save();
    return res.json({
      status: true,
      message: "Paytm Gmail App Password disconnected."
    });
  } catch (err) {
    return res.status(500).json({ status: false, message: "Failed to disconnect Gmail" });
  }
};

export const paytmSaveImap = async (req, res) => {
  try {
    const gmailEmail = String(req.body?.email || "").trim().toLowerCase();
    const appPassword = String(req.body?.appPassword || "").replace(/\s+/g, "").trim();
    if (!gmailEmail || !gmailEmail.includes("@")) {
      return res.json({ status: false, message: "Please enter a valid Paytm-registered Gmail address" });
    }
    if (!appPassword || appPassword.length < 16) {
      return res.json({ status: false, message: "Please enter your 16-digit Google App Password" });
    }

    await testImapConnection({ email: gmailEmail, appPassword });

    const usr = await user.findOne({ email: req.user.email });
    if (!usr.paytm) usr.paytm = {};
    usr.paytm.gmail = {
      email: gmailEmail,
      appPassword: encryptToken(appPassword),
      isConnected: true,
      connectedAt: new Date()
    };
    await usr.save();

    return res.json({
      status: true,
      email: gmailEmail,
      message: `Gmail App Password connected for ${gmailEmail}! Paytm emails will now auto-verify.`
    });
  } catch (err) {
    console.warn("paytmSaveImap error:", err.message);
    return res.json({
      status: false,
      message: `IMAP login failed: ${err.message}. Check that 2-Step Verification is ON and use a valid 16-digit Google App Password.`
    });
  }
};

export const paytmTestLatestEmail = async (req, res) => {
  try {
    const usr = await user.findOne({ email: req.user.email });
    if (!isPaytmEmailVerificationReady(usr?.paytm)) {
      return res.json({ status: false, message: "Please connect your 16-digit Gmail App Password first." });
    }
    const g = usr.paytm.gmail;
    const latest = await fetchLatestPaytmEmailViaImap({
      email: g.email,
      appPassword: decryptToken(g.appPassword)
    });

    if (!latest?.found) {
      return res.json({ status: false, message: latest?.message || "No Paytm email found." });
    }

    return res.json({
      status: true,
      email: {
        orderId: latest.orderId || "(not detected)",
        amount: Number.isFinite(latest.amount) ? latest.amount : "(not detected)",
        sender: latest.senderEmail,
        isPaymentReceived: latest.isPaymentReceived,
        payer: latest.payer || "",
        subject: latest.subject || "",
        receivedAt: latest.receivedAt
      },
      message: `Latest Paytm email parsed! Order: ${latest.orderId || "N/A"} • ₹${latest.amount ?? "?"}`
    });
  } catch (err) {
    return res.json({ status: false, message: `Email check failed: ${err.message}` });
  }
};

// Admin Feature: Configure In-Market UPI Apps (Enable / Disable / Recommended)
export const saveUpiAppsConfig = async (req, res) => {
  try {
    const usr = await user.findOne({ email: req.user.email });
    if (!usr) return res.status(404).json({ status: false, message: "Merchant not found" });

    const incoming = Array.isArray(req.body?.upiApps) ? req.body.upiApps : [];
    const validIds = new Set(DEFAULT_UPI_APPS.map((a) => a.id));
    const sanitized = [];

    for (const item of incoming) {
      if (!item || !validIds.has(String(item.id))) continue;
      const enabled = Boolean(item.enabled);
      const recommended = enabled ? Boolean(item.recommended) : false;
      sanitized.push({
        id: String(item.id),
        enabled,
        recommended
      });
    }

    if (!usr.checkoutConfig) usr.checkoutConfig = {};
    usr.checkoutConfig.upiApps = sanitized;
    usr.markModified("checkoutConfig");
    await usr.save();

    return res.json({
      status: true,
      message: "UPI Apps configuration saved! Live checkout updated.",
      upiApps: mergeUpiAppsConfig(usr.checkoutConfig.upiApps)
    });
  } catch (e) {
    console.error("saveUpiAppsConfig error:", e);
    return res.status(500).json({ status: false, message: "Failed to save UPI apps config" });
  }
};
