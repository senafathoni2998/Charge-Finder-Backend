import { Types } from "mongoose";

import ChargingHistory from "../models/charging-history";
import Reservation from "../models/reservation";
import StationCheckIn from "../models/station-check-in";
import StationReview from "../models/station-review";
import Trip from "../models/trip";
import User from "../models/user";
import { cleanDeletedAccounts } from "../services/deleted-accounts";
import { afterNextRead, makeStation, makeUser, useTestDatabase } from "./helpers";

useTestDatabase();

const place = { lat: -6.2, lng: 106.8 };

const makeReservation = (user: Types.ObjectId, station: Types.ObjectId) =>
  Reservation.create({
    user,
    station,
    connectorType: "CCS2",
    startTime: new Date("2026-12-30T03:00:00Z"),
    endTime: new Date("2026-12-30T04:00:00Z"),
  });

/** What the previous version left in the database when it deleted somebody. */
const leaveTraces = async (user: Types.ObjectId) => {
  const { _id: station } = await makeStation();
  await ChargingHistory.create({
    user,
    station,
    ticketId: new Types.ObjectId(),
    endedAt: new Date("2026-12-01T03:00:00Z"),
    outcome: "COMPLETED",
  });
  await Trip.create({ user, origin: place, destination: place, fullRangeKm: 400, feasible: true });
  await makeReservation(user, station);
  await StationReview.create({ user, station, rating: 4, comment: "Dekat musala" });
  await StationCheckIn.create({
    user,
    station,
    day: "2026-12-26",
    outcome: "WORKING",
    reportedFrom: place,
  });
};

const everything = async () =>
  JSON.stringify(
    await Promise.all([
      ChargingHistory.find().sort({ _id: 1 }).lean(),
      Trip.find().sort({ _id: 1 }).lean(),
      Reservation.find().sort({ _id: 1 }).lean(),
      StationReview.find().sort({ _id: 1 }).lean(),
      StationCheckIn.find().sort({ _id: 1 }).lean(),
    ]),
  );

const FOUND = { accounts: 1, history: 1, trips: 1, reservations: 1, positions: 1 };

describe("what is left of accounts that are gone", () => {
  it("is only counted at first", async () => {
    await makeUser();
    await leaveTraces(new Types.ObjectId());
    const before = await everything();

    expect(await cleanDeletedAccounts({ really: false })).toEqual(FOUND);

    expect(await everything()).toBe(before);
  });

  // It stopped at the first one, before it had deleted anything.
  it("does not include something that says nobody's name", async () => {
    await makeUser();
    await leaveTraces(new Types.ObjectId());
    const { insertedId } = await Trip.collection.insertOne({ user: null });

    expect(await cleanDeletedAccounts({ really: true })).toEqual(FOUND);

    expect(await Trip.exists({ _id: insertedId })).not.toBeNull();
  });

  it("is deleted when asked to, and nothing of anybody else", async () => {
    const present = await makeUser();
    await leaveTraces(present._id);
    const theirs = await everything();
    await leaveTraces(new Types.ObjectId());

    expect(await cleanDeletedAccounts({ really: true })).toEqual(FOUND);

    // What they said about a station stays, without where they were.
    const [review] = await StationReview.find({ user: { $ne: present._id } });
    const [report] = await StationCheckIn.find({ user: { $ne: present._id } }).lean();
    expect(review.comment).toBe("Dekat musala");
    expect(report).toMatchObject({ outcome: "WORKING", day: "2026-12-26" });
    expect(report).not.toHaveProperty("reportedFrom");
    await review.deleteOne();
    await StationCheckIn.deleteOne({ _id: report._id });
    expect(await everything()).toBe(theirs);

    expect(await cleanDeletedAccounts({ really: true })).toEqual({
      accounts: 0,
      history: 0,
      trips: 0,
      reservations: 0,
      positions: 0,
    });
  });

  it("does not include somebody who signs up meanwhile", async () => {
    await makeUser();
    const gone = new Types.ObjectId();
    await leaveTraces(gone);
    afterNextRead(User, "find", async () => {
      const { _id: station } = await makeStation();
      await makeReservation((await makeUser())._id, station);
    });

    await cleanDeletedAccounts({ really: true });

    expect(await Reservation.countDocuments()).toBe(1);
    expect(await Reservation.countDocuments({ user: gone })).toBe(0);
  });

  // With the wrong database everybody would seem to be gone.
  it("is left alone where there are no accounts at all", async () => {
    await leaveTraces(new Types.ObjectId());
    const before = await everything();

    await expect(cleanDeletedAccounts({ really: true })).rejects.toThrow("no accounts");

    expect(await everything()).toBe(before);
  });
});
