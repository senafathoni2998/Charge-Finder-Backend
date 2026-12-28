import { createFakeLimiterClient } from "./fakeLimiterClient";

const mockRedis = createFakeLimiterClient();
// The limiter runs on its own Redis connection so a slow station-cache write
// cannot sit in front of a login attempt.
jest.mock("../../session/redis", () => ({ limiterClient: mockRedis }));

jest.mock("../../logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { logger } from "../../logger";
import { createRateLimitMiddleware, rateLimitMiddleware } from "../rateLimit";

type Limiter = ReturnType<typeof createRateLimitMiddleware>;

const STATION = "507f1f77bcf86cd799439011";

const send = async (limiter: Limiter, over: Record<string, unknown> = {}) => {
  const req = {
    method: "GET",
    baseUrl: "/api",
    path: "/stations",
    ip: "203.0.113.7",
    headers: {},
    ...over,
  };
  const headers: Record<string, string> = {};
  const end = jest.fn();
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    setHeader: (name: string, value: string) => {
      headers[name] = value;
    },
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(body: unknown) {
      res.body = body;
    },
    end,
  };
  const next = jest.fn();
  await limiter(req as never, res as never, next);
  return {
    passed: next.mock.calls.length === 1,
    status: res.statusCode,
    body: res.body,
    headers,
    /** What the route behind the limiter answers in the end. */
    answer: async (status: number) => {
      res.statusCode = status;
      res.end("text", "utf8");
      expect(end).toHaveBeenCalledWith("text", "utf8");
      await new Promise(setImmediate);
    },
  };
};

const keys = () => [...mockRedis.counts.keys()];

