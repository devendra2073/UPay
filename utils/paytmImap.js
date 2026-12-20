import tls from "node:tls";
import { parsePaytmPaymentEmail } from "./paytmGmail.js";

const GMAIL_IMAP_HOST = "imap.gmail.com";
const GMAIL_IMAP_PORT = 993;

const escapeImapStr = (str) =>
  String(str || "")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r|\n/g, "");

/**
 * Minimal, zero-dependency IMAP4rev1 TLS client tailored for Gmail read-only queries.
 * Correctly handles multi-chunk responses and IMAP literal blocks ({size}\r\n...).
 */
class SimpleImapClient {
  constructor({ host = GMAIL_IMAP_HOST, port = GMAIL_IMAP_PORT, timeoutMs = 10000 } = {}) {
    this.host = host;
    this.port = port;
    this.timeoutMs = timeoutMs;
    this.socket = null;
    this.tagCounter = 0;
    this.buffer = Buffer.alloc(0);
    this.pending = null;
  }

  connect() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.destroy();
          reject(new Error("IMAP connection timed out"));
        }
      }, this.timeoutMs);

      this.socket = tls.connect(
        {
          host: this.host,
          port: this.port,
          servername: this.host,
          rejectUnauthorized: true
        },
        () => {}
      );

      this.socket.on("data", (chunk) => {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        if (!settled) {
          const text = this.buffer.toString("latin1");
          const nlIdx = text.indexOf("\r\n");
          if (nlIdx !== -1) {
            const greeting = text.slice(0, nlIdx);
            this.buffer = this.buffer.subarray(nlIdx + 2);
            clearTimeout(timer);
            settled = true;
            if (greeting.startsWith("* OK")) {
              resolve(greeting);
            } else {
              this.destroy();
              reject(new Error(`Unexpected IMAP greeting: ${greeting}`));
            }
          }
          return;
        }
        this._checkPending();
      });

      this.socket.on("error", (err) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          reject(err);
        } else if (this.pending) {
          const p = this.pending;
          this.pending = null;
          clearTimeout(p.timer);
          p.reject(err);
        }
      });

      this.socket.on("close", () => {
        clearTimeout(timer);
        if (this.pending) {
          const p = this.pending;
          this.pending = null;
          clearTimeout(p.timer);
          p.reject(new Error("IMAP connection closed unexpectedly"));
        }
      });
    });
  }

  _checkPending() {
    if (!this.pending) return;
    const { tag, resolve, reject, timer } = this.pending;
    const str = this.buffer.toString("latin1");
    // Look for tagged completion line at start or after \r\n: "<tag> OK|NO|BAD ..."
    const tagRegex = new RegExp(`(?:^|\\r\\n)${tag} (OK|NO|BAD)[^\\r\\n]*\\r\\n`);
    const match = tagRegex.exec(str);
    if (!match) return;

    const endByteOffset = match.index + match[0].length;
    const rawResponse = this.buffer.subarray(0, endByteOffset);
    this.buffer = this.buffer.subarray(endByteOffset);

    this.pending = null;
    clearTimeout(timer);

    const status = match[1];
    const responseText = rawResponse.toString("latin1");
    if (status === "OK") {
      resolve({ status, raw: rawResponse, text: responseText });
    } else {
      const errLine = match[0].trim();
      reject(new Error(errLine || `IMAP command failed (${status})`));
    }
  }

  command(cmd) {
    return new Promise((resolve, reject) => {
      if (!this.socket || this.socket.destroyed) {
        return reject(new Error("IMAP socket not connected"));
      }
      this.tagCounter += 1;
      const tag = `A${String(this.tagCounter).padStart(4, "0")}`;
      const timer = setTimeout(() => {
        if (this.pending && this.pending.tag === tag) {
          this.pending = null;
          reject(new Error(`IMAP command timed out: ${cmd.split(" ")[0]}`));
        }
      }, this.timeoutMs);

      this.pending = { tag, resolve, reject, timer };
      this.socket.write(`${tag} ${cmd}\r\n`);
    });
  }

  async login(email, appPassword) {
    const cleanPass = String(appPassword || "").replace(/\s+/g, "");
    return this.command(`LOGIN "${escapeImapStr(email)}" "${escapeImapStr(cleanPass)}"`);
  }

  async examine(mailbox = "INBOX") {
    return this.command(`EXAMINE "${escapeImapStr(mailbox)}"`);
  }

  async uidSearch(criteria) {
    const res = await this.command(`UID SEARCH ${criteria}`);
    const match = res.text.match(/^\* SEARCH([^\r\n]*)/m);
    if (!match || !match[1]) return [];
    return match[1]
      .trim()
      .split(/\s+/)
      .filter((id) => /^\d+$/.test(id));
  }

  async uidFetchRaw(uid) {
    const res = await this.command(`UID FETCH ${uid} (INTERNALDATE BODY.PEEK[])`);
    const rawStr = res.raw.toString("latin1");
    const dateMatch = rawStr.match(/INTERNALDATE "([^"]+)"/i);
    const internalDateMs = dateMatch ? Date.parse(dateMatch[1]) || 0 : 0;

    // Extract IMAP literal {byteCount}\r\n<exact bytes>
    const litMatch = /BODY\[\]\s*\{(\d+)\}\r\n/i.exec(rawStr);
    if (!litMatch) {
      return { internalDateMs, rawEmail: "" };
    }
    const byteLen = parseInt(litMatch[1], 10);
    const bodyStart = litMatch.index + litMatch[0].length;
    const rawEmailBuf = res.raw.subarray(bodyStart, bodyStart + byteLen);
    return {
      internalDateMs,
      rawEmail: rawEmailBuf.toString("utf8")
    };
  }

  async logout() {
    try {
      if (this.socket && !this.socket.destroyed) {
        await this.command("LOGOUT").catch(() => {});
      }
    } finally {
      this.destroy();
    }
  }

  destroy() {
    if (this.socket && !this.socket.destroyed) {
      this.socket.destroy();
    }
    this.socket = null;
  }
}

