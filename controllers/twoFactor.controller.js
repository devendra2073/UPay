import QRCode from "qrcode";
import jwt from "jsonwebtoken";
import user from "../schema/user.model.js";
import {
  JWT_SECRET,
  TRUSTED_DEVICE_COOKIE,
  PENDING_2FA_COOKIE,
  PASSKEY_REG_COOKIE,
  TRUSTED_DEVICE_TTL_MS,
  SESSION_REMEMBER_TTL_MS,
  SESSION_DEFAULT_TTL_MS,
  PENDING_2FA_TTL_MS,
  generateTotpSecret,
  buildOtpAuthUri,
  verifyTotpToken,
  generateRandomToken,
  hashToken,
  getCookieOptions,
  hasConfigured2FAMethod,
  addTrustedDevice,
  signShortToken,
  verifyShortToken,
  getRpConfig,
  verifyWebAuthnRegistration,
  verifyWebAuthnAuthentication
} from "../utils/twoFactor.js";

function sanitize2FAState(usr, req) {
  const tf = usr.twoFactor || {};
  const now = Date.now();
  const currentDeviceToken = req.cookies?.[TRUSTED_DEVICE_COOKIE];
  const currentDeviceHash = currentDeviceToken ? hashToken(currentDeviceToken) : null;

  const passkeys = (tf.passkeys || []).map((pk) => ({
    credentialID: pk.credentialID,
    name: pk.name || "Passkey",
    alg: pk.alg,
    transports: pk.transports || [],
    createdAt: pk.createdAt,
    lastUsedAt: pk.lastUsedAt || null
  }));

  const trustedDevices = (tf.trustedDevices || [])
    .filter((d) => new Date(d.expiresAt).getTime() > now)
    .map((d) => ({
      id: String(d._id || d.tokenHash.slice(0, 12)),
      deviceName: d.deviceName || "Trusted Browser",
      ip: d.ip || "Unknown",
      createdAt: d.createdAt,
      lastUsedAt: d.lastUsedAt,
      expiresAt: d.expiresAt,
      isCurrentDevice: Boolean(currentDeviceHash && d.tokenHash === currentDeviceHash)
    }));

  return {
    enabled: Boolean(tf.enabled) && hasConfigured2FAMethod(usr),
    appEnabled: Boolean(tf.appEnabled && tf.totpSecret),
    passkeys,
    trustedDevices,
    hasAnyMethod: hasConfigured2FAMethod(usr)
  };
}

function finalizeLoginSession(req, res, usr, remember) {
  const rememberBool = Boolean(remember);
  const expiresIn = rememberBool ? "30d" : "24h";
  const maxAge = rememberBool ? SESSION_REMEMBER_TTL_MS : SESSION_DEFAULT_TTL_MS;

  const token = jwt.sign({ MID: usr.MID, email: usr.email }, JWT_SECRET(), { expiresIn });
  res.cookie("session", token, getCookieOptions(req, maxAge));
  res.clearCookie(PENDING_2FA_COOKIE, { path: "/" });
}

// ============================================================================
// Dashboard Authenticated 2FA & Passkey Management Endpoints
// ============================================================================

export const get2FAStatus = async (req, res) => {
  try {
    const usr = await user.findOne({ email: req.user.email });
    if (!usr) return res.json({ status: false, message: "Account not found" });
    return res.json({ status: true, twoFactor: sanitize2FAState(usr, req) });
  } catch (e) {
    return res.status(500).json({ status: false, message: "Could not load 2FA status" });
  }
};

export const toggle2FA = async (req, res) => {
  try {
    const { enabled } = req.body || {};
    const desired = Boolean(enabled);
    const usr = await user.findOne({ email: req.user.email });
    if (!usr) return res.json({ status: false, message: "Account not found" });
    if (!usr.twoFactor) usr.twoFactor = {};

    if (desired && !hasConfigured2FAMethod(usr)) {
      return res.json({
        status: false,
        needsSetup: true,
        message: "Set up an Authenticator App or register a Passkey first to turn on 2FA."
      });
    }

    usr.twoFactor.enabled = desired;
    await usr.save();

    return res.json({
      status: true,
      message: desired
        ? "Two-Factor Authentication turned ON!"
        : "Two-Factor Authentication turned OFF.",
      twoFactor: sanitize2FAState(usr, req)
    });
  } catch (e) {
    return res.status(500).json({ status: false, message: "Failed to toggle 2FA" });
  }
};

