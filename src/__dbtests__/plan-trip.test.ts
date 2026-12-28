import { planTripHandler, saveTrip } from "../controllers/trip-controllers";
import Station from "../models/station";
import Trip from "../models/trip";
import { forgetRealStations } from "../services/real-stations";
import * as roadSearch from "../services/road-search";
import type { TripPlan } from "../services/trip-planner-service";
import {
  call,
  connector,
  makeRealStation,
  makeStation,
  makeUser,
  makeVehicle,
  useTestDatabase,
} from "./helpers";

useTestDatabase();

afterEach(forgetRealStations);

// 330 km by road along the equator, with one stop needed on the way.
const KM_PER_DEGREE = 111.195 * 1.4;
const place = (east: number) => ({ lat: 0, lng: 100 + east / KM_PER_DEGREE });
const stationAt = (east: number, over: Record<string, unknown> = {}) => {
  const { lat, lng } = place(east);
  return makeStation({
    lat,
    lng,
    location: { type: "Point", coordinates: [lng, lat] },
    connectors: [connector("CCS2", 4, 4, 100)],
    ...over,
  });
};
const plan = async (over: Record<string, unknown> = {}) => {
  const { status, body } = await call(planTripHandler, {
    user: await makeUser(),
    body: { origin: place(0), destination: place(330), rangeKm: 300, ...over },
  });
  expect(status).toBe(200);
  return (body as { plan: TripPlan }).plan;
};

// They have driven since. The page asks for it, but not everybody comes by the page.
it("does not start from a battery level of hours ago", async () => {
  const user = await makeUser();
  await stationAt(190);
  const from = (hours: number) => new Date(Date.now() - hours * 3_600_000);
  const planWith = async (hours: number) => {
    const car = await makeVehicle(user._id, { batteryPercent: 90, lastBatteryUpdatedAt: from(hours) });
    const body = { origin: place(0), destination: place(330), rangeKm: 300, vehicleId: car.id };
    return (await call(planTripHandler, { user, body })).status;
  };
  expect(await planWith(2.9)).toBe(200);
  expect(await planWith(3.1)).toBe(422);
});

// See plan-by-road.test.ts for how it is planned then.
it("goes by the road when there is a server that knows it", async () => {
  await stationAt(190, { name: "Halfway" });
  const line = "_p~iF~ps|U";
  const findRoad = jest
    .spyOn(roadSearch, "findRoad")
    .mockImplementation(async (points) => ({
      line,
      legs: points.slice(1).map(() => ({ km: 170, hours: 2.5 })),
    }));
  try {
    // By road it is shorter than the estimate, so nothing has to be charged on the way.
    const measured = await plan();
    expect(measured).toMatchObject({
      feasible: true,
      totalStops: 0,
      totalDistanceKm: 170,
      road: { line, minutes: 150 },
      legs: [{ minutes: 150 }],
    });

    const { status, body } = await call(saveTrip, {
      user: await makeUser(),
      body: { origin: place(0), destination: place(330), rangeKm: 300 },
    });
    expect(status).toBe(201);
    expect(body).toMatchObject({ plan: measured });
    expect(await Trip.findOne().lean()).toMatchObject({ totalDistanceKm: 170, totalStops: 0 });
  } finally {
    findRoad.mockRestore();
  }
});

// Somebody who follows that plan arrives with an empty battery at a closed charger.
it("never sends anybody to a station that is offline", async () => {
  await stationAt(200, { status: "OFFLINE", name: "Closed", connectors: [connector("CCS2", 4, 4, 200)] });
  expect(await plan()).toMatchObject({ feasible: false });

  await stationAt(190, { name: "Open" });
  await stationAt(120, { name: "Slow", connectors: [connector("Type2", 4, 4, 22)] });
  expect(await plan()).toMatchObject({
    feasible: true,
    stops: [{ station: { name: "Open" } }],
  });
});

// It is full now, not when they arrive.
it("may stop where every port is taken at the moment", async () => {
  await stationAt(200, { status: "BUSY", connectors: [connector("CCS2", 0, 4, 100)] });
  expect(await plan()).toMatchObject({ feasible: true });
});

