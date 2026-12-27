import mongoose, { Types } from "mongoose";

import ChargingHistory from "../models/charging-history";
import ChargingTicket from "../models/charging-ticket";
import Reservation from "../models/reservation";
import StationCheckIn from "../models/station-check-in";
import StationReview from "../models/station-review";
import Trip from "../models/trip";
import User from "../models/user";
import Vehicle from "../models/vehicle";
import { deleteUser } from "../controllers/admin-controllers";
import { startCharging } from "../controllers/station/charging/start-charging";
import { listStationReviews } from "../controllers/station/station-reviews";
import { logger } from "../logger";
import {
  countChargingProgressTimers,
  ensureChargingProgressTimer,
} from "../realtime/charging-progress";
import { finalizeChargingTicket } from "../services/charging-ticket-service";
import { recomputeStationTrust } from "../services/station-check-in-service";
import type { CheckInOutcome } from "../services/station-trust";
import { deletePublicImageFile } from "../utils/image-paths";
import {
  afterNextRead,
  call,
  makeCharging,
  makeStation,
  makeTicket,
  makeUser,
  makeVehicle,
  portsOf,
  useTestDatabase,
} from "./helpers";

jest.mock("../utils/image-paths", () => ({
  ...jest.requireActual("../utils/image-paths"),
  deletePublicImageFile: jest.fn(),
}));

useTestDatabase();

afterEach(() => jest.restoreAllMocks());

const remove = async (user: { id: string }) =>
  call(deleteUser, { user: await makeUser({ role: "admin" }), params: { userId: user.id } });

const hours = (n: number) => new Date(Date.now() + n * 3_600_000);

const place = { lat: -6.2, lng: 106.8 };

/** What the app keeps about somebody, next to their account, car and ticket. */
const leaveTraces = async (user: Types.ObjectId, station: Types.ObjectId) => {
  await ChargingHistory.create({
    user,
    station,
    ticketId: new Types.ObjectId(),
    endedAt: hours(-30),
    outcome: "COMPLETED",
  });
  await Trip.create({
    user,
    origin: place,
    destination: place,
    fullRangeKm: 400,
    feasible: true,
  });
  await Reservation.create(
    [-30, -0.5, 5].map((from) => ({
      user,
      station,
      connectorType: "CCS2" as const,
      startTime: hours(from),
      endTime: hours(from + 1),
    })),
  );
  await StationReview.create({ user, station, rating: 4 });
  await StationCheckIn.create({
    user,
    station,
    day: "2026-12-26",
    outcome: "WORKING",
    reportedFrom: place,
  });
};

/** Per collection, every row that has this id in it somewhere. */
const rowsWith = async (id: string) => {
  const found: Record<string, unknown[]> = {};
  for (const model of Object.values(mongoose.models)) {
    const rows = (await model.find().sort({ _id: 1 }).lean()).filter((row) =>
      JSON.stringify(row).includes(id),
    );
    if (rows.length > 0) found[model.modelName] = rows;
  }
  return found;
};

