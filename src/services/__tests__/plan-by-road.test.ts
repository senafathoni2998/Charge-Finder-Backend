import http from "http";
import type { AddressInfo } from "net";

import type { PlanParams, PlanStation } from "../trip-planner-service";

const mockKept = new Map<string, string>();
jest.mock("../../session/redis", () => ({
  cacheClient: {
    isReady: true,
    get: async (key: string) => mockKept.get(key) ?? null,
    set: async (key: string, value: string) => mockKept.set(key, value),
  },
}));

// Everything lies along the equator, and is given in km in a straight line from the start.
const KM_PER_DEGREE = 111.195;
const place = (east: number) => ({ lat: 0, lng: 100 + east / KM_PER_DEGREE });
const eastOf = (lng: number) => Math.round((lng - 100) * KM_PER_DEGREE);

const station = (id: string, east: number, powerKW = 100): PlanStation => ({
  id,
  name: id,
  ...place(east),
  connectors: [{ type: "CCS2", powerKW }],
});

// 180 km can be driven before the first stop, and 140 after each one.
const params = (over: Partial<PlanParams> = {}): PlanParams => ({
  origin: place(0),
  destination: place(300),
  fullRangeKm: 200,
  efficiencyKwhPer100Km: 18,
  startBatteryPercent: 100,
  bufferPercent: 10,
  chargeToPercent: 80,
  allowedConnectorTypes: [],
  minPowerKW: 0,
  maxDetourKm: 100,
  ...over,
});

// Stands in for OSRM. Knows how long the road is between two places, in km.
let roadKm: (from: number, to: number) => number;
let refuse: { status: number; body: unknown } | null;
/** How far the nearest road is from every place that is asked about. */
let metresOff: number;
let asked: { east: number[]; url: URL; headers: http.IncomingHttpHeaders }[];
const osrm = http.createServer((req, res) => {
  const url = new URL(req.url as string, "http://osrm.test");
  const east = url.pathname
    .split("/")
    .pop()!
    .split(";")
    .map((point) => eastOf(Number(point.split(",")[0])));
  asked.push({ east, url, headers: req.headers });
  const legs = east.slice(1).map((to, i) => {
    const km = roadKm(east[i], to);
    return { distance: km * 1000, duration: (km / 75) * 3600 };
  });
  res.writeHead(refuse?.status ?? 200, { "Content-Type": "application/json" });
  const waypoints = east.map(() => ({ distance: metresOff }));
  res.end(
    JSON.stringify(
      refuse?.body ?? {
        code: "Ok",
        routes: [{ legs, geometry: `line of ${east.join()}` }],
        waypoints,
      },
    ),
  );
});

beforeAll(async () => {
  await new Promise<void>((resolve) => osrm.listen(0, "127.0.0.1", () => resolve()));
  process.env.ROUTING_URL = `http://127.0.0.1:${(osrm.address() as AddressInfo).port}/car`;
  process.env.NOMINATIM_USER_AGENT = "Test app (test@example.test)";
  process.env.APP_URL = "https://app.example.test";
});

afterAll(() => {
  osrm.closeAllConnections();
  osrm.close();
  delete process.env.ROUTING_URL;
  delete process.env.NOMINATIM_USER_AGENT;
  delete process.env.APP_URL;
});

// Time stands still for whoever waits for a turn, or every test takes seconds.
jest.mock("../../utils/turns", () => ({
  createTurns: () => async (leaves?: AbortSignal) => !leaves?.aborted,
}));

let planByRoad: typeof import("../plan-by-road").planByRoad;
beforeEach(() => {
  mockKept.clear();
  asked = [];
  refuse = null;
  metresOff = 40;
  // A fifth longer than the straight line, everywhere.
  roadKm = (from, to) => Math.abs(to - from) * 1.2;
  jest.resetModules();
  planByRoad = require("../plan-by-road").planByRoad;
});

