import type { Request, Response, NextFunction } from "express";

import redisClient from "../session/redis";
import { config } from "../config";
import { logger } from "../logger";

const RATE_LIMIT_WINDOW_MS = config.rateLimit.windowMs;
const RATE_LIMIT_MAX = config.rateLimit.max;

type RateLimitOptions = {
  windowMs?: number;
  max?: number;
  keyPrefix?: string;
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

  return async (req: Request, res: Response, next: NextFunction) => {
    if (req.method === "OPTIONS") {
      return next();
    }

    if (!redisClient.isOpen) {
      return next();
    }

    const clientKey = resolveClientKey(req);
    const routeKey = resolveRouteKey(req);
    const redisKey = `${keyPrefix}:${clientKey}:${routeKey}`;

    try {
      const currentCount = await redisClient.incr(redisKey);
      if (currentCount === 1) {
        await redisClient.pExpire(redisKey, limitWindowMs);
      }

      const remaining = Math.max(0, limitMax - currentCount);
      res.setHeader("X-RateLimit-Limit", limitMax.toString());
      res.setHeader("X-RateLimit-Remaining", remaining.toString());

      if (currentCount > limitMax) {
        const ttlMs = await redisClient.pTtl(redisKey);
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
      logger.warn({ err: error }, "Rate limiter skipped due to error");
    }

    return next();
  };
};

export const rateLimitMiddleware = createRateLimitMiddleware();
