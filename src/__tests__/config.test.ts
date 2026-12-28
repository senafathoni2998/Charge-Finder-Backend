const configWith = (env: Record<string, string>) => {
  const before = { ...process.env };
  Object.assign(process.env, env);
  let config: typeof import("../config").config | undefined;
  jest.isolateModules(() => {
    config = require("../config").config;
  });
  process.env = before;
  return config!;
};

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
