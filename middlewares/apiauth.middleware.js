import user from "../schema/user.model.js";
import { asCleanString, extractClientIp } from "../utils/security.js";

const apiAuth = async (req, res, next) => {
  try {
    const api = asCleanString(req.body?.api, 128);
    const MID = asCleanString(req.body?.MID, 64);

    if (!api || !MID) {
      return res.status(401).json({ status: false, message: "Missing api or MID key" });
    }

    const usr = await user.findOne({ api, MID });
    if (!usr) {
      return res.status(401).json({ status: false, message: "Invalid API credentials" });
    }

    if (usr.isActive === false) {
      return res.status(403).json({ status: false, message: "Merchant account is inactive" });
    }

    // Enforce merchant IP whitelist if configured
    const rawWhitelist = String(usr.securityConfig?.ipWhitelist || "").trim();
    if (rawWhitelist) {
      const allowedIps = rawWhitelist
        .split(/[\s,;]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const clientIp = extractClientIp(req).replace(/^::ffff:/, "");
      if (allowedIps.length > 0 && !allowedIps.includes("*") && !allowedIps.includes(clientIp)) {
        return res.status(403).json({ status: false, message: `IP ${clientIp} is not whitelisted` });
      }
    }

    const isCreateOrder = req.path === "/create-order";
    const customerName = asCleanString(req.body?.customerName, 120);
    const customerEmail = asCleanString(req.body?.customerEmail, 160);
    const customerMobile = asCleanString(req.body?.customerMobile, 30);

    if (isCreateOrder && (!customerName || !customerEmail || !customerMobile)) {
      return res.status(400).json({ status: false, message: "Customer details missing" });
    }

    req.customer = { customerName, customerEmail, customerMobile };
    req.user = usr;
    req.mode = "PORTAL";

    return next();
  } catch (e) {
    console.error("apiAuth error:", e.message);
    return res.status(500).json({ status: false, message: "Authentication error" });
  }
};

export default apiAuth;
