import http from "http";
import type { AddressInfo } from "net";
import express from "express";

import { createFakeLimiterClient } from "../../middleware/__tests__/fakeLimiterClient";
import type { findDirections as FindDirections } from "../../services/directions";

const mockLimiter = createFakeLimiterClient();
jest.mock("../../session/redis", () => ({ limiterClient: mockLimiter }));

const mockFind = jest.fn();
jest.mock("../../services/directions", () => ({
  findDirections: (...args: unknown[]) => mockFind(...args),
}));

const WAY = { km: 10.8, minutes: 31, toll: false, ferry: false, line: "abc", steps: [] };
const MONAS = { lat: -6.1754, lng: 106.8272 };
const BLOK_M = { lat: -6.2443, lng: 106.7981 };

let user: { id: string } | undefined;
let server: http.Server;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (user) Object.assign(req, { session: { user } });
    next();
  });
  app.use("/api/directions", require("../directions-routes"));
  app.use(require("../../middleware/error-handler").errorHandler);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
});

beforeEach(() => {
  user = undefined;
  mockLimiter.counts.clear();
  mockFind.mockReset().mockResolvedValue(WAY);
});

const ask = async (body: unknown) => {
  const { port } = server.address() as AddressInfo;
  const res = await fetch(`http://127.0.0.1:${port}/api/directions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};

const askedFor = () => mockFind.mock.calls[0][0] as Parameters<typeof FindDirections>[0];

it("answers how to drive there, in the language of the app", async () => {
  expect(await ask({ from: MONAS, to: BLOK_M, language: "en" })).toEqual({
    status: 200,
    body: { directions: WAY },
  });
  expect(askedFor()).toEqual({ from: MONAS, to: BLOK_M, language: "en" });
});

it("passes on which way the car is going", async () => {
  await ask({ from: MONAS, to: BLOK_M, heading: 271.6 });
  expect(askedFor()).toEqual({ from: MONAS, to: BLOK_M, heading: 272, language: "id" });
  // Due north can be called 360 as well.
  mockFind.mockClear();
  await ask({ from: MONAS, to: BLOK_M, heading: 359.7 });
  expect(askedFor().heading).toBe(0);
});

it.each<[string, unknown]>([
  ["nothing", {}],
  ["no destination", { from: MONAS }],
  ["a place that is none", { from: MONAS, to: { lat: 91, lng: 106 } }],
  ["a list", { from: MONAS, to: { lat: [-6.2], lng: 106.8 } }],
  ["a heading that is none", { from: MONAS, to: BLOK_M, heading: 400 }],
  ["a heading in words", { from: MONAS, to: BLOK_M, heading: "north" }],
])("refuses %s", async (_, body) => {
  expect(await ask(body)).toEqual({
    status: 422,
    body: { message: "Invalid inputs passed, please check your data." },
  });
  expect(mockFind).not.toHaveBeenCalled();
});

// It is not there to give directions to the whole world.
it("refuses places outside Indonesia", async () => {
  const london = { lat: 51.5, lng: -0.12 };
  for (const body of [{ from: london, to: BLOK_M }, { from: MONAS, to: london }]) {
    expect(await ask(body)).toEqual({
      status: 422,
      body: { message: "Directions only work within Indonesia." },
    });
  }
  expect(mockFind).not.toHaveBeenCalled();
});

it.each([
  ["none", 404, "There is no road or ferry between these places."],
  ["far", 404, "These places are too far apart for directions."],
  [null, 503, "Directions are not available right now."],
])("says why there is no way: %s", async (found, status, message) => {
  mockFind.mockResolvedValue(found);
  expect(await ask({ from: MONAS, to: BLOK_M })).toEqual({ status, body: { message } });
});

// Guests may not use up what the trip planner needs: route-quota.ts.
it("says whether it is for a guest", async () => {
  await ask({ from: MONAS, to: BLOK_M });
  user = { id: "64b000000000000000000001" };
  await ask({ from: MONAS, to: BLOK_M });
  expect(mockFind.mock.calls.map(([, , isGuest]) => isGuest)).toEqual([true, false]);
});

// Everybody shares fifty in five minutes.
it("lets one person ask ten times in five minutes", async () => {
  const answers = [];
  for (let i = 0; i < 11; i += 1) {
    answers.push((await ask({ from: MONAS, to: BLOK_M })).status);
  }
  expect(answers).toEqual([...Array(10).fill(200), 429]);
});

it("gives up its turn when whoever asked has left", async () => {
  let leaves: AbortSignal | undefined;
  mockFind.mockImplementation((_, signal: AbortSignal) => {
    leaves = signal;
    return new Promise((resolve) => signal.addEventListener("abort", () => resolve(null)));
  });
  const { port } = server.address() as AddressInfo;
  const leaving = new AbortController();
  const left = fetch(`http://127.0.0.1:${port}/api/directions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ from: MONAS, to: BLOK_M }),
    signal: leaving.signal,
  });
  while (!leaves) await new Promise((resolve) => setTimeout(resolve, 5));
  leaving.abort();
  await expect(left).rejects.toThrow();
  while (!leaves.aborted) await new Promise((resolve) => setTimeout(resolve, 5));
});