describe("deleting a user", () => {
  it("ends their charge, and gives the port back", async () => {
    const station = await makeStation();
    const { user, ticket } = await makeCharging(station._id);
    const other = await makeCharging(station._id);
    ensureChargingProgressTimer(ticket);
    expect(countChargingProgressTimers()).toBe(1);

    expect((await remove(user)).status).toBe(200);

    expect((await portsOf(station._id))?.[0]).toBe("CCS2 3/4");
    expect(countChargingProgressTimers()).toBe(0);
    expect(await User.countDocuments({ _id: user._id })).toBe(0);
    expect(await Vehicle.find().distinct("owner")).toEqual([other.user._id]);
    expect(await ChargingTicket.find().distinct("user")).toEqual([other.user._id]);
  });

  it("gives no port back for a ticket that was not used yet", async () => {
    const station = await makeStation();
    const user = await makeUser();
    await makeTicket(user._id, station._id);
    await makeCharging(station._id);

    await remove(user);

    expect((await portsOf(station._id))?.[0]).toBe("CCS2 3/4");
  });

  it("leaves nothing that points at them, and takes nothing from anybody else", async () => {
    const station = await makeStation();
    const { user } = await makeCharging(station._id);
    const { user: other } = await makeCharging(station._id);
    await leaveTraces(user._id, station._id);
    await leaveTraces(other._id, station._id);
    const theirs = await rowsWith(other.id);
    expect(Object.keys(theirs).sort()).toEqual([
      "ChargingHistory",
      "ChargingTicket",
      "Reservation",
      "StationCheckIn",
      "StationReview",
      "Trip",
      "User",
      "Vehicle",
    ]);

    await remove(user);

    expect(await rowsWith(user.id)).toEqual({});
    expect(await rowsWith(other.id)).toEqual(theirs);
  });

  it("keeps the reviews of people who are gone, without a name", async () => {
    const station = await makeStation();
    const people = [await makeUser({ name: "Budi" }), await makeUser({ name: "Sari" })];
    for (const [i, { _id: user }] of people.entries()) {
      await StationReview.create({
        user,
        station: station._id,
        rating: 4 + i,
        comment: "Dekat musala",
        createdAt: hours(-48 - i),
      });
    }
    const list = async () =>
      (await call(listStationReviews, { params: { stationId: station.id } })).body;
    const before = await list();
    expect(before.reviews.map((review: any) => review.user.name)).toEqual(["Budi", "Sari"]);

    for (const person of people) await remove(person);

    const nobody = { id: null, name: null, image: null };
    expect(await list()).toEqual({
      ...before,
      reviews: before.reviews.map((review: any) => ({ ...review, user: nobody })),
    });
  });

  // The score counts people: two who are gone are still two, and two reports by one of
  // them are still one person's.
  it("keeps their reports in the score, but not where they were sent from", async () => {
    const station = await makeStation();
    const report = (user: Types.ObjectId, day: string, outcome: CheckInOutcome) =>
      StationCheckIn.create({ user, station: station._id, day, outcome, reportedFrom: place });
    const [gone, alsoGone, ...stay] = await Promise.all([0, 0, 0, 0].map(() => makeUser()));
    await report(gone._id, "2026-12-25", "BROKEN");
    await report(gone._id, "2026-12-26", "BROKEN");
    for (const { _id } of [alsoGone, ...stay]) await report(_id, "2026-12-26", "WORKING");
    const before = await recomputeStationTrust(station.id);
    expect(before).toMatchObject({ score: 75, sampleCount: 4 });

    await remove(gone);
    await remove(alsoGone);

    expect(await recomputeStationTrust(station.id)).toEqual(before);
    const known = await StationCheckIn.find({ reportedFrom: { $exists: true } });
    expect(known.map(({ user }) => String(user)).sort()).toEqual(
      stay.map(({ id }) => id).sort(),
    );
  });

  it("deletes nothing when the last step fails", async () => {
    const station = await makeStation();
    const { user } = await makeCharging(station._id);
    await leaveTraces(user._id, station._id);
    const before = await rowsWith(user.id);
    const last = jest.spyOn(User, "deleteOne").mockImplementationOnce(() => {
      throw new Error("mongo down");
    });

    expect((await remove(user)).status).toBe(500);

    expect(last).toHaveBeenCalledTimes(1);
    expect(await rowsWith(user.id)).toEqual(before);
    expect((await portsOf(station._id))?.[0]).toBe("CCS2 3/4");
  });

  // Ending a session writes it to the history. Deleting has to start over then, or that
  // row stays.
  it("leaves nothing behind when their session ends meanwhile", async () => {
    const station = await makeStation();
    const { user, ticket } = await makeCharging(station._id);
    afterNextRead(ChargingTicket, "find", async () => {
      await finalizeChargingTicket(ticket.id, user.id, {
        ticketSnapshot: { id: ticket.id },
        outcome: "COMPLETED",
      });
      expect(await ChargingHistory.countDocuments({ user: user._id })).toBe(1);
    });

    expect((await remove(user)).status).toBe(200);

    expect(await rowsWith(user.id)).toEqual({});
    expect((await portsOf(station._id))?.[0]).toBe("CCS2 4/4");
  });

  it("does not lose a port when they press Start in the same moment", async () => {
    for (let round = 0; round < 6; round += 1) {
      const station = await makeStation();
      const user = await makeUser();
      const vehicle = await makeVehicle(user._id);
      await makeTicket(user._id, station._id);

      const [removed] = await Promise.all([
        remove(user),
        call(startCharging, {
          user,
          body: { stationId: station.id, vehicleId: vehicle.id, connectorType: "CCS2" },
        }),
      ]);

      expect(removed.status).toBe(200);
      expect(await ChargingTicket.countDocuments()).toBe(0);
      expect((await portsOf(station._id))?.[0]).toBe("CCS2 4/4");
    }
  });

  it("is done even when their photo cannot be removed", async () => {
    const error = jest.spyOn(logger, "error").mockImplementation(() => {});
    (deletePublicImageFile as jest.Mock).mockRejectedValueOnce(new Error("EACCES"));
    const user = await makeUser({ image: "uploads/images/a.png" });

    expect((await remove(user)).status).toBe(200);

    expect(deletePublicImageFile).toHaveBeenCalledWith("uploads/images/a.png");
    expect(await User.countDocuments({ _id: user._id })).toBe(0);
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      expect.any(String),
    );
    error.mockRestore();
  });
});
