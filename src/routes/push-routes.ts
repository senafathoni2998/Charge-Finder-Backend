import express from "express";
import { check } from "express-validator";

const router = express.Router();

const pushControllers = require("../controllers/push-controllers");

router.get("/key", pushControllers.getPushKey);

router.post(
  "/subscriptions",
  [
    check("endpoint").isString().isLength({ max: 2048 }),
    // Both are base64, of 65 and 16 bytes.
    check("keys.p256dh").isString().isLength({ max: 100 }),
    check("keys.auth").isString().isLength({ max: 32 }),
  ],
  pushControllers.saveDevice
);

router.delete("/subscriptions", pushControllers.forgetDevice);

module.exports = router;
