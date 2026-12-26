import QRCode from "qrcode";
import crypto from "node:crypto";
import captureServerClientInfo from "../utils/clientinfo.js";
import clientModel from "../schema/clientModel.js";
import jwt from "jsonwebtoken";
import parser from "../utils/templateParser.js";
import sendMail from "../utils/mailer.js";
import upload from "../utils/cloud.js";
import paymentModel from "../schema/payment.model.js";
import user from "../schema/user.model.js";
import {
  decryptToken,
  isPaytmEmailVerificationReady
} from "../utils/paytmGmail.js";
import { verifyPaytmPaymentViaImap } from "../utils/paytmImap.js";
import { createSignedUpiIntent } from "../utils/paytmSigner.js";
import getBanks from "../utils/getBanks.js";
import { mergeUpiAppsConfig } from "../utils/upiAppsCatalog.js";
import { JWT_SECRET, getCookieOptions } from "../utils/twoFactor.js";
import {
  asCleanString,
  extractClientIp,
  isSafeExternalUrl,
  isSafeRedirectUrl
} from "../utils/security.js";

const VALID_THEMES = new Set([
  "upay2",
  "midnight",
  "emerald",
  "gold",
  "ocean",
  "rose",
  "monochrome",
  "custom"
]);

const normalizeThemeName = (theme) => {
  const clean = asCleanString(theme, 30).toLowerCase();
  if (!clean || clean === "razorpay") return "upay2";
  return VALID_THEMES.has(clean) ? clean : "upay2";
};

const normalizePaymentMethods = (raw) => {
  const pm = raw && typeof raw === "object" ? raw : {};
  return {
    upiApps: pm.upiApps !== undefined ? Boolean(pm.upiApps) : true,
    upiQr: pm.upiQr !== undefined ? Boolean(pm.upiQr) : true,
    cards: pm.cards !== undefined ? Boolean(pm.cards) : true,
    netbanking: pm.netbanking !== undefined ? Boolean(pm.netbanking) : true,
    wallet: pm.wallet !== undefined ? Boolean(pm.wallet) : false,
    crypto: pm.crypto !== undefined ? Boolean(pm.crypto) : false
  };
};

const appendAuditEvent = async (orderId, event, detail = "", ip = "") => {
  try {
    await paymentModel.updateOne(
      { order: orderId },
      {
        $push: {
          auditEvents: {
            $each: [{ event, detail: String(detail || "").slice(0, 260), ip: String(ip || "").slice(0, 80), at: new Date() }],
            $slice: -30
          }
        }
      }
    );
  } catch {
    // Non-blocking audit trail
  }
};

const upsertServerTelemetry = async (req, info) => {
  try {
    const serverInfo = await captureServerClientInfo(req);
    const existing = await clientModel.findOne({ upaytr: info.upaytr }).lean();
    if (!existing) {
      await clientModel.create({
        upaytr: info.upaytr,
        order: info.order,
        MID: info.MID,
        ...serverInfo
      });
    } else {
      await clientModel.updateOne(
        { upaytr: info.upaytr },
        {
          $set: {
            order: info.order,
            MID: info.MID,
            ip: serverInfo.ip,
            forwardedIps: serverInfo.forwardedIps || existing.forwardedIps || "",
            userAgent: serverInfo.userAgent || existing.userAgent || "",
            acceptLanguage: serverInfo.acceptLanguage || existing.acceptLanguage || "",
            referrer: serverInfo.referrer || existing.referrer || "",
            protocol: serverInfo.protocol,
            isSecure: serverInfo.isSecure,
            "location.country": serverInfo.location?.country || existing.location?.country || "Unknown",
            "location.countryCode": serverInfo.location?.countryCode || existing.location?.countryCode || "",
            "location.region": serverInfo.location?.region || existing.location?.region || "Unknown",
            "location.city": serverInfo.location?.city || existing.location?.city || "Unknown",
            "location.zip": serverInfo.location?.zip || existing.location?.zip || "Unknown",
            "location.latitude": serverInfo.location?.latitude ?? existing.location?.latitude ?? null,
            "location.longitude": serverInfo.location?.longitude ?? existing.location?.longitude ?? null,
            "location.timezone": serverInfo.location?.timezone || existing.location?.timezone || "Unknown",
            "location.isp": serverInfo.location?.isp || existing.location?.isp || "Unknown",
            "network.isp": serverInfo.network?.isp || existing.network?.isp || "Unknown",
            "network.org": serverInfo.network?.org || existing.network?.org || "Unknown",
            "network.asn": serverInfo.network?.asn || existing.network?.asn || "Unknown",
            "network.isProxy": serverInfo.network?.isProxy ?? existing.network?.isProxy ?? null,
            "network.isHosting": serverInfo.network?.isHosting ?? existing.network?.isHosting ?? null,
            "network.isMobileNet": serverInfo.network?.isMobileNet ?? existing.network?.isMobileNet ?? null,
            "environment.lastSeenAt": new Date()
          },
          $inc: { "environment.visitCount": 1 }
        }
      );
    }
  } catch (err) {
    console.warn("Telemetry capture warning:", err.message);
  }
};

const expireOrderIfNeeded = async (info) => {
  if (!info || info.isPaid) return false;
  if (info.isDisabled || info.status === "EXPIRED") return true;
  if (info.expiresAt && new Date(info.expiresAt).getTime() <= Date.now()) {
    info.isDisabled = true;
    info.disabledAt = new Date();
    info.status = "EXPIRED";
    await info.save();
    await appendAuditEvent(info.order, "ORDER_EXPIRED", "Payment session TTL elapsed");
    return true;
  }
  return false;
};