describe("a trip that needs no stop", () => {
  it("is measured with one question", async () => {
    const plan = await planByRoad(params({ destination: place(100) }), []);
    expect(plan).toMatchObject({
      feasible: true,
      directDistanceKm: 120,
      totalDistanceKm: 120,
      road: { line: "line of 0,100", minutes: 96 },
      legs: [{ distanceKm: 120, minutes: 96, arrivalBatteryPercent: 40 }],
    });
    expect(asked).toHaveLength(1);
  });

  // The estimate says 1.4 times 150, which is 210 km, and that a stop is needed.
  it("is not given one because of an estimate that is too long", async () => {
    roadKm = (from, to) => Math.abs(to - from) * 1.1;
    const plan = await planByRoad(params({ destination: place(150) }), [station("A", 75)]);
    expect(plan).toMatchObject({ feasible: true, totalStops: 0, totalDistanceKm: 165 });
  });
});

describe("the question", () => {
  it("is what OSRM understands, and says who is asking", async () => {
    await planByRoad(params({ destination: place(100) }), []);
    const { url, headers } = asked[0];
    expect(url.pathname).toMatch(/^\/car\/route\/v1\/driving\/100,0;100\.8993,0$/);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      overview: "simplified",
      geometries: "polyline",
    });
    expect(headers).toMatchObject({
      "user-agent": "Test app (test@example.test)",
      referer: "https://app.example.test",
    });
  });

  it("is asked once a day", async () => {
    const first = await planByRoad(params(), [station("A", 130)]);
    const questions = asked.length;
    expect(await planByRoad(params(), [station("A", 130)])).toEqual(first);
    expect(asked).toHaveLength(questions);
  });
});

describe("a trip with stops", () => {
  it("shows what was measured: distances, times and what is left in the battery", async () => {
    // 150 km to A, and then 1.2 times the rest.
    roadKm = (from, to) => (to - from === 120 ? 150 : (to - from) * 1.2);
    const plan = await planByRoad(params({ destination: place(220) }), [station("A", 120)]);
    expect(plan).toMatchObject({
      feasible: true,
      directDistanceKm: 264,
      totalDistanceKm: 270,
      totalStops: 1,
      road: { line: "line of 0,120,220", minutes: 216 },
      stops: [
        {
          station: { id: "A" },
          distanceFromPrevKm: 150,
          cumulativeKm: 150,
          arrivalBatteryPercent: 25,
          departBatteryPercent: 80,
        },
      ],
      legs: [
        { distanceKm: 150, minutes: 120, arrivalBatteryPercent: 25 },
        { distanceKm: 120, minutes: 96, arrivalBatteryPercent: 20 },
      ],
    });
    expect(asked.map(({ east }) => east)).toEqual([
      [0, 220],
      [0, 120, 220],
    ]);
  });

  // The road to A goes around a lake. Whoever followed the plan got stuck on the way.
  it("does not lead over a road that turns out to be too long", async () => {
    roadKm = (from, to) => (from === 0 && to === 130 ? 190 : (to - from) * 1.2);
    const plan = await planByRoad(params({ destination: place(230) }), [
      station("A", 130, 150),
      station("B", 125, 50),
    ]);
    expect(asked.map(({ east }) => east)).toEqual([
      [0, 230],
      [0, 130, 230],
      [0, 125, 230],
    ]);
    expect(plan).toMatchObject({
      feasible: true,
      stops: [{ station: { id: "B" }, distanceFromPrevKm: 150 }],
      road: { line: "line of 0,125,230" },
    });
  });

  // The direct road is long, but the ones between the stops are not.
  it("is found when only the direct road is long", async () => {
    roadKm = (from, to) => (to - from === 230 ? 400 : (to - from) * 1.1);
    const plan = await planByRoad(params({ destination: place(230) }), [station("A", 120)]);
    expect(plan).toMatchObject({
      feasible: true,
      stops: [{ station: { id: "A" }, distanceFromPrevKm: 132 }],
      road: { minutes: expect.any(Number) },
    });
  });

  it("is impossible when every road is too long", async () => {
    roadKm = (from, to) => (to - from) * 3;
    const plan = await planByRoad(params({ destination: place(230) }), [station("A", 120)]);
    expect(plan.feasible).toBe(false);
    expect(plan.reason).toMatch(/no feasible route/i);
    expect(plan.road).toBeUndefined();
  });

  it("asks four times at most, and then goes by an estimate again", async () => {
    // Every road to a first stop is too long.
    roadKm = (from, to) => (from === 0 && to < 150 ? 200 : (to - from) * 1.2);
    const many = Array.from({ length: 8 }, (_, i) => station(`${i}`, 104 + i * 2));
    const plan = await planByRoad(params({ destination: place(200) }), many);
    expect(asked).toHaveLength(4);
    expect(plan.road).toBeUndefined();
    // Not over one of the roads that were too long.
    const tooLong = asked.slice(1).map(({ east }) => east[1]);
    expect(tooLong).not.toContain(eastOf(plan.stops[0].station.lng));
  });
});

