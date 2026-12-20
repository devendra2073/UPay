import QRCode from "qrcode";
import crypto from "node:crypto";
import client from "../utils/clientinfo.js";
import clientModel from "../schema/clientModel.js";
import jwt from "jsonwebtoken";
import parser from "../utils/templateParser.js";
import sendMail from "../utils/mailer.js";
import upload from "../utils/cloud.js";
import paymentModel from "../schema/payment.model.js";
import user from "../schema/user.model.js";
import BharatPe from "../utils/bharatpe.js";
import {
  verifyPaytmPaymentViaGmail,
  decryptToken,
  isPaytmEmailVerificationReady
} from "../utils/paytmGmail.js";
import {
  verifyPaytmPaymentViaImap,
  getCentralForwardConfig
} from "../utils/paytmImap.js";
import {
  allocateUniqueBharatPeAmount,
  expireBharatPeOrderIfNeeded
} from "../utils/bharatpeOrderHelper.js";

const buildUpiQr = async (info) => {
  const upi =
    info.provider === "BHARATPE"
      ? (info.bharatpe?.UPI || "")
      : (info.paytm?.UPI || process.env.UPI_ID || "merchant@paytm");
  const { amount, company, order } = info;
  const commonParams = `pa=${encodeURIComponent(upi)}&tr=${encodeURIComponent(order)}&am=${Number(amount).toFixed(2)}&pn=${encodeURIComponent(company)}&tn=${encodeURIComponent("Payment for order " + order)}`;
  const intent = `upi://pay?${commonParams}`;
  const obj = await QRCode.toDataURL(intent, { width: 320, margin: 2 });
  return { upi, commonParams, intent, obj };
};

// Helper to store screenshot via Cloudinary if configured, or keep base64 data URI
const processScreenshotUpload = async (screenshotData) => {
  if (!screenshotData || typeof screenshotData !== "string") return "";
  if (screenshotData.startsWith("http://") || screenshotData.startsWith("https://")) {
    return screenshotData;
  }
  if (screenshotData.startsWith("data:image/") && process.env.my_cloud_name && process.env.my_key && process.env.my_secret) {
    try {
      const base64Part = screenshotData.split(",")[1];
      if (base64Part) {
        const buffer = Buffer.from(base64Part, "base64");
        const uploaded = await upload(buffer);
        if (uploaded && uploaded.secure_url) {
          return uploaded.secure_url;
        }
      }
    } catch (err) {
      console.warn("Cloudinary screenshot upload fallback to inline data URI:", err.message);
    }
  }
  return screenshotData;
};

export const paymentPage = async (req, res) => {
  try {
    const { tid } = req.params;
    const info = await paymentModel.findOne({ order: tid });
    if (!info) {
      return res.status(404).json({ status: false, message: "Order not found" });
    }
    if (info.isPaid) {
      return res.redirect(info.redirect || "/pay/thanks");
    }

    const merchant = await user.findOne({ MID: info.MID });
    const checkoutConfig = merchant?.checkoutConfig || {
      defaultTheme: "upay2",
      allowCustomerThemeChange: true,
      allowCustomTheme: true,
      customTheme: {
        primary: "#5f259f",
        secondary: "#7c3aed",
        surface: "#ffffff",
        background: "#f5f0ff",
        text: "#0f172a",
        radius: "24px"
      },
      tagline: "UPay 2.0 • 100% Safe & Instant UPI Checkout",
      enableTips: true,
      enableCoupons: true,
      enableSplitBill: true,
      passFeeToCustomer: false,
      convenienceFeePercent: 0
    };

    const isExpiredOrDisabled = await expireBharatPeOrderIfNeeded(info);
    const remainingSeconds = info.expiresAt
      ? Math.max(0, Math.floor((new Date(info.expiresAt).getTime() - Date.now()) / 1000))
      : 300;

    const qrResult = isExpiredOrDisabled
      ? { upi: info.provider === "BHARATPE" ? (info.bharatpe?.UPI || "") : (info.paytm?.UPI || ""), commonParams: "", intent: "", obj: "" }
      : await buildUpiQr(info);
    const { upi, commonParams, intent, obj } = qrResult;
    const { amount, company } = info;
    const logo = merchant?.pic || info.logo;
    const baseAmount = info.baseAmount || amount;
    const redirect = info.redirect || "/pay/thanks";

    return res.render("index", {
      intent,
      obj,
      amount,
      baseAmount,
      discountAmount: info.discountAmount || 0,
      couponCode: info.couponCode || "",
      tipAmount: info.tipAmount || 0,
      feeAmount: info.feeAmount || 0,
      company: merchant?.company || company,
      tid,
      upaytr: info.upaytr,
      redirect,
      logo,
      upi,
      provider: info.provider || "PAYTM",
      isExpired: Boolean(isExpiredOrDisabled),
      isDisabled: Boolean(info.isDisabled),
      remainingSeconds,
      customerName: info.customerName || "Guest Customer",
      customerEmail: info.customerEmail || "",
      customerPhone: info.customerPhone || "",
      customerNote: info.customerNote || "",
      selectedTheme: info.selectedTheme || checkoutConfig.defaultTheme || "upay2",
      checkoutConfig,
      upiParams: commonParams.replace(/&amp;/g, "&")
    });
  } catch (error) {
    console.error("paymentPage error:", error);
    return res.status(500).send("Unable to load payment page");
  }
};