const buildUpiQr = async (info) => {
  const upi = info.paytm?.UPI || process.env.UPI_ID || "merchant@paytm";
  const { amount, company, order } = info;
  const commonParams = `pa=${encodeURIComponent(upi)}&tr=${encodeURIComponent(order)}&am=${Number(amount).toFixed(2)}&pn=${encodeURIComponent(company)}&tn=${encodeURIComponent("Payment for order " + order)}`;
  const intent = `upi://pay?${commonParams}`;
  const obj = await QRCode.toDataURL(intent, { width: 320, margin: 2 });
  return { upi, commonParams, intent, obj };
};

const tryBuildSignedUpiIntent = (req, info, merchant) => {
  try {
    if (!info || info.isPaid || info.isDisabled || info.status === "EXPIRED") return "";
    const merchantVpa =
      info.paytm?.UPI ||
      merchant?.paytm?.UPI ||
      process.env.PAYTM_MERCHANT_VPA ||
      process.env.UPI_ID ||
      "";
    if (!merchantVpa) return "";
    const merchantName =
      merchant?.paytm?.payeeName ||
      merchant?.company ||
      info.company ||
      process.env.PAYTM_MERCHANT_NAME ||
      "UPay Merchant";
    const returnPageUrl = resolvePaymentPageUrl(req, info.order);
    const { intentUrl } = createSignedUpiIntent({
      orderId: info.order,
      amount: Number(info.amount),
      pa: merchantVpa,
      pn: merchantName,
      mc: process.env.PAYTM_MCC || "5641",
      url: returnPageUrl,
      mode: "02",
      purpose: "00",
      orgid: process.env.PAYTM_ORG_ID || "159002"
    });
    return intentUrl;
  } catch (err) {
    console.warn("[UpiSigner] Pre-sign skipped:", err.message);
    return "";
  }
};

// Helper to store screenshot via Cloudinary if configured, or keep base64 data URI
const processScreenshotUpload = async (screenshotData) => {
  if (!screenshotData || typeof screenshotData !== "string") return "";
  if (isSafeExternalUrl(screenshotData)) {
    return screenshotData.trim();
  }
  if (screenshotData.startsWith("data:image/") && process.env.my_cloud_name && process.env.my_key && process.env.my_secret) {
    try {
      const base64Part = screenshotData.split(",")[1];
      if (base64Part) {
        const buffer = Buffer.from(base64Part, "base64");
        const uploaded = await upload(buffer);
        if (uploaded && uploaded.secure_url) {
          return uploaded.secure_url;
        }
      }
    } catch (err) {
      console.warn("Cloudinary screenshot upload fallback to inline data URI:", err.message);
    }
  }
  return screenshotData.startsWith("data:image/") ? screenshotData : "";
};

export const paymentPage = async (req, res) => {
  try {
    const tid = asCleanString(req.params?.tid, 80);
    if (!tid) {
      return res.status(400).json({ status: false, message: "Invalid order ID" });
    }
    const info = await paymentModel.findOne({ order: tid });
    if (!info) {
      return res.status(404).json({ status: false, message: "Order not found" });
    }

    // Track customer link open (skip when merchant previews from dashboard via ?preview=1)
    const isMerchantPreview = String(req.query?.preview || "") === "1";
    if (!isMerchantPreview) {
      try {
        const now = new Date();
        const openIp = extractClientIp(req);
        const openUa = asCleanString(req.headers["user-agent"] || "", 260);
        const openSource = String(req.query?.src || "").toLowerCase() === "email" ? "email" : "direct";

        const paymentSet = {
          linkOpened: true,
          linkLastOpenedAt: now,
          linkLastOpenedSource: openSource
        };
        if (!info.linkOpenedAt) {
          paymentSet.linkOpenedAt = now;
        }
        await paymentModel.updateOne(
          { _id: info._id },
          {
            $set: paymentSet,
            $inc: { linkOpenCount: 1 }
          }
        );

        // Preserve first-opened timestamp on paymentLinks subdoc if not yet set
        await user.updateOne(
          {
            MID: info.MID,
            paymentLinks: { $elemMatch: { orderId: info.order, openedAt: null } }
          },
          {
            $set: { "paymentLinks.$.openedAt": now }
          }
        );

        await user.updateOne(
          { MID: info.MID, "paymentLinks.orderId": info.order },
          {
            $set: {
              "paymentLinks.$.opened": true,
              "paymentLinks.$.lastOpenedAt": now,
              "paymentLinks.$.lastOpenedIp": openIp,
              "paymentLinks.$.lastOpenedUserAgent": openUa,
              "paymentLinks.$.lastOpenedSource": openSource
            },
            $inc: {
              "paymentLinks.$.openCount": 1,
              "paymentLinks.$.clicks": 1
            }
          }
        );
      } catch (trackErr) {
        console.warn("Link open tracking warning:", trackErr.message);
      }
    }

    if (info.isPaid) {
      const safeRedir = isSafeRedirectUrl(info.redirect) ? info.redirect : "/pay/thanks";
      return res.redirect(safeRedir);
    }

    const merchant = await user.findOne({ MID: info.MID });
    const rawCfg = merchant?.checkoutConfig?.toObject
      ? merchant.checkoutConfig.toObject()
      : merchant?.checkoutConfig || {};

    const checkoutConfig = {
      defaultTheme: normalizeThemeName(rawCfg.defaultTheme),
      allowCustomerThemeChange: Boolean(rawCfg.allowCustomerThemeChange),
      allowCustomTheme: rawCfg.allowCustomTheme !== false,
      customTheme: {
        primary: asCleanString(rawCfg.customTheme?.primary || "#0760F0", 20),
        secondary: asCleanString(rawCfg.customTheme?.secondary || "#2B5AE2", 20),
        surface: asCleanString(rawCfg.customTheme?.surface || "#ffffff", 20),
        background: asCleanString(rawCfg.customTheme?.background || "#F4F6FA", 20),
        text: asCleanString(rawCfg.customTheme?.text || "#0A1128", 20),
        radius: asCleanString(rawCfg.customTheme?.radius || "18px", 12)
      },
      tagline: asCleanString(rawCfg.tagline || "UPay Trusted Business", 120),
      enableTips: rawCfg.enableTips !== false,
      enableCoupons: rawCfg.enableCoupons !== false,
      enableSplitBill: rawCfg.enableSplitBill !== false,
      passFeeToCustomer: Boolean(rawCfg.passFeeToCustomer),
      convenienceFeePercent: Number(rawCfg.convenienceFeePercent || 0),
      supportEmail: asCleanString(rawCfg.supportEmail || "", 120),
      supportWhatsapp: asCleanString(rawCfg.supportWhatsapp || "", 30),
      paymentMethods: normalizePaymentMethods(rawCfg.paymentMethods)
    };

    const isExpiredOrDisabled = await expireOrderIfNeeded(info);
    const remainingSeconds = info.expiresAt
      ? Math.max(0, Math.floor((new Date(info.expiresAt).getTime() - Date.now()) / 1000))
      : 300;

    // Capture server-side client telemetry immediately on checkout open
    upsertServerTelemetry(req, info);
    appendAuditEvent(info.order, "CHECKOUT_OPENED", "Customer opened payment page", extractClientIp(req));

    const qrResult = isExpiredOrDisabled
      ? { upi: info.paytm?.UPI || "", commonParams: "", intent: "", obj: "" }
      : await buildUpiQr(info);
    const { upi, commonParams, intent, obj } = qrResult;
    const { amount, company } = info;
    const logo = merchant?.pic || info.logo;
    const baseAmount = info.baseAmount || amount;
    const redirect = isSafeRedirectUrl(info.redirect) ? info.redirect : "/pay/thanks";

    // Always prioritize admin's live theme setting unless customer explicitly switched when allowed
    const activeTheme = checkoutConfig.allowCustomerThemeChange
      ? normalizeThemeName(info.selectedTheme || checkoutConfig.defaultTheme)
      : checkoutConfig.defaultTheme;

    return res.render("index", {
      intent,
      obj,
      amount,
      baseAmount,
      discountAmount: info.discountAmount || 0,
      couponCode: info.couponCode || "",
      tipAmount: info.tipAmount || 0,
      feeAmount: info.feeAmount || 0,
      company: merchant?.company || company,
      tid,
      upaytr: info.upaytr,
      redirect,
      logo,
      upi,
      provider: info.provider || "PAYTM",
      isExpired: Boolean(isExpiredOrDisabled),
      isDisabled: Boolean(info.isDisabled),
      remainingSeconds,
      customerName: info.customerName || "Guest Customer",
      customerEmail: info.customerEmail || "",
      customerPhone: info.customerPhone || "",
      customerNote: info.customerNote || "",
      selectedTheme: activeTheme,
      checkoutConfig,
      upiParams: commonParams.replace(/&amp;/g, "&"),
      signedUpiIntent: isExpiredOrDisabled ? "" : tryBuildSignedUpiIntent(req, info, merchant),
      banks: await (async () => {
        const b = await getBanks();
        return Array.isArray(b) ? b : [];
      })(),
      upiApps: mergeUpiAppsConfig(rawCfg.upiApps)
    });
  } catch (error) {
    console.error("paymentPage error:", error);
    return res.status(500).send("Unable to load payment page");
  }
};

