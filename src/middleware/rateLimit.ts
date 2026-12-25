import type { Request, Response, NextFunction } from "express";

import { limiterClient } from "../session/redis";
import { config } from "../config";
import { logger } from "../logger";

const RATE_LIMIT_WINDOW_MS = config.rateLimit.windowMs;
const RATE_LIMIT_MAX = config.rateLimit.max;

type RateLimitOptions = {
  windowMs?: number;
  max?: number;
  keyPrefix?: string;
  /**
   * Reject with 503 instead of passing through when Redis is unreachable.
   *
   * The default is permissive on purpose: refusing to serve the station map
   * because a cache is down is a worse outage than the one being prevented. But
   * on auth routes a fail-open limiter means brute-force protection disappears
   * exactly when the system is least healthy — and Redis being down is also when
   * an attacker is most likely probing.
   */
  failClosed?: boolean;
  /**
   * Extra identity to fold into the bucket key, e.g. the submitted login email.
   * Keying login on IP alone lets one account be attacked from many addresses
   * without any single bucket ever filling.
   */
  identityFrom?: (req: Request) => unknown;
};

const resolveClientKey = (req: Request) => {
  const userId = req.user?.id ?? req.session?.user?.id;
  if (userId) {
    return `user:${userId}`;
  }

  // req.ip, not the raw header. Express already derives req.ip from the proxy
  // chain according to `trust proxy` (set in app.ts). Reading X-Forwarded-For
  // directly took its LEFTMOST entry — and since proxies APPEND to the right,
  // that entry is entirely caller-supplied. A single header therefore minted a
  // fresh counter per request, which defeated exactly the two limiters that
  // matter: login brute-force and signup flooding, neither of which carries a
  // session and so neither of which gets the `user:` key above.
  return `ip:${req.ip || "unknown"}`;
};

// Mongo ObjectIds appear as path segments on most resource routes. Left concrete,
// each id became its own bucket, so walking ids sidestepped the limit on any
// per-resource endpoint.
const OBJECT_ID_SEGMENT = /^[0-9a-f]{24}$/i;
const NUMERIC_SEGMENT = /^\d+$/;

const normalizeSegment = (segment: string) =>
  OBJECT_ID_SEGMENT.test(segment) || NUMERIC_SEGMENT.test(segment)
    ? ":id"
    : segment.toLowerCase();

const resolveRouteKey = (req: Request) => {
  const raw = `${req.baseUrl ?? ""}${req.path ?? ""}`;
  const normalized =
    raw.split("/").map(normalizeSegment).join("/").replace(/\/+$/, "") || "/";

  return `${req.method.toUpperCase()}:${normalized}`;
};

const resolveLimitValue = (value: number | undefined, fallback: number) => {
  return Number.isFinite(value) && (value as number) > 0
    ? (value as number)
    : fallback;
};

export const createRateLimitMiddleware = (options: RateLimitOptions = {}) => {
  const limitWindowMs = resolveLimitValue(
    options.windowMs,
    RATE_LIMIT_WINDOW_MS
  );
  const limitMax = resolveLimitValue(options.max, RATE_LIMIT_MAX);
  const keyPrefix = options.keyPrefix ? `rate:${options.keyPrefix}` : "rate";
  const failClosed = options.failClosed === true;

  const unavailable = (res: Response) =>
    res
      .status(503)
      .json({ message: "Service temporarily unavailable, please try again." });

  return async (req: Request, res: Response, next: NextFunction) => {
    if (req.method === "OPTIONS") {
      return next();
    }

    if (!limiterClient.isOpen) {
      return failClosed ? unavailable(res) : next();
    }

    const identity = options.identityFrom?.(req);
    const identityKey =
      typeof identity === "string" && identity.trim()
        ? `id:${identity.trim().toLowerCase()}`
        : resolveClientKey(req);
    const routeKey = resolveRouteKey(req);
    const redisKey = `${keyPrefix}:${identityKey}:${routeKey}`;

    try {
      const currentCount = await limiterClient.incr(redisKey);
      if (currentCount === 1) {
        await limiterClient.pExpire(redisKey, limitWindowMs);
      }

      const remaining = Math.max(0, limitMax - currentCount);
      res.setHeader("X-RateLimit-Limit", limitMax.toString());
      res.setHeader("X-RateLimit-Remaining", remaining.toString());

      if (currentCount > limitMax) {
        const ttlMs = await limiterClient.pTTL(redisKey);
        const ttlMsValue = typeof ttlMs === "number" ? ttlMs : null;
        if (ttlMsValue && ttlMsValue > 0) {
          res.setHeader(
            "Retry-After",
            Math.ceil(ttlMsValue / 1000).toString()
          );
          res.setHeader(
            "X-RateLimit-Reset",
            Math.ceil((Date.now() + ttlMsValue) / 1000).toString()
          );
        }

        return res
          .status(429)
          .json({ message: "Too many requests, please slow down." });
      }
    } catch (error) {
      logger.warn({ err: error, failClosed }, "Rate limiter error");
      if (failClosed) {
        return unavailable(res);
      }
    }

    return next();
  };
};

export const rateLimitMiddleware = createRateLimitMiddleware();