export const setupAppAuth = async (req, res) => {
  try {
    const usr = await user.findOne({ email: req.user.email });
    if (!usr) return res.json({ status: false, message: "Account not found" });
    if (!usr.twoFactor) usr.twoFactor = {};

    const secret = generateTotpSecret(20);
    usr.twoFactor.totpPendingSecret = secret;
    await usr.save();

    const otpauthUrl = buildOtpAuthUri({
      secret,
      email: usr.email,
      issuer: "UPay 2.0"
    });
    const qrDataUrl = await QRCode.toDataURL(otpauthUrl, { width: 220, margin: 1 });

    return res.json({
      status: true,
      secret,
      otpauthUrl,
      qrDataUrl,
      message: "Scan the QR code in your Authenticator App and enter the 6-digit code."
    });
  } catch (e) {
    return res.status(500).json({ status: false, message: "Could not initialize Authenticator App setup" });
  }
};

export const verifyAppAuthSetup = async (req, res) => {
  try {
    const { code } = req.body || {};
    const usr = await user.findOne({ email: req.user.email });
    if (!usr) return res.json({ status: false, message: "Account not found" });

    const pendingSecret = usr.twoFactor?.totpPendingSecret;
    if (!pendingSecret) {
      return res.json({ status: false, message: "No pending Authenticator App setup found. Click Setup again." });
    }

    if (!verifyTotpToken(pendingSecret, code, 1)) {
      return res.json({ status: false, message: "Invalid 6-digit authenticator code. Please try again." });
    }

    usr.twoFactor.totpSecret = pendingSecret;
    usr.twoFactor.totpPendingSecret = "";
    usr.twoFactor.appEnabled = true;
    usr.twoFactor.enabled = true;
    await usr.save();

    return res.json({
      status: true,
      message: "Authenticator App verified & 2FA turned ON!",
      twoFactor: sanitize2FAState(usr, req)
    });
  } catch (e) {
    return res.status(500).json({ status: false, message: "Verification failed" });
  }
};

export const disableAppAuth = async (req, res) => {
  try {
    const usr = await user.findOne({ email: req.user.email });
    if (!usr) return res.json({ status: false, message: "Account not found" });
    if (!usr.twoFactor) usr.twoFactor = {};

    usr.twoFactor.appEnabled = false;
    usr.twoFactor.totpSecret = "";
    usr.twoFactor.totpPendingSecret = "";

    // If no passkeys remain, turn master 2FA off as well
    if (!usr.twoFactor.passkeys || usr.twoFactor.passkeys.length === 0) {
      usr.twoFactor.enabled = false;
    }

    await usr.save();
    return res.json({
      status: true,
      message: "Authenticator App removed.",
      twoFactor: sanitize2FAState(usr, req)
    });
  } catch (e) {
    return res.status(500).json({ status: false, message: "Could not disable Authenticator App" });
  }
};

export const passkeyRegisterOptions = async (req, res) => {
  try {
    const usr = await user.findOne({ email: req.user.email });
    if (!usr) return res.json({ status: false, message: "Account not found" });

    const { rpId, rpName } = getRpConfig(req);
    const challenge = generateRandomToken(32);

    const regToken = signShortToken(
      {
        MID: usr.MID,
        email: usr.email,
        challenge,
        purpose: "passkey_reg"
      },
      "5m"
    );
    res.cookie(PASSKEY_REG_COOKIE, regToken, getCookieOptions(req, PENDING_2FA_TTL_MS));

    const existingPasskeys = usr.twoFactor?.passkeys || [];
    const options = {
      challenge,
      rp: { name: rpName, id: rpId },
      user: {
        id: Buffer.from(String(usr._id || usr.MID), "utf8").toString("base64url"),
        name: usr.email,
        displayName: `${usr.firstname || ""} ${usr.lastname || ""}`.trim() || usr.email
      },
      pubKeyCredParams: [
        { type: "public-key", alg: -7 }, // ES256 (ECDSA P-256)
        { type: "public-key", alg: -257 } // RS256 (RSA)
      ],
      timeout: 60000,
      attestation: "none",
      excludeCredentials: existingPasskeys.map((pk) => ({
        type: "public-key",
        id: pk.credentialID,
        transports: pk.transports || []
      })),
      authenticatorSelection: {
        residentKey: "preferred",
        userVerification: "preferred"
      }
    };

    return res.json({ status: true, options });
  } catch (e) {
    return res.status(500).json({ status: false, message: "Failed to create passkey registration challenge" });
  }
};