// Client-Side Non-Permissioned Telemetry & Interaction Beacon
export const captureClientTelemetry = async (req, res) => {
  try {
    const tid = asCleanString(req.params?.tid, 80);
    if (!tid) return res.status(400).json({ status: false });

    const info = await paymentModel.findOne({ order: tid }).select("upaytr order MID").lean();
    if (!info) return res.status(404).json({ status: false });

    const body = req.body && typeof req.body === "object" ? req.body : {};
    const num = (v, min = -100000, max = 1000000) => {
      const n = Number(v);
      return Number.isFinite(n) && n >= min && n <= max ? n : null;
    };
    const bool = (v) => (typeof v === "boolean" ? v : null);

    // Ensure a base record exists from server headers if not created yet
    const existing = await clientModel.findOne({ upaytr: info.upaytr }).lean();
    if (!existing) {
      await upsertServerTelemetry(req, info);
    }

    const updateSet = {
      order: info.order,
      MID: info.MID,
      "environment.lastSeenAt": new Date()
    };

    if (body.screen && typeof body.screen === "object") {
      const s = body.screen;
      if (num(s.width, 0, 20000) !== null) updateSet["screen.width"] = num(s.width, 0, 20000);
      if (num(s.height, 0, 20000) !== null) updateSet["screen.height"] = num(s.height, 0, 20000);
      if (num(s.availWidth, 0, 20000) !== null) updateSet["screen.availWidth"] = num(s.availWidth, 0, 20000);
      if (num(s.availHeight, 0, 20000) !== null) updateSet["screen.availHeight"] = num(s.availHeight, 0, 20000);
      if (num(s.viewportWidth, 0, 20000) !== null) updateSet["screen.viewportWidth"] = num(s.viewportWidth, 0, 20000);
      if (num(s.viewportHeight, 0, 20000) !== null) updateSet["screen.viewportHeight"] = num(s.viewportHeight, 0, 20000);
      if (num(s.colorDepth, 0, 128) !== null) updateSet["screen.colorDepth"] = num(s.colorDepth, 0, 128);
      if (num(s.pixelRatio, 0, 20) !== null) updateSet["screen.pixelRatio"] = num(s.pixelRatio, 0, 20);
      if (asCleanString(s.orientation, 40)) updateSet["screen.orientation"] = asCleanString(s.orientation, 40);
    }

    if (body.device && typeof body.device === "object") {
      const d = body.device;
      if (asCleanString(d.platform, 80)) updateSet["device.platform"] = asCleanString(d.platform, 80);
      if (num(d.hardwareConcurrency, 0, 256) !== null) updateSet["device.hardwareConcurrency"] = num(d.hardwareConcurrency, 0, 256);
      if (num(d.deviceMemoryGb, 0, 1024) !== null) updateSet["device.deviceMemoryGb"] = num(d.deviceMemoryGb, 0, 1024);
      if (num(d.maxTouchPoints, 0, 64) !== null) updateSet["device.maxTouchPoints"] = num(d.maxTouchPoints, 0, 64);
    }

    if (body.browser && typeof body.browser === "object") {
      const b = body.browser;
      if (asCleanString(b.language, 40)) updateSet["browser.language"] = asCleanString(b.language, 40);
      if (Array.isArray(b.languages)) {
        updateSet["browser.languages"] = b.languages.map((l) => asCleanString(l, 24)).filter(Boolean).slice(0, 8);
      }
      if (bool(b.cookieEnabled) !== null) updateSet["browser.cookieEnabled"] = bool(b.cookieEnabled);
      if (asCleanString(b.doNotTrack, 20)) updateSet["browser.doNotTrack"] = asCleanString(b.doNotTrack, 20);
      if (bool(b.pdfViewerEnabled) !== null) updateSet["browser.pdfViewerEnabled"] = bool(b.pdfViewerEnabled);
      if (bool(b.webdriver) !== null) updateSet["browser.webdriver"] = bool(b.webdriver);
    }

    if (body.network && typeof body.network === "object") {
      const n = body.network;
      if (asCleanString(n.effectiveType, 24)) updateSet["network.effectiveType"] = asCleanString(n.effectiveType, 24);
      if (num(n.downlinkMbps, 0, 10000) !== null) updateSet["network.downlinkMbps"] = num(n.downlinkMbps, 0, 10000);
      if (num(n.rttMs, 0, 60000) !== null) updateSet["network.rttMs"] = num(n.rttMs, 0, 60000);
      if (bool(n.saveData) !== null) updateSet["network.saveData"] = bool(n.saveData);
      if (bool(n.online) !== null) updateSet["network.online"] = bool(n.online);
    }

    if (body.location && typeof body.location === "object") {
      const l = body.location;
      if (asCleanString(l.clientTimezone, 80)) updateSet["location.clientTimezone"] = asCleanString(l.clientTimezone, 80);
      if (num(l.utcOffsetMinutes, -900, 900) !== null) updateSet["location.utcOffsetMinutes"] = num(l.utcOffsetMinutes, -900, 900);
    }

    if (body.environment && typeof body.environment === "object") {
      const env = body.environment;
      if (asCleanString(env.colorScheme, 20)) updateSet["environment.colorScheme"] = asCleanString(env.colorScheme, 20);
      if (bool(env.reducedMotion) !== null) updateSet["environment.reducedMotion"] = bool(env.reducedMotion);
      if (asCleanString(env.entryUrl, 500)) updateSet["environment.entryUrl"] = asCleanString(env.entryUrl, 500);
      if (num(env.pageLoadMs, 0, 120000) !== null) updateSet["environment.pageLoadMs"] = num(env.pageLoadMs, 0, 120000);
    }

    if (asCleanString(body.referrer, 500)) {
      updateSet.referrer = asCleanString(body.referrer, 500);
    }

    const updateDoc = { $set: updateSet };

    if (body.interaction && typeof body.interaction === "object") {
      const action = asCleanString(body.interaction.action, 60);
      const detail = asCleanString(body.interaction.detail, 200);
      if (action) {
        updateDoc.$push = {
          interactions: {
            $each: [{ action, detail, at: new Date() }],
            $slice: -30
          }
        };
        await appendAuditEvent(info.order, action, detail, extractClientIp(req));
      }
    }

    await clientModel.updateOne({ upaytr: info.upaytr }, updateDoc, { upsert: true });
    return res.json({ status: true });
  } catch (e) {
    return res.status(200).json({ status: false });
  }
};