beforeEach(() => {
  mockRedis.counts.clear();
  mockRedis.isReady = true;
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe("what is let through", () => {
  it("is as many as the limit, and not one more", async () => {
    const limiter = createRateLimitMiddleware({ max: 2, windowMs: 30_000 });

    const first = await send(limiter);
    expect(first.passed).toBe(true);
    expect(first.headers).toMatchObject({
      "X-RateLimit-Limit": "2",
      "X-RateLimit-Remaining": "1",
    });
    expect((await send(limiter)).passed).toBe(true);

    const third = await send(limiter);
    expect(third).toMatchObject({
      passed: false,
      status: 429,
      body: { message: "Too many requests, please slow down." },
    });
    expect(third.headers["X-RateLimit-Remaining"]).toBe("0");
  });

  it("starts over when the window has passed, and says when that is", async () => {
    jest.useFakeTimers({ now: 1_700_000_000_000 });
    const limiter = createRateLimitMiddleware({ max: 1, windowMs: 30_000 });
    await send(limiter);
    jest.advanceTimersByTime(20_000);

    expect((await send(limiter)).headers).toMatchObject({
      "Retry-After": "10",
      "X-RateLimit-Reset": String(1_700_000_000 + 30),
    });

    jest.advanceTimersByTime(10_000);
    expect((await send(limiter)).passed).toBe(true);
  });

  // The count and its end used to be two commands. A connection that broke in between
  // left a count that never ended, and with it somebody who could not get in any more.
  it("never leaves a count without an end", async () => {
    const limiter = createRateLimitMiddleware({ max: 1 });
    await send(limiter);
    await send(limiter);

    for (const { endsAt } of mockRedis.counts.values()) {
      expect(endsAt).toBeLessThan(Infinity);
    }
  });

  it("allows sixty a minute when nothing else is asked for", async () => {
    expect((await send(rateLimitMiddleware)).headers["X-RateLimit-Limit"]).toBe("60");
  });

  it("does not count the question that a browser sends ahead", async () => {
    const limiter = createRateLimitMiddleware();

    expect((await send(limiter, { method: "OPTIONS" })).passed).toBe(true);
    expect(keys()).toEqual([]);
  });
});

describe("without Redis", () => {
  const broken = () => {
    jest.spyOn(mockRedis, "multi").mockImplementation(() => {
      throw new Error("connection reset");
    });
  };

  // Refusing to serve the station map because a cache is down would be a worse outage
  // than the one being prevented.
  it.each([
    ["is away", () => { mockRedis.isReady = false; }],
    ["breaks off in the middle", broken],
  ])("everything passes when it %s", async (_what, arrange) => {
    arrange();

    expect((await send(createRateLimitMiddleware())).passed).toBe(true);
  });

  // ...but a fail-open limiter on login means brute-force protection vanishes exactly
  // when the system is least healthy, and Redis being down is also when an attacker is
  // most likely probing. Auth routes therefore fail CLOSED.
  it.each([
    ["is away", () => { mockRedis.isReady = false; }],
    ["breaks off in the middle", broken],
  ])("a fail-closed limit refuses when it %s", async (_what, arrange) => {
    arrange();

    expect(await send(createRateLimitMiddleware({ failClosed: true }))).toMatchObject({
      passed: false,
      status: 503,
      body: { message: "Service temporarily unavailable, please try again." },
    });
  });

  it("says so in the log", async () => {
    broken();
    await send(createRateLimitMiddleware());

    expect(logger.warn).toHaveBeenCalledWith(
      { err: expect.any(Error), failClosed: false },
      "Rate limiter error",
    );
  });
});

describe("who is counted", () => {
  const limiter = createRateLimitMiddleware();
  const countsFor = async (...requests: Record<string, unknown>[]) => {
    for (const request of requests) await send(limiter, request);
    return mockRedis.counts.size;
  };
  const signedIn = (id: string, passwordStamp?: number) => ({
    session: { user: { id }, passwordStamp },
  });

  it("is a guest by address", async () => {
    expect(await countsFor({}, {}, { ip: "203.0.113.8" })).toBe(2);
    expect(keys()[0]).toContain("ip:203.0.113.7");
  });

  // The leftmost x-forwarded-for entry is written by the caller. Express derives req.ip
  // from the entries that our own proxy added.
  it("is not whoever a guest claims to be", async () => {
    const claims = ["10.0.0.1", "10.0.0.2"].map((address) => ({
      headers: { "x-forwarded-for": address },
    }));

    expect(await countsFor(...claims)).toBe(1);
  });

  // Cloudflare calls for everybody. The proxy behind it passes on where the call came
  // from, so everybody who came in through the same address of Cloudflare shared one count.
  describe("behind Cloudflare", () => {
    const through = (ip: string, visitor?: string) => ({
      ip,
      headers: { "cf-connecting-ip": visitor },
    });

    it("is the visitor, whichever address Cloudflare calls from", async () => {
      expect(
        await countsFor(
          through("172.68.10.20", "203.0.113.7"),
          through("162.158.3.4", "203.0.113.7"),
          through("::ffff:172.68.10.20", "203.0.113.7"),
          through("2a06:98c0::1", "203.0.113.7"),
        ),
      ).toBe(1);
      expect(keys()[0]).toContain("ip:203.0.113.7");
      expect(await countsFor(through("172.68.10.20", "203.0.113.8"))).toBe(2);
    });

    it("is a whole home there too", async () => {
      expect(
        await countsFor(
          through("172.68.10.20", "2001:db8:12:34::1"),
          through("172.68.10.20", "2001:db8:12:34::2"),
        ),
      ).toBe(1);
      expect(keys()[0]).toContain("ip:2001:db8:12:34::/64");
    });

    // Whoever knows where the server is can call it directly, and write down anybody.
    it("is not whoever somebody else names", async () => {
      expect(
        await countsFor(
          through("203.0.113.7", "10.0.0.1"),
          through("203.0.113.7", "10.0.0.2"),
        ),
      ).toBe(1);
      expect(keys()[0]).toContain("ip:203.0.113.7");
    });

    // Anybody can let a program of their own run at Cloudflare. One that calls us directly
    // may name whoever it likes, but Cloudflare marks what it sends.
    it("is not whoever a program that runs there names", async () => {
      const program = (visitor: string) => ({
        ip: "172.68.10.20",
        headers: { "cf-connecting-ip": visitor, "cf-worker": "example.com" },
      });

      expect(await countsFor(program("10.0.0.1"), program("10.0.0.2"))).toBe(1);
      expect(keys()[0]).toContain("ip:172.68.10.20");
    });

    it("is Cloudflare when it does not name an address", async () => {
      expect(
        await countsFor(
          through("172.68.10.20"),
          through("172.68.10.20", ""),
          through("172.68.10.20", "a".repeat(50_000)),
        ),
      ).toBe(1);
      expect(keys()[0]).toContain("ip:172.68.10.20");
    });
  });

  // One home has a whole range of them, and can send every request from another one.
  it("is a whole home, not one of its IPv6 addresses", async () => {
    expect(
      await countsFor(
        { ip: "2001:db8:12:34::1" },
        { ip: "2001:db8:12:34:a:b:c:d" },
        { ip: "2001:0db8:0012:0034:ffff::" },
      ),
    ).toBe(1);
    expect(await countsFor({ ip: "2001:db8:12:35::1" })).toBe(2);
    expect(await countsFor({ ip: "::ffff:203.0.113.7" }, { ip: "::ffff:203.0.113.8" })).toBe(4);
  });

  it("can also be nobody in particular", async () => {
    await countsFor({ ip: undefined });

    expect(keys()[0]).toContain("ip:unknown");
  });

  it("is somebody who is signed in by account", async () => {
    expect(
      await countsFor(
        signedIn("u1"),
        { ...signedIn("u1"), ip: "203.0.113.8" },
        { user: { id: "u1" } },
      ),
    ).toBe(1);
    expect(await countsFor(signedIn("u2"))).toBe(2);
  });

  // The limiter runs before anyone has asked the database, so it also counts for
  // sessions that no longer speak for the account. A device that a password change
  // had signed out could use up everything its owner was still allowed to do.
  it("is a session from before a password change apart from the owner's", async () => {
    expect(await countsFor(signedIn("u1", 2000), signedIn("u1", 2000))).toBe(1);
    expect(await countsFor(signedIn("u1", 1000))).toBe(2);
    // A session from before there were stamps is as good as one marked 0.
    expect(await countsFor(signedIn("u1"), signedIn("u1", 0))).toBe(3);
  });

  // Keying login on IP alone lets an attacker spread guesses for one account
  // across many addresses without ever tripping a bucket.
  it("can be somebody named in the request", async () => {
    const byEmail = createRateLimitMiddleware({
      identityFrom: (req) => req.body?.email,
    });
    const from = (ip: string, email?: string) =>
      send(byEmail, { ip, body: { email } });

    await from("198.51.100.1", "Korban@example.com");
    await from("198.51.100.2", "korban@example.com ");
    expect(mockRedis.counts.size).toBe(1);

    await from("198.51.100.1", undefined);
    expect(keys()[1]).toContain("ip:198.51.100.1");
  });

  // Whatever is sent as a name would become part of the key, up to the 100 KB that a
  // request may hold.
  it("is a name of a sensible length", async () => {
    const byEmail = createRateLimitMiddleware({
      identityFrom: (req) => req.body?.email,
    });

    await send(byEmail, { body: { email: "a".repeat(50_000) } });

    expect(keys()[0].length).toBeLessThan(200);
  });
});

describe("what is counted together", () => {
  const limiter = createRateLimitMiddleware();
  const countsFor = async (...paths: string[]) => {
    for (const path of paths) await send(limiter, { path });
    return mockRedis.counts.size;
  };

  it("is one address of the API, whatever it is asked about", async () => {
    expect(
      await countsFor(
        `/stations/${STATION}/reviews`,
        "/stations/507f191e810c19729de860ea/reviews",
      ),
    ).toBe(1);
    expect(await countsFor(`/stations/${STATION}/quote`)).toBe(2);
  });

  it("does not depend on how it is written", async () => {
    expect(await countsFor("/Stations", "/stations", "/stations/")).toBe(1);
  });

  it("is reading apart from changing", async () => {
    await send(limiter, { path: "/vehicles" });
    await send(limiter, { path: "/vehicles", method: "POST" });

    expect(mockRedis.counts.size).toBe(2);
  });

  // Every made-up address used to get a count of its own, and Redis keeps the sessions
  // of everybody in the same memory. Known words in an order that means nothing are
  // just as easy to make up.
  it("is everything that is not an address of the API", async () => {
    const madeUp = Array.from({ length: 200 }, (_, i) => `/${i.toString(36)}x/${i}y`);

    expect(
      await countsFor(
        ...madeUp,
        "/stations/reviews/stations/login",
        `/stations/${STATION}/${STATION}`,
        "/stations/not-an-id",
      ),
    ).toBe(1);
    await send(limiter, { path: "/nothing-here", method: "DELETE" });
    expect(mockRedis.counts.size).toBe(1);
  });

  it("is each limit by itself", async () => {
    await send(createRateLimitMiddleware({ keyPrefix: "login" }));
    await send(createRateLimitMiddleware({ keyPrefix: "signup" }));

    expect(keys()).toEqual([
      expect.stringMatching(/^rate:login:/),
      expect.stringMatching(/^rate:signup:/),
    ]);
  });
});

describe("a limit on some answers only", () => {
  const limitOnRefusals = () =>
    createRateLimitMiddleware({ max: 2, countOnly: (status) => status === 401 });

  it("gives back what the others used", async () => {
    const limiter = limitOnRefusals();

    for (let i = 0; i < 5; i += 1) {
      const request = await send(limiter);
      expect(request.passed).toBe(true);
      await request.answer(200);
    }
  });

  it("still counts the ones it is meant for", async () => {
    const limiter = limitOnRefusals();
    await (await send(limiter)).answer(401);
    await (await send(limiter)).answer(200);
    await (await send(limiter)).answer(401);

    expect((await send(limiter)).status).toBe(429);
  });

  // Counting afterwards would let a thousand guesses through that are sent at once.
  it("counts a request for as long as its answer is not known", async () => {
    const limiter = limitOnRefusals();
    await send(limiter);
    await send(limiter);

    expect((await send(limiter)).status).toBe(429);
  });

  it("gives nothing back that was not taken", async () => {
    const limiter = limitOnRefusals();
    await (await send(limiter)).answer(401);
    await (await send(limiter)).answer(401);

    // Refused by the limit itself, which is not a 401 either.
    const refused = await send(limiter);
    await refused.answer(refused.status);

    expect((await send(limiter)).status).toBe(429);
  });

  it("does not leave a count without an end when the window has passed", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate"] });
    const limiter = createRateLimitMiddleware({
      windowMs: 1000,
      countOnly: (status) => status === 401,
    });
    const slow = await send(limiter);
    jest.advanceTimersByTime(1500);

    await slow.answer(200);

    for (const { endsAt } of mockRedis.counts.values()) {
      expect(endsAt).toBeLessThan(Infinity);
    }
  });

  it("does not mind when Redis is gone by then", async () => {
    const limiter = limitOnRefusals();
    const request = await send(limiter);
    jest.spyOn(mockRedis, "multi").mockImplementation(() => {
      throw new Error("connection reset");
    });

    await expect(request.answer(200)).resolves.toBeUndefined();
  });
});
