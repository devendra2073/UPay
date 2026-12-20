import crypto from "node:crypto";
import { OAuth2Client } from "google-auth-library";
import * as cheerio from "cheerio";
import { PNG } from "pngjs";
import jsQR from "jsqr";
import user from "../schema/user.model.js";

const GMAIL_SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/userinfo.email"
];

const PAYTM_SENDER_EMAIL = "no-reply@paytm.com";
const DEFAULT_GOOGLE_CLIENT_ID =
  "382846360562-rvchitsflgo2tnmqlk5o7ueps7p877kt.apps.googleusercontent.com";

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

export const getGoogleClientId = () =>
  (process.env.GOOGLE_CLIENT_ID || DEFAULT_GOOGLE_CLIENT_ID).trim();

export const getGoogleClientSecret = () =>
  (process.env.GOOGLE_CLIENT_SECRET || "").trim();

export const getGmailRedirectUri = (req) => {
  if (process.env.GOOGLE_GMAIL_REDIRECT_URI) {
    return process.env.GOOGLE_GMAIL_REDIRECT_URI.trim();
  }
  const forwardedProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
  const proto = forwardedProto || req.protocol || "https";
  const host = req.headers["x-forwarded-host"] || req.get("host") || "u-pay-seven.vercel.app";
  return `${proto}://${host}/user/dashboard/paytm/gmail/callback`;
};

export const createOAuthClient = (req) => {
  const clientId = getGoogleClientId();
  const clientSecret = getGoogleClientSecret();
  const redirectUri = req ? getGmailRedirectUri(req) : process.env.GOOGLE_GMAIL_REDIRECT_URI || "";
  return new OAuth2Client(clientId, clientSecret, redirectUri);
};

export const buildGmailAuthUrl = (req, stateToken) => {
  const client = createOAuthClient(req);
  return client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: true,
    scope: GMAIL_SCOPES,
    state: stateToken
  });
};

export const exchangeGmailAuthCode = async (req, code) => {
  const client = createOAuthClient(req);
  const { tokens } = await client.getToken(code);
  if (!tokens?.access_token) {
    throw new Error("Google did not return an access token");
  }

  // Fetch connected Gmail address from Gmail API profile
  let gmailEmail = "";
  const profileResp = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/profile", {
    headers: { Authorization: `Bearer ${tokens.access_token}` }
  });
  if (profileResp.ok) {
    const profileJson = await profileResp.json();
    gmailEmail = profileJson.emailAddress || "";
  }

  if (!gmailEmail) {
    const userInfoResp = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
      headers: { Authorization: `Bearer ${tokens.access_token}` }
    });
    if (userInfoResp.ok) {
      const userInfo = await userInfoResp.json();
      gmailEmail = userInfo.email || "";
    }
  }

  return {
    email: gmailEmail,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token || "",
    tokenExpiry: tokens.expiry_date ? new Date(tokens.expiry_date) : new Date(Date.now() + 55 * 60 * 1000)
  };
};

/**
 * Returns a fresh Gmail OAuth2 access token for the merchant, refreshing via refresh_token if needed.
 */
export const getValidGmailAccessToken = async (merchantDoc) => {
  const gmailCfg = merchantDoc?.paytm?.gmail;
  if (!gmailCfg?.isConnected) {
    throw new Error("GMAIL_NOT_CONNECTED");
  }

  const storedAccess = decryptToken(gmailCfg.accessToken);
  const storedRefresh = decryptToken(gmailCfg.refreshToken);
  const expiryMs = gmailCfg.tokenExpiry ? new Date(gmailCfg.tokenExpiry).getTime() : 0;

  // Reuse access token if still valid for at least 2 minutes
  if (storedAccess && expiryMs - Date.now() > 2 * 60 * 1000) {
    return storedAccess;
  }

  if (!storedRefresh) {
    await user.updateOne(
      { _id: merchantDoc._id },
      { $set: { "paytm.gmail.isConnected": false } }
    );
    throw new Error("GMAIL_REAUTH_REQUIRED");
  }

  const clientId = getGoogleClientId();
  const clientSecret = getGoogleClientSecret();
  if (!clientSecret) {
    throw new Error("GOOGLE_CLIENT_SECRET_MISSING");
  }

  const tokenResp = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: storedRefresh,
      grant_type: "refresh_token"
    }).toString()
  });

  const tokenData = await tokenResp.json();
  if (!tokenResp.ok || !tokenData.access_token) {
    if (tokenData.error === "invalid_grant") {
      await user.updateOne(
        { _id: merchantDoc._id },
        { $set: { "paytm.gmail.isConnected": false } }
      );
      throw new Error("GMAIL_REAUTH_REQUIRED");
    }
    throw new Error(tokenData.error_description || tokenData.error || "Failed to refresh Gmail token");
  }

  const newExpiry = new Date(Date.now() + Number(tokenData.expires_in || 3500) * 1000);
  await user.updateOne(
    { _id: merchantDoc._id },
    {
      $set: {
        "paytm.gmail.accessToken": encryptToken(tokenData.access_token),
        "paytm.gmail.tokenExpiry": newExpiry
      }
    }
  );

  return tokenData.access_token;
};

