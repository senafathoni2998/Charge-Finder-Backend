import http from "http";
import type { AddressInfo } from "net";

const mockKept = new Map<string, string>();
const mockLastingFor = new Map<string, number>();
jest.mock("../../session/redis", () => ({
  cacheClient: {
    isReady: true,
    get: async (key: string) => mockKept.get(key) ?? null,
    set: async (key: string, value: string, { EX }: { EX: number }) => {
      mockKept.set(key, value);
      mockLastingFor.set(key, EX);
    },
  },
}));

// Time stands still for whoever waits for a turn, or every test takes seconds.
jest.mock("../../utils/turns", () => ({
  createTurns: () => async (leaves?: AbortSignal) => !leaves?.aborted,
}));

const MONAS = { lat: -6.1754, lng: 106.8272 };
const BLOK_M = { lat: -6.2443, lng: 106.7981 };

/** What Valhalla answers, with as much of it as matters. */
const found = () => ({
  trip: {
    status: 0,
    language: "id-ID",
    summary: { length: 10.755, time: 1855.2, has_toll: true, has_ferry: false },
    legs: [
      {
        shape: "the line",
        maneuvers: [
          {
            type: 2,
            instruction: "Berkendara ke arah selatan.",
            verbal_pre_transition_instruction:
              "Berkendara ke arah selatan. Lalu, Belok kiri.",
            verbal_post_transition_instruction: "Lanjutkan sejauh 1.5 kilometer.",
            time: 17.462,
            length: 1.5,
            begin_shape_index: 0,
          },
          {
            type: 21,
            instruction: "Ambil jalur keluar ke 2 ke arah Slipi/Tomang.",
            verbal_transition_alert_instruction: "Ambil jalur keluar ke 2.",
            verbal_pre_transition_instruction:
              "Ambil jalur keluar ke 2 ke arah Slipi, Tomang.",
            time: 1837.7,
            length: 9.255,
            begin_shape_index: 4,
          },
          {
            type: 4,
            instruction: "Anda telah tiba di tujuan.",
            verbal_transition_alert_instruction: "Anda akan tiba di tujuan.",
            verbal_pre_transition_instruction: "Anda telah tiba di tujuan.",
            time: 0,
            length: 0,
            begin_shape_index: 9,
          },
        ],
      },
    ],
  },
});

let answer: { status: number; body: unknown };
let asked: { path: string; body: any; headers: http.IncomingHttpHeaders }[];
const valhalla = http.createServer((req, res) => {
  let sent = "";
  req.on("data", (part) => (sent += part));
  req.on("end", () => {
    asked.push({ path: req.url as string, body: JSON.parse(sent), headers: req.headers });
    res.writeHead(answer.status, { "Content-Type": "application/json" });
    res.end(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body));
  });
});

beforeAll(async () => {
  await new Promise<void>((resolve) => valhalla.listen(0, "127.0.0.1", () => resolve()));
  process.env.DIRECTIONS_URL = `http://127.0.0.1:${(valhalla.address() as AddressInfo).port}/`;
  process.env.NOMINATIM_USER_AGENT = "Test app (test@example.test)";
  process.env.APP_URL = "https://app.example.test";
});

afterAll(() => {
  valhalla.closeAllConnections();
  valhalla.close();
  delete process.env.DIRECTIONS_URL;
  delete process.env.NOMINATIM_USER_AGENT;
  delete process.env.APP_URL;
});

let findDirections: typeof import("../directions").findDirections;
beforeEach(() => {
  mockKept.clear();
  mockLastingFor.clear();
  asked = [];
  answer = { status: 200, body: found() };
  jest.resetModules();
  findDirections = require("../directions").findDirections;
});

const ask = (
  over: Partial<Parameters<typeof findDirections>[0]> = {},
  leaves?: AbortSignal,
  isGuest?: boolean
) => findDirections({ from: MONAS, to: BLOK_M, language: "id", ...over }, leaves, isGuest);

it("reads what the way is: how far, how long, the line, and every step", async () => {
  expect(await ask()).toEqual({
    km: 10.755,
    minutes: 30.92,
    toll: true,
    ferry: false,
    line: "the line",
    steps: [
      {
        kind: "start",
        at: 0,
        km: 1.5,
        seconds: 17.462,
        text: "Berkendara ke arah selatan.",
        // Without what comes after it.
        early: "Berkendara ke arah selatan.",
        now: "Berkendara ke arah selatan. Lalu, Belok kiri.",
        after: "Lanjutkan sejauh 1,5 kilometer.",
      },
      {
        kind: "slightLeft",
        at: 4,
        km: 9.255,
        seconds: 1837.7,
        text: "Ambil jalur keluar ke arah Slipi/Tomang.",
        // Valhalla leaves out most of the names in its own.
        early: "Ambil jalur keluar ke arah Slipi, Tomang.",
        now: "Ambil jalur keluar ke arah Slipi, Tomang.",
        after: "",
      },
      {
        kind: "arrive",
        at: 9,
        km: 0,
        seconds: 0,
        text: "Anda telah tiba di tujuan.",
        early: "Anda akan tiba di tujuan.",
        now: "Anda telah tiba di tujuan.",
        after: "",
      },
    ],
  });
});

