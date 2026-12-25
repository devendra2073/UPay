import crypto from "node:crypto";
import { UAParser } from "ua-parser-js";

export default async function captureServerClientInfo(req) {
  try {
    const forwarded = req.headers["x-forwarded-for"];
    const forwardedStr = typeof forwarded === "string" ? forwarded.trim() : "";
    const clientIp =
      (forwardedStr ? forwardedStr.split(",")[0].trim() : "") ||
      req.headers["x-real-ip"] ||
      req.ip ||
      req.socket?.remoteAddress ||
      "Unknown";

    const uaString = String(req.headers["user-agent"] || "").slice(0, 500);
    const parser = new UAParser(uaString);
    const ua = parser.getResult();

    const acceptLanguage = String(req.headers["accept-language"] || "").slice(0, 200);
    const referrer = String(req.headers["referer"] || req.headers["referrer"] || "").slice(0, 500);
    const protoHeader = String(req.headers["x-forwarded-proto"] || req.protocol || "https")
      .split(",")[0]
      .trim();

    let geo = {};
    const cleanIp = String(clientIp || "").replace(/^::ffff:/, "");
    const isLocal =
      !cleanIp ||
      cleanIp === "127.0.0.1" ||
      cleanIp === "::1" ||
      cleanIp === "Unknown" ||
      cleanIp.startsWith("10.") ||
      cleanIp.startsWith("192.168.");

    if (!isLocal) {
      try {
        const geoResponse = await fetch(
          `http://ip-api.com/json/${encodeURIComponent(cleanIp)}?fields=status,country,countryCode,regionName,city,zip,lat,lon,timezone,isp,org,as,mobile,proxy,hosting`,
          { signal: AbortSignal.timeout(2500) }
        );
        if (geoResponse.ok) {
          const parsedGeo = await geoResponse.json();
          if (parsedGeo && parsedGeo.status === "success") {
            geo = parsedGeo;
          }
        }
      } catch {
        // Non-blocking fallback to proxy headers
      }
    }

    const sessionHash = crypto
      .createHash("sha256")
      .update(`${cleanIp}|${uaString}|${acceptLanguage}`)
      .digest("hex")
      .slice(0, 16);

    const latRaw = geo.lat ?? req.headers["x-vercel-ip-latitude"];
    const lonRaw = geo.lon ?? req.headers["x-vercel-ip-longitude"];
    const latNum = latRaw !== undefined && latRaw !== null && latRaw !== "" ? Number(latRaw) : null;
    const lonNum = lonRaw !== undefined && lonRaw !== null && lonRaw !== "" ? Number(lonRaw) : null;

    return {
      ip: cleanIp || "Unknown",
      forwardedIps: forwardedStr.slice(0, 300),
      userAgent: uaString,
      acceptLanguage,
      referrer,
      protocol: protoHeader || "https",
      isSecure: protoHeader === "https" || Boolean(req.secure),
      device: {
        type: ua.device?.type || "desktop",
        brand: ua.device?.vendor || "Unknown",
        model: ua.device?.model || "Unknown",
        platform: ua.os?.name || "Unknown",
        cpuArch: ua.cpu?.architecture || "Unknown"
      },
      os: {
        name: ua.os?.name || "Unknown",
        version: ua.os?.version || "Unknown"
      },
      browser: {
        name: ua.browser?.name || "Unknown",
        version: ua.browser?.version || "Unknown",
        engine: ua.engine?.name ? `${ua.engine.name}${ua.engine.version ? " " + ua.engine.version : ""}` : "Unknown",
        language: acceptLanguage ? acceptLanguage.split(",")[0].trim() : "Unknown"
      },
      network: {
        isp: geo.isp || "Unknown",
        org: geo.org || "Unknown",
        asn: geo.as || "Unknown",
        isProxy: typeof geo.proxy === "boolean" ? geo.proxy : null,
        isHosting: typeof geo.hosting === "boolean" ? geo.hosting : null,
        isMobileNet: typeof geo.mobile === "boolean" ? geo.mobile : null
      },
      location: {
        country: geo.country || req.headers["x-vercel-ip-country"] || "Unknown",
        countryCode: geo.countryCode || req.headers["x-vercel-ip-country"] || "",
        region: geo.regionName || req.headers["x-vercel-ip-country-region"] || "Unknown",
        city: geo.city || decodeURIComponent(String(req.headers["x-vercel-ip-city"] || "")) || "Unknown",
        zip: geo.zip || "Unknown",
        latitude: Number.isFinite(latNum) ? latNum : null,
        longitude: Number.isFinite(lonNum) ? lonNum : null,
        timezone: geo.timezone || req.headers["x-vercel-ip-timezone"] || "Unknown",
        isp: geo.isp || "Unknown"
      },
      environment: {
        sessionHash: `up_${sessionHash}`,
        lastSeenAt: new Date()
      }
    };
  } catch {
    return {
      ip: "Unknown",
      device: { type: "desktop", brand: "Unknown", model: "Unknown" },
      os: { name: "Unknown", version: "Unknown" },
      browser: { name: "Unknown", version: "Unknown" },
      network: { isp: "Unknown" },
      location: {
        country: "Unknown",
        region: "Unknown",
        city: "Unknown",
        zip: "Unknown",
        latitude: null,
        longitude: null,
        timezone: "Unknown",
        isp: "Unknown"
      },
      environment: { sessionHash: "", lastSeenAt: new Date() }
    };
  }
}
