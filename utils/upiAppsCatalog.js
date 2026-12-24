/**
 * Complete catalog of popular in-market Indian UPI apps with local icons,
 * Android package names, and fallback URL schemes.
 * Admin Panel (Dashboard) toggles `enabled` and `recommended` per app,
 * stored in MongoDB under `user.checkoutConfig.upiApps`.
 */
export const DEFAULT_UPI_APPS = [
  {
    id: "paytm",
    name: "Paytm",
    icon: "/assets/logos/paytm-upi.jpg",
    pkg: "net.one97.paytm",
    scheme: "paytmmp://pay?",
    enabled: true,
    recommended: true
  },
  {
    id: "phonepe",
    name: "PhonePe",
    icon: "/assets/logos/phonepe.png",
    pkg: "com.phonepe.app",
    scheme: "phonepe://pay?",
    enabled: true,
    recommended: false
  },
  {
    id: "gpay",
    name: "Google Pay",
    icon: "/assets/logos/gpay.png",
    pkg: "com.google.android.apps.nbu.paisa.user",
    scheme: "tez://upi/pay?",
    enabled: false,
    recommended: false
  },
  {
    id: "bhim",
    name: "BHIM UPI",
    icon: "/assets/logos/bhim-upi.png",
    pkg: "in.org.npci.upiapp",
    scheme: "bhim://upi/pay?",
    enabled: true,
    recommended: false
  },
  {
    id: "amazonpay",
    name: "Amazon Pay",
    icon: "/assets/logos/amazonpay.png",
    pkg: "in.amazon.mShop.android.shopping",
    scheme: "upi://pay?",
    enabled: true,
    recommended: false
  },
  {
    id: "navi",
    name: "Navi UPI",
    icon: "/assets/logos/navi.png",
    pkg: "com.naviapp",
    scheme: "upi://pay?",
    enabled: true,
    recommended: false
  },
  {
    id: "cred",
    name: "CRED UPI",
    icon: "/assets/logos/cred.svg",
    pkg: "com.dreamplug.androidapp",
    scheme: "credpay://upi/pay?",
    enabled: false,
    recommended: false
  },
  {
    id: "supermoney",
    name: "super.money",
    icon: "/assets/logos/supermoney.svg",
    pkg: "money.super.payments",
    scheme: "upi://pay?",
    enabled: false,
    recommended: false
  },
  {
    id: "whatsapp",
    name: "WhatsApp Pay",
    icon: "/assets/logos/whatsapp.svg",
    pkg: "com.whatsapp",
    scheme: "upi://pay?",
    enabled: false,
    recommended: false
  },
  {
    id: "mobikwik",
    name: "MobiKwik",
    icon: "/assets/logos/mobikwik.svg",
    pkg: "com.mobikwik_new",
    scheme: "upi://pay?",
    enabled: false,
    recommended: false
  },
  {
    id: "freecharge",
    name: "Freecharge",
    icon: "/assets/logos/freecharge.svg",
    pkg: "com.freecharge.android",
    scheme: "upi://pay?",
    enabled: false,
    recommended: false
  },
  {
    id: "airtel",
    name: "Airtel Thanks",
    icon: "/assets/logos/airtel.svg",
    pkg: "com.myairtelapp",
    scheme: "upi://pay?",
    enabled: false,
    recommended: false
  },
  {
    id: "fampay",
    name: "FamApp (FamPay)",
    icon: "/assets/logos/fampay.svg",
    pkg: "com.fampay.in",
    scheme: "upi://pay?",
    enabled: false,
    recommended: false
  },
  {
    id: "slice",
    name: "Slice UPI",
    icon: "/assets/logos/slice.svg",
    pkg: "indwin.c3.shareapp",
    scheme: "upi://pay?",
    enabled: false,
    recommended: false
  },
  {
    id: "pop",
    name: "POP UPI",
    icon: "/assets/logos/pop.svg",
    pkg: "com.popclub.android",
    scheme: "upi://pay?",
    enabled: false,
    recommended: false
  },
  {
    id: "jupiter",
    name: "Jupiter",
    icon: "/assets/logos/jupiter.svg",
    pkg: "money.jupiter",
    scheme: "upi://pay?",
    enabled: false,
    recommended: false
  }
];

/**
 * Merge merchant's saved `checkoutConfig.upiApps` overrides with DEFAULT_UPI_APPS.
 */
export const mergeUpiAppsConfig = (savedApps = []) => {
  const savedMap = new Map();
  if (Array.isArray(savedApps)) {
    for (const item of savedApps) {
      if (item && item.id) {
        savedMap.set(String(item.id), {
          enabled: Boolean(item.enabled),
          recommended: Boolean(item.recommended)
        });
      }
    }
  }

  return DEFAULT_UPI_APPS.map((app) => {
    const override = savedMap.get(app.id);
    if (!override) return { ...app };
    return {
      ...app,
      enabled: override.enabled,
      recommended: override.enabled ? override.recommended : false
    };
  });
};