export const passkeyRegisterVerify = async (req, res) => {
  try {
    const regCookie = req.cookies?.[PASSKEY_REG_COOKIE];
    const regPayload = verifyShortToken(regCookie);
    if (!regPayload || regPayload.purpose !== "passkey_reg" || regPayload.email !== req.user.email) {
      return res.json({ status: false, message: "Passkey registration session expired. Please try again." });
    }

    const { credential, name } = req.body || {};
    const { rpId, origin } = getRpConfig(req);
    const verified = verifyWebAuthnRegistration({
      credential,
      expectedChallenge: regPayload.challenge,
      expectedOrigin: origin,
      expectedRpId: rpId
    });

    const usr = await user.findOne({ email: req.user.email });
    if (!usr) return res.json({ status: false, message: "Account not found" });
    if (!usr.twoFactor) usr.twoFactor = {};
    if (!Array.isArray(usr.twoFactor.passkeys)) usr.twoFactor.passkeys = [];

    const duplicate = usr.twoFactor.passkeys.find((pk) => pk.credentialID === verified.credentialID);
    if (duplicate) {
      res.clearCookie(PASSKEY_REG_COOKIE, { path: "/" });
      return res.json({ status: false, message: "This passkey is already registered on your account." });
    }

    const cleanName = String(name || "").trim() || `Passkey #${usr.twoFactor.passkeys.length + 1}`;
    usr.twoFactor.passkeys.push({
      credentialID: verified.credentialID,
      publicKeyPem: verified.publicKeyPem,
      alg: verified.alg,
      counter: verified.counter,
      transports: verified.transports,
      name: cleanName,
      createdAt: new Date()
    });

    // Enable 2FA automatically when user registers a passkey
    usr.twoFactor.enabled = true;
    await usr.save();
    res.clearCookie(PASSKEY_REG_COOKIE, { path: "/" });

    return res.json({
      status: true,
      message: `Passkey "${cleanName}" registered & 2FA turned ON!`,
      twoFactor: sanitize2FAState(usr, req)
    });
  } catch (e) {
    return res.json({ status: false, message: `Passkey registration failed: ${e.message}` });
  }
};

export const deletePasskey = async (req, res) => {
  try {
    const { credentialID } = req.body || {};
    if (!credentialID) return res.json({ status: false, message: "Missing credential ID" });

    const usr = await user.findOne({ email: req.user.email });
    if (!usr) return res.json({ status: false, message: "Account not found" });
    if (!usr.twoFactor) usr.twoFactor = {};

    usr.twoFactor.passkeys = (usr.twoFactor.passkeys || []).filter(
      (pk) => pk.credentialID !== credentialID
    );

    if (!hasConfigured2FAMethod(usr)) {
      usr.twoFactor.enabled = false;
    }

    await usr.save();
    return res.json({
      status: true,
      message: "Passkey removed.",
      twoFactor: sanitize2FAState(usr, req)
    });
  } catch (e) {
    return res.status(500).json({ status: false, message: "Failed to remove passkey" });
  }
};

export const revokeTrustedDevice = async (req, res) => {
  try {
    const { deviceId, revokeAll } = req.body || {};
    const usr = await user.findOne({ email: req.user.email });
    if (!usr) return res.json({ status: false, message: "Account not found" });
    if (!usr.twoFactor) usr.twoFactor = {};

    if (revokeAll) {
      usr.twoFactor.trustedDevices = [];
      res.clearCookie(TRUSTED_DEVICE_COOKIE, { path: "/" });
    } else if (deviceId) {
      const currentToken = req.cookies?.[TRUSTED_DEVICE_COOKIE];
      const currentHash = currentToken ? hashToken(currentToken) : null;
      const target = (usr.twoFactor.trustedDevices || []).find(
        (d) => String(d._id || d.tokenHash.slice(0, 12)) === String(deviceId)
      );
      if (target && currentHash && target.tokenHash === currentHash) {
        res.clearCookie(TRUSTED_DEVICE_COOKIE, { path: "/" });
      }
      usr.twoFactor.trustedDevices = (usr.twoFactor.trustedDevices || []).filter(
        (d) => String(d._id || d.tokenHash.slice(0, 12)) !== String(deviceId)
      );
    }

    await usr.save();
    return res.json({
      status: true,
      message: revokeAll ? "All trusted devices revoked." : "Trusted device revoked.",
      twoFactor: sanitize2FAState(usr, req)
    });
  } catch (e) {
    return res.status(500).json({ status: false, message: "Failed to revoke trusted device" });
  }
};

// ============================================================================
// Login 2FA Challenge Verification Endpoints (Gated by upay_2fa_pending Cookie)
// ============================================================================