describe.each([
  ["reported as not working this week", { reportedBroken: true, trustSampleCount: 1 }],
  ["with a poor score", { trustScore: 39, trustSampleCount: 9 }],
])("a station %s", (_, bad) => {
  // Twice as fast as the other one, so it would be the first choice.
  const fast = { name: "Bad", connectors: [connector("CCS2", 4, 4, 200)], ...bad };

  it("is passed by when there is another way", async () => {
    await stationAt(200, fast);
    await stationAt(190, { name: "Good" });
    expect((await plan()).stops.map(({ station }) => station.name)).toEqual(["Good"]);
  });

  it("is still better than no way at all, and the plan says what is known", async () => {
    await stationAt(200, fast);
    const { feasible, stops } = await plan();
    expect(feasible).toBe(true);
    expect(stops.map(({ station }) => station)).toEqual([
      expect.objectContaining({ name: "Bad", ...bad }),
    ]);
  });
});

// Only the first of these two stops cannot be avoided.
it("has as few stops at such a station as possible", async () => {
  const bad = { connectors: [connector("CCS2", 4, 4, 200)], reportedBroken: true };
  await stationAt(190, { name: "Bad 1", ...bad });
  await stationAt(380, { name: "Bad 2", ...bad });
  await stationAt(370, { name: "Good 2" });
  const { stops } = await plan({ destination: place(520) });
  expect(stops.map(({ station }) => station.name)).toEqual(["Bad 1", "Good 2"]);
});

it("does not pass by a station with a middling score", async () => {
  await stationAt(200, { name: "Fast", connectors: [connector("CCS2", 4, 4, 200)], trustScore: 40, trustSampleCount: 9 });
  await stationAt(190, { name: "Good" });
  expect((await plan()).stops.map(({ station }) => station.name)).toEqual(["Fast"]);
});

describe("a trip along stations that are really there", () => {
  const real = (east: number, over: Record<string, unknown> = {}) =>
    makeRealStation({ ...place(east), ...over });
  const named = async (over: Record<string, unknown> = {}) =>
    (await plan({ kind: "real", ...over })).stops.map(({ station }) => station.name);

  it("never stops at a sample, or at one that is closed or gone", async () => {
    await stationAt(200, { name: "Sample", connectors: [connector("CCS2", 4, 4, 150)] });
    await real(195, { name: "Closed", status: "OFFLINE" });
    expect(await plan({ kind: "real" })).toMatchObject({ feasible: false });

    forgetRealStations();
    await real(190, { name: "Open", connectors: [{ type: "CCS2", powerKW: 50, ports: 1 }] });
    expect(await named()).toEqual(["Open"]);
  });

  it("is only planned for an app that knows them", async () => {
    await real(200, { name: "Real" });
    expect(await plan()).toMatchObject({ feasible: false });
    expect(await plan({ kind: "sample" })).toMatchObject({ feasible: false });
    expect(await named()).toEqual(["Real"]);
  });

  it("says who runs each of them, also when it is saved", async () => {
    await real(200, { name: "Real", operator: "Voltron" });
    expect((await plan({ kind: "real" })).stops[0].station).toMatchObject({
      name: "Real",
      operator: "Voltron",
    });

    const { status } = await call(saveTrip, {
      user: await makeUser(),
      body: { origin: place(0), destination: place(330), rangeKm: 300, kind: "real" },
    });
    expect(status).toBe(201);
    expect((await Trip.findOne().lean())?.stops).toMatchObject([
      { name: "Real", operator: "Voltron" },
    ]);
  });

  // A thousand around Jakarta reach no further than 75 km. Taking the nearest ones to both
  // ends would leave out everything in between.
  it("knows the ones in the middle, however many there are at both ends", async () => {
    const crowd = (east: number, from: number) =>
      Array.from({ length: 1000 }, (_, i) => {
        const { lat, lng } = place(east + (i % 50) / 10);
        return {
          name: `SPKLU ${from + i}`,
          address: "Jl. Nyata 1",
          lat,
          lng,
          location: { type: "Point" as const, coordinates: [lng, lat] },
          connectors: [{ type: "CCS2" as const, powerKW: 120, ports: 2 }],
          status: "UNKNOWN" as const,
          lastUpdatedISO: "2026-11-12T00:00:00.000Z",
          pricing: { currency: "IDR" },
          source: { id: 10_000 + from + i, verifiedAt: new Date("2026-11-12") },
        };
      });
    await Station.insertMany([...crowd(0, 0), ...crowd(425, 1000)]);
    await real(225, { name: "Middle" });
    expect(await named({ destination: place(430) })).toEqual(["Middle"]);
  });
});
