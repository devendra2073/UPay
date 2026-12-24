import crypto from "node:crypto";
import fs from "node:fs";

let cachedPrivateKeySource = null;
let cachedPrivateKeyObj = null;
let cachedPublicKeySource = null;
let cachedPublicKeyObj = null;

/**
 * Decode a PEM key supplied via environment variable.
 * Supports:
 * 1. Base64-encoded PEM string (recommended for Vercel / serverless env vars)
 * 2. Raw PEM string with escaped "\n" sequences
 * 3. Raw multiline PEM string
 */
const decodePemFromEnv = (rawValue) => {
  const trimmed = String(rawValue || "").trim();
  if (!trimmed) return "";

  if (trimmed.includes("-----BEGIN ")) {
    return trimmed.replace(/\\n/g, "\n");
  }

  const decoded = Buffer.from(trimmed, "base64").toString("utf8").trim();
  if (decoded.includes("-----BEGIN ")) {
    return decoded;
  }

  return trimmed.replace(/\\n/g, "\n");
};

/**
 * Load ECDSA (prime256v1 / secp256r1) private key strictly from server environment.
 */
export const loadPaytmPrivateKey = () => {
  const envKey = process.env.PAYTM_PRIVATE_KEY || "";
  const envPath = process.env.PAYTM_PRIVATE_KEY_PATH || "";
  const cacheKey = `${envKey}::${envPath}`;

  if (cachedPrivateKeyObj && cachedPrivateKeySource === cacheKey) {
    return cachedPrivateKeyObj;
  }

  let pem = "";
  if (envKey.trim()) {
    pem = decodePemFromEnv(envKey);
  } else if (envPath.trim()) {
    pem = fs.readFileSync(envPath.trim(), "utf8");
  } else {
    throw new Error(
      "PAYTM_PRIVATE_KEY is not configured. Set PAYTM_PRIVATE_KEY (base64 PEM) in environment variables."
    );
  }

  const keyObj = crypto.createPrivateKey({ key: pem, format: "pem" });
  if (keyObj.asymmetricKeyType !== "ec") {
    throw new Error(
      `Invalid PAYTM_PRIVATE_KEY type "${keyObj.asymmetricKeyType}". Expected an EC (prime256v1) private key.`
    );
  }

  cachedPrivateKeySource = cacheKey;
  cachedPrivateKeyObj = keyObj;
  return keyObj;
};

/**
 * Load ECDSA public key from PAYTM_PUBLIC_KEY (if set) or derive from the private key.
 */
export const loadPaytmPublicKey = (privateKeyObj = null) => {
  const envPub = process.env.PAYTM_PUBLIC_KEY || "";
  const envPubPath = process.env.PAYTM_PUBLIC_KEY_PATH || "";

  if (envPub.trim() || envPubPath.trim()) {
    const cacheKey = `${envPub}::${envPubPath}`;
    if (cachedPublicKeyObj && cachedPublicKeySource === cacheKey) {
      return cachedPublicKeyObj;
    }
    const pem = envPub.trim()
      ? decodePemFromEnv(envPub)
      : fs.readFileSync(envPubPath.trim(), "utf8");
    const pubObj = crypto.createPublicKey({ key: pem, format: "pem" });
    cachedPublicKeySource = cacheKey;
    cachedPublicKeyObj = pubObj;
    return pubObj;
  }

  const priv = privateKeyObj || loadPaytmPrivateKey();
  return crypto.createPublicKey(priv);
};

/**
 * RFC 3986-safe encoding for UPI query values: encodes spaces strictly as "%20" (never "+").
 */
export const encodeUpiParamValue = (value) => encodeURIComponent(String(value ?? ""));

/**
 * Construct the exact unsigned standard UPI Intent URI (`upi://pay?...`)
 * with deterministic parameter ordering (excluding `sign`).
 */
