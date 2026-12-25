import mongoose from "mongoose";

const interactionSchema = new mongoose.Schema(
  {
    action: { type: String, trim: true },
    detail: { type: String, trim: true, default: "" },
    at: { type: Date, default: Date.now }
  },
  { _id: false }
);

const clientLogSchema = new mongoose.Schema(
  {
    upaytr: {
      type: String,
      required: true,
      index: true
    },
    order: {
      type: String,
      default: "",
      index: true
    },
    MID: {
      type: String,
      default: "",
      index: true
    },
    ip: {
      type: String,
      required: true,
      trim: true,
      index: true
    },
    forwardedIps: {
      type: String,
      default: "",
      trim: true
    },
    userAgent: {
      type: String,
      default: "",
      trim: true
    },
    acceptLanguage: {
      type: String,
      default: "",
      trim: true
    },
    referrer: {
      type: String,
      default: "",
      trim: true
    },
    protocol: {
      type: String,
      default: "https",
      trim: true
    },
    isSecure: {
      type: Boolean,
      default: true
    },
    device: {
      type: {
        type: String,
        default: "desktop",
        trim: true
      },
      brand: { type: String, default: "Unknown", trim: true },
      model: { type: String, default: "Unknown", trim: true },
      platform: { type: String, default: "Unknown", trim: true },
      cpuArch: { type: String, default: "Unknown", trim: true },
      hardwareConcurrency: { type: Number, default: null },
      deviceMemoryGb: { type: Number, default: null },
      maxTouchPoints: { type: Number, default: null }
    },
    os: {
      name: { type: String, default: "Unknown", trim: true },
      version: { type: String, default: "Unknown", trim: true }
    },
    browser: {
      name: { type: String, default: "Unknown", trim: true },
      version: { type: String, default: "Unknown", trim: true },
      engine: { type: String, default: "Unknown", trim: true },
      language: { type: String, default: "Unknown", trim: true },
      languages: { type: [String], default: [] },
      cookieEnabled: { type: Boolean, default: null },
      doNotTrack: { type: String, default: "Unknown", trim: true },
      pdfViewerEnabled: { type: Boolean, default: null },
      webdriver: { type: Boolean, default: null }
    },
    screen: {
      width: { type: Number, default: null },
      height: { type: Number, default: null },
      availWidth: { type: Number, default: null },
      availHeight: { type: Number, default: null },
      viewportWidth: { type: Number, default: null },
      viewportHeight: { type: Number, default: null },
      colorDepth: { type: Number, default: null },
      pixelRatio: { type: Number, default: null },
      orientation: { type: String, default: "Unknown", trim: true }
    },
    network: {
      isp: { type: String, default: "Unknown", trim: true },
      org: { type: String, default: "Unknown", trim: true },
      asn: { type: String, default: "Unknown", trim: true },
      effectiveType: { type: String, default: "Unknown", trim: true },
      downlinkMbps: { type: Number, default: null },
      rttMs: { type: Number, default: null },
      saveData: { type: Boolean, default: null },
      online: { type: Boolean, default: null },
      isProxy: { type: Boolean, default: null },
      isHosting: { type: Boolean, default: null },
      isMobileNet: { type: Boolean, default: null }
    },
    location: {
      country: { type: String, default: "Unknown", trim: true },
      countryCode: { type: String, default: "", trim: true },
      region: { type: String, default: "Unknown", trim: true },
      city: { type: String, default: "Unknown", trim: true },
      zip: { type: String, default: "Unknown", trim: true },
      latitude: { type: Number, default: null },
      longitude: { type: Number, default: null },
      timezone: { type: String, default: "Unknown", trim: true },
      clientTimezone: { type: String, default: "Unknown", trim: true },
      utcOffsetMinutes: { type: Number, default: null },
      isp: { type: String, default: "Unknown", trim: true }
    },
    environment: {
      colorScheme: { type: String, default: "Unknown", trim: true },
      reducedMotion: { type: Boolean, default: null },
      entryUrl: { type: String, default: "", trim: true },
      pageLoadMs: { type: Number, default: null },
      sessionHash: { type: String, default: "", trim: true },
      visitCount: { type: Number, default: 1 },
      lastSeenAt: { type: Date, default: Date.now }
    },
    interactions: {
      type: [interactionSchema],
      default: []
    }
  },
  {
    timestamps: true
  }
);

clientLogSchema.index({ "location.country": 1, createdAt: -1 });
clientLogSchema.index({ MID: 1, updatedAt: -1 });

const ClientLog = mongoose.models.ClientLog || mongoose.model("ClientLog", clientLogSchema);
export default ClientLog;
