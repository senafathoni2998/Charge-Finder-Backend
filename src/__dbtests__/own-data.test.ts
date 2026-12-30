import { promises } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import bcrypt from "bcryptjs";
import mongoose, { Types } from "mongoose";

import ChargingHistory from "../models/charging-history";
import ChargingTicket from "../models/charging-ticket";
import Payment from "../models/payment";
import PushSubscription from "../models/push-subscription";
import Reservation from "../models/reservation";
import StationCheckIn from "../models/station-check-in";
import StationReview from "../models/station-review";
import StationWatch from "../models/station-watch";
import Trip from "../models/trip";
import User from "../models/user";
import Vehicle from "../models/vehicle";
import { deleteOwnAccount, getOwnData } from "../controllers/profile-controllers";
import { KEPT_ABOUT_SOMEBODY } from "../services/own-data";
import { DEMO_USER } from "../startup/data/demo-data";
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

useTestDatabase();

afterEach(() => jest.restoreAllMocks());

const PASSWORD = "secret1";
let hash: string;
beforeAll(async () => {
  hash = await bcrypt.hash(PASSWORD, 4);
});

const makeAccount = (over: object = {}) => makeUser({ password: hash, ...over });
type Account = Awaited<ReturnType<typeof makeUser>>;

describe("deleting your own account", () => {
  const leave = (
    user: Account,
    currentPassword: unknown = PASSWORD,
    destroy = jest.fn((done: (err?: unknown) => void) => done()),
  ) =>
    call(deleteOwnAccount, {
      user,
      session: { user: { id: user.id }, destroy },
      body: { currentPassword },
    });

  it("takes everything along, and ends the session", async () => {
    const station = await makeStation();
    const { user } = await makeCharging(station._id);
    await User.updateOne({ _id: user._id }, { password: hash });
    await StationReview.create({ user: user._id, station: station._id, rating: 4 });
    const other = await makeAccount();
    await makeVehicle(other._id);
    const destroy = jest.fn((done: () => void) => done());

    expect(await leave(user, PASSWORD, destroy)).toEqual({
      status: 200,
      body: { message: "Your account is deleted." },
    });

    expect(destroy).toHaveBeenCalledTimes(1);
    expect(await User.find().distinct("_id")).toEqual([other._id]);
    expect(await Vehicle.find().distinct("owner")).toEqual([other._id]);
    // The port of the charge that was going on.
    expect((await portsOf(station._id))?.[0]).toBe("CCS2 4/4");
    const review = await StationReview.findOne().lean();
    expect(review?.rating).toBe(4);
    expect(String(review?.user)).not.toBe(user.id);
  });

  // Whoever finds a phone that is still signed in could do this otherwise.
  it("needs the password", async () => {
    const user = await makeAccount();
    expect(await leave(user, "wrong")).toEqual({
      status: 401,
      body: { message: "Current password is incorrect." },
    });
    expect(await User.countDocuments()).toBe(1);
  });

  it("is not for an admin, who may be the last one", async () => {
    const admin = await makeAccount({ role: "admin" });
    expect((await leave(admin)).status).toBe(409);
    expect(await User.countDocuments()).toBe(1);
  });

  // Everybody can sign in on it, and the next start of the server would make another one.
  it("is not for the example account", async () => {
    const example = await makeAccount({ email: DEMO_USER.email });
    expect((await leave(example)).status).toBe(403);
    expect(await User.countDocuments()).toBe(1);
  });

  it("is done even when the session cannot be ended", async () => {
    const user = await makeAccount();
    const answer = await leave(
      user,
      PASSWORD,
      jest.fn((done) => done(new Error("Redis is away"))),
    );
    expect(answer.status).toBe(200);
    expect(await User.countDocuments()).toBe(0);
  });

  /** Lets something happen when the account is as good as gone, but not yet for others. */
  const justBeforeItIsGone = (event: () => Promise<unknown>) => {
    const reallyDelete = User.findOneAndDelete.bind(User) as (...args: unknown[]) => unknown;
    jest.spyOn(User, "findOneAndDelete").mockImplementationOnce(((...args: unknown[]) =>
      event().then(() => reallyDelete(...args))) as never);
  };

  // Another tab or device was past the door already. Working out a trip takes seconds.
  it("takes along what is still being written meanwhile", async () => {
    const station = await makeStation();
    const user = await makeAccount();
    const write = async () => {
      await Trip.create({
        user: user._id,
        origin: { lat: -6.2, lng: 106.8, label: "Home" },
        destination: { lat: -6.9, lng: 107.6 },
        fullRangeKm: 400,
        feasible: true,
      });
      await StationCheckIn.create({
        user: user._id,
        station: station._id,
        day: "2026-12-26",
        outcome: "WORKING",
        reportedFrom: { lat: -6.2, lng: 106.8 },
      });
    };
    const later = jest.spyOn(global, "setTimeout");
    justBeforeItIsGone(write);

    expect((await leave(user)).status).toBe(200);

    const nothingOfTheirs = async () => {
      expect(await Trip.countDocuments()).toBe(0);
      expect(await StationCheckIn.countDocuments({ user: user._id })).toBe(0);
      expect(await StationCheckIn.countDocuments({ reportedFrom: { $exists: true } })).toBe(0);
    };
    await nothingOfTheirs();

    // And what took even longer.
    await write();
    const again = later.mock.calls.find(([, ms]) => ms === 60_000)?.[0] as () => void;
    again();
    // The reports are the last thing it does.
    const isDone = async () => !(await StationCheckIn.exists({ user: user._id }));
    for (let i = 0; i < 100 && !(await isDone()); i += 1) await sleep(20);
    await nothingOfTheirs();
  });

  it("takes the photo along that was uploaded last", async () => {
    const user = await makeAccount({ image: "uploads/images/old.png" });
    const remove = jest.spyOn(promises, "rm").mockResolvedValue(undefined);
    afterNextRead(User, "findById", () =>
      User.updateOne({ _id: user._id }, { image: "uploads/images/new.png" }),
    );
    expect((await leave(user)).status).toBe(200);
    expect(remove).toHaveBeenCalledWith(path.resolve("uploads/images/new.png"), { force: true });
  });

  // It is final by then. "Failed, please try again" would be wrong.
  it("is done even when money cannot go back yet", async () => {
    const station = await makeStation();
    const user = await makeAccount();
    const ticket = await makeTicket(user._id, station._id, { status: "PAID" });
    const payment = await Payment.create({
      user: user._id,
      ticket: ticket._id,
      station: station._id,
      amountIdr: 50_000,
      status: "PAID",
      expiresAt: new Date(),
    });
    await ChargingTicket.updateOne({ _id: ticket._id }, { payment: payment._id });
    jest.spyOn(Payment, "findOneAndUpdate").mockImplementationOnce(() => {
      throw new Error("The database is away");
    });
    expect((await leave(user)).status).toBe(200);
    expect(await User.countDocuments()).toBe(0);
    // For sweepPayments, which tries again.
    expect((await Payment.findOne().lean())?.status).toBe("REFUND_DUE");
  });

  it("deletes nothing when a step fails", async () => {
    const user = await makeAccount();
    await makeVehicle(user._id);
    jest.spyOn(User, "findOneAndDelete").mockImplementationOnce(() => {
      throw new Error("The database is away");
    });
    expect(await leave(user)).toEqual({
      status: 500,
      body: { message: "Deleting your account failed, please try again." },
    });
    expect(await User.countDocuments()).toBe(1);
    expect(await Vehicle.countDocuments()).toBe(1);
  });
});