export const buildUnsignedUpiIntentUri = ({
  orderId,
  amount,
  pa,
  pn,
  mc,
  url = "",
  orgid,
  tn,
  mode = "02",
  purpose = "00"
}) => {
  const cleanOrderId = String(orderId || "").trim();
  if (!cleanOrderId) {
    throw new Error("orderId is required to build UPI intent URI.");
  }

  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    throw new Error("Valid positive amount is required to build UPI intent URI.");
  }

  const merchantVpa = String(pa || process.env.PAYTM_MERCHANT_VPA || process.env.UPI_ID || "").trim();
  if (!merchantVpa) {
    throw new Error("Merchant VPA (pa) is missing.");
  }

  const merchantName = String(pn || process.env.PAYTM_MERCHANT_NAME || "UPay Merchant").trim();
  const formattedAmount = numericAmount.toFixed(2);
  const txnNote = String(tn || `Payment Order ${cleanOrderId}`).trim();
  const merchantCategoryCode = String(mc || process.env.PAYTM_MCC || "5641").trim();
  const returnUrl = String(url || "").trim();
  const paytmOrgId = String(orgid || process.env.PAYTM_ORG_ID || "159002").trim();

  // Strict deterministic parameter order for signed UPI intent (excluding `sign`)
  const orderedParams = [
    ["pa", merchantVpa],
    ["pn", merchantName],
    ["am", formattedAmount],
    ["cu", "INR"],
    ["tn", txnNote],
    ["tr", cleanOrderId],
    ["mc", merchantCategoryCode],
    ["url", returnUrl],
    ["mode", String(mode)],
    ["purpose", String(purpose)],
    ["orgid", paytmOrgId]
  ];

  const query = orderedParams
    .map(([key, value]) => `${key}=${encodeUpiParamValue(value)}`)
    .join("&");

  return `upi://pay?${query}`;
};

/**
 * Sign the exact UTF-8 unsigned URI bytes using SHA256withECDSA (ASN.1 DER, Base64).
 */
export const signUpiIntentUri = (unsignedUri, privateKeyObj = null) => {
  const key = privateKeyObj || loadPaytmPrivateKey();
  const signer = crypto.createSign("SHA256");
  signer.update(unsignedUri, "utf8");
  signer.end();
  return signer.sign({ key, dsaEncoding: "der" }, "base64");
};

/**
 * Verify a Base64 ASN.1 DER SHA256withECDSA signature against the exact unsigned URI.
 */
export const verifyUpiSignature = (unsignedUri, signatureBase64, publicKeyObj = null) => {
  if (!unsignedUri || !signatureBase64) return false;
  const pubKey = publicKeyObj || loadPaytmPublicKey();
  const verifier = crypto.createVerify("SHA256");
  verifier.update(unsignedUri, "utf8");
  verifier.end();
  return verifier.verify({ key: pubKey, dsaEncoding: "der" }, signatureBase64, "base64");
};

/**
 * Parse a complete signed UPI intent URL, decode `sign`, and cryptographically verify it.
 */
export const verifySignedUpiIntentUrl = (signedIntentUrl, publicKeyObj = null) => {
  if (!signedIntentUrl || typeof signedIntentUrl !== "string") return false;
  const signMarker = "&sign=";
  const signIdx = signedIntentUrl.lastIndexOf(signMarker);
  if (signIdx === -1) return false;

  const unsignedUri = signedIntentUrl.slice(0, signIdx);
  const encodedSignature = signedIntentUrl.slice(signIdx + signMarker.length);
  if (!encodedSignature) return false;

  let signatureBase64 = "";
  try {
    signatureBase64 = decodeURIComponent(encodedSignature);
  } catch {
    return false;
  }

  return verifyUpiSignature(unsignedUri, signatureBase64, publicKeyObj);
};

/**
 * Build, sign, URL-encode `sign`, and self-verify the final signed UPI intent URL (`upi://pay?...&sign=...`).
 */
export const createSignedUpiIntent = (params) => {
  const privateKey = loadPaytmPrivateKey();
  const publicKey = loadPaytmPublicKey(privateKey);

  const unsignedUri = buildUnsignedUpiIntentUri(params);
  const signatureBase64 = signUpiIntentUri(unsignedUri, privateKey);
  const encodedSignature = encodeURIComponent(signatureBase64);
  const intentUrl = `${unsignedUri}&sign=${encodedSignature}`;

  const isVerified = verifySignedUpiIntentUrl(intentUrl, publicKey);
  if (!isVerified) {
    throw new Error("UPI ECDSA signature self-verification failed. Check PAYTM_PRIVATE_KEY / PAYTM_PUBLIC_KEY pair.");
  }

  return {
    intentUrl,
    unsignedUri,
    signature: signatureBase64,
    verified: true
  };
};

// Backwards-compatible aliases
export const buildUnsignedPaytmIntentUri = buildUnsignedUpiIntentUri;
export const signPaytmIntentUri = signUpiIntentUri;
export const verifyPaytmSignature = verifyUpiSignature;
export const verifySignedPaytmIntentUrl = verifySignedUpiIntentUrl;
export const createSignedPaytmIntent = createSignedUpiIntent;
