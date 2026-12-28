import type { Types } from "mongoose";

import { getMyReservations } from "../controllers/reservation-controllers";
import {
  deleteStation,
  startCharging,
} from "../controllers/station-controllers";
import ChargingTicket from "../models/charging-ticket";
import Reservation from "../models/reservation";
import Station from "../models/station";
import {
  afterNextRead,
  call,
  makeCharging,
  makeStation,
  makeTicket,
  makeUser,
  makeVehicle,
  useTestDatabase,
} from "./helpers";

useTestDatabase();

const HOUR = 3_600_000;
type Station = Awaited<ReturnType<typeof makeStation>>;

const remove = (station: Station) =>
  call(deleteStation, { body: { stationId: String(station._id) } });

const reserve = async (station: Station, startsInHours: number, by?: { _id: Types.ObjectId }) => {
  const startTime = new Date(Date.now() + startsInHours * HOUR);
  return Reservation.create({
    user: (by ?? (await makeUser()))._id,
    station: station._id,
    connectorType: "CCS2",
    startTime,
    endTime: new Date(startTime.getTime() + HOUR),
  });
};
const statusOf = async ({ _id }: { _id: unknown }) =>
  (await Reservation.findById(_id).lean())?.status;

// Their screen, their receipt and the button to stop would go with it.
it("does not take a station away from somebody who is charging there", async () => {
  const station = await makeStation();
  const booked = await reserve(station, 24);
  await makeCharging(station._id);

  expect(await remove(station)).toMatchObject({
    status: 409,
    body: { message: expect.stringMatching(/^Somebody is charging at this station/) },
  });
  expect(await Station.exists({ _id: station._id })).not.toBeNull();
  expect(await statusOf(booked)).toBe("ACTIVE");
});

// Otherwise all that is left of it is an hour at "unknown".
it("keeps the name for those who had booked there", async () => {
  const station = await makeStation({ name: "Senayan Hub" });
  const user = await makeUser();
  const booked = [await reserve(station, 24, user), await reserve(station, -24, user)];
  await remove(station);

  const { body } = await call(getMyReservations, { user });
  expect(body.reservations).toEqual(
    booked.map(({ _id }) =>
      expect.objectContaining({
        id: String(_id),
        station: { id: null, name: "Senayan Hub" },
      }),
    ),
  );
});

it("does not mind who charges elsewhere, or charged there before", async () => {
  const [station, other] = [await makeStation(), await makeStation()];
  await makeCharging(other._id);
  await makeCharging(station._id, { chargingStatus: "COMPLETED" });
  expect(await remove(station)).toMatchObject({ status: 200 });
});

// Left active, it would keep them from booking that hour anywhere else.
it("cancels what is still booked there, and nothing else", async () => {
  const [station, other] = [await makeStation(), await makeStation()];
  const [coming, now, past, elsewhere] = [
    await reserve(station, 24),
    await reserve(station, -0.5),
    await reserve(station, -24),
    await reserve(other, 24),
  ];

  expect(await remove(station)).toMatchObject({ status: 200 });
  expect(await Station.exists({ _id: station._id })).toBeNull();
  expect(await Promise.all([coming, now, past, elsewhere].map(statusOf))).toEqual([
    "CANCELLED",
    "CANCELLED",
    "ACTIVE",
    "ACTIVE",
  ]);
});

describe("while somebody starts to charge there", () => {
  const visit = async () => {
    const station = await makeStation();
    const user = await makeUser();
    const vehicle = await makeVehicle(user._id);
    await makeTicket(user._id, station._id);
    const start = () =>
      call(startCharging, {
        user,
        body: { stationId: String(station._id), vehicleId: String(vehicle._id) },
      });
    const isCharging = async () =>
      Boolean(await ChargingTicket.exists({ user: user._id, chargingStatus: "IN_PROGRESS" }));
    return { station, start, isCharging };
  };
  const isThere = async (station: Station) =>
    Boolean(await Station.exists({ _id: station._id }));

  afterEach(() => jest.restoreAllMocks());

  it("stays when they were just in time", async () => {
    const { station, start, isCharging } = await visit();
    let started;
    afterNextRead(ChargingTicket, "findOne", async () => {
      started = await start();
    });

    expect(await remove(station)).toMatchObject({ status: 409 });
    expect(started).toMatchObject({ status: 200 });
    expect([await isThere(station), await isCharging()]).toEqual([true, true]);
  });

  it("is gone when they were just too late", async () => {
    const { station, start, isCharging } = await visit();
    let removed;
    afterNextRead(Station, "findById", async () => {
      removed = await remove(station);
    });

    expect(await start()).toMatchObject({ status: 404 });
    expect(removed).toMatchObject({ status: 200 });
    expect([await isThere(station), await isCharging()]).toEqual([false, false]);
  });
});