const recalculateOrderTotal = async (info) => {
  const base = Number(info.baseAmount || info.amount || 0);
  const discount = Number(info.discountAmount || 0);
  const tip = Number(info.tipAmount || 0);
  const fee = Number(info.feeAmount || 0);
  const newTotal = Math.max(1, Number((base - discount + tip + fee).toFixed(2)));

  info.amount = newTotal;
  await info.save();
  return buildUpiQr(info);
};

// Customer Feature API 1: Apply Promo / Discount Coupon without reload
export const applyCoupon = async (req, res) => {
  try {
    const tid = asCleanString(req.params?.tid, 80);
    const code = asCleanString(req.body?.code, 40);
    const info = await paymentModel.findOne({ order: tid });
    if (!info || info.isPaid) {
      return res.json({ status: false, message: "Order not eligible for coupon" });
    }
    if (await expireOrderIfNeeded(info)) {
      return res.json({ status: false, state: "EXPIRED", message: "Order QR has expired and is disabled." });
    }

    const merchant = await user.findOne({ MID: info.MID });
    if (merchant?.checkoutConfig?.enableCoupons === false) {
      return res.json({ status: false, message: "Promo codes are disabled by merchant" });
    }

    if (!info.baseAmount) info.baseAmount = info.amount;

    if (!code) {
      info.discountAmount = 0;
      info.couponCode = "";
      const qr = await recalculateOrderTotal(info);
      return res.json({
        status: true,
        message: "Promo code removed",
        amount: info.amount,
        baseAmount: info.baseAmount,
        discountAmount: 0,
        tipAmount: info.tipAmount || 0,
        feeAmount: info.feeAmount || 0,
        couponCode: "",
        qrDataUrl: qr.obj,
        intent: qr.intent,
        upiParams: qr.commonParams,
        signedUpiIntent: tryBuildSignedUpiIntent(req, info, merchant)
      });
    }

    const cleanCode = code.toUpperCase();
    const coupons = merchant?.coupons || [];

    const matched = coupons.find((c) => c.code === cleanCode && c.active);
    if (!matched) {
      return res.json({ status: false, message: "Invalid or expired promo code" });
    }

    if (info.baseAmount < (matched.minOrder || 0)) {
      return res.json({
        status: false,
        message: `Minimum order of ₹${matched.minOrder} required for ${cleanCode}`
      });
    }

    let disc = 0;
    if (matched.type === "PERCENT") {
      disc = Number(((info.baseAmount * matched.value) / 100).toFixed(2));
      if (matched.maxDiscount && disc > matched.maxDiscount) disc = matched.maxDiscount;
    } else {
      disc = Number(matched.value);
    }

    if (disc >= info.baseAmount) {
      disc = Math.max(0, Number((info.baseAmount - 1).toFixed(2)));
    }

    info.discountAmount = disc;
    info.couponCode = cleanCode;
    const qr = await recalculateOrderTotal(info);
    await appendAuditEvent(info.order, "COUPON_APPLIED", `Code ${cleanCode} (-₹${disc.toFixed(2)})`, extractClientIp(req));

    return res.json({
      status: true,
      message: `Promo ${cleanCode} applied! You saved ₹${disc.toFixed(2)}`,
      amount: info.amount,
      baseAmount: info.baseAmount,
      discountAmount: info.discountAmount,
      tipAmount: info.tipAmount || 0,
      feeAmount: info.feeAmount || 0,
      couponCode: info.couponCode,
      qrDataUrl: qr.obj,
      intent: qr.intent,
      upiParams: qr.commonParams,
      signedUpiIntent: tryBuildSignedUpiIntent(req, info, merchant)
    });
  } catch (e) {
    console.error("applyCoupon error:", e);
    return res.status(500).json({ status: false, message: "Could not apply coupon" });
  }
};

