import { isIP, isIPv6 } from "net";
import type { Request, Response, NextFunction } from "express";

import { limiterClient } from "../session/redis";
import { config } from "../config";
import { logger } from "../logger";
import { isCloudflare } from "../utils/cloudflare";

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
  /** One count for all the addresses together, instead of one for each of them. */
  together?: boolean;
  /** Who to count, instead of the account or address that sent the request. */
  identityFrom?: (req: Request) => unknown;
  /**
   * The answers to count, by status. Any other answer gives its place back.
   *
   * Every request is counted while its answer is not known yet. Counting afterwards
   * would let a thousand of them through that are sent at the same moment.
   */
  countOnly?: (status: number) => boolean;
};

// An email address has at most 254 characters. A name becomes part of the key, and a
// request may hold 100 KB of it.
const MAX_IDENTITY_LENGTH = 320;

const keyOfName = (identity: string) => `id:${identity.trim().toLowerCase()}`;

/**
 * The address of the visitor.
 *
 * req.ip, not the raw header. Express already derives req.ip from the proxy
 * chain according to `trust proxy` (set in app.ts). Reading X-Forwarded-For
 * directly took its LEFTMOST entry — and since proxies APPEND to the right,
 * that entry is entirely caller-supplied. A single header therefore minted a
 * fresh counter per request, which defeated the limiters that matter most.
 *
 * Cloudflare calls for its visitors, and names them in a header of its own. It refuses a
 * visitor who sends that header, but whoever calls us directly can write anything in it.
 * So can somebody's program that runs at Cloudflare, which it marks with "cf-worker".
 */
const visitorOf = (req: Pick<Request, "ip" | "headers">) => {
  const ip = req.ip || "unknown";
  if (!isCloudflare(ip) || req.headers["cf-worker"] !== undefined) {
    return ip;
  }

  const visitor = req.headers["cf-connecting-ip"];
  return typeof visitor === "string" && isIP(visitor) ? visitor : ip;
};

/**
 * Where a request came from, as far as that says anything about who sent it.
 *
 * An IPv6 connection comes with a whole range of addresses, and can use another one for
 * every request. The first half is the same for everybody in one home.
 */
export const addressOf = (req: Pick<Request, "ip" | "headers">) => {
  const ip = visitorOf(req);
  // An IPv4 address can be written as IPv6 too, with the dots still in it.
  if (!isIPv6(ip) || ip.includes(".")) {
    return ip;
  }

  const [left, right] = ip
    .split("::")
    .map((part) => (part ? part.split(":") : []));
  const zeros = Array(8 - left.length - (right?.length ?? 0)).fill("0");
  const network = [...left, ...zeros, ...(right ?? [])]
    .slice(0, 4)
    .map((group) => parseInt(group, 16).toString(16));

  return `${network.join(":")}::/64`;
};

const resolveClientKey = (req: Request) => {
  const userId = req.user?.id ?? req.session?.user?.id;
  if (userId) {
    // Nobody has asked the database yet whether this session still counts. Devices
    // that a password change signed out carry another stamp, so whatever they keep
    // sending does not use up what the owner may do.
    return `user:${userId}:${req.session?.passwordStamp ?? 0}`;
  }

  return `ip:${addressOf(req)}`;
};

/**
 * Every address the API has, with ":id" for the part that differs.
 *
 * Making an address up costs nothing. Each one used to leave a count of its own in
 * Redis, in the same memory as everybody's session, so they now share a single one.
 */
export const API_ADDRESSES: ReadonlySet<string> = new Set([
  "/api/admin/station-issues",
  "/api/admin/users",
  "/api/admin/users/:id",
  "/api/auth/admin/signup",
  "/api/auth/forgot-password",
  "/api/auth/google",
  "/api/auth/google/callback",
  "/api/auth/login",
  "/api/auth/logout",
  "/api/auth/options",
  "/api/auth/reset-password",
  "/api/auth/session",
  "/api/auth/signup",
  "/api/directions",
  "/api/payments/midtrans",
  "/api/places/at",
  "/api/places/search",
  "/api/profile",
  "/api/profile/charging-history",
  "/api/profile/delete-account",
  "/api/profile/export",
  "/api/profile/update-email",
  "/api/profile/update-password",
  "/api/profile/update-profile",
  "/api/push/key",
  "/api/push/subscriptions",
  "/api/reservations",
  "/api/reservations/:id",
  "/api/reservations/availability",
  "/api/reservations/station/:id",
  "/api/stations",
  "/api/stations/:id",
  "/api/stations/:id/active-ticket",
  "/api/stations/:id/availability",
  "/api/stations/:id/check-ins",
  "/api/stations/:id/closed",
  "/api/stations/:id/pictures",
  "/api/stations/:id/pictures/:id",
  "/api/stations/:id/quote",
  "/api/stations/:id/watch",
  "/api/stations/:id/reviews",
  "/api/stations/:id/reviews/:id",
  "/api/stations/:id/reviews/me",
  "/api/stations/add-station",
  "/api/stations/cancel-charging",
  "/api/stations/cancel-ticket",
  "/api/stations/charging-progress",
  "/api/stations/complete-charging",
  "/api/stations/delete-station",
  "/api/stations/request-ticket",
  "/api/stations/start-charging",
  "/api/stations/update-station",
  "/api/trips",
  "/api/trips/:id",
  "/api/trips/plan",
  "/api/vehicles",
  "/api/vehicles/:id",
  "/api/vehicles/add-vehicle",
  "/api/vehicles/delete-vehicle",
  "/api/vehicles/set-active-vehicle",
  "/api/vehicles/update-vehicle",
]);

