import { deleteUser, getUsers, updateUser } from "../controllers/admin-controllers";
import {
  cancelReservation,
  createReservation,
  getAvailability,
  getMyReservations,
} from "../controllers/reservation-controllers";
import Reservation from "../models/reservation";
import Station from "../models/station";
import User from "../models/user";
import Vehicle from "../models/vehicle";
import { findNearbyStations } from "../services/nearby-stations";
import {
  afterNextRead,
  call,
  connector,
  makeStation,
  makeUser,
  makeVehicle,
  useTestDatabase,
} from "./helpers";

useTestDatabase();

type Person = Awaited<ReturnType<typeof makeUser>>;
type Place = Awaited<ReturnType<typeof makeStation>>;

// Tomorrow, on a day that starts at 0.
const tomorrow = Date.now() + 24 * 60 * 60 * 1000;
const at = (hour: number) => new Date(tomorrow + hour * 60 * 60 * 1000);

const reserve = (
  user: Person,
  station: Place,
  [from, to]: [number, number] = [10, 11],
  body: Record<string, unknown> = {},
) =>
  call(createReservation, {
    user,
    body: {
      stationId: station.id,
      connectorType: "CCS2",
      startTime: at(from),
      endTime: at(to),
      ...body,
    },
  });

const people = (count: number) =>
  Promise.all(Array.from({ length: count }, () => makeUser()));

describe("reserving a slot", () => {
  it("keeps it for this person", async () => {
    const user = await makeUser();
    const vehicle = await makeVehicle(user._id);
    const station = await makeStation();

    const { status, body } = await reserve(user, station, [10, 11], {
      vehicleId: vehicle.id,
      notes: "Near the gate",
    });

    expect(status).toBe(201);
    expect(body.reservation).toMatchObject({
      station: { id: station.id, name: station.name, address: station.address },
      vehicle: { id: vehicle.id, name: "Car" },
      connectorType: "CCS2",
      startTime: at(10),
      endTime: at(11),
      status: "ACTIVE",
      notes: "Near the gate",
    });
    expect(await Reservation.countDocuments({ user: user._id })).toBe(1);
  });

  // Everybody counted before anybody had saved.
  it("gives out no more slots than there are ports when many book at once", async () => {
    const station = await makeStation({ connectors: [connector("CCS2", 6, 6)] });
    const users = await people(8);

    const answers = await Promise.all(users.map((user) => reserve(user, station)));

    expect(answers.map(({ status }) => status).sort()).toEqual([
      ...Array(6).fill(201),
      ...Array(2).fill(409),
    ]);
    expect(answers.find(({ status }) => status === 409)?.body.message).toBe(
      "No CCS2 ports are available for the selected time.",
    );
    expect(await Reservation.countDocuments({ station: station._id })).toBe(6);
  });

  it("does so once when somebody taps twice", async () => {
    const [user, station] = [await makeUser(), await makeStation()];

    const answers = await Promise.all([reserve(user, station), reserve(user, station)]);

    expect(answers.map(({ status }) => status).sort()).toEqual([201, 409]);
    expect(answers.find(({ status }) => status === 409)?.body.message).toBe(
      "You already have a reservation during this time window.",
    );
  });

  // Neither saw the other one, because they are about different stations.
  it("does so once when somebody books at two stations at the same moment", async () => {
    const [user, here, there] = [await makeUser(), await makeStation(), await makeStation()];

    const answers = await Promise.all([reserve(user, here), reserve(user, there)]);

    expect(answers.map(({ status }) => status).sort()).toEqual([201, 409]);
  });

  // They were added up, although nobody needs both at the same time.
  it("takes one port for slots that follow each other", async () => {
    const station = await makeStation({ connectors: [connector("CCS2", 2, 2)] });
    const [first, second, third] = await people(3);
    await reserve(first, station, [10, 11]);
    await reserve(first, station, [11, 12]);

    expect((await reserve(second, station, [10, 12])).status).toBe(201);
    expect((await reserve(third, station, [11, 12])).status).toBe(409);
  });

  // Only the first row was counted.
  it("counts every row of the same plug", async () => {
    const station = await makeStation({
      connectors: [connector("CCS2", 1, 1, 50), connector("CCS2", 1, 1, 150)],
    });
    const users = await people(3);

    const answers = [];
    for (const user of users) answers.push((await reserve(user, station)).status);
    expect(answers).toEqual([201, 201, 409]);
  });

  it.each([
    ["the station is offline", { status: "OFFLINE" }, {}, 409, "This station is offline."],
    [
      "the station does not have the plug",
      { connectors: [connector("Type2", 4)] },
      {},
      422,
      "This station has no CCS2 connector.",
    ],
    [
      "the car does not have the plug",
      {},
      { connector_type: ["Type2"] },
      422,
      "This vehicle doesn't have the selected connector.",
    ],
  ])("is refused when %s", async (_why, place, car, status, message) => {
    const user = await makeUser();
    const vehicle = await makeVehicle(user._id, car);
    const station = await makeStation(place);

    expect(await reserve(user, station, [10, 11], { vehicleId: vehicle.id })).toEqual({
      status,
      body: { message },
    });
    expect(await Reservation.countDocuments()).toBe(0);
  });

  it("does not take the car of somebody else, or one that is gone", async () => {
    const [user, other] = await people(2);
    const vehicle = await makeVehicle(other._id);
    const station = await makeStation();

    const withCar = () => reserve(user, station, [10, 11], { vehicleId: vehicle.id });
    expect(await withCar()).toMatchObject({ status: 403 });
    await vehicle.deleteOne();
    expect(await withCar()).toMatchObject({ status: 404 });
  });

  it("is refused for a station that is gone", async () => {
    const [user, station] = [await makeUser(), await makeStation()];
    await station.deleteOne();
    expect(await reserve(user, station)).toEqual({
      status: 404,
      body: { message: "Station not found." },
    });
  });

  it("does not show how often a station was reserved, or by whom", async () => {
    const user = await makeUser();
    const station = await makeStation({
      location: { type: "Point", coordinates: [106.8, -6.2] },
    });
    await reserve(user, station);

    const [listed] = await findNearbyStations(station, 10, 1);
    expect(listed).toMatchObject({ name: station.name });
    expect(listed).not.toHaveProperty("reservationSeq");
    expect(await Station.findById(station._id).lean()).not.toHaveProperty("reservationSeq");
    const { body } = await call(getUsers, { query: {} });
    expect(body.users).toEqual([expect.objectContaining({ email: user.email })]);
    expect(body.users[0]).not.toHaveProperty("reservationSeq");
  });
});