export const verifyLoginTotp = async (req, res) => {
  try {
    const pending = verifyShortToken(req.cookies?.[PENDING_2FA_COOKIE]);
    if (!pending || pending.purpose !== "2fa_login") {
      return res.json({ status: false, expired: true, message: "2FA session expired. Please sign in again." });
    }

    const { code, rememberDevice } = req.body || {};
    const usr = await user.findOne({ MID: pending.MID, email: pending.email });
    if (!usr) return res.json({ status: false, message: "Account not found" });

    if (!usr.twoFactor?.appEnabled || !usr.twoFactor?.totpSecret) {
      return res.json({ status: false, message: "Authenticator App is not enabled on this account." });
    }

    if (!verifyTotpToken(usr.twoFactor.totpSecret, code, 1)) {
      return res.json({ status: false, message: "Invalid 6-digit authenticator code." });
    }

    const shouldRemember = rememberDevice !== undefined ? Boolean(rememberDevice) : Boolean(pending.remember);
    if (shouldRemember) {
      const rawTrustedToken = addTrustedDevice(usr, req);
      await usr.save();
      res.cookie(TRUSTED_DEVICE_COOKIE, rawTrustedToken, getCookieOptions(req, TRUSTED_DEVICE_TTL_MS));
    }

    finalizeLoginSession(req, res, usr, shouldRemember);
    return res.json({
      status: true,
      message: shouldRemember
        ? "2FA verified! This device is remembered for 30 days."
        : "2FA verified! Signing in...",
      redirect: "/user/dashboard"
    });
  } catch (e) {
    return res.status(500).json({ status: false, message: "2FA verification error" });
  }
};

export const loginPasskeyOptions = async (req, res) => {
  try {
    const pending = verifyShortToken(req.cookies?.[PENDING_2FA_COOKIE]);
    if (!pending || pending.purpose !== "2fa_login") {
      return res.json({ status: false, expired: true, message: "2FA session expired. Please sign in again." });
    }

    const usr = await user.findOne({ MID: pending.MID, email: pending.email });
    if (!usr) return res.json({ status: false, message: "Account not found" });

    const passkeys = usr.twoFactor?.passkeys || [];
    if (passkeys.length === 0) {
      return res.json({ status: false, message: "No passkeys registered on this account." });
    }

    const { rpId } = getRpConfig(req);
    const challenge = generateRandomToken(32);

    // Refresh pending cookie with the new WebAuthn challenge
    const refreshedToken = signShortToken(
      {
        MID: pending.MID,
        email: pending.email,
        remember: Boolean(pending.remember),
        challenge,
        purpose: "2fa_login"
      },
      "5m"
    );
    res.cookie(PENDING_2FA_COOKIE, refreshedToken, getCookieOptions(req, PENDING_2FA_TTL_MS));

    return res.json({
      status: true,
      options: {
        challenge,
        rpId,
        timeout: 60000,
        userVerification: "preferred",
        allowCredentials: passkeys.map((pk) => ({
          type: "public-key",
          id: pk.credentialID,
          transports: pk.transports || []
        }))
      }
    });
  } catch (e) {
    return res.status(500).json({ status: false, message: "Failed to initialize passkey challenge" });
  }
};

export const verifyLoginPasskey = async (req, res) => {
  try {
    const pending = verifyShortToken(req.cookies?.[PENDING_2FA_COOKIE]);
    if (!pending || pending.purpose !== "2fa_login" || !pending.challenge) {
      return res.json({ status: false, expired: true, message: "2FA session expired. Please sign in again." });
    }

    const { credential, rememberDevice } = req.body || {};
    const usr = await user.findOne({ MID: pending.MID, email: pending.email });
    if (!usr) return res.json({ status: false, message: "Account not found" });

    const passkey = (usr.twoFactor?.passkeys || []).find(
      (pk) => pk.credentialID === credential?.id
    );
    if (!passkey) {
      return res.json({ status: false, message: "Unrecognized passkey for this account." });
    }

    const { rpId, origin } = getRpConfig(req);
    const result = verifyWebAuthnAuthentication({
      credential,
      passkey,
      expectedChallenge: pending.challenge,
      expectedOrigin: origin,
      expectedRpId: rpId
    });

    passkey.counter = result.newCounter;
    passkey.lastUsedAt = new Date();

    const shouldRemember = rememberDevice !== undefined ? Boolean(rememberDevice) : Boolean(pending.remember);
    if (shouldRemember) {
      const rawTrustedToken = addTrustedDevice(usr, req);
      res.cookie(TRUSTED_DEVICE_COOKIE, rawTrustedToken, getCookieOptions(req, TRUSTED_DEVICE_TTL_MS));
    }

    await usr.save();
    finalizeLoginSession(req, res, usr, shouldRemember);

    return res.json({
      status: true,
      message: shouldRemember
        ? "Passkey verified! This device is remembered for 30 days."
        : "Passkey verified! Signing in...",
      redirect: "/user/dashboard"
    });
  } catch (e) {
    return res.json({ status: false, message: `Passkey verification failed: ${e.message}` });
  }
};

export const cancelLogin2FA = (req, res) => {
  res.clearCookie(PENDING_2FA_COOKIE, { path: "/" });
  return res.json({ status: true });
};
