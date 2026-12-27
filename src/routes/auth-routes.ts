import { fileUpload } from "../middleware/fileUpload";
import { createRateLimitMiddleware } from "../middleware/rateLimit";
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
  identityFrom: (req) => req.ip,
});

// Login was covered only by the global /api limiter, which keys on IP. That lets
// one account be attacked from many addresses without any bucket filling, so this
// one keys on the submitted email instead: the account is the thing being
// protected, not the address doing the guessing.
const loginRateLimit = createRateLimitMiddleware({
  windowMs: config.rateLimit.signupWindowMs,
  max: config.rateLimit.signupMax,
  keyPrefix: "login",
  failClosed: true,
  identityFrom: (req) => (req.body as { email?: string } | undefined)?.email,
});

router.post(
  "/login",
  // Before the limit, which has to count every spelling of one address together.
  [emailField(), check("password").isLength({ min: 6 })],
  loginRateLimit,
  authControllers.login
);
router.post(
  "/signup",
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
export {};
