// Captures the options handed to express-session so the cookie policy is pinned.
// The policy matters because the frontend is deployed cross-site (Vercel) from the
// API: with SameSite=Lax the browser never attaches `sid` to a cross-site request,
// so every authenticated call and the charging WebSocket fail.

type CookieOptions = {
  httpOnly: boolean;
  secure: boolean;
  sameSite: string;
  maxAge: number;
};

type SessionOptions = { cookie: CookieOptions };

const withSession = jest.fn();
const sessionFactory = jest.fn((_options: SessionOptions) => withSession);

jest.mock("express-session", () => ({
  __esModule: true,
  default: (options: SessionOptions) => sessionFactory(options),
}));

jest.mock("connect-redis", () => ({
  __esModule: true,
  RedisStore: class RedisStore {
    constructor(public options: unknown) {}
  },
}));

const mockRedis = { isOpen: true, isReady: true };
jest.mock("../redis", () => ({ __esModule: true, default: mockRedis }));

// config.ts only supplies harmless secret defaults when NODE_ENV === "test", and
// every case here overrides NODE_ENV, so the secrets have to come from the caller.
const loadSession = (env: Record<string, string | undefined>): CookieOptions => {
  jest.isolateModules(() => {
    const previous = { ...process.env };
    Object.assign(process.env, {
      SECRET_KEY: "test-secret-key",
      SESSION_SECRET: "test-session-secret",
      ...env,
    });
    sessionFactory.mockClear();
    require("../session");
    process.env = previous;
  });
  const call = sessionFactory.mock.calls[0];
  if (!call) throw new Error("express-session was never constructed");
  return call[0].cookie;
};

describe("session cookie policy", () => {
  it("is SameSite=None and Secure in production so it survives the cross-site deploy", () => {
    const cookie = loadSession({ NODE_ENV: "production" });

    expect(cookie.sameSite).toBe("none");
    // SameSite=None without Secure is ignored outright by browsers — the two are
    // a single decision, so assert them together.
    expect(cookie.secure).toBe(true);
  });

  it("stays SameSite=Lax over plain HTTP outside production", () => {
    const cookie = loadSession({ NODE_ENV: "development" });

    expect(cookie.sameSite).toBe("lax");
    expect(cookie.secure).toBe(false);
  });

  it("is always httpOnly", () => {
    expect(loadSession({ NODE_ENV: "production" }).httpOnly).toBe(true);
    expect(loadSession({ NODE_ENV: "development" }).httpOnly).toBe(true);
  });
});

describe("sessionMiddleware", () => {
  const next = jest.fn();
  const handle = () => {
    const { default: sessionMiddleware } = require("../session");
    sessionMiddleware({ headers: {} }, {}, next);
  };

  beforeEach(() => {
    withSession.mockClear();
    next.mockClear();
  });

  afterEach(() => {
    mockRedis.isReady = true;
  });

  it("looks the session up", () => {
    handle();

    expect(withSession).toHaveBeenCalledWith({ headers: {} }, {}, expect.any(Function));
    expect(next).not.toHaveBeenCalled();
  });

  // An error here would stop every request that carries a cookie, also the ones for the
  // map, which needs no session at all.
  it("lets the request go on without one while Redis is away", () => {
    mockRedis.isReady = false;

    handle();

    expect(withSession).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith();
  });
});
