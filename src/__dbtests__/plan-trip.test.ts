import { planTripHandler } from "../controllers/trip-controllers";
import type { TripPlan } from "../services/trip-planner-service";
import { call, connector, makeStation, makeUser, useTestDatabase } from "./helpers";

useTestDatabase();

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
