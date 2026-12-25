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

const sessionFactory = jest.fn((_options: SessionOptions) => "session-middleware");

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

jest.mock("../redis", () => ({
  __esModule: true,
  default: { isOpen: true },
}));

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