describe("what is left of a station", () => {
  it("is what nobody needs at the busiest moment", async () => {
    const station = await makeStation({
      connectors: [connector("CCS2", 2, 2), connector("CCS2", 1, 1, 150)],
    });
    const [first, second] = await people(2);
    await reserve(first, station, [10, 11]);
    await reserve(first, station, [11, 12]);
    await reserve(second, station, [11, 13]);

    const left = async (from: number, to: number) =>
      (
        await call(getAvailability, {
          query: {
            stationId: station.id,
            connectorType: "CCS2",
            startTime: at(from).toISOString(),
            endTime: at(to).toISOString(),
          },
        })
      ).body;
    expect(await left(10, 11)).toMatchObject({ ports: 3, reserved: 1, available: 2 });
    expect(await left(10, 13)).toMatchObject({ ports: 3, reserved: 2, available: 1 });
    expect(await left(13, 14)).toMatchObject({ ports: 3, reserved: 0, available: 3 });
  });
});

// They kept ports from others, for somebody who cannot sign in.
describe("the reservations of somebody who is suspended", () => {
  afterEach(() => jest.restoreAllMocks());

  const setStatus = (user: Person, status: string) =>
    call(updateUser, { params: { userId: user.id }, body: { status } });

  const statusesOf = async (user: Person) =>
    (await Reservation.find({ user: user._id }).sort({ startTime: 1 }).lean()).map(
      ({ status }) => status,
    );

  it("make room for somebody else, for good", async () => {
    const station = await makeStation({ connectors: [connector("CCS2", 2, 2)] });
    const [user, other, waiting] = await people(3);
    await reserve(user, station);
    await reserve(other, station);
    expect((await reserve(waiting, station)).status).toBe(409);

    expect((await setStatus(user, "suspended")).status).toBe(200);

    expect((await reserve(waiting, station)).status).toBe(201);
    expect(await statusesOf(other)).toEqual(["ACTIVE"]);
    // Somebody else has the port by now.
    await setStatus(user, "active");
    expect(await statusesOf(user)).toEqual(["CANCELLED"]);
  });

  it("are cancelled when they are not over yet", async () => {
    const [user, station] = [await makeUser(), await makeStation()];
    const now = Date.now();
    for (const [from, to] of [[-3, -2], [-1, 1], [2, 3]]) {
      await Reservation.create({
        user: user._id,
        station: station._id,
        connectorType: "CCS2",
        startTime: now + from * 3_600_000,
        endTime: now + to * 3_600_000,
      });
    }

    await call(updateUser, { params: { userId: user.id }, body: { name: "Budi", status: "active" } });
    expect(await statusesOf(user)).toEqual(["ACTIVE", "ACTIVE", "ACTIVE"]);

    await setStatus(user, "suspended");
    expect(await statusesOf(user)).toEqual(["ACTIVE", "CANCELLED", "CANCELLED"]);
  });

  it("stay when suspending fails", async () => {
    const [user, station] = [await makeUser(), await makeStation()];
    await reserve(user, station);
    jest.spyOn(Reservation, "updateMany").mockImplementation(() => {
      throw new Error("no database");
    });

    expect(await setStatus(user, "suspended")).toEqual({
      status: 500,
      body: { message: "Updating user failed, please try again." },
    });
    expect(await User.findById(user._id).lean()).toMatchObject({ status: "active" });
  });

  describe("at the very moment that they book", () => {
    const active = () => Reservation.countDocuments({ status: "ACTIVE" });

    it("are refused when that came first", async () => {
      const [user, station] = [await makeUser(), await makeStation()];
      const vehicle = await makeVehicle(user._id);
      afterNextRead(Vehicle, "findById", () => setStatus(user, "suspended"));

      expect(await reserve(user, station, [10, 11], { vehicleId: vehicle.id })).toEqual({
        status: 403,
        body: { message: "This account is suspended." },
      });
      expect(await active()).toBe(0);
    });

    // Both of them wait for a booking that is on its way.
    it.each([
      ["cancelled", (user: Person) => setStatus(user, "suspended")],
      [
        "deleted with their account",
        async (user: Person) =>
          call(deleteUser, {
            user: await makeUser({ role: "admin" }),
            params: { userId: user.id },
          }),
      ],
    ])("are %s when the booking came first", async (_what, end) => {
      const [user, station] = [await makeUser(), await makeStation()];
      let ending: ReturnType<typeof end> | undefined;
      afterNextRead(Reservation, "find", async () => {
        ending = end(user);
        await new Promise((resolve) => setTimeout(resolve, 100));
      });

      expect((await reserve(user, station)).status).toBe(201);
      expect((await ending)?.status).toBe(200);
      expect(await active()).toBe(0);
    });

    it("are refused for an account that was just deleted", async () => {
      const [user, station] = [await makeUser(), await makeStation()];
      await user.deleteOne();
      expect((await reserve(user, station)).status).toBe(401);
      expect(await active()).toBe(0);
    });
  });
});

