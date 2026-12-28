import ChargingHistory from "../models/charging-history";
import ChargingTicket from "../models/charging-ticket";
import User from "../models/user";
import Vehicle from "../models/vehicle";
import { cancelCharging } from "../controllers/station/charging/cancel-charging";
import { completeCharging } from "../controllers/station/charging/complete-charging";
import { updateStation } from "../controllers/station-controllers";
import {
  adjustStationConnectorAvailability,
  finalizeChargingTicket,
} from "../services/charging-ticket-service";
import {
  call,
  connector,
  makeCharging,
  makeStation,
  makeVehicle,
  portsOf,
  useTestDatabase,
} from "./helpers";

useTestDatabase();

const ending = (ticket: { id: string }) => ({
  ticketSnapshot: { id: ticket.id, progressPercent: 100 },
  outcome: "COMPLETED" as const,
  endedAt: new Date(),
  vehicleBatteryPercent: 53,
});

describe("ending a charging session", () => {
  // Both write to the same station, so one of the two transactions has to start over.
  it("works for two people at one station in the same moment", async () => {
    for (let round = 0; round < 8; round += 1) {
      const station = await makeStation();
      const people = [await makeCharging(station._id), await makeCharging(station._id)];

      const answers = await Promise.all(
        people.map(({ user }) =>
          call(cancelCharging, { user, body: { stationId: station.id } }),
        ),
      );

      expect(answers.map(({ status }) => status)).toEqual([200, 200]);
      expect((await portsOf(station._id))?.[0]).toBe("CCS2 4/4");
    }
  });

  it("happens once when the timer and the Stop button meet", async () => {
    const station = await makeStation();
    const { user, vehicle, ticket } = await makeCharging(station._id);

    const ended = await Promise.all([
      finalizeChargingTicket(ticket.id, user.id, ending(ticket)),
      finalizeChargingTicket(ticket.id, user.id, ending(ticket)),
    ]);

    expect(ended.sort()).toEqual([false, true]);
    expect(await ChargingHistory.countDocuments({ ticketId: ticket._id })).toBe(1);
    expect((await portsOf(station._id))?.[0]).toBe("CCS2 4/4");
    expect(await Vehicle.findById(vehicle._id).lean()).toMatchObject({
      chargingStatus: "IDLE",
      batteryPercent: 53,
    });
    expect((await User.findById(user._id).lean())?.tickets).toEqual([]);
  });

  it("leaves everything alone when that session is already gone", async () => {
    const station = await makeStation();
    const { user, ticket } = await makeCharging(station._id);
    const other = await makeVehicle(user._id, { chargingStatus: "CHARGING" });
    await ChargingTicket.deleteOne({ _id: ticket._id });

    expect(await finalizeChargingTicket(ticket.id, user.id, ending(ticket))).toBe(false);

    expect((await Vehicle.findById(other._id).lean())?.chargingStatus).toBe("CHARGING");
    expect(await ChargingHistory.countDocuments()).toBe(0);
    expect((await portsOf(station._id))?.[0]).toBe("CCS2 3/4");
  });

  // Every write has to fail together, or the port is gone for good.
  it("changes nothing at all when one of the writes fails", async () => {
    const station = await makeStation();
    const { user, vehicle, ticket } = await makeCharging(station._id);
    const save = jest
      .spyOn(ChargingHistory.prototype, "save")
      .mockRejectedValueOnce(new Error("disk full"));

    await expect(
      finalizeChargingTicket(ticket.id, user.id, ending(ticket)),
    ).rejects.toThrow("disk full");
    save.mockRestore();

    expect(await ChargingTicket.countDocuments({ _id: ticket._id })).toBe(1);
    expect((await User.findById(user._id).lean())?.tickets).toHaveLength(1);
    expect((await portsOf(station._id))?.[0]).toBe("CCS2 3/4");
    expect((await Vehicle.findById(vehicle._id).lean())?.chargingStatus).toBe("CHARGING");
  });

  // An admin took one of the two ports away while both were in use. The first one to stop
  // then left a free port behind, with the other car still on it.
  it("gives back no port that somebody else still uses", async () => {
    const station = await makeStation({ connectors: [connector("CCS2", 2, 2)] });
    const [first, second] = [await makeCharging(station._id), await makeCharging(station._id)];
    await call(updateStation, {
      body: { stationId: station.id, connectors: [connector("CCS2", 0, 1)] },
    });

    await finalizeChargingTicket(first.ticket.id, first.user.id, ending(first.ticket));
    expect(await portsOf(station._id)).toEqual(["CCS2 0/1"]);
    await finalizeChargingTicket(second.ticket.id, second.user.id, ending(second.ticket));
    expect(await portsOf(station._id)).toEqual(["CCS2 1/1"]);
  });

  it("gives no port back for a ticket that never had one", async () => {
    const station = await makeStation({ connectors: [connector("CCS2", 2)] });
    const { user, ticket } = await makeCharging(station._id, { portReserved: false });

    await finalizeChargingTicket(ticket.id, user.id, ending(ticket));

    expect(await portsOf(station._id)).toEqual(["CCS2 1/4"]);
  });

  it("frees whichever car was charging when the ticket names none", async () => {
    const station = await makeStation();
    const { user, vehicle, ticket } = await makeCharging(station._id, { vehicle: undefined });

    await finalizeChargingTicket(ticket.id, user.id, ending(ticket));

    expect((await Vehicle.findById(vehicle._id).lean())?.chargingStatus).toBe("IDLE");
  });

  // Older versions wrote the history first and could fail after it.
  it("still ends when its history was already written", async () => {
    const station = await makeStation();
    const { user, ticket } = await makeCharging(station._id);
    await ChargingHistory.create({
      user: user._id,
      ticketId: ticket._id,
      endedAt: new Date(0),
      outcome: "CANCELLED",
    });

    expect(await finalizeChargingTicket(ticket.id, user.id, ending(ticket))).toBe(true);

    expect(await ChargingTicket.countDocuments()).toBe(0);
    expect(await ChargingHistory.find().lean()).toMatchObject([{ outcome: "CANCELLED" }]);
  });

  it("answers 404 to a second Stop", async () => {
    const station = await makeStation();
    const { user } = await makeCharging(station._id);
    const stop = () => call(cancelCharging, { user, body: { stationId: station.id } });

    const statuses = (await Promise.all([stop(), stop()])).map(({ status }) => status);

    expect(statuses.sort()).toEqual([200, 404]);
    expect((await portsOf(station._id))?.[0]).toBe("CCS2 4/4");
  });
});

