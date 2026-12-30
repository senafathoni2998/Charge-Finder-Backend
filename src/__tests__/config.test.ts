const configWith = (env: Record<string, string>) => {
  const before = { ...process.env };
  Object.assign(process.env, env);
  let config: typeof import("../config").config | undefined;
  try {
    jest.isolateModules(() => {
      config = require("../config").config;
    });
  } finally {
    process.env = before;
  }
  return config!;
};

describe("APP_URL", () => {
  it.each([
    [{}, undefined],
    // As in the template.
    [{ APP_URL: "" }, undefined],
    [{ APP_URL: "https://app.test" }, "https://app.test"],
    [{ APP_URL: "http://localhost:5173" }, "http://localhost:5173"],
  ])("%j is %j", (env, url) => {
    expect(configWith(env as Record<string, string>).appUrl).toBe(url);
  });

  // Every link in an email would lead nowhere, and only the people who get one would know.
  it.each(["app.test", "javascript:alert(1)"])("cannot be %s", (url) => {
    expect(() => configWith({ APP_URL: url })).toThrow("APP_URL");
  });
});

describe("TRUST_PROXY_HOPS", () => {
  it.each([
    [{}, 1],
    [{ TRUST_PROXY_HOPS: "2" }, 2],
    // The port is open to the world, so nobody else may say where a request came from.
    [{ TRUST_PROXY_HOPS: "0" }, 0],
    [{ TRUST_PROXY_HOPS: "" }, 1],
    [{ TRUST_PROXY_HOPS: "yes" }, 1],
    [{ TRUST_PROXY_HOPS: "-1" }, 1],
  ])("%j is %i", (env, hops) => {
    expect(configWith(env as Record<string, string>).trustProxyHops).toBe(hops);
  });
});

describe("VAPID_PRIVATE_KEY", () => {
  const APP_URL = "https://app.test";
  const key = "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw";

  it("is a key, or not set", () => {
    expect(configWith({ VAPID_PRIVATE_KEY: key, APP_URL }).push.privateKey).toBe(key);
    expect(configWith({ VAPID_PRIVATE_KEY: "" }).push.privateKey).toBeUndefined();
    expect(() => configWith({ VAPID_PRIVATE_KEY: "secret", APP_URL })).toThrow("VAPID_PRIVATE_KEY");
  });

  // Apple refuses messages that do not say who sends them.
  it("needs to know who we are", () => {
    expect(() => configWith({ VAPID_PRIVATE_KEY: key })).toThrow("APP_URL");
  });
});

describe("payments", () => {
  const KEY = { MIDTRANS_SERVER_KEY: "SB-Mid-server-x", APP_URL: "https://app.test" };

  // Whatever the key is, no card is charged behind these addresses.
  it("only ever go to the test mode of Midtrans", () => {
    expect(configWith(KEY).midtrans).toEqual({
      serverKey: "SB-Mid-server-x",
      snapUrl: "https://app.sandbox.midtrans.com",
      apiUrl: "https://api.sandbox.midtrans.com",
    });
    expect(() => configWith({ ...KEY, MIDTRANS_URL: "https://api.midtrans.com" })).toThrow(
      "MIDTRANS_URL",
    );
    expect(
      configWith({ ...KEY, MIDTRANS_URL: "http://127.0.0.1:9000" }).midtrans.apiUrl,
    ).toBe("http://127.0.0.1:9000");
  });

  it("are off without a key, as in the template", () => {
    expect(configWith({ MIDTRANS_SERVER_KEY: "" }).midtrans.serverKey).toBeUndefined();
  });

  // Whoever has paid would be sent to nowhere.
  it("need to know where people come back to", () => {
    expect(() => configWith({ ...KEY, APP_URL: "" })).toThrow("APP_URL");
  });
});

describe("signing in with Google", () => {
  const ALL = {
    GOOGLE_CLIENT_ID: "client.apps.test",
    GOOGLE_CLIENT_SECRET: "hush",
    APP_URL: "https://app.test",
    API_URL: "https://api.test",
  };

  it("goes to Google itself", () => {
    expect(configWith(ALL)).toMatchObject({
      apiUrl: "https://api.test",
      google: {
        id: "client.apps.test",
        secret: "hush",
        signInUrl: "https://accounts.google.com/o/oauth2/v2/auth",
        tokenUrl: "https://oauth2.googleapis.com/token",
      },
    });
  });

  it("is off without a client, as in the template", () => {
    expect(configWith({ GOOGLE_CLIENT_ID: "" }).google.id).toBeUndefined();
  });

  // The button would be there, and lead nowhere.
  it.each(["GOOGLE_CLIENT_SECRET", "APP_URL", "API_URL"])("does not start without %s", (name) => {
    expect(() => configWith({ ...ALL, [name]: "" })).toThrow("GOOGLE_CLIENT_ID");
  });

  it("only listens to a stand-in on this computer", () => {
    expect(configWith({ ...ALL, GOOGLE_URL: "http://127.0.0.1:9000" }).google).toMatchObject({
      signInUrl: "http://127.0.0.1:9000/auth",
      tokenUrl: "http://127.0.0.1:9000/token",
    });
    expect(() => configWith({ ...ALL, GOOGLE_URL: "https://evil.test" })).toThrow("GOOGLE_URL");
  });
});