describe("a person's reservations", () => {
  it("say which station it was after cancelling, and make room for somebody else", async () => {
    const station = await makeStation({ connectors: [connector("CCS2", 1, 1)] });
    const [user, other] = await people(2);
    const { reservation } = (await reserve(user, station)).body;
    expect((await reserve(other, station)).status).toBe(409);

    const answer = await call(cancelReservation, {
      user,
      params: { reservationId: reservation.id },
    });

    expect(answer.body.reservation).toMatchObject({
      status: "CANCELLED",
      station: { id: station.id, name: station.name, address: station.address },
    });
    expect((await reserve(other, station)).status).toBe(201);
  });

  it("say when the station has closed since", async () => {
    const [user, station] = [await makeUser(), await makeStation()];
    await reserve(user, station);
    const status = async () =>
      (await call(getMyReservations, { user, query: {} })).body.reservations[0].station.status;
    expect(await status()).toBe("AVAILABLE");

    await Station.updateOne({ _id: station._id }, { status: "OFFLINE" });
    expect(await status()).toBe("OFFLINE");
  });

  it("start with the next one when only those to come are asked for", async () => {
    const [user, station] = [await makeUser(), await makeStation()];
    for (const slot of [[14, 15], [10, 11], [12, 13]] as [number, number][]) {
      await reserve(user, station, slot);
    }
    const starts = async (query: Record<string, string>) =>
      (await call(getMyReservations, { user, query })).body.reservations.map(
        ({ startTime }: { startTime: Date }) => startTime,
      );

    expect(await starts({ upcoming: "true" })).toEqual([at(10), at(12), at(14)]);
    expect(await starts({})).toEqual([at(14), at(12), at(10)]);
  });
});
