import http from "http";
import type { AddressInfo } from "net";
import express from "express";

import { createFakeLimiterClient } from "../../middleware/__tests__/fakeLimiterClient";

const mockKept = new Map<string, string>();
const mockLimiter = createFakeLimiterClient();
jest.mock("../../session/redis", () => ({
  limiterClient: mockLimiter,
  cacheClient: {
    isReady: true,
    get: async (key: string) => mockKept.get(key) ?? null,
    set: async (key: string, value: string) => mockKept.set(key, value),
  },
}));

// Stands in for Nominatim, the place search of OpenStreetMap.
let answer: { status: number; body: unknown };
let asked: { url: URL; userAgent?: string }[];
const nominatim = http.createServer((req, res) => {
  asked.push({
    url: new URL(req.url as string, "http://nominatim.test"),
    userAgent: req.headers["user-agent"],
  });
  res.writeHead(answer.status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(answer.body));
});

let server: http.Server;
const addressOf = (target: http.Server) =>
  `http://127.0.0.1:${(target.address() as AddressInfo).port}`;
const listen = (target: http.Server) =>
  new Promise<void>((resolve) => target.listen(0, "127.0.0.1", () => resolve()));

beforeAll(async () => {
  await listen(nominatim);
  process.env.NOMINATIM_URL = addressOf(nominatim);
  process.env.NOMINATIM_USER_AGENT = "Test app (test@example.test)";
});

beforeEach(async () => {
  asked = [];
  mockKept.clear();
  mockLimiter.counts.clear();
  answer = {
    status: 200,
    body: [{ lat: "-6.9218457", lon: "107.6070833", display_name: "Kota Bandung, Jawa Barat" }],
  };
  // From the start each time, so that nobody waits for the search of another test.
  jest.resetModules();
  const app = express();
  app.use(express.json());
  app.use("/api/places", require("../place-routes"));
  app.use(require("../../middleware/error-handler").errorHandler);
  server = http.createServer(app);
  await listen(server);
});

afterEach(() => {
  server.closeAllConnections();
  server.close();
});

afterAll(() => {
  nominatim.closeAllConnections();
  nominatim.close();
  delete process.env.NOMINATIM_URL;
  delete process.env.NOMINATIM_USER_AGENT;
});

const post = async (path: string, body: unknown, signal?: AbortSignal) => {
  const res = await fetch(`${addressOf(server)}/api/places/${path}`, {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};

// All of them together may ask once a second, so nobody may take most of that.
it("lets one person look something up twenty times a minute, by name or by place", async () => {
  const answers = [];
  for (let i = 0; i < 11; i += 1) {
    answers.push((await post("search", { text: "bandung" })).status);
    answers.push((await post("at", { lat: -6.9, lng: 107.6 })).status);
  }
  expect(answers).toEqual([...Array(20).fill(200), 429, 429]);
});

// Searching for something else ends the search before it. That one was asked all the same,
// and kept the next one waiting.
it("asks nothing for somebody who has left already", async () => {
  await post("search", { text: "bandung" });
  const leaving = new AbortController();
  const left = post("search", { text: "bogor" }, leaving.signal);
  setTimeout(() => leaving.abort(), 100);
  await expect(left).rejects.toThrow();

  const from = Date.now();
  expect((await post("search", { text: "bekasi" })).status).toBe(200);
  expect(Date.now() - from).toBeLessThan(1200);
  expect(asked.map(({ url }) => url.searchParams.get("q"))).toEqual(["bandung", "bekasi"]);
});

describe("POST /search", () => {
  it("finds places in Indonesia, in the language of the app", async () => {
    expect(await post("search", { text: " Bandung ", language: "en" })).toEqual({
      status: 200,
      body: { places: [{ lat: -6.9218457, lng: 107.6070833, label: "Kota Bandung, Jawa Barat" }] },
    });

    expect(asked).toHaveLength(1);
    expect(asked[0].url.pathname).toBe("/search");
    expect(Object.fromEntries(asked[0].url.searchParams)).toEqual({
      format: "jsonv2",
      "accept-language": "en",
      q: "Bandung",
      countrycodes: "id",
      limit: "5",
    });
    // Their rules: say which app it is.
    expect(asked[0].userAgent).toBe("Test app (test@example.test)");
  });

  it("skips what it cannot put on a map", async () => {
    answer.body = [{ lat: "x", lon: "107", display_name: "A" }, { lat: "1", lon: "2" }];
    expect((await post("search", { text: "a" })).body).toEqual({ places: [] });
  });

  // Their rules as well: no search twice.
  it("remembers what it was asked before", async () => {
    const first = await post("search", { text: "Kota Bandung", language: "id" });
    expect(await post("search", { text: "kota  bandung", language: "id" })).toEqual(first);
    expect(asked).toHaveLength(1);

    await post("search", { text: "kota bandung", language: "en" });
    expect(asked).toHaveLength(2);
  });

  it("says so when the search does not work, and asks again next time", async () => {
    answer = { status: 503, body: "Down" };
    expect(await post("search", { text: "bandung" })).toEqual({
      status: 503,
      body: { message: "Looking up places failed, please try again later." },
    });

    answer = { status: 200, body: [] };
    expect(await post("search", { text: "bandung" })).toEqual({
      status: 200,
      body: { places: [] },
    });
  });

  it.each([
    [{}],
    [{ text: "   " }],
    [{ text: "a".repeat(201) }],
    [{ text: ["bandung"] }],
    [{ text: { $ne: null } }],
  ])("refuses %j", async (body) => {
    expect((await post("search", body)).status).toBe(422);
    expect(asked).toEqual([]);
  });
});

describe("POST /at", () => {
  it("answers the address of a place", async () => {
    answer.body = { display_name: " Jalan Asia Afrika, Bandung " };
    expect(await post("at", { lat: -6.92112, lng: 107.60711, language: "id" })).toEqual({
      status: 200,
      body: { address: "Jalan Asia Afrika, Bandung" },
    });
    expect(asked[0].url.pathname).toBe("/reverse");
    expect(Object.fromEntries(asked[0].url.searchParams)).toEqual({
      format: "jsonv2",
      "accept-language": "id",
      lat: "-6.9211",
      lon: "107.6071",
      zoom: "18",
    });

    // A few steps away is the same address.
    await post("at", { lat: -6.92108, lng: 107.60713, language: "id" });
    expect(asked).toHaveLength(1);
  });

  it("answers that there is none, out at sea", async () => {
    answer.body = { error: "Unable to geocode" };
    expect((await post("at", { lat: -5, lng: 110 })).body).toEqual({ address: null });
  });

  it.each([[{}], [{ lat: 91, lng: 0 }], [{ lat: 0, lng: "east" }], [{ lat: [1], lng: 2 }]])(
    "refuses %j",
    async (body) => {
      expect((await post("at", body)).status).toBe(422);
      expect(asked).toEqual([]);
    },
  );
});
