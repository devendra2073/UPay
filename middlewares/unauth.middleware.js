import jwt from "jsonwebtoken";
import { JWT_SECRET } from "../utils/twoFactor.js";

const unauth = async (req, res, next) => {
  try {
    const { session } = req.cookies;
    if (!session) return next();
    const decoded = jwt.verify(session, JWT_SECRET());
    if (!decoded) return next();
    return res.redirect("/user/dashboard");
  } catch (e) {
    res.clearCookie("session", { path: "/" });
    return next();
  }
};

export default unauth;