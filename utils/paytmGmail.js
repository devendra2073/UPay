import crypto from "node:crypto";
import * as cheerio from "cheerio";
import { PNG } from "pngjs";
import jsQR from "jsqr";

const PAYTM_SENDER_EMAIL = "no-reply@paytm.com";

const getEncryptionKey = () =>
  crypto
    .createHash("sha256")
    .update(process.env.ENCRYPTION_SECRET || process.env.JWT || "upay_secret_key")
    .digest();

export const encryptToken = (plainText) => {
  if (!plainText) return "";
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(String(plainText), "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString("base64url")}.${authTag.toString("base64url")}.${encrypted.toString("base64url")}`;
};

export const decryptToken = (cipherText) => {
  if (!cipherText || typeof cipherText !== "string") return "";
  const parts = cipherText.split(".");
  if (parts.length !== 3) return "";
  try {
    const [ivB64, tagB64, dataB64] = parts;
    const iv = Buffer.from(ivB64, "base64url");
    const authTag = Buffer.from(tagB64, "base64url");
    const encrypted = Buffer.from(dataB64, "base64url");
    const decipher = crypto.createDecipheriv("aes-256-gcm", getEncryptionKey(), iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
    return decrypted.toString("utf8");
  } catch (err) {
    console.warn("[PaytmGmail] Token decrypt failed:", err.message);
    return "";
  }
};

/**
 * Extracts UPI ID (pa), Payee Name (pn), and optional Merchant Code (mc) from a UPI URI string.
 */
export const parseUpiUri = (rawText) => {
  const text = String(rawText || "").trim();
  if (!text) return null;

  const directUpiRegex = /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z]{2,64}$/;
  if (directUpiRegex.test(text)) {
    return { upiId: text, payeeName: "", merchantCode: "", rawQr: text };
  }

  try {
    const normalized = text.replace(/^upi:\/\//i, "https://upi.local/");
    const parsedUrl = new URL(normalized);
    const params = parsedUrl.searchParams;
    const upiId = (params.get("pa") || params.get("PA") || "").trim();
    const payeeName = (params.get("pn") || params.get("PN") || "").trim();
    const merchantCode = (params.get("mc") || params.get("MC") || "").trim();
    if (upiId && directUpiRegex.test(upiId)) {
      return { upiId, payeeName, merchantCode, rawQr: text };
    }
  } catch {
    // Fallback regex scan below
  }

  const paMatch = text.match(/[?&]pa=([^&\s]+)/i);
  if (paMatch && paMatch[1]) {
    const decoded = decodeURIComponent(paMatch[1]).trim();
    if (directUpiRegex.test(decoded)) {
      const pnMatch = text.match(/[?&]pn=([^&\s]+)/i);
      const mcMatch = text.match(/[?&]mc=([^&\s]+)/i);
      return {
        upiId: decoded,
        payeeName: pnMatch ? decodeURIComponent(pnMatch[1]).trim() : "",
        merchantCode: mcMatch ? decodeURIComponent(mcMatch[1]).trim() : "",
        rawQr: text
      };
    }
  }

  const anyUpi = text.match(/[a-zA-Z0-9._-]{2,256}@[a-zA-Z]{2,64}/);
  if (anyUpi) {
    return { upiId: anyUpi[0], payeeName: "", merchantCode: "", rawQr: text };
  }

  return null;
};

/**
 * Decodes a PNG data URI (or base64 PNG buffer) containing a Paytm/UPI QR code and extracts the UPI ID.
 */
export const extractUpiFromQrImage = (imageDataUri) => {
  if (!imageDataUri || typeof imageDataUri !== "string") {
    throw new Error("QR image data is required");
  }

  let base64Part = imageDataUri.trim();
  if (base64Part.includes(",")) {
    base64Part = base64Part.split(",")[1];
  }
  const buffer = Buffer.from(base64Part, "base64");
  if (!buffer.length) {
    throw new Error("Invalid QR image payload");
  }

  let png;
  try {
    png = PNG.sync.read(buffer);
  } catch {
    throw new Error("Unsupported QR image format. Please upload a valid QR image (PNG/JPG/WebP).");
  }

  const decoded = jsQR(new Uint8ClampedArray(png.data), png.width, png.height, {
    inversionAttempts: "attemptBoth"
  });

  if (!decoded || !decoded.data) {
    throw new Error("Could not detect a valid QR code in this image. Please upload a clear Paytm QR image.");
  }

  const parsed = parseUpiUri(decoded.data);
  if (!parsed || !parsed.upiId) {
    throw new Error("QR code detected, but no valid UPI ID (pa=) was found inside it.");
  }

  return parsed;
};

const extractSenderEmail = (fromHeader) => {
  const str = String(fromHeader || "").trim();
  const angleMatch = str.match(/<([^>]+)>/);
  const raw = angleMatch ? angleMatch[1] : str;
  return raw.trim().toLowerCase();
};

/**
 * Converts Paytm Business HTML email into normalized readable text and extracts payment fields.
 */
export const parsePaytmPaymentEmail = ({
  html = "",
  text = "",
  fromHeader = "",
  subject = "",
  internalDateMs = 0,
  messageId = ""
}) => {
  const senderEmail = extractSenderEmail(fromHeader);
  const isValidSender = senderEmail === PAYTM_SENDER_EMAIL;

  let cleanText = "";
  if (html) {
    const $ = cheerio.load(html);
    $("style, script, noscript, head").remove();
    $("br, p, div, tr, td, th, li, h1, h2, h3, h4, h5, h6, span").each((_, el) => {
      $(el).append(" ");
    });
    cleanText = $.text();
  } else {
    cleanText = String(text || "");
  }

  const normalized = cleanText
    .replace(/&#8377;|&#x20b9;/gi, "₹")
    .replace(/\uFFFC/g, " ")
    .replace(/\u00A0/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const isPaymentReceived =
    /payment\s+received/i.test(normalized) ||
    /payment\s+received/i.test(subject) ||
    /(?:₹|Rs\.?|INR)\s*[0-9][0-9,]*(?:\.[0-9]{1,2})?\s+paid\b/i.test(subject);

  const orderMatch = normalized.match(/Order\s*ID\s*[:#-]?\s*([A-Za-z0-9_-]{6,64})/i);
  const orderId = orderMatch ? orderMatch[1].trim() : "";

  let amount = NaN;
  const amountAfterReceived = normalized.match(
    /Payment\s+Received[\s\S]{0,120}?(?:₹|Rs\.?|INR)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/i
  );
  const amountFallback = normalized.match(/(?:₹|Rs\.?|INR)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/i);
  const subjectAmount = String(subject || "").match(/(?:₹|Rs\.?|INR)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/i);
  const rawAmtStr = amountAfterReceived?.[1] || amountFallback?.[1] || subjectAmount?.[1] || "";
  if (rawAmtStr) {
    amount = parseFloat(rawAmtStr.replace(/,/g, ""));
  }

  const payerMatch = normalized.match(
    /\bFrom\s+(.+?)(?=\s+In\s+Account\s+of|\s+Order\s*ID|\s+For\s+any\s+assistance|$)/i
  );
  const payer = payerMatch ? payerMatch[1].trim() : "";

  const accountMatch = normalized.match(
    /In\s+Account\s+of\s+(.+?)(?=\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2},|\s+Order\s*ID|$)/i
  );
  const accountName = accountMatch ? accountMatch[1].trim() : "";

  const utrMatch = normalized.match(/(?:UTR|RRN|UPI\s*Ref(?:erence)?(?:\s*No\.?)?)\s*[:#-]?\s*(\d{12})/i);
  const utr = utrMatch
    ? utrMatch[1]
    : `PTM${String(messageId || Date.now()).replace(/[^A-Za-z0-9]/g, "").slice(-10).toUpperCase()}`;

  return {
    isValidSender,
    senderEmail,
    isPaymentReceived,
    orderId,
    amount,
    payer,
    accountName,
    utr,
    messageId,
    receivedAt: internalDateMs ? new Date(internalDateMs) : new Date(),
    snippet: normalized.slice(0, 320)
  };
};

/**
 * Checks if merchant has 16-digit Gmail App Password (IMAP) verification configured.
 */
export const isPaytmEmailVerificationReady = (paytm) => {
  const g = paytm?.gmail;
  return Boolean(g?.isConnected && g?.email && g?.appPassword);
};