it("asks for a car, in the language of the app, and says who is asking", async () => {
  await ask({ language: "en" });
  expect(asked).toHaveLength(1);
  expect(asked[0].path).toBe("/route");
  expect(asked[0].body).toEqual({
    costing: "auto",
    directions_options: { units: "kilometers", language: "en-GB" },
    locations: [
      { lat: -6.1754, lon: 106.8272, search_cutoff: 2000 },
      { lat: -6.2443, lon: 106.7981, search_cutoff: 2000 },
    ],
  });
  expect(asked[0].headers["user-agent"]).toBe("Test app (test@example.test)");
  expect(asked[0].headers.referer).toBe("https://app.example.test");
});

// Without a radius only the nearest road counts, whatever the heading. On Jalan Jenderal
// Sudirman that was the other side of the road, twenty metres away, on 29 December 2026.
it("says which way the car is going, so that it does not start on the other side of the road", async () => {
  await ask({ heading: 90, from: { lat: -6.175432, lng: 106.827168 } });
  expect(asked[0].body.locations[0]).toEqual({
    // Nor rounded to ten metres, which is half the way over there.
    lat: -6.17543,
    lon: 106.82717,
    search_cutoff: 2000,
    heading: 90,
    heading_tolerance: 60,
    radius: 30,
  });
});

it("remembers a way for ten minutes, by places of about ten metres", async () => {
  const first = await ask();
  expect(await ask({ from: { lat: -6.17541, lng: 106.82721 } })).toEqual(first);
  expect(asked).toHaveLength(1);
  expect([...mockLastingFor.values()]).toEqual([600]);

  // The sentences are in another language.
  await ask({ language: "en" });
  expect(asked).toHaveLength(2);
});

// It is where one car is at one moment. Nobody asks for that again.
it("does not remember a way from a car that is driving", async () => {
  await ask({ heading: 90 });
  expect(mockKept.size).toBe(0);
});

it.each([
  [171, "none"],
  [442, "none"],
  [154, "far"],
  [500, null],
])("answers %s with %s", async (error_code, result) => {
  answer = { status: 400, body: { error_code, error: "Something", status_code: 400 } };
  expect(await ask()).toBe(result);
});

it.each<[string, unknown]>([
  ["is no JSON", "<html>"],
  ["is empty", {}],
  ["has no steps", { trip: { summary: { length: 1, time: 1 }, legs: [{ shape: "a", maneuvers: [] }] } }],
  ["has no line", (() => {
    const body: any = found();
    delete body.trip.legs[0].shape;
    return body;
  })()],
  ["has steps in the wrong order", (() => {
    const body = found();
    body.trip.legs[0].maneuvers[2].begin_shape_index = 1;
    return body;
  })()],
])("does not trust an answer that %s", async (_, body) => {
  answer = { status: 200, body };
  expect(await ask()).toBeNull();
  expect(mockKept.size).toBe(0);
});

// What it does not know yet must not keep the driver from getting the rest.
it("shows a step that it does not know as going straight on", async () => {
  const body = found();
  body.trip.legs[0].maneuvers[1].type = 99;
  answer = { status: 200, body };
  expect(await ask()).toMatchObject({ steps: [{}, { kind: "straight" }, {}] });
});

it("asks nothing when no server is set", async () => {
  const url = process.env.DIRECTIONS_URL;
  delete process.env.DIRECTIONS_URL;
  jest.resetModules();
  try {
    expect(await require("../directions").findDirections({ from: MONAS, to: BLOK_M, language: "id" })).toBeNull();
    expect(asked).toHaveLength(0);
  } finally {
    process.env.DIRECTIONS_URL = url;
  }
});

it("asks nothing for somebody who has left already", async () => {
  expect(await ask({}, AbortSignal.abort())).toBeNull();
  expect(asked).toHaveLength(0);
});

// Their rules count the whole app, whichever of their servers it asks.
it("shares its fifty questions in five minutes with the trip planner", async () => {
  const { mayAskRouteServer } = require("../route-quota");
  for (let i = 0; i < 45; i += 1) expect(await mayAskRouteServer()).toBe(true);
  for (let i = 0; i < 7; i += 1) await ask({ heading: i });
  expect(asked).toHaveLength(5);
  expect(await mayAskRouteServer()).toBe(false);
});

it("asks less for guests than for people with an account", async () => {
  for (let i = 0; i < 32; i += 1) await ask({ heading: i }, undefined, true);
  expect(asked).toHaveLength(30);
  await ask({ heading: 40 });
  expect(asked).toHaveLength(31);
});
