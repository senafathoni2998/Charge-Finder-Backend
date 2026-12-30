let mayAskRouteServer: typeof import("../route-quota").mayAskRouteServer;
beforeEach(() => {
  jest.useFakeTimers({ now: 1_000_000 });
  jest.resetModules();
  mayAskRouteServer = require("../route-quota").mayAskRouteServer;
});
afterEach(() => jest.useRealTimers());

/** How many of them may ask, one after the other. */
const letThrough = async (people: number, isGuest?: boolean) => {
  let count = 0;
  for (let i = 0; i < people; i += 1) {
    const answer = mayAskRouteServer(undefined, isGuest);
    await jest.advanceTimersByTimeAsync(1000);
    if (await answer) count += 1;
  }
  return count;
};

// Anybody can ask for a way. The trip planner needs an account, and asks the same servers.
it("keeps the last twenty of its fifty questions for people with an account", async () => {
  expect(await letThrough(35, true)).toBe(30);
  expect(await letThrough(25)).toBe(20);
});

it("leaves nothing for guests once people with an account have asked thirty", async () => {
  await letThrough(30);
  expect(await letThrough(1, true)).toBe(0);
});

it("lets guests ask again after five minutes", async () => {
  await letThrough(30, true);
  await jest.advanceTimersByTimeAsync(5 * 60_000);
  expect(await letThrough(1, true)).toBe(1);
});

// Each of them would take a second of somebody who may ask.
it("does not let anybody wait who may not ask anyway", async () => {
  await letThrough(30, true);
  const from = Date.now();
  const guests = Array.from({ length: 20 }, () => mayAskRouteServer(undefined, true));
  const waited = mayAskRouteServer().then((may) => may && Date.now() - from);
  await jest.advanceTimersByTimeAsync(10_000);
  expect(await Promise.all(guests)).toEqual(Array(20).fill(false));
  expect(await waited).toBe(0);
});

it("counts again when it is their turn, because others were waiting too", async () => {
  await letThrough(28, true);
  const guests = Array.from({ length: 4 }, () => mayAskRouteServer(undefined, true));
  await jest.advanceTimersByTimeAsync(10_000);
  expect(await Promise.all(guests)).toEqual([true, true, false, false]);
});