const recalculateOrderTotal = async (info) => {
  const base = Number(info.baseAmount || info.amount || 0);
  const discount = Number(info.discountAmount || 0);
  const tip = Number(info.tipAmount || 0);
  const fee = Number(info.feeAmount || 0);
  let newTotal = Math.max(1, Number((base - discount + tip + fee).toFixed(2)));
  if (info.provider === "BHARATPE") {
    const allocated = await allocateUniqueBharatPeAmount(info.MID, newTotal, info.order);
    newTotal = allocated.amount;
    info.uniqueAmountOffset = allocated.offset;
  }
  info.amount = newTotal;
  await info.save();
  return buildUpiQr(info);
};

// Customer Feature API 1: Apply Promo / Discount Coupon without reload
export const applyCoupon = async (req, res) => {
  try {
    const { tid } = req.params;
    const { code } = req.body;
    const info = await paymentModel.findOne({ order: tid });
    if (!info || info.isPaid) {
      return res.json({ status: false, message: "Order not eligible for coupon" });
    }
    if (await expireBharatPeOrderIfNeeded(info)) {
      return res.json({ status: false, state: "EXPIRED", message: "Order QR has expired and is disabled." });
    }
    if (!info.baseAmount) info.baseAmount = info.amount;

    if (!code || !code.trim()) {
      info.discountAmount = 0;
      info.couponCode = "";
      const qr = await recalculateOrderTotal(info);
      return res.json({
        status: true,
        message: "Promo code removed",
        amount: info.amount,
        baseAmount: info.baseAmount,
        discountAmount: 0,
        tipAmount: info.tipAmount || 0,
        feeAmount: info.feeAmount || 0,
        couponCode: "",
        qrDataUrl: qr.obj,
        intent: qr.intent,
        upiParams: qr.commonParams
      });
    }

    const cleanCode = code.trim().toUpperCase();
    const merchant = await user.findOne({ MID: info.MID });
    const coupons = merchant?.coupons || [];

    const defaultCoupons = [
      { code: "UPAY10", type: "PERCENT", value: 10, minOrder: 10, maxDiscount: 250, active: true },
      { code: "UPAY20", type: "PERCENT", value: 20, minOrder: 100, maxDiscount: 500, active: true },
      { code: "WELCOME50", type: "FLAT", value: 50, minOrder: 150, maxDiscount: 50, active: true }
    ];

    const matched =
      coupons.find((c) => c.code === cleanCode && c.active) ||
      defaultCoupons.find((c) => c.code === cleanCode && c.active);

    if (!matched) {
      return res.json({ status: false, message: "Invalid or expired promo code" });
    }

    if (info.baseAmount < (matched.minOrder || 0)) {
      return res.json({
        status: false,
        message: `Minimum order of ₹${matched.minOrder} required for ${cleanCode}`
      });
    }

    let disc = 0;
    if (matched.type === "PERCENT") {
      disc = Number(((info.baseAmount * matched.value) / 100).toFixed(2));
      if (matched.maxDiscount && disc > matched.maxDiscount) disc = matched.maxDiscount;
    } else {
      disc = Number(matched.value);
    }

    if (disc >= info.baseAmount) {
      disc = Math.max(0, Number((info.baseAmount - 1).toFixed(2)));
    }

    info.discountAmount = disc;
    info.couponCode = cleanCode;
    const qr = await recalculateOrderTotal(info);

    return res.json({
      status: true,
      message: `Promo ${cleanCode} applied! You saved ₹${disc.toFixed(2)}`,
      amount: info.amount,
      baseAmount: info.baseAmount,
      discountAmount: info.discountAmount,
      tipAmount: info.tipAmount || 0,
      feeAmount: info.feeAmount || 0,
      couponCode: info.couponCode,
      qrDataUrl: qr.obj,
      intent: qr.intent,
      upiParams: qr.commonParams
    });
  } catch (e) {
    console.error("applyCoupon error:", e);
    return res.status(500).json({ status: false, message: "Could not apply coupon" });
  }
};