/**
 * Extracts UPI ID (pa), Payee Name (pn), and optional Merchant Code (mc) from a UPI URI string.
 */
export const parseUpiUri = (rawText) => {
  const text = String(rawText || "").trim();
  if (!text) return null;

  // Direct UPI ID entered
  const directUpiRegex = /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z]{2,64}$/;
  if (directUpiRegex.test(text)) {
    return { upiId: text, payeeName: "", merchantCode: "", rawQr: text };
  }

  // Standard upi://pay?pa=...&pn=... URI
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

  // Last resort: find any valid VPA inside QR string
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

const decodeBase64Url = (str) => {
  if (!str) return "";
  const normalized = str.replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(normalized, "base64").toString("utf8");
};

const extractBodiesFromPayload = (payload, acc = { html: "", text: "" }) => {
  if (!payload) return acc;
  const mimeType = String(payload.mimeType || "").toLowerCase();

  if (payload.body?.data) {
    const content = decodeBase64Url(payload.body.data);
    if (mimeType === "text/html") {
      acc.html += (acc.html ? "\n" : "") + content;
    } else if (mimeType === "text/plain") {
      acc.text += (acc.text ? "\n" : "") + content;
    } else if (!acc.html && content.includes("<html")) {
      acc.html += content;
    } else if (!acc.text) {
      acc.text += content;
    }
  }

  if (Array.isArray(payload.parts)) {
    for (const part of payload.parts) {
      extractBodiesFromPayload(part, acc);
    }
  }
  return acc;
};

const extractHeader = (headers, name) => {
  if (!Array.isArray(headers)) return "";
  const target = name.toLowerCase();
  const found = headers.find((h) => String(h.name || "").toLowerCase() === target);
  return found ? String(found.value || "") : "";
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
    // Insert space around block/table elements so adjacent cells don't merge unpredictably
    $("br, p, div, tr, td, th, li, h1, h2, h3, h4, h5, h6, span").each((_, el) => {
      $(el).append(" ");
    });
    cleanText = $.text();
  } else {
    cleanText = String(text || "");
  }

  // Normalize whitespace, HTML rupee entity fallback, & unicode object replacement chars (\uFFFC)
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

  // Extract Order ID (e.g., "Order ID: ORDER1797769031763622")
  const orderMatch = normalized.match(/Order\s*ID\s*[:#-]?\s*([A-Za-z0-9_-]{6,64})/i);
  const orderId = orderMatch ? orderMatch[1].trim() : "";

  // Extract Amount (handles "Payment Received ₹ 1", "₹1,250.50", "Rs. 1.00 paid at...", "INR 1.00")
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

  // Extract Payer info (e.g., "From BHIM UPI 8874XX@ybl")
  const payerMatch = normalized.match(
    /\bFrom\s+(.+?)(?=\s+In\s+Account\s+of|\s+Order\s*ID|\s+For\s+any\s+assistance|$)/i
  );
  const payer = payerMatch ? payerMatch[1].trim() : "";

  // Extract Merchant Account Name (e.g., "In Account of Devendra Nishad")
  const accountMatch = normalized.match(
    /In\s+Account\s+of\s+(.+?)(?=\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2},|\s+Order\s*ID|$)/i
  );
  const accountName = accountMatch ? accountMatch[1].trim() : "";

  // Extract 12-digit UTR/RRN if present in email, else generate deterministic Gmail-backed reference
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
 * Checks the merchant's connected Gmail inbox for a Paytm Business payment confirmation email
 * matching the exact Order ID and Amount.
 */
const listGmailMessages = async (accessToken, query, maxResults = 8) => {
  const listUrl = new URL("https://gmail.googleapis.com/gmail/v1/users/me/messages");
  listUrl.searchParams.set("q", query);
  listUrl.searchParams.set("maxResults", String(maxResults));
  const listResp = await fetch(listUrl.toString(), {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(8000)
  });
  if (listResp.status === 401) throw new Error("GMAIL_TOKEN_EXPIRED");
  if (!listResp.ok) {
    const errText = await listResp.text().catch(() => "");
    throw new Error(`Gmail list error (${listResp.status}): ${errText.slice(0, 120)}`);
  }
  const listData = await listResp.json();
  return Array.isArray(listData.messages) ? listData.messages : [];
};

const fetchAndParseGmailMessage = async (accessToken, msgId) => {
  const msgResp = await fetch(
    `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(msgId)}?format=full`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(8000)
    }
  );
  if (!msgResp.ok) return null;
  const fullMsg = await msgResp.json();
  const headers = fullMsg.payload?.headers || [];
  const fromHeader = extractHeader(headers, "From");
  const subject = extractHeader(headers, "Subject");
  const internalDateMs = Number(fullMsg.internalDate || 0);
  const bodies = extractBodiesFromPayload(fullMsg.payload);
  return {
    subject,
    internalDateMs,
    parsed: parsePaytmPaymentEmail({
      html: bodies.html,
      text: bodies.text,
      fromHeader,
      subject,
      internalDateMs,
      messageId: fullMsg.id
    })
  };
};

