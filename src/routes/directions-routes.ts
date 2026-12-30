import express from "express";

import { getDirections } from "../controllers/directions-controllers";
import { createRateLimitMiddleware } from "../middleware/rateLimit";
import { numberField } from "./validators";

const router = express.Router();

const place = (name: string) => [
  numberField(`${name}.lat`, -90, 90),
  numberField(`${name}.lng`, -180, 180),
];

// POST, because the address of every request is logged, and where somebody drives from can
// be where they live.
router.post(
  "/",
  // Everybody shares fifty in five minutes, so nobody may take most of them. A car that
  // keeps leaving its way asks for four. While Redis is away nobody is counted here, but
  // route-quota.ts still counts the fifty.
  createRateLimitMiddleware({
    keyPrefix: "directions",
    max: 10,
    windowMs: 5 * 60_000,
    together: true,
  }),
  [...place("from"), ...place("to"), numberField("heading", 0, 360).optional()],
  getDirections,
);

module.exports = router;
