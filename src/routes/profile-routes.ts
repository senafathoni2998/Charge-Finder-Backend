import express from "express";
import { check } from "express-validator";
import { config } from "../config";
import { fileUpload } from "../middleware/fileUpload";
import { createRateLimitMiddleware } from "../middleware/rateLimit";
import { emailField } from "./validators";

// const express = require("express");
// const { check } = require("express-validator");

const router = express.Router();

const profileControllers = require("../controllers/profile-controllers");

// The limit on all of /api counts per password, so a new password starts a new count.
// This one counts per account, or changing it over and over would lift that limit. It
// also allows no more guesses at the current password than signing in does.
const passwordRateLimit = createRateLimitMiddleware({
  windowMs: config.rateLimit.signupWindowMs,
  max: config.rateLimit.signupMax,
  keyPrefix: "password",
  failClosed: true,
  together: true,
  identityFrom: (req) => req.user?.id,
});

// Reads everything there is about somebody, so not over and over.
const copyRateLimit = createRateLimitMiddleware({
  windowMs: config.rateLimit.signupWindowMs,
  max: config.rateLimit.signupMax,
  keyPrefix: "own-data",
  together: true,
  identityFrom: (req) => req.user?.id,
});

router.get("/", profileControllers.getProfile);
router.get("/charging-history", profileControllers.getChargingHistory);

router.patch(
  "/update-password",
  passwordRateLimit,
  [
    check("userId").not().isEmpty(),
    check("currentPassword").not().isEmpty(),
    check("newPassword").isLength({ min: 6 }),
  ],
  profileControllers.passwordUpdate
);

// Together with the one above it: five wrong passwords, wherever somebody tries them.
router.patch(
  "/update-email",
  passwordRateLimit,
  [emailField(), check("currentPassword").isString().notEmpty()],
  profileControllers.emailUpdate
);

router.get("/export", copyRateLimit, profileControllers.getOwnData);

// Asks for the password as well, so it counts together with the two above.
router.post(
  "/delete-account",
  passwordRateLimit,
  [
    check("currentPassword").optional().isString().notEmpty(),
    check("email").optional().isString().notEmpty(),
  ],
  profileControllers.deleteOwnAccount
);

router.patch(
  "/update-profile",
  fileUpload.single("image"),
  [
    check("userId").not().isEmpty(),
    check("name").optional().not().isEmpty(),
    check("region").optional().isString(),
  ],
  profileControllers.profileUpdate
);

module.exports = router;