// Customer Feature API 2: Add Tip / Gratuity without reload
export const applyTip = async (req, res) => {
  try {
    const { tid } = req.params;
    const tip = Math.max(0, parseFloat(req.body.tip || 0));
    const info = await paymentModel.findOne({ order: tid });
    if (!info || info.isPaid) {
      return res.json({ status: false, message: "Order not found or already paid" });
    }
    if (await expireBharatPeOrderIfNeeded(info)) {
      return res.json({ status: false, state: "EXPIRED", message: "Order QR has expired and is disabled." });
    }
    if (!info.baseAmount) info.baseAmount = info.amount;
    info.tipAmount = Number(tip.toFixed(2));
    const qr = await recalculateOrderTotal(info);

    return res.json({
      status: true,
      message: tip > 0 ? `Added ₹${tip} tip!` : "Tip removed",
      amount: info.amount,
      baseAmount: info.baseAmount,
      discountAmount: info.discountAmount || 0,
      tipAmount: info.tipAmount,
      feeAmount: info.feeAmount || 0,
      qrDataUrl: qr.obj,
      intent: qr.intent,
      upiParams: qr.commonParams
    });
  } catch (e) {
    return res.status(500).json({ status: false, message: "Failed to update tip" });
  }
};

// Customer Feature API 3: Manual UTR Submission (Logs for Admin Manual Intervention — NEVER auto-resolves!)
export const submitManualUtr = async (req, res) => {
  try {
    const { tid } = req.params;
    const { utr, query, screenshot } = req.body;
    const cleanUtr = String(utr || "").trim();
    if (!/^\d{12}$/.test(cleanUtr)) {
      return res.json({ status: false, message: "Please enter a valid 12-digit numeric UPI UTR / Reference ID" });
    }

    const info = await paymentModel.findOne({ order: tid });
    if (!info) return res.json({ status: false, message: "Order not found" });
    if (info.isPaid) {
      return res.json({ status: true, state: "SUCCESS", utr: info.utr || cleanUtr, message: "Payment already verified!" });
    }

    const screenshotUrl = screenshot ? await processScreenshotUpload(screenshot) : (info.dispute?.screenshot || "");

    info.submittedUtr = cleanUtr;
    info.dispute = {
      raised: true,
      utr: cleanUtr,
      reason: query ? String(query).trim() : `Customer submitted UTR #${cleanUtr} for manual verification`,
      screenshot: screenshotUrl,
      status: "OPEN",
      createdAt: new Date()
    };
    await info.save();

    return res.json({
      status: true,
      state: "SUBMITTED_FOR_ADMIN",
      utr: cleanUtr,
      message: `UTR #${cleanUtr} submitted for Admin verification. Our team will verify and approve your payment shortly.`
    });
  } catch (e) {
    return res.status(500).json({ status: false, message: "Unable to submit UTR" });
  }
};

