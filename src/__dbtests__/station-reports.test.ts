import { Types } from "mongoose";

import { listStationCheckIns } from "../controllers/station-controllers";
import StationCheckIn from "../models/station-check-in";
import { checkInDay } from "../services/station-check-in-service";
import type { CheckInOutcome } from "../services/station-trust";
import { call, makeStation, useTestDatabase } from "./helpers";

useTestDatabase();

const HOUR = 3_600_000;

/** A report from `hours` ago. */
const report = (
  station: { _id: Types.ObjectId },
  user: Types.ObjectId,
  hours: number,
  outcome: CheckInOutcome,
  over: Record<string, unknown> = {},
) => {
  const createdAt = new Date(Date.now() - hours * HOUR);
  return StationCheckIn.create({
    station: station._id,
    user,
    day: checkInDay(createdAt),
    outcome,
    createdAt,
    ...over,
  });
};
const person = () => new Types.ObjectId();
const listed = (station: { _id: Types.ObjectId | string }) =>
  call(listStationCheckIns, { params: { stationId: String(station._id) } });

it("says what drivers found in the last seven days, the latest first", async () => {
  const [station, other] = [await makeStation(), await makeStation()];
  await report(station, person(), 30, "BROKEN", { connectorType: "CCS2" });
  await report(station, person(), 2, "WORKING");
  await report(station, person(), 7 * 24 - 1, "WORKING", { connectorType: "Type2" });
  await report(station, person(), 7 * 24 + 1, "INACCESSIBLE");
  await report(other, person(), 1, "OCCUPIED");

  const { status, body } = await listed(station);
  expect(status).toBe(200);
  expect(body).toEqual({
    days: 7,
    people: 3,
    outcomes: { WORKING: 2, BROKEN: 1, OCCUPIED: 0, INACCESSIBLE: 0 },
    latest: [
      { outcome: "WORKING", connectorType: null, createdAt: expect.any(Date) },
      { outcome: "BROKEN", connectorType: "CCS2", createdAt: expect.any(Date) },
      { outcome: "WORKING", connectorType: "Type2", createdAt: expect.any(Date) },
    ],
  });
});

it("counts everybody once, with what they found last", async () => {
  const [station, regular] = [await makeStation(), person()];
  await report(station, regular, 100, "BROKEN");
  await report(station, regular, 50, "BROKEN");
  await report(station, regular, 3, "WORKING");

  const { body } = await listed(station);
  expect(body).toMatchObject({ people: 1, outcomes: { WORKING: 1, BROKEN: 0 } });
  expect(body.latest).toHaveLength(1);
});

it("lists five, but counts everybody", async () => {
  const station = await makeStation();
  for (let i = 1; i <= 8; i += 1) {
    await report(station, person(), i, i <= 5 ? "WORKING" : "BROKEN");
  }

  const { body } = await listed(station);
  expect(body).toMatchObject({ people: 8, outcomes: { WORKING: 5, BROKEN: 3 } });
  expect(body.latest).toHaveLength(5);
});

// The note was written without knowing that others would read it.
it("does not say who reported, where they were, or what they wrote", async () => {
  const [station, user] = [await makeStation(), person()];
  await report(station, user, 1, "BROKEN", {
    note: "Ask for Budi at the gate",
    reportedFrom: { lat: -6.21, lng: 106.81 },
  });

  const answer = JSON.stringify((await listed(station)).body);
  for (const secret of [String(user), "Budi", "6.21", "106.81"]) {
    expect(answer).not.toContain(secret);
  }
});

it("has nothing to say about a station nobody reported on", async () => {
  expect((await listed(await makeStation())).body).toMatchObject({ people: 0, latest: [] });
});

it.each([
  ["that does not exist", String(new Types.ObjectId()), 404],
  ["with an id that cannot exist", "abc", 422],
])("refuses a station %s", async (_, id, status) => {
  expect((await listed({ _id: id })).status).toBe(status);
});
