import express from "express";
import { check } from "express-validator";

import { getAddress, searchPlaces } from "../controllers/place-controllers";
import { createRateLimitMiddleware } from "../middleware/rateLimit";
import { numberField } from "./validators";

const router = express.Router();

// Everybody shares one request a second, so nobody may take all of them.
router.use(
  createRateLimitMiddleware({
    keyPrefix: "places",
    max: 20,
    windowMs: 60_000,
    together: true,
  }),
);

// These only look something up. They are POST because the address of every request is
// logged, and what people look for can be where they live.
router.post(
  "/search",
  [check("text").isString().trim().isLength({ min: 1, max: 200 })],
  searchPlaces,
);

router.post(
  "/at",
  [numberField("lat", -90, 90), numberField("lng", -180, 180)],
  getAddress,
);

module.exports = router;