export const verifyPaytmPaymentViaGmail = async (
  merchantDoc,
  { orderId, expectedAmount, createdAtMs }
) => {
  const accessToken = await getValidGmailAccessToken(merchantDoc);
  const createdMs = Number(createdAtMs || Date.now() - 10 * 60 * 1000);

  // Stage 1: Fast exact Order ID search (newer_than:2d avoids epoch/timezone bugs)
  let messages = await listGmailMessages(
    accessToken,
    `from:${PAYTM_SENDER_EMAIL} "${orderId}" newer_than:2d`,
    5
  );

  // Stage 2: Fallback — scan latest 8 Paytm emails directly (handles fresh email indexing delay)
  if (!messages.length) {
    messages = await listGmailMessages(accessToken, `from:${PAYTM_SENDER_EMAIL} newer_than:1d`, 8);
  }

  if (!messages.length) {
    return { verified: false, reason: "NO_MATCHING_EMAIL" };
  }

  const targetAmount = Number(expectedAmount);
  const targetOrderUpper = String(orderId).trim().toUpperCase();

  for (const msg of messages) {
    const fetched = await fetchAndParseGmailMessage(accessToken, msg.id);
    if (!fetched) continue;
    const { parsed, internalDateMs } = fetched;

    const isOrderMatch = parsed.orderId.toUpperCase() === targetOrderUpper;
    const isAmountMatch = Number.isFinite(parsed.amount) && Math.abs(parsed.amount - targetAmount) < 0.01;
    const isTimeValid = !internalDateMs || internalDateMs >= createdMs - 10 * 60 * 1000;

    if (parsed.isValidSender && parsed.isPaymentReceived && isOrderMatch && isAmountMatch && isTimeValid) {
      return {
        verified: true,
        ...parsed
      };
    }
  }

  return { verified: false, reason: "EMAIL_CRITERIA_MISMATCH" };
};

export const fetchLatestPaytmEmailViaOAuth = async (merchantDoc) => {
  const accessToken = await getValidGmailAccessToken(merchantDoc);
  const messages = await listGmailMessages(accessToken, `from:${PAYTM_SENDER_EMAIL}`, 1);
  if (!messages.length) return { found: false, message: "No emails from no-reply@paytm.com found in Gmail." };
  const fetched = await fetchAndParseGmailMessage(accessToken, messages[0].id);
  if (!fetched) return { found: false, message: "Could not read latest Paytm email." };
  return { found: true, subject: fetched.subject, ...fetched.parsed };
};


/**
 * Checks if merchant has any active Paytm email verification method configured
 * (AUTO_FORWARD, IMAP_APP_PASSWORD, or OAUTH).
 */
export const isPaytmEmailVerificationReady = (paytm) => {
  const g = paytm?.gmail;
  if (!g?.isConnected) return false;
  const method = g.method || (g.refreshToken ? "OAUTH" : g.appPassword ? "IMAP_APP_PASSWORD" : "NONE");
  if (method === "AUTO_FORWARD") {
    return Boolean(g.forwardFromEmail || g.email);
  }
  if (method === "IMAP_APP_PASSWORD") {
    return Boolean(g.email && g.appPassword);
  }
  if (method === "OAUTH") {
    return Boolean(g.refreshToken);
  }
  return Boolean(g.refreshToken || g.appPassword);
};
