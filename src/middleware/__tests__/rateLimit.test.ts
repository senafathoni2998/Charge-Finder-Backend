import { Request, Response, NextFunction } from "express";
import { createRateLimitMiddleware, rateLimitMiddleware } from "../rateLimit";

// Create mock functions for redis client
const mockIncr = jest.fn();
const mockPExpire = jest.fn();
const mockPTtl = jest.fn();

// The limiter runs on its own Redis connection so a slow station-cache write
// cannot sit in front of a login attempt.
jest.mock("../../session/redis", () => {
  const client = {
    isOpen: true,
    incr: (...args: any[]) => mockIncr(...args),
    pExpire: (...args: any[]) => mockPExpire(...args),
    pTTL: (...args: any[]) => mockPTtl(...args),
  };
  return {
    __esModule: true,
    default: client,
    sessionClient: client,
    cacheClient: client,
    limiterClient: client,
  };
});

jest.mock("../../logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
const { logger } = require("../../logger");

// Access the mocked module to toggle isOpen
const getRedisClient = () => require("../../session/redis").limiterClient;

// Use 'any' for mock types to avoid TypeScript strict type checking on test mocks  
type MockRequest = {
  method: string;
  baseUrl?: string;
  path?: string;
  ip?: string;
  body?: Record<string, unknown>;
  headers: Record<string, string | string[] | undefined>;
  user?: any;
  session?: any;
};

type MockResponse = {
  status: jest.Mock;
  json: jest.Mock;
  setHeader: jest.Mock;
};

const buildReq = (overrides: Partial<MockRequest> = {}): MockRequest => ({
  method: "GET",
  baseUrl: "/api",
  path: "/test",
  ip: "127.0.0.1",
  headers: {},
  ...overrides,
});

const buildRes = (): MockResponse => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn(),
  setHeader: jest.fn(),
});