// Customer Feature API 4: Refresh / Extend Expired Session QR without page reload
export const refreshPaymentQr = async (req, res) => {
  try {
    const { tid } = req.params;
    const info = await paymentModel.findOne({ order: tid });
    if (!info) return res.json({ status: false, message: "Order not found" });
    if (info.isPaid) return res.json({ status: true, isPaid: true, redirect: info.redirect || "/pay/thanks" });

    const expired = await expireBharatPeOrderIfNeeded(info);
    if (info.provider === "BHARATPE") {
      if (expired || info.isDisabled || info.status === "EXPIRED") {
        return res.json({
          status: false,
          state: "EXPIRED",
          isDisabled: true,
          message: "BharatPe QR is valid for 5 minutes only and has been disabled. Please create a new order."
        });
      }
      const remaining = Math.max(0, Math.floor((new Date(info.expiresAt).getTime() - Date.now()) / 1000));
      const qr = await buildUpiQr(info);
      return res.json({
        status: true,
        message: "Active BharatPe QR",
        timeInSeconds: remaining,
        amount: info.amount,
        qrDataUrl: qr.obj,
        intent: qr.intent,
        upiParams: qr.commonParams
      });
    }

    info.expiresAt = new Date(Date.now() + 5 * 60 * 1000);
    await info.save();
    const qr = await buildUpiQr(info);

    return res.json({
      status: true,
      message: "Session extended & fresh QR generated!",
      timeInSeconds: 300,
      amount: info.amount,
      qrDataUrl: qr.obj,
      intent: qr.intent,
      upiParams: qr.commonParams
    });
  } catch (e) {
    return res.status(500).json({ status: false, message: "Failed to refresh QR session" });
  }
};

// Explicitly expire & disable an unpaid order when the 5-minute countdown ends
export const expireOrder = async (req, res) => {
  try {
    const { tid } = req.params;
    const info = await paymentModel.findOne({ order: tid });
    if (!info) return res.status(404).json({ status: false, message: "Order not found" });
    if (info.isPaid) return res.json({ status: true, state: "SUCCESS", isPaid: true });

    const now = new Date();
    await paymentModel.updateOne(
      { _id: info._id, isPaid: false },
      {
        $set: {
          isDisabled: true,
          status: "EXPIRED",
          disabledAt: now
        }
      }
    );

    return res.json({
      status: true,
      state: "EXPIRED",
      isDisabled: true,
      message: "Order expired and disabled in database"
    });
  } catch (e) {
    return res.status(500).json({ status: false, message: "Failed to expire order" });
  }
};

// Customer Feature API 5: Update Payer Details & Payment Note without reload
export const updateCustomerInfo = async (req, res) => {
  try {
    const { tid } = req.params;
    const { customerName, customerEmail, customerPhone, customerNote } = req.body;
    const info = await paymentModel.findOne({ order: tid });
    if (!info) return res.json({ status: false, message: "Order not found" });

    if (customerName) info.customerName = customerName.trim();
    if (customerEmail) info.customerEmail = customerEmail.trim();
    if (customerPhone) info.customerPhone = customerPhone.trim();
    if (typeof customerNote === "string") info.customerNote = customerNote.trim();
    await info.save();

    return res.json({
      status: true,
      message: "Payer details & receipt preferences saved!",
      customerName: info.customerName,
      customerEmail: info.customerEmail,
      customerPhone: info.customerPhone,
      customerNote: info.customerNote
    });
  } catch (e) {
    return res.status(500).json({ status: false, message: "Unable to update customer info" });
  }
};

