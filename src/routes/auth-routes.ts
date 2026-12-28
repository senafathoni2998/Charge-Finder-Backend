import type { Request, RequestHandler } from "express";

import { fileUpload } from "../middleware/fileUpload";
import { addressOf, createRateLimitMiddleware } from "../middleware/rateLimit";
import { config } from "../config";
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

const emailOf = (req: Request) =>
  (req.body as { email?: unknown } | undefined)?.email;

// Whoever knows the password is not guessing. The other answers never got to compare one.
const wrongPassword = (status: number) => status === 401;

// A few guesses at one account. Counted by address as well, or a stranger who keeps
// guessing keeps the owner out too.
const loginRateLimit = createRateLimitMiddleware({
  windowMs: config.rateLimit.signupWindowMs,
  max: config.rateLimit.signupMax,
  keyPrefix: "login",
  failClosed: true,
  identityFrom: (req) => {
    const email = emailOf(req);
    return typeof email === "string" ? `${email} ${addressOf(req)}` : undefined;
  },
  countOnly: wrongPassword,
});

// The same account from everywhere together, because there are people with many
// addresses. Somebody who has 20 of them can keep the owner out with this one, for as long
// as the window lasts. Without it they could keep guessing.
const loginAccountRateLimit = createRateLimitMiddleware({
  windowMs: config.rateLimit.signupWindowMs,
  max: 20 * config.rateLimit.signupMax,
  keyPrefix: "login-account",
  failClosed: true,
  identityFrom: emailOf,
  countOnly: wrongPassword,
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
  [emailField(), check("password").isLength({ min: 6 })],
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

// router.post("/me", authControllers.getMe);

module.exports = router;
