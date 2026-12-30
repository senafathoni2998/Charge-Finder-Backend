import type { RequestHandler } from "express";

import { fileUpload } from "../middleware/fileUpload";
import {
  emailOf,
  loginAccountRateLimit,
  loginAddressRateLimit,
  loginRateLimit,
} from "../middleware/loginRateLimit";
import { addressOf, createRateLimitMiddleware } from "../middleware/rateLimit";
import { config } from "../config";
import {
  beginWithGoogle,
  getOptions,
  returnFromGoogle,
} from "../controllers/google-controllers";
import { emailField } from "./validators";

const express = require("express");
const { check } = require("express-validator");
const {
  adminMiddleware,
  authMiddleware,
} = require("../middleware/authMiddleware");

const router = express.Router();

const authControllers = require("../controllers/auth-controllers");

// Auth limiters fail CLOSED. Everywhere else a Redis outage degrades to
// "unlimited but working"; here that would mean brute-force protection vanishing
// at exactly the moment the system is least healthy.
const signupRateLimit = createRateLimitMiddleware({
  windowMs: config.rateLimit.signupWindowMs,
  max: config.rateLimit.signupMax,
  keyPrefix: "signup",
  failClosed: true,
  // By address, also for someone who is signed in. Signing up signs you in, so
  // counting by account would give every new account a fresh allowance.
  identityFrom: addressOf,
});

// Every email counts for what the service sends in a day, and nobody wants a mailbox full of
// them. The mailbox is counted whether or not it has an account, or this would tell.
const linkRateLimit = createRateLimitMiddleware({
  windowMs: config.rateLimit.signupWindowMs,
  max: config.rateLimit.signupMax,
  keyPrefix: "link",
  failClosed: true,
  identityFrom: emailOf,
});

// Everybody on the same mobile network can share one address, so this allows more.
const linkAddressRateLimit = createRateLimitMiddleware({
  windowMs: config.rateLimit.signupWindowMs,
  max: 4 * config.rateLimit.signupMax,
  keyPrefix: "link-address",
  failClosed: true,
  identityFrom: addressOf,
});

// Redis can be away when a request looks for its session, and back when the limits ask.
// Signing up would then make the account first, and fail after that.
const needsSession: RequestHandler = (req, res, next) =>
  req.session
    ? next()
    : res
        .status(503)
        .json({ message: "Service temporarily unavailable, please try again." });

router.post(
  "/login",
  needsSession,
  // Before the limit, which has to count every spelling of one address together.
  [emailField(), check("password").isString().isLength({ min: 6 })],
  // First, so that whoever is stopped here leaves no counts behind for every account.
  loginAddressRateLimit,
  loginRateLimit,
  loginAccountRateLimit,
  authControllers.login
);
router.post(
  "/signup",
  needsSession,
  signupRateLimit,
  fileUpload.single("image"),
  [
    check("name").not().isEmpty(),
    emailField(),
    check("password").isLength({ min: 6 }),
  ],
  authControllers.signup
);

router.post(
  "/forgot-password",
  [emailField()],
  // First, so that whoever is stopped here does not use up what the mailbox gets.
  linkAddressRateLimit,
  linkRateLimit,
  authControllers.forgotPassword
);

router.post(
  "/reset-password",
  needsSession,
  [
    check("token").isString().notEmpty(),
    check("password").isString().isLength({ min: 6 }),
  ],
  authControllers.resetPassword
);

router.post(
  "/admin/signup",
  // This router sits above the global authMiddleware in app.ts, so the account has
  // to be checked here.
  authMiddleware,
  adminMiddleware,
  fileUpload.single("image"),
  [
    check("name").not().isEmpty(),
    emailField(),
    check("password").isLength({ min: 6 }),
  ],
  authControllers.createAdmin
);

router.post("/logout", authControllers.logout);

router.get("/session", authControllers.getSession);

router.get("/options", getOptions);
// The browser itself goes to these two. They answer with another page, also when it fails.
router.get("/google", beginWithGoogle);
router.get("/google/callback", returnFromGoogle);

// router.post("/me", authControllers.getMe);

module.exports = router;
