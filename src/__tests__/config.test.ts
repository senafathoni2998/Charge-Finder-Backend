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