// Customer Feature API 6: Submit Checkout Experience Rating & Feedback
export const submitPaymentFeedback = async (req, res) => {
  try {
    const { tid } = req.params;
    const { rating, comment } = req.body;
    const info = await paymentModel.findOne({ order: tid });
    if (!info) return res.json({ status: false, message: "Order not found" });

    info.feedback = {
      rating: Math.min(5, Math.max(1, Number(rating || 5))),
      comment: String(comment || "").trim(),
      submittedAt: new Date()
    };
    await info.save();
    return res.json({ status: true, message: "Thank you for rating your UPay 2.0 experience!" });
  } catch (e) {
    return res.status(500).json({ status: false, message: "Unable to save feedback" });
  }
};

// Customer Feature API 7: Raise Support / Dispute Ticket with Screenshot + UTR + Query (Manual Admin Resolution Only)
export const raisePaymentDispute = async (req, res) => {
  try {
    const { tid } = req.params;
    const { reason, utr, screenshot } = req.body;
    const cleanUtr = String(utr || "").trim();
    if (!cleanUtr || !/^\d{12}$/.test(cleanUtr)) {
      return res.json({ status: false, message: "Please provide a valid 12-digit UTR number" });
    }
    if (!reason || !reason.trim()) {
      return res.json({ status: false, message: "Please enter your query / issue description" });
    }
    const info = await paymentModel.findOne({ order: tid });
    if (!info) return res.json({ status: false, message: "Order not found" });

    const screenshotUrl = await processScreenshotUpload(screenshot);

    info.submittedUtr = cleanUtr;
    info.dispute = {
      raised: true,
      utr: cleanUtr,
      reason: reason.trim(),
      screenshot: screenshotUrl,
      status: "OPEN",
      createdAt: new Date()
    };
    await info.save();

    return res.json({
      status: true,
      ticketId: `DSP-${info.upaytr.slice(0, 6).toUpperCase()}`,
      message: `Dispute #DSP-${info.upaytr.slice(0, 6).toUpperCase()} submitted with UTR & screenshot. Pending manual Admin review.`
    });
  } catch (e) {
    console.error("raisePaymentDispute error:", e);
    return res.status(500).json({ status: false, message: "Unable to submit dispute ticket" });
  }
};

// Customer Feature API 8: Save Selected Theme Preference
export const setPaymentTheme = async (req, res) => {
  try {
    const { tid } = req.params;
    const { theme } = req.body;
    await paymentModel.updateOne({ order: tid }, { $set: { selectedTheme: theme || "upay2" } });
    return res.json({ status: true, theme });
  } catch (e) {
    return res.json({ status: false });
  }
};