describe("saying that a session is complete", () => {
  const complete = (user: { _id: never }, stationId: string, body = {}) =>
    call(completeCharging, { user, body: { stationId, ...body } });

  // A finished session is what allows a review, so this was a way to rate a station
  // without charging there.
  it("does not make it so before its time", async () => {
    const station = await makeStation();
    const { user, ticket } = await makeCharging(station._id);

    expect(await complete(user as never, station.id)).toEqual({
      status: 409,
      body: { message: "Charging is not finished yet." },
    });

    expect(await ChargingTicket.countDocuments({ _id: ticket._id })).toBe(1);
    expect(await ChargingHistory.countDocuments()).toBe(0);
    expect((await portsOf(station._id))?.[0]).toBe("CCS2 3/4");
  });

  it("works once its time is up", async () => {
    const station = await makeStation();
    const { user } = await makeCharging(station._id, { startedAt: new Date(0) });

    expect((await complete(user as never, station.id)).status).toBe(200);
    expect(await ChargingHistory.find().lean()).toMatchObject([
      { outcome: "COMPLETED", progressPercent: 100, batteryPercentage: 53 },
    ]);
  });

  it("can still stop it early", async () => {
    const station = await makeStation();
    const { user } = await makeCharging(station._id);

    expect((await complete(user as never, station.id, { cancel: true })).status).toBe(200);
    expect(await ChargingHistory.find().lean()).toMatchObject([
      { outcome: "CANCELLED", progressPercent: 20 },
    ]);
  });
});

describe("giving a port back", () => {
  it("never makes more ports free than there are", async () => {
    const station = await makeStation();

    await adjustStationConnectorAvailability(station.id, "CCS2", 1);

    expect((await portsOf(station._id))?.[0]).toBe("CCS2 4/4");
  });

  it("goes to the connector of that type that has one missing", async () => {
    const station = await makeStation({
      connectors: [connector("CCS2", 2, 2), connector("Type2", 1, 2), connector("CCS2", 0, 1)],
    });

    await adjustStationConnectorAvailability(station.id, "CCS2", 1);

    expect(await portsOf(station._id)).toEqual(["CCS2 2/2", "Type2 1/2", "CCS2 1/1"]);
  });
});