// Customer Feature API 2: Add Tip / Gratuity without reload
export const applyTip = async (req, res) => {
  try {
    const tid = asCleanString(req.params?.tid, 80);
    const tip = Math.min(10000, Math.max(0, parseFloat(req.body?.tip || 0) || 0));
    const info = await paymentModel.findOne({ order: tid });
    if (!info || info.isPaid) {
      return res.json({ status: false, message: "Order not found or already paid" });
    }
    if (await expireOrderIfNeeded(info)) {
      return res.json({ status: false, state: "EXPIRED", message: "Order QR has expired and is disabled." });
    }

    const merchant = await user.findOne({ MID: info.MID });
    if (merchant?.checkoutConfig?.enableTips === false) {
      return res.json({ status: false, message: "Tips are disabled by merchant" });
    }

    if (!info.baseAmount) info.baseAmount = info.amount;
    info.tipAmount = Number(tip.toFixed(2));
    const qr = await recalculateOrderTotal(info);

    return res.json({
      status: true,
      message: tip > 0 ? `Added ₹${tip} tip!` : "Tip removed",
      amount: info.amount,
      baseAmount: info.baseAmount,
      discountAmount: info.discountAmount || 0,
      tipAmount: info.tipAmount,
      feeAmount: info.feeAmount || 0,
      qrDataUrl: qr.obj,
      intent: qr.intent,
      upiParams: qr.commonParams,
      signedUpiIntent: tryBuildSignedUpiIntent(req, info, merchant)
    });
  } catch (e) {
    return res.status(500).json({ status: false, message: "Failed to update tip" });
  }
};

// Customer Feature API 3: Manual UTR Submission
export const submitManualUtr = async (req, res) => {
  try {
    const tid = asCleanString(req.params?.tid, 80);
    const cleanUtr = asCleanString(req.body?.utr, 20);
    const query = asCleanString(req.body?.query, 300);
    const screenshot = req.body?.screenshot;

    if (!/^\d{12}$/.test(cleanUtr)) {
      return res.json({ status: false, message: "Please enter a valid 12-digit numeric UPI UTR / Reference ID" });
    }

    const info = await paymentModel.findOne({ order: tid });
    if (!info) return res.json({ status: false, message: "Order not found" });
    if (info.isPaid) {
      return res.json({ status: true, state: "SUCCESS", utr: info.utr || cleanUtr, message: "Payment already verified!" });
    }

    const screenshotUrl = screenshot ? await processScreenshotUpload(screenshot) : (info.dispute?.screenshot || "");

    info.submittedUtr = cleanUtr;
    info.dispute = {
      raised: true,
      utr: cleanUtr,
      reason: query || `Customer submitted UTR #${cleanUtr} for manual verification`,
      screenshot: screenshotUrl,
      status: "OPEN",
      createdAt: new Date()
    };
    await info.save();
    await appendAuditEvent(info.order, "UTR_SUBMITTED", `Manual UTR ${cleanUtr} submitted for admin review`, extractClientIp(req));

    return res.json({
      status: true,
      state: "SUBMITTED_FOR_ADMIN",
      utr: cleanUtr,
      message: `UTR #${cleanUtr} submitted for Admin verification.`
    });
  } catch (e) {
    return res.status(500).json({ status: false, message: "Unable to submit UTR" });
  }
};

// Customer Feature API 4: Refresh / Extend Expired Session QR without page reload
export const refreshPaymentQr = async (req, res) => {
  try {
    const tid = asCleanString(req.params?.tid, 80);
    const info = await paymentModel.findOne({ order: tid });
    if (!info) return res.json({ status: false, message: "Order not found" });
    if (info.isPaid) {
      return res.json({ status: true, isPaid: true, redirect: isSafeRedirectUrl(info.redirect) ? info.redirect : "/pay/thanks" });
    }

    info.isDisabled = false;
    info.disabledAt = null;
    if (info.status === "EXPIRED") info.status = "PENDING";

    info.expiresAt = new Date(Date.now() + 5 * 60 * 1000);
    await info.save();
    const merchant = await user.findOne({ MID: info.MID });
    const qr = await buildUpiQr(info);
    await appendAuditEvent(info.order, "QR_REFRESHED", "Session extended by 5 minutes", extractClientIp(req));

    return res.json({
      status: true,
      message: "Session extended & fresh QR generated!",
      timeInSeconds: 300,
      amount: info.amount,
      qrDataUrl: qr.obj,
      intent: qr.intent,
      upiParams: qr.commonParams,
      signedUpiIntent: tryBuildSignedUpiIntent(req, info, merchant)
    });
  } catch (e) {
    return res.status(500).json({ status: false, message: "Failed to refresh QR session" });
  }
};

