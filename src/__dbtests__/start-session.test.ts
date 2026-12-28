import ChargingTicket from "../models/charging-ticket";
import Station from "../models/station";
import Vehicle from "../models/vehicle";
import { startCharging } from "../controllers/station/charging/start-charging";
import {
  call,
  connector,
  makeCharging,
  makeStation,
  makeTicket,
  makeUser,
  makeVehicle,
  portsOf,
  useTestDatabase,
} from "./helpers";

useTestDatabase();

const BUSY_HERE = "You already have a charging session in progress at this station.";
const BUSY_ELSEWHERE =
  "You already have a charging session in progress at another station.";

/** Somebody with a car and an unused ticket. */
const setUp = async ({
  station: stationOver = {},
  vehicle: vehicleOver = {},
  ticket: ticketOver = {},
}: Record<string, Record<string, unknown>> = {}) => {
  const user = await makeUser();
  const station = await makeStation(stationOver);
  const vehicle = await makeVehicle(user._id, vehicleOver);
  const ticket = await makeTicket(user._id, station._id, ticketOver);
  const start = (body: Record<string, unknown> = {}, at = station) =>
    call(startCharging, {
      user,
      body: { stationId: at.id, vehicleId: vehicle.id, connectorType: "CCS2", ...body },
    });
  return { user, station, vehicle, ticket, start };
};

const running = (user: { id: string }) =>
  ChargingTicket.countDocuments({ user: user.id, chargingStatus: "IN_PROGRESS" });