export const paymentStatus = async (req, res) => {
  try {
    const { ORDERID } = req.params;
    if (!ORDERID) {
      return res.status(400).json({ status: false, state: "ERROR", message: "Order ID is required" });
    }

    const dbresp = await paymentModel.findOne({ order: ORDERID });
    if (!dbresp) {
      return res.status(404).json({ status: false, state: "NOT_FOUND", message: "Order not found" });
    }

    if (dbresp.isPaid) {
      const payinfo = jwt.sign(
        { amount: dbresp.amount, ORDERID },
        process.env.JWT || "upay_secret_key",
        { expiresIn: "1h" }
      );
      res.cookie("payment_session", payinfo, { httpOnly: true });
      return res.status(200).json({
        status: true,
        state: "SUCCESS",
        message: "Payment already verified",
        utr: dbresp.utr,
        amount: dbresp.amount
      });
    }

    if (await expireBharatPeOrderIfNeeded(dbresp)) {
      return res.status(200).json({
        status: false,
        state: "EXPIRED",
        isDisabled: true,
        message: "QR code expired and disabled. Please create a new order."
      });
    }

    const now = Date.now();
    const lastChecked = dbresp.lastCheckedAt ? new Date(dbresp.lastCheckedAt).getTime() : 0;

    if (now - lastChecked < 3000) {
      return res.status(200).json({
        status: false,
        state: "PENDING",
        message: "Awaiting payment confirmation"
      });
    }

    dbresp.lastCheckedAt = new Date();
    await dbresp.save();

    // ==========================================
    // BHARATPE BUSINESS VERIFICATION FLOW
    // ==========================================
    if (dbresp.provider === "BHARATPE") {
      const merchant = await user.findOne({ MID: dbresp.MID });
      const bpSession = merchant?.bharatpe?.session;
      const bpMerchantId = dbresp.bharatpe?.merchantId || merchant?.bharatpe?.merchantId;

      if (!bpSession || !bpMerchantId) {
        return res.status(200).json({
          status: false,
          state: "PENDING",
          message: "Waiting for BharatPe merchant session"
        });
      }

      if (merchant?.bharatpe?.tokenExpiresAt && new Date(merchant.bharatpe.tokenExpiresAt).getTime() <= Date.now()) {
        console.warn("[BharatPe] Stored accessToken expired for merchant:", bpMerchantId);
        await user.updateOne({ MID: dbresp.MID }, { $set: { "bharatpe.isConnected": false } });
        return res.status(200).json({
          status: false,
          state: "PENDING",
          message: "BharatPe token expired. Please reconnect BharatPe in Dashboard."
        });
      }

      let matchedTx = null;
      try {
        const bpClient = new BharatPe();
        const { transactions, session: updatedSession } = await bpClient.getTransactions(bpSession, {
          merchantId: bpMerchantId,
          token: merchant?.bharatpe?.accessToken || null,
          date: new Date()
        });

        if (updatedSession) {
          await user.updateOne(
            { MID: dbresp.MID },
            { $set: { "bharatpe.session": updatedSession } }
          );
        }

        const createdAtMs = new Date(dbresp.created_at).getTime();
        const expireAtMs = dbresp.expiresAt
          ? new Date(dbresp.expiresAt).getTime()
          : createdAtMs + 5 * 60 * 1000;

        matchedTx = bpClient.findPayment(transactions, {
          amount: dbresp.amount,
          createdAtMs,
          expireAtMs
        });
      } catch (bpErr) {
        console.warn("BharatPe status check warning:", bpErr.message);
        return res.status(200).json({
          status: false,
          state: "PENDING",
          message: "Waiting for BharatPe payment confirmation"
        });
      }

      if (matchedTx) {
        const bpUtr = String(
          matchedTx.bankReferenceNo ||
            matchedTx.utr ||
            matchedTx.rrn ||
            matchedTx.txnId ||
            matchedTx.paymentId ||
            matchedTx.id ||
            `BP${Date.now().toString().slice(-10)}`
        ).trim();

        const updatedOrder = await paymentModel.findOneAndUpdate(
          { order: ORDERID, isPaid: false, isDisabled: { $ne: true } },
          {
            $set: {
              isPaid: true,
              status: "PAID",
              api_response: JSON.stringify(matchedTx),
              utr: bpUtr,
              paymentDate: Date.now()
            }
          },
          { new: true }
        );

        if (!updatedOrder) {
          return res.status(200).json({ status: true, state: "SUCCESS", utr: dbresp.utr || bpUtr });
        }

        await user.findOneAndUpdate(
          { MID: dbresp.MID },
          { $inc: { wallet: dbresp.amount } }
        );
        const api = merchant?.api || "secret";

        if (dbresp.callback) {
          const payment_info = JSON.stringify({
            ORDERID,
            amount: dbresp.amount,
            UTR: bpUtr,
            status: "SUCCESS"
          });
          const signature = crypto.createHmac("sha256", api).update(payment_info).digest("hex");
          fetch(dbresp.callback, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              ORDERID,
              amount: dbresp.amount,
              UTR: bpUtr,
              status: "SUCCESS",
              signature
            }),
            signal: AbortSignal.timeout(5000)
          }).catch((err) => console.error("Webhook callback failed:", err.message));
        }

        const payinfo = jwt.sign(
          { amount: dbresp.amount, ORDERID },
          process.env.JWT || "upay_secret_key",
          { expiresIn: "1h" }
        );
        res.cookie("payment_session", payinfo, { httpOnly: true });

        try {
          const merchant_name = updatedOrder.company;
          const customer_name = updatedOrder.customerName;
          const mobile_number = updatedOrder.customerPhone;
          const email = updatedOrder.customerEmail;
          const order_id = updatedOrder.order;
          const transaction_id = updatedOrder.upaytr;
          const amount = updatedOrder.amount;
          const dt = updatedOrder.paymentDate;
          const payment_date = dt.toLocaleString();
          const html = await parser("purchase", {
            customer_name,
            mobile_number,
            merchant_name,
            email,
            amount,
            payment_date,
            transaction_id,
            order_id
          });
          if (email && email.includes("@")) {
            await sendMail({ email, firstname: customer_name, subject: "Payment confirmation for " + merchant_name, html });
          }
          const cl = await client(req);
          const clientData = new clientModel({
            upaytr: updatedOrder.upaytr,
            ...cl
          });
          await clientData.save();
        } catch (auxErr) {
          console.warn("Auxiliary post-payment hook warning:", auxErr.message);
        }

        return res.status(200).json({ status: true, state: "SUCCESS", utr: bpUtr });
      }

      return res.status(200).json({
        status: false,
        state: "PENDING",
        message: "Waiting for BharatPe payment completion"
      });
    }

    // ==========================================
    // PAYTM GMAIL EMAIL VERIFICATION FLOW (Zero Paytm Endpoint Polling)
    // ==========================================
    const merchant = await user.findOne({ MID: dbresp.MID });
    if (!isPaytmEmailVerificationReady(merchant?.paytm)) {
      return res.status(200).json({
        status: false,
        state: "PENDING",
        message: "Paytm Gmail verification not connected. Please configure Auto-Forward, IMAP App Password, or OAuth in Dashboard."
      });
    }

    const gmailCfg = merchant.paytm.gmail;
    const verifyMethod =
      gmailCfg.method && gmailCfg.method !== "NONE"
        ? gmailCfg.method
        : gmailCfg.appPassword
          ? "IMAP_APP_PASSWORD"
          : gmailCfg.refreshToken
            ? "OAUTH"
            : "AUTO_FORWARD";

    let mailResult = { verified: false };
    try {
      const createdAtMs = new Date(dbresp.created_at).getTime();
      if (verifyMethod === "AUTO_FORWARD") {
        const central = getCentralForwardConfig();
        if (!central.isConfigured) {
          throw new Error("CENTRAL_FORWARD_NOT_CONFIGURED");
        }
        mailResult = await verifyPaytmPaymentViaImap({
          email: central.email,
          appPassword: central.appPassword,
          orderId: ORDERID,
          expectedAmount: dbresp.amount,
          createdAtMs,
          allowForwardedFrom: gmailCfg.forwardFromEmail || gmailCfg.email || ""
        });
      } else if (verifyMethod === "IMAP_APP_PASSWORD") {
        const plainPass = decryptToken(gmailCfg.appPassword);
        mailResult = await verifyPaytmPaymentViaImap({
          email: gmailCfg.email,
          appPassword: plainPass,
          orderId: ORDERID,
          expectedAmount: dbresp.amount,
          createdAtMs
        });
      } else {
        mailResult = await verifyPaytmPaymentViaGmail(merchant, {
          orderId: ORDERID,
          expectedAmount: dbresp.amount,
          createdAtMs
        });
      }
    } catch (gmailErr) {
      console.warn("[PaytmGmail] Verification check warning:", gmailErr.message);
      return res.status(200).json({
        status: false,
        state: "PENDING",
        message:
          gmailErr.message === "GMAIL_REAUTH_REQUIRED"
            ? "Gmail permission expired. Please reconnect Gmail in Dashboard."
            : "Waiting for Paytm confirmation email"
      });
    }

    if (mailResult.verified) {
      const verifiedUtr = mailResult.utr || `PTM${Date.now().toString().slice(-10)}`;
      const updatedOrder = await paymentModel.findOneAndUpdate(
        { order: ORDERID, isPaid: false },
        {
          $set: {
            isPaid: true,
            status: "PAID",
            api_response: JSON.stringify({
              source: "PAYTM_GMAIL",
              messageId: mailResult.messageId,
              sender: mailResult.senderEmail,
              orderId: mailResult.orderId,
              amount: mailResult.amount,
              payer: mailResult.payer,
              accountName: mailResult.accountName,
              receivedAt: mailResult.receivedAt
            }),
            utr: verifiedUtr,
            upi_address: mailResult.payer || "",
            gmailMessageId: mailResult.messageId || "",
            paymentDate: Date.now()
          }
        },
        { new: true }
      );

      if (!updatedOrder) {
        return res.status(200).json({ status: true, state: "SUCCESS", utr: dbresp.utr || verifiedUtr });
      }

      await user.findOneAndUpdate(
        { MID: dbresp.MID },
        { $inc: { wallet: dbresp.amount } }
      );
      const api = merchant?.api || "secret";

      if (dbresp.callback) {
        const payment_info = JSON.stringify({
          ORDERID,
          amount: dbresp.amount,
          UTR: verifiedUtr,
          status: "SUCCESS"
        });
        const signature = crypto.createHmac("sha256", api).update(payment_info).digest("hex");
        fetch(dbresp.callback, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ORDERID,
            amount: dbresp.amount,
            UTR: verifiedUtr,
            status: "SUCCESS",
            signature
          }),
          signal: AbortSignal.timeout(5000)
        }).catch((err) => console.error("Webhook callback failed:", err.message));
      }

      const payinfo = jwt.sign(
        { amount: dbresp.amount, ORDERID },
        process.env.JWT || "upay_secret_key",
        { expiresIn: "1h" }
      );

      res.cookie("payment_session", payinfo, { httpOnly: true });

      try {
        const merchant_name = updatedOrder.company;
        const customer_name = updatedOrder.customerName;
        const mobile_number = updatedOrder.customerPhone;
        const email = updatedOrder.customerEmail;
        const order_id = updatedOrder.order;
        const transaction_id = updatedOrder.upaytr;
        const amount = updatedOrder.amount;
        const dt = updatedOrder.paymentDate;
        const payment_date = dt.toLocaleString();
        const html = await parser("purchase", {
          customer_name,
          mobile_number,
          merchant_name,
          email,
          amount,
          payment_date,
          transaction_id,
          order_id
        });
        if (email && email.includes("@")) {
          await sendMail({ email, firstname: customer_name, subject: "Payment confirmation for " + merchant_name, html });
        }
        const cl = await client(req);
        const clientData = new clientModel({
          upaytr: updatedOrder.upaytr,
          ...cl
        });
        await clientData.save();
      } catch (auxErr) {
        console.warn("Auxiliary post-payment hook warning:", auxErr.message);
      }

      return res.status(200).json({ status: true, state: "SUCCESS", utr: verifiedUtr });
    }

    // Even if Paytm returns Invalid Order ID or TXN_FAILURE, do NOT expire the QR early.
    // Keep returning PENDING so client polling continues until the countdown timer expires.
    return res.status(200).json({
      status: false,
      state: "PENDING",
      reason: mailResult?.reason || "WAITING",
      message: "Waiting for payment completion"
    });
  } catch (error) {
    console.error("paymentStatus error:", error);
    return res.status(200).json({ status: false, state: "PENDING", message: "Waiting for payment completion" });
  }
};

export const thanks = async (req, res) => {
  const cookie = req.cookies?.payment_session;
  if (!cookie) {
    return res.render("thanks", { amount: req.query.amount || 1499, ORDERID: req.query.order || "ORDER_VERIFIED" });
  }

  try {
    const { amount, ORDERID } = jwt.verify(cookie, process.env.JWT || "upay_secret_key");
    return res.render("thanks", { amount, ORDERID });
  } catch (e) {
    return res.render("thanks", { amount: 1499, ORDERID: "ORDER_VERIFIED" });
  }
};