// Explicitly expire & disable an unpaid order when the 5-minute countdown ends
export const expireOrder = async (req, res) => {
  try {
    const tid = asCleanString(req.params?.tid, 80);
    const info = await paymentModel.findOne({ order: tid });
    if (!info) return res.status(404).json({ status: false, message: "Order not found" });
    if (info.isPaid) return res.json({ status: true, state: "SUCCESS", isPaid: true });

    const now = new Date();
    await paymentModel.updateOne(
      { _id: info._id, isPaid: false },
      {
        $set: {
          isDisabled: true,
          status: "EXPIRED",
          disabledAt: now
        }
      }
    );
    await appendAuditEvent(info.order, "ORDER_EXPIRED", "Session countdown reached 00:00", extractClientIp(req));

    return res.json({
      status: true,
      state: "EXPIRED",
      isDisabled: true,
      message: "Order expired"
    });
  } catch (e) {
    return res.status(500).json({ status: false, message: "Failed to expire order" });
  }
};

// Customer Feature API 5: Update Payer Details & Payment Note without reload
export const updateCustomerInfo = async (req, res) => {
  try {
    const tid = asCleanString(req.params?.tid, 80);
    const customerName = asCleanString(req.body?.customerName, 120);
    const customerEmail = asCleanString(req.body?.customerEmail, 160);
    const customerPhone = asCleanString(req.body?.customerPhone, 30);
    const customerNote = asCleanString(req.body?.customerNote, 300);

    const info = await paymentModel.findOne({ order: tid });
    if (!info) return res.json({ status: false, message: "Order not found" });

    if (customerName) info.customerName = customerName;
    if (customerEmail) info.customerEmail = customerEmail;
    if (customerPhone) info.customerPhone = customerPhone;
    if (typeof req.body?.customerNote === "string") info.customerNote = customerNote;
    await info.save();

    return res.json({
      status: true,
      message: "Payer details saved!",
      customerName: info.customerName,
      customerEmail: info.customerEmail,
      customerPhone: info.customerPhone,
      customerNote: info.customerNote
    });
  } catch (e) {
    return res.status(500).json({ status: false, message: "Unable to update customer info" });
  }
};

// Customer Feature API 6: Submit Checkout Experience Rating & Feedback
export const submitPaymentFeedback = async (req, res) => {
  try {
    const tid = asCleanString(req.params?.tid, 80);
    const rating = Math.min(5, Math.max(1, Number(req.body?.rating || 5)));
    const comment = asCleanString(req.body?.comment, 400);
    const info = await paymentModel.findOne({ order: tid });
    if (!info) return res.json({ status: false, message: "Order not found" });

    info.feedback = {
      rating,
      comment,
      submittedAt: new Date()
    };
    await info.save();
    return res.json({ status: true, message: "Thank you for your feedback!" });
  } catch (e) {
    return res.status(500).json({ status: false, message: "Unable to save feedback" });
  }
};

// Customer Feature API 7: Raise Support / Dispute Ticket
export const raisePaymentDispute = async (req, res) => {
  try {
    const tid = asCleanString(req.params?.tid, 80);
    const cleanUtr = asCleanString(req.body?.utr, 20);
    const reason = asCleanString(req.body?.reason, 500);
    const screenshot = req.body?.screenshot;

    if (!cleanUtr || !/^\d{12}$/.test(cleanUtr)) {
      return res.json({ status: false, message: "Please provide a valid 12-digit UTR number" });
    }
    if (!reason) {
      return res.json({ status: false, message: "Please enter your query / issue description" });
    }
    const info = await paymentModel.findOne({ order: tid });
    if (!info) return res.json({ status: false, message: "Order not found" });

    const screenshotUrl = await processScreenshotUpload(screenshot);

    info.submittedUtr = cleanUtr;
    info.dispute = {
      raised: true,
      utr: cleanUtr,
      reason,
      screenshot: screenshotUrl,
      status: "OPEN",
      createdAt: new Date()
    };
    await info.save();
    await appendAuditEvent(info.order, "DISPUTE_RAISED", `Dispute opened with UTR ${cleanUtr}`, extractClientIp(req));

    return res.json({
      status: true,
      ticketId: `DSP-${info.upaytr.slice(0, 6).toUpperCase()}`,
      message: `Dispute #DSP-${info.upaytr.slice(0, 6).toUpperCase()} submitted for review.`
    });
  } catch (e) {
    console.error("raisePaymentDispute error:", e);
    return res.status(500).json({ status: false, message: "Unable to submit dispute ticket" });
  }
};

// Customer Feature API 8: Save Selected Theme Preference
export const setPaymentTheme = async (req, res) => {
  try {
    const tid = asCleanString(req.params?.tid, 80);
    const theme = normalizeThemeName(req.body?.theme);
    const info = await paymentModel.findOne({ order: tid }).select("MID");
    if (!info) return res.status(404).json({ status: false });

    const merchant = await user.findOne({ MID: info.MID }).select("checkoutConfig");
    if (!merchant?.checkoutConfig?.allowCustomerThemeChange) {
      return res.status(403).json({ status: false, message: "Theme switching is disabled by merchant" });
    }

    await paymentModel.updateOne({ order: tid }, { $set: { selectedTheme: theme } });
    return res.json({ status: true, theme });
  } catch (e) {
    return res.json({ status: false });
  }
};

