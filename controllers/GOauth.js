import { OAuth2Client } from "google-auth-library";
import upload from "../utils/cloud.js";
import crypto from "crypto";
import user from "../schema/user.model.js";
import log from "../utils/logger.js";
import jwt from "jsonwebtoken";
import { genMID } from "../controllers/user.controller.js";
import {
  JWT_SECRET,
  PENDING_2FA_COOKIE,
  PENDING_2FA_TTL_MS,
  SESSION_DEFAULT_TTL_MS,
  SESSION_REMEMBER_TTL_MS,
  getCookieOptions,
  isTwoFactorActive,
  findValidTrustedDevice,
  signShortToken
} from "../utils/twoFactor.js";

const SignIn = async (req, res) => {
  const { idToken, remember } = req.body;
  if (!idToken) return res.json({ status: false, message: "UnAuthorized" });
  const CLIENT_ID = "382846360562-rvchitsflgo2tnmqlk5o7ueps7p877kt.apps.googleusercontent.com";
  try {
    const client = new OAuth2Client(CLIENT_ID);
    const ticket = await client.verifyIdToken({
      idToken,
      audience: CLIENT_ID
    });
    const payload = ticket.getPayload();
    const exuser = await user.findOne({ email: payload.email });
    const rememberBool = Boolean(remember);

    if (!exuser) {
      const MID = genMID();
      const buffer = await crypto.randomBytes(16);
      const api = buffer.toString("hex");
      const rd = await fetch(payload.picture);
      const blb = await rd.blob();
      const arb = await blb.arrayBuffer();
      const buff = Buffer.from(arb);
      const cn = await upload(buff);
      const usr = new user({
        email: payload.email,
        firstname: payload.given_name,
        lastname: payload.family_name,
        pic: cn.secure_url,
        api,
        MID,
        company: `${payload.given_name} Enterprises`,
        emailverified: true
      });
      await usr.save();
      const token = jwt.sign({ email: payload.email, MID }, JWT_SECRET(), {
        expiresIn: rememberBool ? "30d" : "24h"
      });
      res.cookie(
        "session",
        token,
        getCookieOptions(req, rememberBool ? SESSION_REMEMBER_TTL_MS : SESSION_DEFAULT_TTL_MS)
      );
      return res.json({ status: true, message: "Account Created", redirect: "/user/dashboard" });
    }

    // Enforce 2FA if enabled and device is not already remembered
    if (isTwoFactorActive(exuser)) {
      const trusted = findValidTrustedDevice(exuser, req);
      if (trusted) {
        trusted.lastUsedAt = new Date();
        await exuser.save();
      } else {
        const pendingToken = signShortToken(
          {
            MID: exuser.MID,
            email: exuser.email,
            remember: rememberBool,
            purpose: "2fa_login"
          },
          "5m"
        );
        res.cookie(PENDING_2FA_COOKIE, pendingToken, getCookieOptions(req, PENDING_2FA_TTL_MS));
        return res.json({
          status: true,
          requires2FA: true,
          remember: rememberBool,
          methods: {
            app: Boolean(exuser.twoFactor?.appEnabled && exuser.twoFactor?.totpSecret),
            passkey: Array.isArray(exuser.twoFactor?.passkeys) && exuser.twoFactor.passkeys.length > 0
          },
          message: "Two-Factor Authentication required"
        });
      }
    }

    const { email, MID } = exuser;
    const tokn = jwt.sign({ email, MID }, JWT_SECRET(), {
      expiresIn: rememberBool ? "30d" : "24h"
    });
    res.cookie(
      "session",
      tokn,
      getCookieOptions(req, rememberBool ? SESSION_REMEMBER_TTL_MS : SESSION_DEFAULT_TTL_MS)
    );
    return res.json({ status: true, message: "Signing In...", redirect: "/user/dashboard" });
  } catch (e) {
    console.log(e);
    log(req, e.message);
    return res.json({ status: false, message: "Something went wrong" });
  }
};

export default SignIn;