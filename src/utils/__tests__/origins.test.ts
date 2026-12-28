describe("isAllowedOrigin", () => {
  const loadWith = (env: Record<string, string | undefined>) => {
    let mod!: typeof import("../origins");
    jest.isolateModules(() => {
      const previous = { ...process.env };
      Object.assign(process.env, env);
      mod = require("../origins");
      process.env = previous;
    });
    return mod;
  };

  it("accepts an origin listed in CORS_ORIGINS", () => {
    const { isAllowedOrigin } = loadWith({
      CORS_ORIGINS: "https://chargefinder.vercel.app,https://www.chargefinder.id",
    });

    expect(isAllowedOrigin("https://chargefinder.vercel.app")).toBe(true);
    expect(isAllowedOrigin("https://www.chargefinder.id")).toBe(true);
  });

  it("rejects an origin that is not configured", () => {
    const { isAllowedOrigin } = loadWith({
      CORS_ORIGINS: "https://chargefinder.vercel.app",
    });

    expect(isAllowedOrigin("https://evil.test")).toBe(false);
  });

  it("rejects a missing or empty origin", () => {
    const { isAllowedOrigin } = loadWith({ CORS_ORIGINS: "https://a.test" });

    // A browser always sends Origin on a cross-origin fetch and on every WS
    // handshake, so an absent Origin is not a caller we support.
    expect(isAllowedOrigin(undefined)).toBe(false);
    expect(isAllowedOrigin("")).toBe(false);
    expect(isAllowedOrigin(null)).toBe(false);
  });

  it("does not substring-match a configured origin", () => {
    const { isAllowedOrigin } = loadWith({ CORS_ORIGINS: "https://chargefinder.id" });

    expect(isAllowedOrigin("https://chargefinder.id.evil.test")).toBe(false);
    expect(isAllowedOrigin("https://evilchargefinder.id")).toBe(false);
  });

  it("allows localhost dev origins outside production", () => {
    const { isAllowedOrigin } = loadWith({
      NODE_ENV: "development",
      SECRET_KEY: "test-secret-key",
      SESSION_SECRET: "test-session-secret",
      CORS_ORIGINS: "",
    });

    expect(isAllowedOrigin("http://localhost:5173")).toBe(true);
    expect(isAllowedOrigin("http://127.0.0.1:3000")).toBe(true);
  });

  it("drops localhost dev origins in production", () => {
    const { isAllowedOrigin } = loadWith({
      NODE_ENV: "production",
      SECRET_KEY: "test-secret-key",
      SESSION_SECRET: "test-session-secret",
      CORS_ORIGINS: "https://chargefinder.id",
    });

    // A page served from the victim's own machine is still a cross-site caller.
    expect(isAllowedOrigin("http://localhost:5173")).toBe(false);
    expect(isAllowedOrigin("https://chargefinder.id")).toBe(true);
  });
});
