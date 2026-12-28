import { Types } from "mongoose";

import { listStationCheckIns, updateStation } from "../controllers/station-controllers";
import Station from "../models/station";
import StationCheckIn from "../models/station-check-in";
import {
  checkInDay,
  recomputeStationTrust,
  refreshStaleTrust,
} from "../services/station-check-in-service";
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

// A score takes four people. Until then nothing warned anybody.
describe("a station that is reported as not working", () => {
  const HOURS_IN_A_WEEK = 7 * 24;
  const flagged = async (station: { _id: Types.ObjectId }) => {
    await recomputeStationTrust(String(station._id));
    return (await Station.findById(station._id).lean())?.reportedBroken;
  };

  it.each<[CheckInOutcome[], boolean]>([
    [["BROKEN"], true],
    [["INACCESSIBLE"], true],
    [["BROKEN", "BROKEN", "WORKING"], true],
    // Then nobody knows.
    [["BROKEN", "WORKING"], false],
    [["BROKEN", "OCCUPIED"], false],
    [["WORKING"], false],
  ])("after %j is %s", async (outcomes, expected) => {
    const station = await makeStation();
    for (const outcome of outcomes) await report(station, person(), 1, outcome);
    expect(await flagged(station)).toBe(expected);
  });

  it("goes by what everybody found last", async () => {
    const [station, regular] = [await makeStation(), person()];
    await report(station, regular, 50, "BROKEN");
    await report(station, regular, 26, "BROKEN");
    expect(await flagged(station)).toBe(true);
    await report(station, regular, 1, "WORKING");
    expect(await flagged(station)).toBe(false);
  });

  it("is not any more after a week, without anybody reporting again", async () => {
    const station = await makeStation();
    await report(station, person(), HOURS_IN_A_WEEK - 1, "BROKEN");
    expect(await flagged(station)).toBe(true);

    const inTwoDays = new Date(Date.now() + 48 * HOUR);
    await refreshStaleTrust(inTwoDays);
    expect((await Station.findById(station._id).lean())?.reportedBroken).toBe(false);
  });

  // Until then its page says "reported as not working" above "no reports this week".
  it("stops being that within about an hour, not a day", async () => {
    const station = await makeStation();
    await report(station, person(), HOURS_IN_A_WEEK - 1, "BROKEN");
    expect(await flagged(station)).toBe(true);

    await refreshStaleTrust(new Date(Date.now() + 1.1 * HOUR));
    expect((await Station.findById(station._id).lean())?.reportedBroken).toBe(false);
  });

  it("is not looked at again in every round", async () => {
    const station = await makeStation();
    await report(station, person(), 1, "BROKEN");
    expect(await flagged(station)).toBe(true);
    expect(await refreshStaleTrust(new Date(Date.now() + 0.9 * HOUR))).toBe(0);
  });

  it("is not any more once an admin has put it back online", async () => {
    const station = await makeStation();
    await report(station, person(), 1, "BROKEN");
    expect(await flagged(station)).toBe(true);

    const save = (status: string) =>
      call(updateStation, { body: { stationId: String(station._id), status } });
    await save("OFFLINE");
    await save("AVAILABLE");
    expect((await Station.findById(station._id).lean())?.reportedBroken).toBe(false);
    // Nor after the daily round, which sees the same report.
    expect(await flagged(station)).toBe(false);

    await report(station, person(), 0, "BROKEN", { createdAt: new Date(Date.now() + 1000) });
    expect(await flagged(station)).toBe(true);
  });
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
