import crypto from "node:crypto";
import QRCode from "qrcode";
import paymentModel from "../schema/payment.model.js";
import { isPaytmEmailVerificationReady } from "../utils/paytmGmail.js";
import {
  asCleanString,
  extractClientIp,
  getTrustedBaseUrl,
  isSafeExternalUrl,
  isSafeRedirectUrl
} from "../utils/security.js";

const ORDER_QR_TTL_MS = 5 * 60 * 1000;

const createOrder = async (req, res) => {
  try {
    const {
      MID,
      company,
      redirect,
      pic,
      paytm,
      callback,
      checkoutConfig,
      securityConfig
    } = req.user;

    if (securityConfig?.maintenanceMode) {
      return res.json({
        status: false,
        message: "Gateway is currently in Maintenance Mode. Disable it in Security Controls to create orders."
      });
    }

    const provider = "PAYTM";
    const paytmdata = {
      MID: paytm?.MID ? paytm.MID : process.env.mid,
      UPI: paytm?.UPI ? paytm.UPI : process.env.upi
    };

    if (!paytmdata.UPI) {
      return res.json({
        status: false,
        message: "Paytm UPI ID is not configured. Please enter your UPI ID or upload your Paytm QR in Dashboard."
      });
    }
    if (!isPaytmEmailVerificationReady(paytm)) {
      return res.json({
        status: false,
        message: "Paytm Gmail App Password (IMAP) verification is not connected. Please set up your 16-digit App Password in Dashboard."
      });
    }

    const rawAmount = parseFloat(req.amount || req.body?.amount || 0);
    if (!Number.isFinite(rawAmount) || rawAmount <= 0) {
      return res.json({ status: false, message: "Invalid Order Amount" });
    }

    const minAmt = securityConfig?.minOrderAmount || 1;
    const maxAmt = securityConfig?.maxOrderAmount || 100000;
    if (rawAmount < minAmt || rawAmount > maxAmt) {
      return res.json({
        status: false,
        message: `Order amount must be between ₹${minAmt} and ₹${maxAmt}`
      });
    }

    let feeAmount = 0;
    if (checkoutConfig?.passFeeToCustomer && checkoutConfig?.convenienceFeePercent > 0) {
      feeAmount = Number(((rawAmount * checkoutConfig.convenienceFeePercent) / 100).toFixed(2));
    }
    const finalAmount = Number((rawAmount + feeAmount).toFixed(2));
    const expiresAt = new Date(Date.now() + ORDER_QR_TTL_MS);
    const mode = asCleanString(req.body?.mode || req.mode || "UPI DEPOSIT", 40) || "UPI DEPOSIT";

    const isApiOrder = req.mode === "PORTAL";
    const candidateRedirect = isApiOrder
      ? asCleanString(req.body?.redirect || redirect || "/pay/thanks", 1000)
      : "/pay/thanks";
    const resolvedRedirect = isSafeRedirectUrl(candidateRedirect) ? candidateRedirect : "/pay/thanks";

    const candidateCallback = isApiOrder
      ? asCleanString(callback || "", 1000)
      : asCleanString(req.body?.callback || callback || "", 1000);
    const resolvedCallback = candidateCallback && isSafeExternalUrl(candidateCallback) ? candidateCallback : "";

    req.customer = req.customer
      ? req.customer
      : {
          customerName: asCleanString(req.body?.customerName || req.user.firstname, 120),
          customerEmail: asCleanString(req.body?.customerEmail || req.user.email, 160),
          customerMobile: asCleanString(req.body?.customerMobile || req.user.mobile || "Not Given", 30)
        };
    const { customerName, customerMobile, customerEmail } = req.customer;

    const upaytr = crypto.randomBytes(10).toString("hex");
    const logo = pic
      ? pic
      : `https://ui-avatars.com/api/?background=0760F0&color=fff&size=128&name=${encodeURIComponent(company)}`;
    const order = `ORDER${Date.now()}${crypto.randomInt(100, 1000)}`;
    const defaultTheme =
      checkoutConfig?.defaultTheme && checkoutConfig.defaultTheme !== "razorpay"
        ? checkoutConfig.defaultTheme
        : "upay2";

    const pay = new paymentModel({
      order,
      logo,
      baseAmount: rawAmount,
      amount: finalAmount,
      uniqueAmountOffset: 0,
      feeAmount,
      MID,
      mode,
      provider,
      company,
      redirect: resolvedRedirect,
      callback: resolvedCallback,
      customerName,
      customerPhone: customerMobile,
      customerEmail,
      customerNote: asCleanString(req.body?.customerNote || "", 300),
      upaytr,
      expiresAt,
      isDisabled: false,
      paytm: paytmdata,
      selectedTheme: defaultTheme,
      auditEvents: [
        {
          event: "ORDER_CREATED",
          detail: `Order initialized (${mode}) for ₹${finalAmount.toFixed(2)}`,
          ip: extractClientIp(req),
          at: new Date()
        }
      ]
    });
    await pay.save();

    const upi = paytmdata.UPI || "merchant@paytm";
    const commonParams = `pa=${encodeURIComponent(upi)}&tr=${encodeURIComponent(order)}&am=${finalAmount.toFixed(2)}&pn=${encodeURIComponent(company)}&tn=${encodeURIComponent("Payment for order " + order)}`;
    const intent = `upi://pay?${commonParams}`;
    const qrDataUrl = await QRCode.toDataURL(intent, { width: 280, margin: 2 });

    const hostUrl = getTrustedBaseUrl(req) || "https://u-pay-seven.vercel.app";

    return res.json({
      status: true,
      provider,
      order,
      upaytr,
      amount: finalAmount,
      baseAmount: rawAmount,
      uniqueAmountOffset: 0,
      feeAmount,
      expiresAt,
      redirect: resolvedRedirect,
      qrDataUrl,
      intent,
      message: "Order Created Successfully",
      link: `${hostUrl}/pay/${order}`,
      payPath: `/pay/${order}`,
      timestamp: Date.now()
    });
  } catch (error) {
    console.error("createOrder error:", error);
    return res.status(500).json({ status: false, message: "Unable to create order" });
  }
};

export default createOrder;
