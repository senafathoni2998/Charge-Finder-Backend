import { startCharging } from "../start-charging";
import Station from "../../../../models/station";
import ChargingTicket from "../../../../models/charging-ticket";
import Vehicle from "../../../../models/vehicle";
import { adjustStationConnectorAvailability } from "../../../../services/charging-ticket-service";

// The timing is real, only what reaches the database or a socket is replaced.
jest.mock("../../../../services/charging-ticket-service", () => ({
  ...jest.requireActual("../../../../services/charging-ticket-service"),
  adjustStationConnectorAvailability: jest.fn(),
  buildChargingTicketPayload: jest.fn(),
  setVehicleChargingStatus: jest.fn(),
}));
jest.mock("../../../../realtime/charging-progress", () => ({
  broadcastChargingProgress: jest.fn(),
  buildChargingProgressKey: jest.fn(),
  clearChargingProgressTimer: jest.fn(),
  ensureChargingProgressTimer: jest.fn(),
}));

const HALF_OF_A_NORMAL_CHARGE_MS = (7 * 60 * 1000) / 2;

/** Starts a 30 kWh ticket for a car with a 60 kWh battery at this level. */
const start = async (batteryPercent?: number) => {
  const ticket: Record<string, any> = {
    id: "ticket-1",
    connectorType: "CCS2",
    chargingSpeed: "NORMAL",
    ticketKwh: 30,
    save: jest.fn().mockResolvedValue(undefined),
    set: (key: string, value: unknown) => {
      ticket[key] = value;
    },
  };
  const vehicle = { _id: "vehicle-1", batteryPercent, batteryCapacity: 60 };

  jest
    .spyOn(ChargingTicket, "findOne")
    // No session at another station, then the ticket for this one.
    .mockReturnValueOnce({ select: async () => null } as any)
    .mockReturnValueOnce({ sort: async () => ticket } as any);
  const claimPort = jest
    .spyOn(ChargingTicket, "findOneAndUpdate")
    .mockResolvedValue({} as any);
  jest.spyOn(Station, "findById").mockResolvedValue({
    connectors: [{ type: "CCS2", powerKW: 50 }],
  } as any);
  // Awaited as it is for the chosen car, and read again with lean() while its
  // level is unknown.
  jest
    .spyOn(Vehicle, "findOne")
    .mockReturnValue(
      Object.assign(Promise.resolve(vehicle), { lean: async () => vehicle }) as any
    );
  (adjustStationConnectorAvailability as jest.Mock).mockResolvedValue({
    ok: true,
  });

  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();
  await startCharging(
    {
      body: { stationId: "station-1", vehicleId: "vehicle-1" },
      user: { id: "user-1" },
    } as any,
    res as any,
    next
  );
  return { ticket, res, next, claimPort };
};

describe("startCharging", () => {
  afterEach(() => jest.restoreAllMocks());

  it("charges from the level the car is at", async () => {
    const { ticket, res } = await start(20);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(ticket.chargingDurationMs).toBe(HALF_OF_A_NORMAL_CHARGE_MS);
    expect(ticket.startingBatteryPercent).toBe(20);
    expect(ticket.targetBatteryPercent).toBe(70);
  });

  it("takes as long as the ticket's kWh need when the level is unknown", async () => {
    const { ticket, res } = await start(undefined);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(ticket.chargingDurationMs).toBe(HALF_OF_A_NORMAL_CHARGE_MS);
    expect(ticket.startingBatteryPercent).toBeUndefined();
    expect(ticket.targetBatteryPercent).toBeUndefined();
  });

  it("turns a full car away before the ticket or a port is used", async () => {
    const { ticket, res, next, claimPort } = await start(100);

    expect(res.status).not.toHaveBeenCalled();
    expect(next.mock.calls[0][0]).toMatchObject({
      code: 409,
      message: "This vehicle's battery is already full.",
    });
    expect(claimPort).not.toHaveBeenCalled();
    expect(adjustStationConnectorAvailability).not.toHaveBeenCalled();
    expect(ticket.save).not.toHaveBeenCalled();
  });
});