describe("starting a charging session", () => {
  it("takes the ticket, one port and the car together", async () => {
    const { station, vehicle, ticket, start } = await setUp();

    const { status, body } = await start();

    expect(status).toBe(200);
    expect(body.ticket).toMatchObject({
      id: ticket.id,
      chargingStatus: "IN_PROGRESS",
      startingBatteryPercent: 20,
    });
    expect(await portsOf(station._id)).toEqual(["CCS2 3/4", "Type2 4/4", "CHAdeMO 4/4"]);
    expect((await Vehicle.findById(vehicle._id).lean())?.chargingStatus).toBe("CHARGING");
  });

  it("happens once when it is asked for eight times at once", async () => {
    const { user, station, start } = await setUp();

    const answers = await Promise.all(Array.from({ length: 8 }, () => start()));

    expect(answers.map(({ status }) => status).sort()).toEqual([200, ...Array(7).fill(409)]);
    expect(answers.find(({ status }) => status === 409)?.body.message).toBe(BUSY_HERE);
    expect(await running(user)).toBe(1);
    expect((await portsOf(station._id))?.[0]).toBe("CCS2 3/4");
  });

  it("is refused while another one runs at the same station", async () => {
    const { user, station, start } = await setUp();
    await start();
    await makeTicket(user._id, station._id, { connectorType: "Type2" });

    const again = await start({ connectorType: "Type2" });

    expect(again).toEqual({ status: 409, body: { message: BUSY_HERE } });
    expect(await portsOf(station._id)).toEqual(["CCS2 3/4", "Type2 4/4", "CHAdeMO 4/4"]);
  });

  it("happens at one of two stations asked at once", async () => {
    const { user, station, start } = await setUp();
    const other = await makeStation();
    await makeTicket(user._id, other._id);

    const answers = await Promise.all([start(), start({}, other)]);

    expect(answers.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(answers.find(({ status }) => status === 409)?.body.message).toBe(BUSY_ELSEWHERE);
    expect(await running(user)).toBe(1);
    const free = [(await portsOf(station._id))?.[0], (await portsOf(other._id))?.[0]];
    expect(free.sort()).toEqual(["CCS2 3/4", "CCS2 4/4"]);
  });

  // The checks above are in our own code. This one is in the database, for whatever
  // gets past them.
  it("cannot be written twice for one account", async () => {
    const station = await makeStation();
    const { user } = await makeCharging(station._id);

    await expect(
      makeTicket(user._id, station._id, { chargingStatus: "IN_PROGRESS" }),
    ).rejects.toMatchObject({ code: 11000 });
  });

  it("does not stop two people from charging at one station", async () => {
    const station = await makeStation();

    await makeCharging(station._id);
    await makeCharging(station._id);

    expect(await ChargingTicket.countDocuments({ chargingStatus: "IN_PROGRESS" })).toBe(2);
  });

  it("leaves the ticket and the car as they were when every port is taken", async () => {
    const { station, vehicle, ticket, start } = await setUp({
      station: { connectors: [connector("CCS2", 0), connector("Type2", 4)] },
    });

    expect(await start()).toEqual({
      status: 409,
      body: { message: "No available ports for the selected connector type." },
    });

    expect(await ChargingTicket.findById(ticket._id).lean()).toMatchObject({
      chargingStatus: "NOT_STARTED",
      portReserved: false,
    });
    expect((await Vehicle.findById(vehicle._id).lean())?.chargingStatus).toBe("IDLE");
    expect(await portsOf(station._id)).toEqual(["CCS2 0/4", "Type2 4/4"]);
  });

  it("does not work with a cancelled ticket", async () => {
    const { start } = await setUp({ ticket: { status: "CANCELLED" } });

    expect(await start()).toEqual({
      status: 404,
      body: { message: "Active ticket not found." },
    });
  });

  it("is refused at a station that is offline, and keeps the ticket", async () => {
    const { station, ticket, start } = await setUp();
    await Station.updateOne({ _id: station._id }, { status: "OFFLINE" });

    expect(await start()).toEqual({
      status: 409,
      body: { message: "This station is offline." },
    });
    expect((await ChargingTicket.findById(ticket._id).lean())?.chargingStatus).toBe(
      "NOT_STARTED",
    );
  });

  it("needs a plug that is on the car", async () => {
    const { station, start } = await setUp({ ticket: { connectorType: "CHAdeMO" } });

    expect(await start({ connectorType: "CHAdeMO" })).toEqual({
      status: 422,
      body: { message: "This vehicle doesn't have the selected connector." },
    });
    expect((await portsOf(station._id))?.[2]).toBe("CHAdeMO 4/4");
  });

  it("allows any plug for a car that does not say which it has", async () => {
    const { start } = await setUp({ vehicle: { connector_type: [] } });

    expect((await start({ connectorType: "CHAdeMO" })).status).toBe(200);
  });

  it.each([
    ["the car's own", { vehicle: undefined }],
    ["the ticket's", {}],
  ])("uses %s car when none is named", async (_which, over) => {
    const { user, vehicle, ticket, start } = await setUp();
    if (!("vehicle" in over)) {
      await makeVehicle(user._id, { name: "Active" });
      await Vehicle.updateOne({ _id: vehicle._id }, { active: false });
      await ChargingTicket.updateOne({ _id: ticket._id }, { vehicle: vehicle._id });
    }

    const { body } = await start({ vehicleId: undefined });

    expect(body.ticket.vehicleInfo.id).toBe(vehicle.id);
  });

  it("does not work with somebody else's car", async () => {
    const { start } = await setUp();
    const stranger = await makeUser();
    const car = await makeVehicle(stranger._id);

    expect((await start({ vehicleId: car.id })).status).toBe(404);
  });
});

const HALF_OF_A_NORMAL_CHARGE_MS = (7 * 60 * 1000) / 2;

// 30 kWh is half of the car's 60 kWh battery.
describe("how long a session takes", () => {
  it("follows from the level the car is at", async () => {
    const { start } = await setUp({ ticket: { ticketKwh: 30 } });

    expect((await start()).body.ticket).toMatchObject({
      chargingDurationMs: HALF_OF_A_NORMAL_CHARGE_MS,
      startingBatteryPercent: 20,
      targetBatteryPercent: 70,
    });
  });

  it("follows from the ticket's kWh when the level is unknown", async () => {
    const { ticket, start } = await setUp({
      ticket: { ticketKwh: 30 },
      vehicle: { batteryPercent: undefined },
    });

    await start();

    const saved = await ChargingTicket.findById(ticket._id).lean();
    expect(saved?.chargingDurationMs).toBe(HALF_OF_A_NORMAL_CHARGE_MS);
    expect(saved).not.toHaveProperty("startingBatteryPercent");
    expect(saved).not.toHaveProperty("targetBatteryPercent");
  });

  it.each([
    ["kept when the session gets that far", 60, 60],
    ["lowered to where the session ends", 95, 70],
    ["left out when nobody asked for it", undefined, null],
  ])("a reminder is %s", async (_what, notifyAtPercent, saved) => {
    const { ticket, start } = await setUp({ ticket: { ticketKwh: 30 } });

    await start({ notifyAtPercent });

    expect((await ChargingTicket.findById(ticket._id).lean())?.notifyAtPercent).toBe(saved);
  });

  // The driver gives the battery level, the size of the ticket and of the battery. Each
  // of them could end a session at once, and with that open the reviews of the station.
  it.each([
    ["the battery is almost full", { batteryPercent: 99 }, {}],
    ["the ticket is tiny", {}, { ticket: { ticketKwh: 0.1 } }],
    ["the battery is huge", {}, { vehicle: { batteryCapacity: 100_000 } }],
    [
      "the ticket is tiny and the level unknown",
      {},
      { ticket: { ticketKwh: 0.1 }, vehicle: { batteryPercent: undefined } },
    ],
  ])("is never less than half a minute (%s)", async (_why, body, over) => {
    const { start } = await setUp(over);

    const answer = await start(body);

    expect(answer.status).toBe(200);
    expect(answer.body.ticket.chargingDurationMs).toBe(30_000);
  });
});

describe("the battery level given when starting", () => {
  it("is where the session starts, and is kept for the car", async () => {
    const { vehicle, start } = await setUp({
      vehicle: { batteryPercent: undefined },
    });

    const { status, body } = await start({ batteryPercent: 35 });

    expect(status).toBe(200);
    expect(body.ticket).toMatchObject({ startingBatteryPercent: 35, batteryPercentage: 35 });
    expect(await Vehicle.findById(vehicle._id).lean()).toMatchObject({
      batteryPercent: 35,
      batteryStatus: "LOW",
      chargingStatus: "CHARGING",
    });
  });

  // Cars added before the level could be unknown were all saved at 100%.
  it("puts a car right that was wrongly saved as full", async () => {
    const { start } = await setUp({ vehicle: { batteryPercent: 100 } });

    expect(await start()).toEqual({
      status: 409,
      body: { message: "This vehicle's battery is already full." },
    });
    expect((await start({ batteryPercent: 60 })).status).toBe(200);
  });

  it("is not kept when the session could not start", async () => {
    const { vehicle, start } = await setUp({
      station: { connectors: [connector("CCS2", 0)] },
    });

    expect((await start({ batteryPercent: 90 })).status).toBe(409);
    expect((await Vehicle.findById(vehicle._id).lean())?.batteryPercent).toBe(20);
  });

  it.each([undefined, null])("may be left out (%s)", async (batteryPercent) => {
    const { start } = await setUp({ vehicle: { batteryPercent: undefined } });

    const { status, body } = await start({ batteryPercent });

    expect(status).toBe(200);
    expect(body.ticket.batteryPercentage).toBeUndefined();
  });
});