describe("rateLimit middleware", () => {
  let consoleWarnSpy: jest.SpyInstance;
  let redisClient: any;

  beforeEach(() => {
    jest.clearAllMocks();
    redisClient = getRedisClient();
    redisClient.isOpen = true;
    consoleWarnSpy = jest.spyOn(console, "warn").mockImplementation();
  });

  afterEach(() => {
    consoleWarnSpy.mockRestore();
  });

  describe("createRateLimitMiddleware", () => {
    it("creates a middleware function", () => {
      const middleware = createRateLimitMiddleware();
      expect(typeof middleware).toBe("function");
    });

    it("skips rate limiting for OPTIONS requests", async () => {
      const middleware = createRateLimitMiddleware();
      const req = buildReq({ method: "OPTIONS" });
      const res = buildRes();
      const next = jest.fn();

      await middleware(req as any, res as any, next);

      expect(next).toHaveBeenCalled();
      expect(mockIncr).not.toHaveBeenCalled();
    });

    // Default (browsing) limiter stays permissive when Redis is gone: refusing to
    // serve the station map because a cache is down would be a worse outage than
    // the one being prevented.
    it("skips rate limiting when redis is not open", async () => {
      redisClient.isOpen = false;
      const middleware = createRateLimitMiddleware();
      const req = buildReq();
      const res = buildRes();
      const next = jest.fn();

      await middleware(req as any, res as any, next);

      expect(next).toHaveBeenCalled();
      expect(mockIncr).not.toHaveBeenCalled();
    });

    // ...but a fail-open limiter on login means brute-force protection vanishes
    // exactly when the system is least healthy, and Redis being down is also when
    // an attacker is most likely probing. Auth routes therefore fail CLOSED.
    it("rejects with 503 when redis is down and the limiter is fail-closed", async () => {
      redisClient.isOpen = false;
      const middleware = createRateLimitMiddleware({ failClosed: true });
      const req = buildReq();
      const res = buildRes();
      const next = jest.fn();

      await middleware(req as any, res as any, next);

      expect(res.status).toHaveBeenCalledWith(503);
      expect(next).not.toHaveBeenCalled();
    });

    it("rejects when a fail-closed limiter cannot reach redis mid-request", async () => {
      mockIncr.mockRejectedValue(new Error("connection reset"));
      const middleware = createRateLimitMiddleware({ failClosed: true });
      const req = buildReq();
      const res = buildRes();
      const next = jest.fn();

      await middleware(req as any, res as any, next);

      expect(res.status).toHaveBeenCalledWith(503);
      expect(next).not.toHaveBeenCalled();
    });

    it("still passes through on a redis error when not fail-closed", async () => {
      mockIncr.mockRejectedValue(new Error("connection reset"));
      const middleware = createRateLimitMiddleware();
      const req = buildReq();
      const res = buildRes();
      const next = jest.fn();

      await middleware(req as any, res as any, next);

      expect(next).toHaveBeenCalled();
    });

    // Keying login on IP alone lets an attacker spread guesses for one account
    // across many addresses without ever tripping a bucket.
    it("keys on the submitted identity as well as the client when asked", async () => {
      mockIncr.mockResolvedValue(1);
      mockPExpire.mockResolvedValue(true);

      const middleware = createRateLimitMiddleware({
        identityFrom: (req: any) => req.body?.email,
      });
      const res = buildRes();

      await middleware(
        buildReq({ ip: "1.1.1.1", body: { email: "victim@example.com" } }) as any,
        res as any,
        jest.fn()
      );
      await middleware(
        buildReq({ ip: "2.2.2.2", body: { email: "victim@example.com" } }) as any,
        res as any,
        jest.fn()
      );

      const keys = mockIncr.mock.calls.map((call) => call[0]);
      expect(keys[0]).toContain("victim@example.com".toLowerCase());
      // Same account from two addresses must share a bucket.
      expect(keys[0]).toBe(keys[1]);
    });

    it("falls back to the client key when no identity is present", async () => {
      mockIncr.mockResolvedValue(1);
      mockPExpire.mockResolvedValue(true);

      const middleware = createRateLimitMiddleware({
        identityFrom: (req: any) => req.body?.email,
      });

      await middleware(
        buildReq({ ip: "1.1.1.1", body: {} }) as any,
        buildRes() as any,
        jest.fn()
      );

      expect(mockIncr).toHaveBeenCalledWith(expect.stringContaining("ip:1.1.1.1"));
    });

    it("increments counter and sets headers on first request", async () => {
      mockIncr.mockResolvedValue(1);
      mockPExpire.mockResolvedValue(true);

      const middleware = createRateLimitMiddleware({ max: 100 });
      const req = buildReq();
      const res = buildRes();
      const next = jest.fn();

      await middleware(req as any, res as any, next);

      expect(mockIncr).toHaveBeenCalled();
      expect(mockPExpire).toHaveBeenCalled();
      expect(res.setHeader).toHaveBeenCalledWith("X-RateLimit-Limit", "100");
      expect(res.setHeader).toHaveBeenCalledWith("X-RateLimit-Remaining", "99");
      expect(next).toHaveBeenCalled();
    });

    it("does not set pexpire on subsequent requests", async () => {
      mockIncr.mockResolvedValue(5);

      const middleware = createRateLimitMiddleware({ max: 100 });
      const req = buildReq();
      const res = buildRes();
      const next = jest.fn();

      await middleware(req as any, res as any, next);

      expect(mockIncr).toHaveBeenCalled();
      expect(mockPExpire).not.toHaveBeenCalled();
      expect(res.setHeader).toHaveBeenCalledWith("X-RateLimit-Remaining", "95");
      expect(next).toHaveBeenCalled();
    });

    it("returns 429 when rate limit is exceeded", async () => {
      mockIncr.mockResolvedValue(101);
      mockPTtl.mockResolvedValue(30000);

      const middleware = createRateLimitMiddleware({ max: 100 });
      const req = buildReq();
      const res = buildRes();
      const next = jest.fn();

      await middleware(req as any, res as any, next);

      expect(res.status).toHaveBeenCalledWith(429);
      expect(res.json).toHaveBeenCalledWith({
        message: "Too many requests, please slow down.",
      });
      expect(res.setHeader).toHaveBeenCalledWith("Retry-After", "30");
      expect(next).not.toHaveBeenCalled();
    });

    it("sets proper headers when rate limit is exceeded with TTL", async () => {
      const mockTtl = 15000; // 15 seconds
      mockIncr.mockResolvedValue(61);
      mockPTtl.mockResolvedValue(mockTtl);

      const middleware = createRateLimitMiddleware({ max: 60 });
      const req = buildReq();
      const res = buildRes();
      const next = jest.fn();

      const mockNow = 1700000000000;
      jest.spyOn(Date, "now").mockReturnValue(mockNow);

      await middleware(req as any, res as any, next);

      expect(res.setHeader).toHaveBeenCalledWith("Retry-After", "15");
      expect(res.setHeader).toHaveBeenCalledWith(
        "X-RateLimit-Reset",
        Math.ceil((mockNow + mockTtl) / 1000).toString()
      );
      expect(res.status).toHaveBeenCalledWith(429);

      jest.spyOn(Date, "now").mockRestore();
    });

    it("uses user id for rate limit key when authenticated", async () => {
      mockIncr.mockResolvedValue(1);
      mockPExpire.mockResolvedValue(true);

      const middleware = createRateLimitMiddleware();
      const req = buildReq({ user: { id: "user-123", username: "testuser", role: "user" } });
      const res = buildRes();
      const next = jest.fn();

      await middleware(req as any, res as any, next);

      expect(mockIncr).toHaveBeenCalledWith(
        expect.stringContaining("user:user-123")
      );
    });

    it("uses session user id when req.user is not set", async () => {
      mockIncr.mockResolvedValue(1);
      mockPExpire.mockResolvedValue(true);

      const middleware = createRateLimitMiddleware();
      const req = buildReq({ session: { user: { id: "session-user-456", username: "sessionuser", role: "user" } } });
      const res = buildRes();
      const next = jest.fn();

      await middleware(req as any, res as any, next);

      expect(mockIncr).toHaveBeenCalledWith(
        expect.stringContaining("user:session-user-456")
      );
    });

    // The limiter runs before anyone has asked the database, so it also counts for
    // sessions that no longer speak for the account. A device that a password change
    // had signed out could use up everything its owner was still allowed to do.
    it("counts a session from before a password change apart from the owner's", async () => {
      mockIncr.mockResolvedValue(1);
      mockPExpire.mockResolvedValue(true);
      const middleware = createRateLimitMiddleware();
      const keyFor = async (passwordStamp?: number) => {
        const req = buildReq({ session: { user: { id: "u1" }, passwordStamp } });
        await middleware(req as any, buildRes() as any, jest.fn());
        return mockIncr.mock.lastCall?.[0];
      };

      const owner = await keyFor(2000);

      expect(await keyFor(1000)).not.toBe(owner);
      // The owner's devices do share one allowance.
      expect(await keyFor(2000)).toBe(owner);
      // A session from before there were stamps is as good as one marked 0.
      expect(await keyFor(undefined)).toBe(await keyFor(0));
    });

    it("uses IP address for anonymous users", async () => {
      mockIncr.mockResolvedValue(1);
      mockPExpire.mockResolvedValue(true);

      const middleware = createRateLimitMiddleware();
      const req = buildReq({ ip: "192.168.1.100" });
      const res = buildRes();
      const next = jest.fn();

      await middleware(req as any, res as any, next);

      expect(mockIncr).toHaveBeenCalledWith(
        expect.stringContaining("ip:192.168.1.100")
      );
    });

    // This test previously asserted the opposite — that the key followed the
    // leftmost x-forwarded-for entry. That entry is fully caller-controlled
    // (proxies APPEND to the right), so it let anyone mint a fresh counter per
    // request and made the login and signup limiters unenforceable. Express
    // already derives req.ip correctly from the `trust proxy` setting.
    it("ignores a spoofed x-forwarded-for and keys on req.ip", async () => {
      mockIncr.mockResolvedValue(1);
      mockPExpire.mockResolvedValue(true);

      const middleware = createRateLimitMiddleware();
      const req = buildReq({
        ip: "203.0.113.7",
        headers: { "x-forwarded-for": "10.0.0.1, 192.168.1.1" },
      });
      const res = buildRes();
      const next = jest.fn();

      await middleware(req as any, res as any, next);

      expect(mockIncr).toHaveBeenCalledWith(
        expect.stringContaining("ip:203.0.113.7")
      );
      expect(mockIncr).not.toHaveBeenCalledWith(
        expect.stringContaining("10.0.0.1")
      );
    });

    it("gives a spoofing caller the same bucket on every request", async () => {
      mockIncr.mockResolvedValue(1);
      mockPExpire.mockResolvedValue(true);

      const middleware = createRateLimitMiddleware();
      const res = buildRes();

      for (const spoofed of ["10.0.0.1", "10.0.0.2", "10.0.0.3"]) {
        await middleware(
          buildReq({
            ip: "203.0.113.7",
            headers: { "x-forwarded-for": spoofed },
          }) as any,
          res as any,
          jest.fn()
        );
      }

      const keys = new Set(mockIncr.mock.calls.map((call) => call[0]));
      expect(keys.size).toBe(1);
    });

    it("collapses id-bearing paths onto one bucket", async () => {
      mockIncr.mockResolvedValue(1);
      mockPExpire.mockResolvedValue(true);

      const middleware = createRateLimitMiddleware();
      const res = buildRes();

      // Two different station ids are the same endpoint. Keying on the concrete
      // URL gave each id its own counter, so walking ids sidestepped the limit.
      for (const id of ["507f1f77bcf86cd799439011", "507f191e810c19729de860ea"]) {
        await middleware(
          buildReq({ path: `/stations/${id}/reviews` }) as any,
          res as any,
          jest.fn()
        );
      }

      const keys = new Set(mockIncr.mock.calls.map((call) => call[0]));
      expect(keys.size).toBe(1);
    });

    it("does not let casing or a trailing slash split the bucket", async () => {
      mockIncr.mockResolvedValue(1);
      mockPExpire.mockResolvedValue(true);

      const middleware = createRateLimitMiddleware();
      const res = buildRes();

      for (const path of ["/Stations", "/stations", "/stations/"]) {
        await middleware(
          buildReq({ path }) as any,
          res as any,
          jest.fn()
        );
      }

      const keys = new Set(mockIncr.mock.calls.map((call) => call[0]));
      expect(keys.size).toBe(1);
    });

    it("includes route information in the redis key", async () => {
      mockIncr.mockResolvedValue(1);
      mockPExpire.mockResolvedValue(true);

      const middleware = createRateLimitMiddleware();
      const req = buildReq({
        method: "POST",
        baseUrl: "/api/v1",
        path: "/users",
      });
      const res = buildRes();
      const next = jest.fn();

      await middleware(req as any, res as any, next);

      expect(mockIncr).toHaveBeenCalledWith(
        expect.stringContaining("POST:/api/v1/users")
      );
    });

    it("uses custom keyPrefix when provided", async () => {
      mockIncr.mockResolvedValue(1);
      mockPExpire.mockResolvedValue(true);

      const middleware = createRateLimitMiddleware({ keyPrefix: "custom" });
      const req = buildReq();
      const res = buildRes();
      const next = jest.fn();

      await middleware(req as any, res as any, next);

      expect(mockIncr).toHaveBeenCalledWith(
        expect.stringContaining("rate:custom:")
      );
    });

    it("handles redis errors gracefully", async () => {
      mockIncr.mockRejectedValue(new Error("Redis connection error"));

      const middleware = createRateLimitMiddleware();
      const req = buildReq();
      const res = buildRes();
      const next = jest.fn();

      await middleware(req as any, res as any, next);

      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ err: expect.any(Error), failClosed: false }),
        "Rate limiter error"
      );
      expect(next).toHaveBeenCalled();
    });

    it("uses custom windowMs option", async () => {
      mockIncr.mockResolvedValue(1);
      mockPExpire.mockResolvedValue(true);

      const customWindowMs = 120000; // 2 minutes
      const middleware = createRateLimitMiddleware({ windowMs: customWindowMs });
      const req = buildReq();
      const res = buildRes();
      const next = jest.fn();

      await middleware(req as any, res as any, next);

      expect(mockPExpire).toHaveBeenCalledWith(
        expect.any(String),
        customWindowMs
      );
    });

    it("uses custom max option", async () => {
      mockIncr.mockResolvedValue(1);
      mockPExpire.mockResolvedValue(true);

      const middleware = createRateLimitMiddleware({ max: 10 });
      const req = buildReq();
      const res = buildRes();
      const next = jest.fn();

      await middleware(req as any, res as any, next);

      expect(res.setHeader).toHaveBeenCalledWith("X-RateLimit-Limit", "10");
      expect(res.setHeader).toHaveBeenCalledWith("X-RateLimit-Remaining", "9");
    });

    it("handles zero remaining correctly", async () => {
      mockIncr.mockResolvedValue(60);

      const middleware = createRateLimitMiddleware({ max: 60 });
      const req = buildReq();
      const res = buildRes();
      const next = jest.fn();

      await middleware(req as any, res as any, next);

      expect(res.setHeader).toHaveBeenCalledWith("X-RateLimit-Remaining", "0");
      expect(next).toHaveBeenCalled(); // Should still pass at exactly limit
    });

    it("handles unknown IP gracefully", async () => {
      mockIncr.mockResolvedValue(1);
      mockPExpire.mockResolvedValue(true);

      const middleware = createRateLimitMiddleware();
      const req = buildReq({ ip: undefined });
      const res = buildRes();
      const next = jest.fn();

      await middleware(req as any, res as any, next);

      expect(mockIncr).toHaveBeenCalledWith(
        expect.stringContaining("ip:unknown")
      );
    });

    it("does not set Retry-After header when TTL is not positive", async () => {
      mockIncr.mockResolvedValue(101);
      mockPTtl.mockResolvedValue(-1);

      const middleware = createRateLimitMiddleware({ max: 100 });
      const req = buildReq();
      const res = buildRes();
      const next = jest.fn();

      await middleware(req as any, res as any, next);

      expect(res.status).toHaveBeenCalledWith(429);
      // Should not call setHeader with Retry-After when TTL is -1
      const retryAfterCalls = res.setHeader.mock.calls.filter(
        (call: any[]) => call[0] === "Retry-After"
      );
      expect(retryAfterCalls.length).toBe(0);
    });
  });

  describe("rateLimitMiddleware (default instance)", () => {
    it("is a function", () => {
      expect(typeof rateLimitMiddleware).toBe("function");
    });

    it("uses default configuration", async () => {
      mockIncr.mockResolvedValue(1);
      mockPExpire.mockResolvedValue(true);

      const req = buildReq();
      const res = buildRes();
      const next = jest.fn();

      await rateLimitMiddleware(req as any, res as any, next);

      expect(mockIncr).toHaveBeenCalled();
      expect(res.setHeader).toHaveBeenCalledWith("X-RateLimit-Limit", "60");
      expect(next).toHaveBeenCalled();
    });
  });
});