export const paymentStatus = async (req, res) => {
  try {
    const ORDERID = asCleanString(req.params?.ORDERID, 80);
    if (!ORDERID) {
      return res.status(400).json({ status: false, state: "ERROR", message: "Order ID is required" });
    }

    const dbresp = await paymentModel.findOne({ order: ORDERID });
    if (!dbresp) {
      return res.status(404).json({ status: false, state: "NOT_FOUND", message: "Order not found" });
    }

    if (dbresp.isPaid) {
      const payinfo = jwt.sign(
        { amount: dbresp.amount, ORDERID },
        JWT_SECRET(),
        { expiresIn: "1h" }
      );
      res.cookie("payment_session", payinfo, getCookieOptions(req, 60 * 60 * 1000));
      return res.status(200).json({
        status: true,
        state: "SUCCESS",
        message: "Payment already verified",
        utr: dbresp.utr,
        amount: dbresp.amount
      });
    }

    if (await expireOrderIfNeeded(dbresp)) {
      return res.status(200).json({
        status: false,
        state: "EXPIRED",
        isDisabled: true,
        message: "QR code expired and disabled."
      });
    }

    const now = Date.now();
    const lastChecked = dbresp.lastCheckedAt ? new Date(dbresp.lastCheckedAt).getTime() : 0;

    if (now - lastChecked < 3000) {
      return res.status(200).json({
        status: false,
        state: "PENDING",
        message: "Awaiting payment confirmation"
      });
    }

    dbresp.lastCheckedAt = new Date();
    await dbresp.save();

    // PAYTM GMAIL IMAP VERIFICATION FLOW (16-Digit App Password Only)
    const merchant = await user.findOne({ MID: dbresp.MID });
    if (!isPaytmEmailVerificationReady(merchant?.paytm)) {
      return res.status(200).json({
        status: false,
        state: "PENDING",
        message: "Paytm Gmail IMAP not connected."
      });
    }

    const gmailCfg = merchant.paytm.gmail;
    let mailResult = { verified: false };
    try {
      const createdAtMs = new Date(dbresp.created_at).getTime();
      const plainPass = decryptToken(gmailCfg.appPassword);
      mailResult = await verifyPaytmPaymentViaImap({
        email: gmailCfg.email,
        appPassword: plainPass,
        orderId: ORDERID,
        expectedAmount: dbresp.amount,
        createdAtMs
      });
    } catch (gmailErr) {
      console.warn("[PaytmGmail] IMAP verification warning:", gmailErr.message);
      return res.status(200).json({
        status: false,
        state: "PENDING",
        message: "Waiting for payment confirmation"
      });
    }

    if (mailResult.verified) {
      const verifiedUtr = mailResult.utr || `PTM${Date.now().toString().slice(-10)}`;
      const updatedOrder = await paymentModel.findOneAndUpdate(
        { order: ORDERID, isPaid: false },
        {
          $set: {
            isPaid: true,
            status: "PAID",
            api_response: JSON.stringify({
              source: "PAYTM_GMAIL",
              messageId: mailResult.messageId,
              sender: mailResult.senderEmail,
              orderId: mailResult.orderId,
              amount: mailResult.amount,
              payer: mailResult.payer,
              accountName: mailResult.accountName,
              receivedAt: mailResult.receivedAt
            }),
            utr: verifiedUtr,
            upi_address: mailResult.payer || "",
            gmailMessageId: mailResult.messageId || "",
            paymentDate: Date.now()
          }
        },
        { new: true }
      );

      if (!updatedOrder) {
        return res.status(200).json({ status: true, state: "SUCCESS", utr: dbresp.utr || verifiedUtr });
      }

      await appendAuditEvent(
        ORDERID,
        "PAYMENT_VERIFIED",
        `Confirmed via IMAP email (UTR: ${verifiedUtr})`,
        extractClientIp(req)
      );

      await user.findOneAndUpdate(
        { MID: dbresp.MID },
        { $inc: { wallet: dbresp.amount } }
      );
      const api = merchant?.api || "secret";

      if (dbresp.callback && isSafeExternalUrl(dbresp.callback)) {
        const payment_info = JSON.stringify({
          ORDERID,
          amount: dbresp.amount,
          UTR: verifiedUtr,
          status: "SUCCESS"
        });
        const signature = crypto.createHmac("sha256", api).update(payment_info).digest("hex");
        fetch(dbresp.callback, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-UPay-Signature": signature },
          body: JSON.stringify({
            ORDERID,
            amount: dbresp.amount,
            UTR: verifiedUtr,
            status: "SUCCESS",
            signature
          }),
          signal: AbortSignal.timeout(5000)
        })
          .then((r) => appendAuditEvent(ORDERID, "WEBHOOK_DISPATCHED", `HTTP ${r.status} to merchant callback`))
          .catch((err) => {
            console.error("Webhook callback failed:", err.message);
            appendAuditEvent(ORDERID, "WEBHOOK_FAILED", err.message);
          });
      }

      const payinfo = jwt.sign(
        { amount: dbresp.amount, ORDERID },
        JWT_SECRET(),
        { expiresIn: "1h" }
      );

      res.cookie("payment_session", payinfo, getCookieOptions(req, 60 * 60 * 1000));

      try {
        const merchant_name = updatedOrder.company;
        const customer_name = updatedOrder.customerName;
        const mobile_number = updatedOrder.customerPhone;
        const email = updatedOrder.customerEmail;
        const order_id = updatedOrder.order;
        const transaction_id = updatedOrder.upaytr;
        const amount = updatedOrder.amount;
        const dt = updatedOrder.paymentDate;
        const payment_date = dt.toLocaleString();
        const html = await parser("purchase", {
          customer_name,
          mobile_number,
          merchant_name,
          email,
          amount,
          payment_date,
          transaction_id,
          order_id
        });
        if (email && email.includes("@")) {
          await sendMail({ email, firstname: customer_name, subject: "Payment confirmation for " + merchant_name, html });
        }
        await upsertServerTelemetry(req, updatedOrder);
      } catch (auxErr) {
        console.warn("Auxiliary post-payment hook warning:", auxErr.message);
      }

      return res.status(200).json({ status: true, state: "SUCCESS", utr: verifiedUtr, amount: dbresp.amount });
    }

    return res.status(200).json({
      status: false,
      state: "PENDING",
      reason: mailResult?.reason || "WAITING",
      message: "Waiting for payment completion"
    });
  } catch (error) {
    console.error("paymentStatus error:", error);
    return res.status(200).json({ status: false, state: "PENDING", message: "Waiting for payment completion" });
  }
};