// Mongo ObjectIds appear as path segments on most resource routes. Left concrete,
// each id became its own bucket, so walking ids sidestepped the limit on any
// per-resource endpoint.
const OBJECT_ID_SEGMENT = /^[0-9a-f]{24}$/i;

const normalizeSegment = (segment: string) =>
  OBJECT_ID_SEGMENT.test(segment) ? ":id" : segment.toLowerCase();

const resolveRouteKey = (req: Request) => {
  const address = `${req.baseUrl ?? ""}${req.path ?? ""}`
    .split("/")
    .map(normalizeSegment)
    .join("/")
    .replace(/\/+$/, "");

  return API_ADDRESSES.has(address)
    ? `${req.method.toUpperCase()}:${address}`
    : "unknown";
};

const resolveLimitValue = (value: number | undefined, fallback: number) => {
  return Number.isFinite(value) && (value as number) > 0
    ? (value as number)
    : fallback;
};

/**
 * Adds to a count, and says where it is now and how long it still runs.
 *
 * All in one go. Counting and setting the end used to be two commands, and a connection
 * that broke in between left a count that never ended.
 */
const addToCount = async (key: string, by: number, windowMs: number) => {
  const [, count, ttlMs] = await limiterClient
    .multi()
    .set(key, 0, {
      condition: "NX",
      expiration: { type: "PX", value: windowMs },
    })
    .incrBy(key, by)
    .pTTL(key)
    .execTyped();

  return { count, ttlMs };
};

export const createRateLimitMiddleware = (options: RateLimitOptions = {}) => {
  const limitWindowMs = resolveLimitValue(
    options.windowMs,
    RATE_LIMIT_WINDOW_MS
  );
  const limitMax = resolveLimitValue(options.max, RATE_LIMIT_MAX);
  const keyPrefix = options.keyPrefix ? `rate:${options.keyPrefix}` : "rate";
  const failClosed = options.failClosed === true;
  const { countOnly } = options;

  const unavailable = (res: Response) =>
    res
      .status(503)
      .json({ message: "Service temporarily unavailable, please try again." });

  const limit = async (req: Request, res: Response, next: NextFunction) => {
    if (req.method === "OPTIONS") {
      return next();
    }

    if (!limiterClient.isReady) {
      return failClosed ? unavailable(res) : next();
    }

    const identity = options.identityFrom?.(req);
    const identityKey =
      typeof identity === "string" &&
      identity.trim() &&
      identity.length <= MAX_IDENTITY_LENGTH
        ? keyOfName(identity)
        : resolveClientKey(req);
    const routeKey = options.together ? "all" : resolveRouteKey(req);
    const redisKey = `${keyPrefix}:${identityKey}:${routeKey}`;

    try {
      const { count, ttlMs } = await addToCount(redisKey, 1, limitWindowMs);

      res.setHeader("X-RateLimit-Limit", limitMax.toString());
      res.setHeader(
        "X-RateLimit-Remaining",
        Math.max(0, limitMax - count).toString()
      );

      if (count > limitMax) {
        res.setHeader("Retry-After", Math.ceil(ttlMs / 1000).toString());
        res.setHeader(
          "X-RateLimit-Reset",
          Math.ceil((Date.now() + ttlMs) / 1000).toString()
        );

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

    if (countOnly) {
      // The moment that the answer is written, whether or not anybody is still there to
      // receive it. "finish" never comes when the connection breaks before that.
      const { end } = res;
      res.end = ((...args: Parameters<typeof end>) => {
        res.end = end;
        if (!countOnly(res.statusCode)) {
          addToCount(redisKey, -1, limitWindowMs).catch((err) => {
            logger.warn({ err }, "Rate limiter error");
          });
        }
        return end.apply(res, args);
      }) as typeof end;
    }

    return next();
  };

  /**
   * Starts the count of one name from `identityFrom` over. Only for a limit that counts
   * `together`, because the name does not say for which address of the API.
   */
  limit.forget = async (identity: string) => {
    try {
      await limiterClient.del(`${keyPrefix}:${keyOfName(identity)}:all`);
    } catch (err) {
      // The count ends by itself as well.
      logger.warn({ err }, "Rate limiter error");
    }
  };

  return limit;
};

export const rateLimitMiddleware = createRateLimitMiddleware();
