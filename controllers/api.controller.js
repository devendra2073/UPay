import payment from "../schema/payment.model.js";
import { asCleanString } from "../utils/security.js";

export const paymentStatus = async (req, res) => {
  try {
    const user = req.user;
    const ORDERID = asCleanString(req.body?.orderid || req.body?.orderId, 80);

    if (!ORDERID) return res.status(400).json({ status: false, message: "Invalid OrderID" });
    const info = await payment.findOne({ order: ORDERID, MID: user.MID });
    if (!info) return res.status(404).json({ status: false, message: "Invalid ORDERID" });
    if (!info.isPaid) return res.json({ status: false, message: "Payment Not Found in our record" });

    return res.json({
      status: true,
      amount: info.amount,
      utr: info.utr,
      order: info.order,
      isPaid: info.isPaid,
      created_at: info.created_at
    });
  } catch (e) {
    console.error("api paymentStatus error:", e.message);
    return res.status(500).json({ status: false, message: "Unable to fetch payment status" });
  }
};