export const thanks = async (req, res) => {
  const renderInvalidReceipt = () =>
    res.status(403).render("invalid", {
      pageTitle: "UPay | Payment Session Expired",
      heading: "Receipt Session Unavailable",
      message:
        "This payment receipt session has expired or the browser cookies were cleared. For your security, UPay only displays verified payment receipts with an active session.",
      ctaUrl: "/",
      ctaText: "Return to UPay Home"
    });

  let verifiedOrderId = "";
  const cookie = req.cookies?.payment_session;

  if (cookie) {
    try {
      const payload = jwt.verify(cookie, JWT_SECRET());
      if (payload?.ORDERID) {
        verifiedOrderId = asCleanString(payload.ORDERID, 80);
      }
    } catch {
      res.clearCookie("payment_session", { path: "/" });
      return renderInvalidReceipt();
    }
  } else if (req.query?.order) {
    verifiedOrderId = asCleanString(req.query.order, 80);
  }

  if (!verifiedOrderId) {
    return renderInvalidReceipt();
  }

  try {
    const paidOrder = await paymentModel.findOne({ order: verifiedOrderId, isPaid: true });
    if (!paidOrder) {
      res.clearCookie("payment_session", { path: "/" });
      return renderInvalidReceipt();
    }

    return res.render("thanks", {
      amount: paidOrder.amount,
      ORDERID: paidOrder.order,
      utr: paidOrder.utr || "",
      company: paidOrder.company || "UPay Merchant",
      paymentDate: paidOrder.paymentDate || paidOrder.created_at
    });
  } catch (err) {
    console.error("thanks receipt verification error:", err);
    return renderInvalidReceipt();
  }
};

const resolvePaymentPageUrl = (req, orderId) => {
  const protoHeader = req.headers["x-forwarded-proto"];
  const proto = (Array.isArray(protoHeader) ? protoHeader[0] : (protoHeader || req.protocol || "https"))
    .split(",")[0]
    .trim();
  const hostHeader = req.headers["x-forwarded-host"] || req.get("host") || "";
  const host = (Array.isArray(hostHeader) ? hostHeader[0] : hostHeader).split(",")[0].trim();

  const envBase = (process.env.APP_URL || "").trim().replace(/\/+$/, "");
  const origin = host ? `${proto}://${host}` : envBase;
  const fallbackUrl = origin ? `${origin}/pay/${encodeURIComponent(orderId)}` : "";

  const candidate = typeof req.body?.returnUrl === "string" ? req.body.returnUrl.trim() : "";
  if (candidate && origin) {
    try {
      const parsedCandidate = new URL(candidate);
      const parsedOrigin = new URL(origin);
      const isSameOrigin = parsedCandidate.origin === parsedOrigin.origin;
      const isThanksPage = parsedCandidate.pathname.toLowerCase().startsWith("/pay/thanks");
      if (isSameOrigin && !isThanksPage && parsedCandidate.pathname.includes(orderId)) {
        return parsedCandidate.href;
      }
    } catch {
      // Ignore malformed candidate URL
    }
  }

  return fallbackUrl;
};

// Secure Server-Side Signed UPI Intent API
export const createUpiIntent = async (req, res) => {
  try {
    const orderId = asCleanString(req.body?.orderId || req.params?.tid, 80);
    if (!orderId) {
      return res.status(400).json({ status: false, message: "orderId is required" });
    }

    const info = await paymentModel.findOne({ order: orderId });
    if (!info) {
      return res.status(404).json({ status: false, message: "Order not found" });
    }

    if (info.isPaid || info.status === "PAID") {
      return res.status(400).json({
        status: false,
        state: "SUCCESS",
        message: "Order is already paid",
        redirect: isSafeRedirectUrl(info.redirect) ? info.redirect : "/pay/thanks"
      });
    }

    if (await expireOrderIfNeeded(info)) {
      return res.status(400).json({
        status: false,
        state: "EXPIRED",
        message: "Order session has expired. Please refresh QR to continue."
      });
    }

    const numericAmount = Number(info.amount);
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      return res.status(400).json({ status: false, message: "Invalid order amount in database" });
    }

    const merchant = await user.findOne({ MID: info.MID });
    const merchantVpa =
      info.paytm?.UPI ||
      merchant?.paytm?.UPI ||
      process.env.PAYTM_MERCHANT_VPA ||
      process.env.UPI_ID ||
      "";
    const merchantName =
      merchant?.paytm?.payeeName ||
      merchant?.company ||
      info.company ||
      process.env.PAYTM_MERCHANT_NAME ||
      "UPay Merchant";

    if (!merchantVpa) {
      return res.status(400).json({ status: false, message: "Merchant UPI VPA is not configured" });
    }

    const returnPageUrl = resolvePaymentPageUrl(req, info.order);

    const { intentUrl, verified } = createSignedUpiIntent({
      orderId: info.order,
      amount: numericAmount,
      pa: merchantVpa,
      pn: merchantName,
      mc: process.env.PAYTM_MCC || "5641",
      url: returnPageUrl,
      mode: "02",
      purpose: "00",
      orgid: process.env.PAYTM_ORG_ID || "159002"
    });

    return res.status(200).json({
      status: true,
      intentUrl,
      verified
    });
  } catch (error) {
    console.error("createUpiIntent error:", error);
    const isConfigError = /PAYTM_PRIVATE_KEY|PAYTM_PUBLIC_KEY/i.test(error.message || "");
    return res.status(500).json({
      status: false,
      message: isConfigError
        ? "Server signing key is not configured. Please set PAYTM_PRIVATE_KEY in environment variables."
        : "Unable to generate signed UPI intent"
    });
  }
};