describe("places without a road between them", () => {
  it("are said to have none", async () => {
    refuse = { status: 400, body: { code: "NoRoute", message: "Impossible route between points" } };
    expect(await planByRoad(params(), [station("A", 130)])).toMatchObject({
      feasible: false,
      reason: "There is no road or ferry between these places.",
    });
  });
});

describe("without an answer", () => {
  const estimated = { feasible: true, directDistanceKm: 140, totalDistanceKm: 140 };
  const plan = () => planByRoad(params({ destination: place(100) }), []);

  it.each([
    ["an error", { status: 500, body: { message: "oops" } }],
    ["too many questions", { status: 429, body: {} }],
    ["something else than a route", { status: 200, body: { code: "Ok", routes: [] } }],
    ["a route without its legs", { status: 200, body: { code: "Ok", routes: [{ legs: [] }] } }],
    ["a page", { status: 200, body: "<html>" }],
  ])("the plan goes by an estimate: %s", async (_what, body) => {
    refuse = body;
    const answer = await plan();
    expect(answer).toMatchObject(estimated);
    expect(answer.road).toBeUndefined();
    expect(answer.legs[0].minutes).toBeUndefined();
  });

  // It starts at the nearest road, however far that is, and leaves out the way there.
  it("a road that begins somewhere else does not count", async () => {
    metresOff = 2500;
    const answer = await plan();
    expect(answer).toMatchObject(estimated);
    expect(answer.road).toBeUndefined();
  });

  it("asks again the next time", async () => {
    refuse = { status: 500, body: {} };
    await plan();
    refuse = null;
    expect(await plan()).toMatchObject({ directDistanceKm: 120, road: { minutes: 96 } });
  });

  it("asks nothing when no server is set", async () => {
    const url = process.env.ROUTING_URL;
    delete process.env.ROUTING_URL;
    jest.resetModules();
    const answer = await require("../plan-by-road").planByRoad(
      params({ destination: place(100) }),
      [],
    );
    process.env.ROUTING_URL = url;
    expect(answer).toMatchObject(estimated);
    expect(asked).toHaveLength(0);
  });

  it("asks nothing for two places that are the same", async () => {
    expect(await planByRoad(params({ destination: place(0) }), [])).toMatchObject({
      feasible: true,
      totalDistanceKm: 0,
    });
    expect(asked).toHaveLength(0);
  });
});

// Their rules: ten a minute on average, for everybody together.
it("asks fifty times in five minutes at most", async () => {
  for (let i = 0; i < 52; i += 1) {
    await planByRoad(params({ destination: place(20 + i) }), []);
  }
  expect(asked).toHaveLength(50);
  const now = Date.now();
  const clock = jest.spyOn(Date, "now").mockReturnValue(now + 5 * 60_000 + 1);
  await planByRoad(params({ destination: place(90) }), []);
  clock.mockRestore();
  expect(asked).toHaveLength(51);
});
