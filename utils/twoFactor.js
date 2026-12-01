import crypto from "crypto";
import jwt from "jsonwebtoken";
import { UAParser } from "ua-parser-js";

export const JWT_SECRET = () => process.env.JWT || "upay_secret_key";
export const TRUSTED_DEVICE_COOKIE = "upay_trusted_device";
export const PENDING_2FA_COOKIE = "upay_2fa_pending";
export const PASSKEY_REG_COOKIE = "upay_passkey_reg";
export const TRUSTED_DEVICE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const SESSION_REMEMBER_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const SESSION_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const PENDING_2FA_TTL_MS = 5 * 60 * 1000; // 5 minutes

// ============================================================================
// Base32 (RFC 4648) & TOTP (RFC 6238 / RFC 4226)
// ============================================================================
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(buffer) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  let bits = 0;
  let value = 0;
  let output = "";
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

export function base32Decode(str) {
  const clean = String(str || "")
    .toUpperCase()
    .replace(/=+$/g, "")
    .replace(/[^A-Z2-7]/g, "");
  let bits = 0;
  let value = 0;
  const out = [];
  for (let i = 0; i < clean.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function generateTotpSecret(numBytes = 20) {
  return base32Encode(crypto.randomBytes(numBytes));
}

export function buildOtpAuthUri({ secret, email, issuer = "UPay 2.0" }) {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(email)}`;
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: "SHA1",
    digits: "6",
    period: "30"
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

export function generateTotpToken(secret, timeMs = Date.now(), step = 30, digits = 6) {
  const key = base32Decode(secret);
  const counter = Math.floor(timeMs / 1000 / step);
  const counterBuf = Buffer.alloc(8);
  const high = Math.floor(counter / 0x100000000);
  const low = counter >>> 0;
  counterBuf.writeUInt32BE(high, 0);
  counterBuf.writeUInt32BE(low, 4);

  const hmac = crypto.createHmac("sha1", key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);

  const otp = binary % Math.pow(10, digits);
  return String(otp).padStart(digits, "0");
}

export function verifyTotpToken(secret, token, window = 1, timeMs = Date.now(), step = 30, digits = 6) {
  if (!secret || !token) return false;
  const cleanToken = String(token).replace(/\s+/g, "").trim();
  if (!/^\d{6}$/.test(cleanToken)) return false;

  const tokenBuf = Buffer.from(cleanToken, "utf8");
  for (let delta = -window; delta <= window; delta++) {
    const candidate = generateTotpToken(secret, timeMs + delta * step * 1000, step, digits);
    const candBuf = Buffer.from(candidate, "utf8");
    if (tokenBuf.length === candBuf.length && crypto.timingSafeEqual(tokenBuf, candBuf)) {
      return true;
    }
  }
  return false;
}

// ============================================================================
// Trusted Device ("Remember Me") & Cookie Helpers
// ============================================================================
export function hashToken(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

export function generateRandomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString("base64url");
}

export function isSecureRequest(req) {
  const proto = String(req.headers["x-forwarded-proto"] || req.protocol || "http").split(",")[0].trim();
  return proto === "https";
}

export function getCookieOptions(req, maxAgeMs) {
  const opts = {
    httpOnly: true,
    sameSite: "lax",
    secure: isSecureRequest(req),
    path: "/"
  };
  if (typeof maxAgeMs === "number") {
    opts.maxAge = maxAgeMs;
  }
  return opts;
}

export function parseDeviceLabel(req) {
  try {
    const uaString = req.headers["user-agent"] || "";
    const parser = new UAParser(uaString);
    const browser = parser.getBrowser().name || "Browser";
    const os = parser.getOS().name || "Unknown OS";
    return `${browser} on ${os}`;
  } catch {
    return "Trusted Browser";
  }
}

export function getClientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (forwarded) return String(forwarded).split(",")[0].trim();
  return req.ip || req.socket?.remoteAddress || "Unknown";
}

export function hasConfigured2FAMethod(userDoc) {
  const tf = userDoc?.twoFactor;
  if (!tf) return false;
  const hasApp = Boolean(tf.appEnabled && tf.totpSecret);
  const hasPasskey = Array.isArray(tf.passkeys) && tf.passkeys.length > 0;
  return hasApp || hasPasskey;
}

export function isTwoFactorActive(userDoc) {
  return Boolean(userDoc?.twoFactor?.enabled) && hasConfigured2FAMethod(userDoc);
}

export function findValidTrustedDevice(userDoc, req) {
  const rawToken = req.cookies?.[TRUSTED_DEVICE_COOKIE];
  if (!rawToken || !userDoc?.twoFactor?.trustedDevices?.length) return null;
  const incomingHash = hashToken(rawToken);
  const now = Date.now();
  return (
    userDoc.twoFactor.trustedDevices.find(
      (d) => d.tokenHash === incomingHash && new Date(d.expiresAt).getTime() > now
    ) || null
  );
}

export function addTrustedDevice(userDoc, req) {
  if (!userDoc.twoFactor) userDoc.twoFactor = {};
  if (!Array.isArray(userDoc.twoFactor.trustedDevices)) {
    userDoc.twoFactor.trustedDevices = [];
  }
  const now = Date.now();
  // Prune expired devices
  userDoc.twoFactor.trustedDevices = userDoc.twoFactor.trustedDevices.filter(
    (d) => new Date(d.expiresAt).getTime() > now
  );

  // If current device already has a valid token, refresh it; otherwise create a new one
  const existingToken = req.cookies?.[TRUSTED_DEVICE_COOKIE];
  if (existingToken) {
    const existingHash = hashToken(existingToken);
    const existing = userDoc.twoFactor.trustedDevices.find((d) => d.tokenHash === existingHash);
    if (existing) {
      existing.lastUsedAt = new Date(now);
      existing.expiresAt = new Date(now + TRUSTED_DEVICE_TTL_MS);
      existing.ip = getClientIp(req);
      return existingToken;
    }
  }

  const rawToken = generateRandomToken(32);
  userDoc.twoFactor.trustedDevices.unshift({
    tokenHash: hashToken(rawToken),
    deviceName: parseDeviceLabel(req),
    userAgent: String(req.headers["user-agent"] || "").slice(0, 250),
    ip: getClientIp(req),
    createdAt: new Date(now),
    lastUsedAt: new Date(now),
    expiresAt: new Date(now + TRUSTED_DEVICE_TTL_MS)
  });

  // Keep up to 10 most recent trusted devices
  if (userDoc.twoFactor.trustedDevices.length > 10) {
    userDoc.twoFactor.trustedDevices = userDoc.twoFactor.trustedDevices.slice(0, 10);
  }
  return rawToken;
}

export function signShortToken(payload, expiresIn = "5m") {
  return jwt.sign(payload, JWT_SECRET(), { expiresIn });
}

export function verifyShortToken(token) {
  if (!token) return null;
  try {
    return jwt.verify(token, JWT_SECRET());
  } catch {
    return null;
  }
}

// ============================================================================
// WebAuthn / Passkey (FIDO2) — Zero-Dependency CBOR, COSE & Signature Verify
// ============================================================================
export function base64UrlToBuffer(str) {
  if (Buffer.isBuffer(str)) return str;
  const normalized = String(str || "").replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + pad, "base64");
}

export function bufferToBase64Url(buf) {
  return Buffer.from(buf).toString("base64url");
}

/**
 * Minimal RFC 8949 CBOR decoder supporting all WebAuthn attestation & COSE key types.
 */
export function decodeCbor(buffer, initialOffset = 0) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);

  function readLength(addl, offset) {
    if (addl < 24) return { val: addl, offset };
    if (addl === 24) return { val: buf.readUInt8(offset), offset: offset + 1 };
    if (addl === 25) return { val: buf.readUInt16BE(offset), offset: offset + 2 };
    if (addl === 26) return { val: buf.readUInt32BE(offset), offset: offset + 4 };
    if (addl === 27) {
      const hi = buf.readUInt32BE(offset);
      const lo = buf.readUInt32BE(offset + 4);
      return { val: hi * 0x100000000 + lo, offset: offset + 8 };
    }
    throw new Error(`Unsupported CBOR additional info: ${addl}`);
  }

  function decodeAt(offset) {
    if (offset >= buf.length) throw new Error("Unexpected end of CBOR buffer");
    const first = buf[offset++];
    const major = first >> 5;
    const addl = first & 0x1f;

    if (major === 0) {
      const { val, offset: next } = readLength(addl, offset);
      return { value: val, offset: next };
    }
    if (major === 1) {
      const { val, offset: next } = readLength(addl, offset);
      return { value: -1 - val, offset: next };
    }
    if (major === 2) {
      const { val: len, offset: start } = readLength(addl, offset);
      return { value: buf.subarray(start, start + len), offset: start + len };
    }
    if (major === 3) {
      const { val: len, offset: start } = readLength(addl, offset);
      return { value: buf.subarray(start, start + len).toString("utf8"), offset: start + len };
    }
    if (major === 4) {
      const { val: len, offset: start } = readLength(addl, offset);
      const arr = [];
      let cur = start;
      for (let i = 0; i < len; i++) {
        const item = decodeAt(cur);
        arr.push(item.value);
        cur = item.offset;
      }
      return { value: arr, offset: cur };
    }
    if (major === 5) {
      const { val: len, offset: start } = readLength(addl, offset);
      const map = new Map();
      let cur = start;
      for (let i = 0; i < len; i++) {
        const k = decodeAt(cur);
        const v = decodeAt(k.offset);
        map.set(k.value, v.value);
        cur = v.offset;
      }
      return { value: map, offset: cur };
    }
    if (major === 6) {
      const { offset: next } = readLength(addl, offset);
      return decodeAt(next);
    }
    if (major === 7) {
      if (addl === 20) return { value: false, offset };
      if (addl === 21) return { value: true, offset };
      if (addl === 22 || addl === 23) return { value: null, offset };
      if (addl === 26) return { value: buf.readFloatBE(offset), offset: offset + 4 };
      if (addl === 27) return { value: buf.readDoubleBE(offset), offset: offset + 8 };
      return { value: null, offset };
    }
    throw new Error(`Unsupported CBOR major type: ${major}`);
  }

  return decodeAt(initialOffset);
}

/**
 * Convert a decoded COSE Key Map into SPKI PEM + algorithm identifier.
 * Supports ES256 (EC2 P-256, alg -7) and RS256 (RSA, alg -257).
 */
export function coseKeyToPem(coseMap) {
  const get = (k) => (coseMap instanceof Map ? coseMap.get(k) : coseMap[k]);
  const kty = get(1);
  const alg = get(3);

  // EC2 Key (kty === 2, crv === 1 -> P-256)
  if (kty === 2) {
    const crv = get(-1);
    const x = get(-2);
    const y = get(-3);
    if (crv !== 1 || !x || !y) {
      throw new Error("Unsupported EC2 curve; expected P-256 (ES256)");
    }
    const jwk = {
      kty: "EC",
      crv: "P-256",
      x: bufferToBase64Url(x),
      y: bufferToBase64Url(y)
    };
    const keyObj = crypto.createPublicKey({ key: jwk, format: "jwk" });
    return {
      publicKeyPem: keyObj.export({ type: "spki", format: "pem" }),
      alg: alg || -7
    };
  }

  // RSA Key (kty === 3)
  if (kty === 3) {
    const n = get(-1);
    const e = get(-2);
    if (!n || !e) throw new Error("Invalid RSA COSE key");
    const jwk = {
      kty: "RSA",
      n: bufferToBase64Url(n),
      e: bufferToBase64Url(e)
    };
    const keyObj = crypto.createPublicKey({ key: jwk, format: "jwk" });
    return {
      publicKeyPem: keyObj.export({ type: "spki", format: "pem" }),
      alg: alg || -257
    };
  }

  throw new Error(`Unsupported COSE key type: ${kty}`);
}

export function parseAuthenticatorData(authDataBuf) {
  const buf = Buffer.isBuffer(authDataBuf) ? authDataBuf : Buffer.from(authDataBuf);
  if (buf.length < 37) throw new Error("Invalid authenticatorData length");

  const rpIdHash = buf.subarray(0, 32);
  const flags = buf[32];
  const signCount = buf.readUInt32BE(33);

  const up = Boolean(flags & 0x01); // User Present
  const uv = Boolean(flags & 0x04); // User Verified
  const at = Boolean(flags & 0x40); // Attested Credential Data included

  let attestedCredentialData = null;
  if (at) {
    if (buf.length < 55) throw new Error("Truncated attested credential data");
    const aaguid = buf.subarray(37, 53);
    const credIdLen = buf.readUInt16BE(53);
    const credIdStart = 55;
    const credIdEnd = credIdStart + credIdLen;
    if (buf.length < credIdEnd) throw new Error("Truncated credentialId in authData");
    const credentialId = buf.subarray(credIdStart, credIdEnd);
    const { value: coseKey } = decodeCbor(buf, credIdEnd);
    attestedCredentialData = { aaguid, credentialId, coseKey };
  }

  return { rpIdHash, flags, up, uv, at, signCount, attestedCredentialData };
}

export function getRpConfig(req) {
  const hostHeader = req.headers["x-forwarded-host"] || req.get("host") || "localhost:3000";
  const host = String(hostHeader).split(",")[0].trim();
  const rpId = process.env.WEBAUTHN_RP_ID || host.split(":")[0];
  const proto = String(req.headers["x-forwarded-proto"] || req.protocol || "http")
    .split(",")[0]
    .trim();
  const origin = process.env.WEBAUTHN_ORIGIN || `${proto}://${host}`;
  return { rpId, rpName: "UPay 2.0", origin };
}

export function verifyWebAuthnRegistration({ credential, expectedChallenge, expectedOrigin, expectedRpId }) {
  if (!credential || !credential.response) {
    throw new Error("Missing WebAuthn registration payload");
  }

  const clientDataBuf = base64UrlToBuffer(credential.response.clientDataJSON);
  const clientData = JSON.parse(clientDataBuf.toString("utf8"));

  if (clientData.type !== "webauthn.create") {
    throw new Error("Invalid WebAuthn clientData type");
  }
  if (clientData.challenge !== expectedChallenge) {
    throw new Error("WebAuthn challenge mismatch");
  }
  if (expectedOrigin && clientData.origin !== expectedOrigin) {
    throw new Error(`WebAuthn origin mismatch (got ${clientData.origin})`);
  }

  let authDataBuf;
  let publicKeyPem;
  let alg = -7;
  let credentialIdB64 = credential.id;
  let counter = 0;

  if (credential.response.attestationObject) {
    const attObjBuf = base64UrlToBuffer(credential.response.attestationObject);
    const { value: attObj } = decodeCbor(attObjBuf);
    authDataBuf = attObj instanceof Map ? attObj.get("authData") : attObj.authData;
    const parsed = parseAuthenticatorData(authDataBuf);

    const expectedRpIdHash = crypto.createHash("sha256").update(expectedRpId).digest();
    if (!crypto.timingSafeEqual(parsed.rpIdHash, expectedRpIdHash)) {
      throw new Error("WebAuthn RP ID hash mismatch");
    }
    if (!parsed.up) {
      throw new Error("User presence flag not set");
    }
    if (!parsed.attestedCredentialData) {
      throw new Error("Attested credential data missing");
    }

    credentialIdB64 = bufferToBase64Url(parsed.attestedCredentialData.credentialId);
    counter = parsed.signCount;
    const keyInfo = coseKeyToPem(parsed.attestedCredentialData.coseKey);
    publicKeyPem = keyInfo.publicKeyPem;
    alg = keyInfo.alg;
  } else if (credential.response.publicKey) {
    // Fallback if browser supplied SPKI publicKey directly
    const spkiBuf = base64UrlToBuffer(credential.response.publicKey);
    const keyObj = crypto.createPublicKey({ key: spkiBuf, format: "der", type: "spki" });
    publicKeyPem = keyObj.export({ type: "spki", format: "pem" });
    alg = credential.response.publicKeyAlgorithm || -7;
  } else {
    throw new Error("Missing attestationObject or publicKey");
  }

  return {
    credentialID: credentialIdB64,
    publicKeyPem,
    alg,
    counter,
    transports: Array.isArray(credential.response.transports) ? credential.response.transports : []
  };
}

export function verifyWebAuthnAuthentication({
  credential,
  passkey,
  expectedChallenge,
  expectedOrigin,
  expectedRpId
}) {
  if (!credential || !credential.response || !passkey) {
    throw new Error("Missing WebAuthn authentication payload");
  }

  const clientDataBuf = base64UrlToBuffer(credential.response.clientDataJSON);
  const clientData = JSON.parse(clientDataBuf.toString("utf8"));

  if (clientData.type !== "webauthn.get") {
    throw new Error("Invalid WebAuthn assertion type");
  }
  if (clientData.challenge !== expectedChallenge) {
    throw new Error("WebAuthn challenge mismatch");
  }
  if (expectedOrigin && clientData.origin !== expectedOrigin) {
    throw new Error(`WebAuthn origin mismatch (got ${clientData.origin})`);
  }

  const authDataBuf = base64UrlToBuffer(credential.response.authenticatorData);
  const parsed = parseAuthenticatorData(authDataBuf);

  const expectedRpIdHash = crypto.createHash("sha256").update(expectedRpId).digest();
  if (!crypto.timingSafeEqual(parsed.rpIdHash, expectedRpIdHash)) {
    throw new Error("WebAuthn RP ID hash mismatch");
  }
  if (!parsed.up) {
    throw new Error("User presence flag not set");
  }

  // Verify signature over authenticatorData || SHA-256(clientDataJSON)
  const clientDataHash = crypto.createHash("sha256").update(clientDataBuf).digest();
  const signedData = Buffer.concat([authDataBuf, clientDataHash]);
  const signatureBuf = base64UrlToBuffer(credential.response.signature);

  const isValid = crypto.verify("sha256", signedData, passkey.publicKeyPem, signatureBuf);
  if (!isValid) {
    throw new Error("Invalid passkey cryptographic signature");
  }

  // Sign counter replay check (only enforced if authenticator reports non-zero counters)
  if (parsed.signCount > 0 && passkey.counter > 0 && parsed.signCount <= passkey.counter) {
    throw new Error("Passkey signature counter replay detected");
  }

  return {
    verified: true,
    newCounter: parsed.signCount
  };
}