describe("a copy of your own data", () => {
  const copyFor = async (user: Account) => {
    const answer = await call(getOwnData, { user, session: { user: { id: user.id } } });
    expect(answer.status).toBe(200);
    // What arrives, not what was in memory.
    return JSON.parse(JSON.stringify(answer.body));
  };

  const place = { lat: -6.2, lng: 106.8 };
  const soon = new Date(Date.now() + 3_600_000);

  /** One of everything that the app can keep about somebody. */
  const leaveTraces = async (user: Types.ObjectId, station: Types.ObjectId) => {
    const vehicle = await makeVehicle(user, { name: "Blue car" });
    const ticket = await makeTicket(user, station, { vehicle: vehicle._id });
    await ChargingHistory.create({
      user,
      station,
      ticketId: new Types.ObjectId(),
      endedAt: new Date("2026-12-01T00:00:00Z"),
      outcome: "COMPLETED",
      deliveredKwh: 12,
    });
    await Trip.create({
      user,
      name: "To Bandung",
      origin: place,
      destination: { lat: -6.9, lng: 107.6, label: "Bandung" },
      fullRangeKm: 400,
      feasible: true,
    });
    await Reservation.create({
      user,
      station,
      connectorType: "CCS2",
      startTime: soon,
      endTime: new Date(soon.getTime() + 3_600_000),
      notes: "Near the lift",
    });
    await StationReview.create({ user, station, rating: 4, comment: "Quiet" });
    await StationCheckIn.create({
      user,
      station,
      day: "2026-12-26",
      outcome: "WORKING",
      note: "Second floor",
      reportedFrom: place,
    });
    await StationWatch.create({ user, station, connectorTypes: ["CCS2"], expiresAt: soon });
    await PushSubscription.create({
      user,
      endpoint: `https://push.example.test/secret-${user}`,
      keys: { auth: "secret-auth", p256dh: "secret-p256dh" },
      expiresAt: soon,
    });
    await Payment.create({ user, ticket: ticket._id, station, amountIdr: 50_000, expiresAt: soon });
  };

  it("has one of everything, by the names of the stations, and nothing of others", async () => {
    const station = await makeStation({ name: "Mall Uji", address: "Jl. Uji 7" });
    const [user, other] = [await makeAccount({ name: "Sari" }), await makeAccount({ name: "Budi" })];
    await leaveTraces(user._id, station._id);
    await leaveTraces(other._id, station._id);

    const copy = await copyFor(user);

    const at = { id: station.id, name: "Mall Uji", address: "Jl. Uji 7" };
    expect(copy).toEqual({
      exportedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
      account: {
        id: user.id,
        name: "Sari",
        email: user.email,
        region: "Jakarta",
        role: "user",
        createdAt: user._id.getTimestamp().toISOString(),
        emailProvenAt: null,
        googleId: null,
        photo: null,
      },
      vehicles: [expect.objectContaining({ name: "Blue car", batteryPercent: 20 })],
      tickets: [expect.objectContaining({ station: at, ticketKwh: 20 })],
      chargingHistory: [expect.objectContaining({ station: at, deliveredKwh: 12 })],
      reservations: [expect.objectContaining({ station: at, notes: "Near the lift" })],
      trips: [expect.objectContaining({ name: "To Bandung", origin: expect.objectContaining(place) })],
      reviews: [expect.objectContaining({ station: at, rating: 4, comment: "Quiet" })],
      conditionReports: [
        expect.objectContaining({ station: at, note: "Second floor", reportedFrom: place }),
      ],
      stationsWaitedFor: [expect.objectContaining({ station: at, connectorTypes: ["CCS2"] })],
      notificationDevices: [expect.objectContaining({ service: "push.example.test" })],
      payments: [expect.objectContaining({ station: at, amountIdr: 50_000 })],
    });
    expect(JSON.stringify(copy)).not.toContain(other.id);
  });

  it("leaves out what only the server needs", async () => {
    const station = await makeStation();
    const user = await makeAccount();
    await leaveTraces(user._id, station._id);
    const text = JSON.stringify(await copyFor(user));
    expect(text).not.toContain(hash);
    expect(text).not.toMatch(/secret|password|__v|_id|reservationSeq/);
  });

  it("has the photo in it, as long as there is one", async () => {
    const image = "uploads/images/2026/12/me.png";
    const read = jest.spyOn(promises, "readFile").mockResolvedValueOnce(Buffer.from("photo"));
    const user = await makeAccount({ image });
    expect((await copyFor(user)).account.photo).toBe(
      `data:image/png;base64,${Buffer.from("photo").toString("base64")}`,
    );
    expect(read).toHaveBeenCalledWith(path.resolve(image));

    read.mockRejectedValueOnce(Object.assign(new Error("gone"), { code: "ENOENT" }));
    expect((await copyFor(user)).account.photo).toBeNull();
  });

  it("is fine for somebody who has not done anything yet", async () => {
    const copy = await copyFor(await makeAccount());
    expect(copy.vehicles).toEqual([]);
    expect(copy.tickets).toEqual([]);
  });

  // Whoever adds a collection decides here what somebody gets to see of it. Deleting an
  // account has to know about it as well: services/delete-account.ts.
  it("knows every collection that belongs to somebody", () => {
    const belongsToSomebody = Object.values(mongoose.models).filter((model) =>
      Object.values(model.schema.paths).some(({ options }) => options.ref === "User"),
    );
    expect(belongsToSomebody.map(({ modelName }) => modelName).sort()).toEqual(
      Object.values(KEPT_ABOUT_SOMEBODY)
        .map(({ model }) => model.modelName)
        .sort(),
    );
  });
});