// ==========================================
// RFC822 / MIME Email Decoder
// ==========================================

const decodeQuotedPrintable = (input) => {
  const cleaned = String(input || "").replace(/=\r?\n/g, "");
  const bytes = [];
  for (let i = 0; i < cleaned.length; i++) {
    if (cleaned[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(cleaned.slice(i + 1, i + 3))) {
      bytes.push(parseInt(cleaned.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(cleaned.charCodeAt(i) & 0xff);
    }
  }
  return Buffer.from(bytes).toString("utf8");
};

const decodeTransferEncoding = (body, encoding) => {
  const enc = String(encoding || "").trim().toLowerCase();
  if (enc === "base64") {
    return Buffer.from(String(body || "").replace(/\s+/g, ""), "base64").toString("utf8");
  }
  if (enc === "quoted-printable") {
    return decodeQuotedPrintable(body);
  }
  return String(body || "");
};

const parseHeadersBlock = (headerText) => {
  const unfolded = String(headerText || "").replace(/\r?\n[ \t]+/g, " ");
  const headers = {};
  for (const line of unfolded.split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    if (!headers[key]) headers[key] = val;
    else headers[key] += `, ${val}`;
  }
  return headers;
};

const extractMimeParts = (rawPart, acc = { html: "", text: "" }) => {
  const splitMatch = /\r?\n\r?\n/.exec(rawPart);
  if (!splitMatch) return acc;

  const headerText = rawPart.slice(0, splitMatch.index);
  const bodyText = rawPart.slice(splitMatch.index + splitMatch[0].length);
  const headers = parseHeadersBlock(headerText);
  const contentType = headers["content-type"] || "text/plain";
  const encoding = headers["content-transfer-encoding"] || "";

  if (/^multipart\//i.test(contentType)) {
    const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
    const boundary = boundaryMatch ? (boundaryMatch[1] || boundaryMatch[2]) : "";
    if (!boundary) return acc;

    const segments = bodyText.split(`--${boundary}`);
    for (let i = 1; i < segments.length; i++) {
      const seg = segments[i];
      if (seg.startsWith("--")) break;
      const trimmed = seg.replace(/^\r?\n/, "");
      extractMimeParts(trimmed, acc);
    }
    return acc;
  }

  const decoded = decodeTransferEncoding(bodyText, encoding);
  if (/text\/html/i.test(contentType)) {
    acc.html += (acc.html ? "\n" : "") + decoded;
  } else if (/text\/plain/i.test(contentType)) {
    acc.text += (acc.text ? "\n" : "") + decoded;
  }
  return acc;
};

export const parseRawRfc822Email = (rawEmail) => {
  const splitMatch = /\r?\n\r?\n/.exec(rawEmail || "");
  const headerText = splitMatch ? rawEmail.slice(0, splitMatch.index) : "";
  const headers = parseHeadersBlock(headerText);
  const bodies = extractMimeParts(rawEmail || "");
  return {
    headers,
    from: headers["from"] || "",
    subject: headers["subject"] || "",
    messageId: headers["message-id"] || "",
    deliveredTo: headers["delivered-to"] || "",
    xForwardedFor: headers["x-forwarded-for"] || "",
    html: bodies.html,
    text: bodies.text
  };
};

// ==========================================
// Public Helpers
// ==========================================

export const getCentralForwardConfig = () => {
  const email = (process.env.PAYTM_FORWARD_EMAIL || process.env.EMAIL || "").trim();
  const appPassword = (process.env.PAYTM_FORWARD_APP_PASSWORD || process.env.GOOGLE_APP_PASSWORD || "").trim();
  return { email, appPassword, isConfigured: Boolean(email && appPassword) };
};

export const testImapConnection = async ({ email, appPassword }) => {
  const cleanEmail = String(email || "").trim();
  const cleanPass = String(appPassword || "").replace(/\s+/g, "");
  if (!cleanEmail || !cleanPass) {
    throw new Error("Gmail address and 16-digit App Password are required");
  }
  const client = new SimpleImapClient({ timeoutMs: 10000 });
  try {
    await client.connect();
    await client.login(cleanEmail, cleanPass);
    await client.examine("INBOX");
    return { status: true, email: cleanEmail };
  } finally {
    await client.logout();
  }
};

/**
 * Verifies a Paytm payment email via Gmail IMAP (works for both Merchant App-Password IMAP
 * and UPay Central Auto-Forwarding Inbox).
 */
const formatImapDate = (dateObj) => {
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const d = String(dateObj.getUTCDate()).padStart(2, "0");
  const m = months[dateObj.getUTCMonth()];
  const y = dateObj.getUTCFullYear();
  return `${d}-${m}-${y}`;
};

const searchRecentCandidateUids = async (client, { orderId = "", onlyPaytm = false } = {}) => {
  const escapedOrder = escapeImapStr(orderId);
  let uids = [];

  // Tier 1: Gmail native X-GM-RAW instant search
  if (orderId) {
    try {
      const rawQuery = onlyPaytm ? `from:no-reply@paytm.com ${escapedOrder}` : escapedOrder;
      uids = await client.uidSearch(`X-GM-RAW "${escapeImapStr(rawQuery)}"`);
    } catch {
      uids = [];
    }
  }

  // Tier 2: Standard IMAP FROM + SINCE (yesterday UTC to cover IST/UTC boundary — zero body-index lag!)
  if (!uids.length) {
    const sinceDate = formatImapDate(new Date(Date.now() - 24 * 60 * 60 * 1000));
    try {
      if (onlyPaytm) {
        uids = await client.uidSearch(`FROM "no-reply@paytm.com" SINCE ${sinceDate}`);
      } else {
        uids = await client.uidSearch(`SINCE ${sinceDate}`);
      }
    } catch {
      uids = [];
    }
  }

  // Tier 3: If still empty and not filtering by order, grab any FROM no-reply@paytm.com
  if (!uids.length && onlyPaytm) {
    try {
      uids = await client.uidSearch(`FROM "no-reply@paytm.com"`);
    } catch {
      uids = [];
    }
  }

  return uids;
};

export const verifyPaytmPaymentViaImap = async ({
  email,
  appPassword,
  orderId,
  expectedAmount,
  createdAtMs,
  allowForwardedFrom = ""
}) => {
  const cleanEmail = String(email || "").trim();
  const cleanPass = String(appPassword || "").replace(/\s+/g, "");
  if (!cleanEmail || !cleanPass) {
    throw new Error("IMAP_CREDENTIALS_MISSING");
  }

  const client = new SimpleImapClient({ timeoutMs: 10000 });
  try {
    await client.connect();
    await client.login(cleanEmail, cleanPass);

    const targetAmount = Number(expectedAmount);
    const targetOrderUpper = String(orderId).trim().toUpperCase();
    const createdMs = Number(createdAtMs || Date.now() - 10 * 60 * 1000);
    const allowedFwdLower = String(allowForwardedFrom || "").trim().toLowerCase();

    // Check INBOX first, then [Gmail]/All Mail (covers filters that Skip Inbox / Archive)
    const mailboxes = ["INBOX", "[Gmail]/All Mail"];
    let sawAnyEmail = false;

    for (const box of mailboxes) {
      try {
        await client.examine(box);
      } catch {
        continue;
      }

      const uids = await searchRecentCandidateUids(client, {
        orderId,
        onlyPaytm: !allowForwardedFrom
      });

      if (!uids.length) continue;
      sawAnyEmail = true;

      // Scan latest 10 candidate emails (newest first)
      const recentUids = uids.slice(-10).reverse();
      for (const uid of recentUids) {
        const { internalDateMs, rawEmail } = await client.uidFetchRaw(uid);
        if (!rawEmail) continue;

        const mime = parseRawRfc822Email(rawEmail);
        const parsed = parsePaytmPaymentEmail({
          html: mime.html,
          text: mime.text,
          fromHeader: mime.from,
          subject: mime.subject,
          internalDateMs,
          messageId: `IMAP${uid}`
        });

        const isDirectPaytmSender = parsed.isValidSender;
        const isTrustedForward =
          Boolean(allowedFwdLower) &&
          parsed.senderEmail === allowedFwdLower &&
          /no-reply@paytm\.com|paytm/i.test(`${mime.html} ${mime.text}`);

        const senderOk = isDirectPaytmSender || isTrustedForward;
        const isOrderMatch = parsed.orderId.toUpperCase() === targetOrderUpper;
        const isAmountMatch = Number.isFinite(parsed.amount) && Math.abs(parsed.amount - targetAmount) < 0.01;
        const isTimeValid = !internalDateMs || internalDateMs >= createdMs - 10 * 60 * 1000;

        if (senderOk && parsed.isPaymentReceived && isOrderMatch && isAmountMatch && isTimeValid) {
          return {
            verified: true,
            ...parsed,
            via: allowForwardedFrom ? "AUTO_FORWARD" : "IMAP_APP_PASSWORD"
          };
        }
      }
    }

    return { verified: false, reason: sawAnyEmail ? "EMAIL_CRITERIA_MISMATCH" : "NO_MATCHING_EMAIL" };
  } finally {
    await client.logout();
  }
};

export const fetchLatestPaytmEmailViaImap = async ({ email, appPassword, allowForwardedFrom = "" }) => {
  const cleanEmail = String(email || "").trim();
  const cleanPass = String(appPassword || "").replace(/\s+/g, "");
  if (!cleanEmail || !cleanPass) {
    throw new Error("IMAP credentials are missing");
  }

  const client = new SimpleImapClient({ timeoutMs: 10000 });
  try {
    await client.connect();
    await client.login(cleanEmail, cleanPass);

    for (const box of ["INBOX", "[Gmail]/All Mail"]) {
      try {
        await client.examine(box);
      } catch {
        continue;
      }
      const uids = await searchRecentCandidateUids(client, { onlyPaytm: !allowForwardedFrom });
      if (!uids.length) continue;

      const recentUids = uids.slice(-5).reverse();
      for (const uid of recentUids) {
        const { internalDateMs, rawEmail } = await client.uidFetchRaw(uid);
        if (!rawEmail) continue;
        const mime = parseRawRfc822Email(rawEmail);
        const parsed = parsePaytmPaymentEmail({
          html: mime.html,
          text: mime.text,
          fromHeader: mime.from,
          subject: mime.subject,
          internalDateMs,
          messageId: `IMAP${uid}`
        });
        if (parsed.isValidSender || /no-reply@paytm\.com|paytm/i.test(`${mime.html} ${mime.text}`)) {
          return { found: true, mailbox: box, subject: mime.subject, ...parsed };
        }
      }
    }

    return { found: false, message: "No recent Paytm payment email found in INBOX or All Mail." };
  } finally {
    await client.logout();
  }
};

/**
 * Looks up Google's Gmail Forwarding Confirmation email in UPay's central inbox
 * so the merchant can copy the 9-digit confirmation code right from the UPay Dashboard.
 */
export const fetchGmailForwardingConfirmation = async ({ merchantEmail }) => {
  const cfg = getCentralForwardConfig();
  if (!cfg.isConfigured) {
    throw new Error("Central forwarding inbox is not configured on the server (EMAIL / GOOGLE_APP_PASSWORD).");
  }
  const cleanMerchant = String(merchantEmail || "").trim().toLowerCase();
  if (!cleanMerchant || !cleanMerchant.includes("@")) {
    throw new Error("Please enter your Paytm-registered Gmail address first.");
  }

  const client = new SimpleImapClient({ timeoutMs: 10000 });
  try {
    await client.connect();
    await client.login(cfg.email, cfg.appPassword);
    await client.examine("INBOX");

    const uids = await client.uidSearch(
      `FROM "forwarding-noreply@google.com" TEXT "${escapeImapStr(cleanMerchant)}"`
    );
    if (!uids.length) {
      return {
        found: false,
        message: `No Gmail forwarding confirmation email found yet for ${cleanMerchant}. Add ${cfg.email} in Gmail Settings → Forwarding first, then click again.`
      };
    }

    const latestUid = uids[uids.length - 1];
    const { rawEmail } = await client.uidFetchRaw(latestUid);
    const mime = parseRawRfc822Email(rawEmail);
    const combined = `${mime.text}\n${mime.html}`;

    const codeMatch = combined.match(/Confirmation\s+code\s*[:#-]?\s*(\d{6,12})/i) || combined.match(/\b(\d{9})\b/);
    const linkMatch = combined.match(/https:\/\/mail-settings\.google\.com\/mail\/vf-[^\s"'<>]+/i);

    return {
      found: true,
      code: codeMatch ? codeMatch[1] : "",
      confirmLink: linkMatch ? linkMatch[0] : "",
      message: codeMatch
        ? `Gmail Forwarding Confirmation Code found: ${codeMatch[1]}`
        : "Forwarding confirmation email found! Open the link below to approve forwarding."
    };
  } finally {
    await client.logout();
  }
};
