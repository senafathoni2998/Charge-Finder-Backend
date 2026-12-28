// chargingTimers is an in-process Map, so a restart, redeploy or crash loses every
// progress timer. The ticket stays IN_PROGRESS forever: its reserved connector port
// is never released (only finalizeChargingTicket releases one), the vehicle stays
// CHARGING, and no history row is written. Nothing scanned for these on boot —
// ensureChargingProgressTimer is only reached from a request or a WS connect — so a
// user who never revisits that station page pinned the port permanently. A connector
// pinned at 0 locks out every other user, not just them.

jest.mock("../../models/charging-ticket", () => ({
  __esModule: true,
  default: { find: jest.fn() },
}));

jest.mock("../../services/charging-ticket-service", () => ({
  buildChargingTicketPayload: jest.fn().mockResolvedValue({ id: "t" }),
  calculateChargingProgressPercent: jest.fn(),
  finalizeChargingTicket: jest.fn().mockResolvedValue(true),
  resolveChargingDurationMsForTicket: jest.fn(),
  appendChargingBatteryPercentage: jest.fn((s) => ({ ...s, batteryPercentage: 100 })),
}));

jest.mock("../../realtime/charging-progress", () => ({
  ensureChargingProgressTimer: jest.fn(),
  broadcastChargingProgress: jest.fn(),
  buildChargingProgressKey: jest.fn(() => "key"),
}));

import { reconcileChargingTickets, STALE_SESSION_CEILING_MS } from "../reconcile-charging";

const ChargingTicket = require("../../models/charging-ticket").default;
const service = require("../../services/charging-ticket-service");
const realtime = require("../../realtime/charging-progress");

const buildTicket = (over: Record<string, unknown> = {}) => ({
  _id: { toString: () => "ticket-1" },
  id: "ticket-1",
  user: "user-1",
  station: "station-1",
  vehicle: "vehicle-1",
  chargingStatus: "IN_PROGRESS",
  startedAt: new Date(Date.now() - 60_000),
  toObject: () => ({ id: "ticket-1" }),
  ...over,
});

describe("reconcileChargingTickets", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    service.resolveChargingDurationMsForTicket.mockResolvedValue(600_000);
  });

  const findReturns = (tickets: unknown[]) => {
    ChargingTicket.find.mockReturnValue({
      lean: jest.fn().mockResolvedValue(tickets),
      then: undefined,
    });
    // The implementation may or may not use .lean(); support a plain promise too.
    ChargingTicket.find.mockReturnValue(
      Object.assign(Promise.resolve(tickets), {
        lean: () => Promise.resolve(tickets),
      })
    );
  };

  it("scans only sessions that claim to be in progress", async () => {
    findReturns([]);

    await reconcileChargingTickets();

    expect(ChargingTicket.find).toHaveBeenCalledWith(
      expect.objectContaining({ chargingStatus: "IN_PROGRESS" })
    );
  });

  it("finalizes a session whose elapsed time already completed it", async () => {
    service.calculateChargingProgressPercent.mockReturnValue(100);
    findReturns([buildTicket()]);

    const result = await reconcileChargingTickets();

    // Finalizing is what releases the reserved port and writes the history row.
    expect(service.finalizeChargingTicket).toHaveBeenCalledWith(
      "ticket-1",
      "user-1",
      expect.objectContaining({ outcome: "COMPLETED", vehicleBatteryPercent: 100 })
    );
    expect(realtime.ensureChargingProgressTimer).not.toHaveBeenCalled();
    expect(realtime.broadcastChargingProgress).toHaveBeenCalledTimes(1);
    expect(result.finalized).toBe(1);
  });

  it("says nothing about a session that somebody else just ended", async () => {
    service.calculateChargingProgressPercent.mockReturnValue(100);
    service.finalizeChargingTicket.mockResolvedValueOnce(false);
    findReturns([buildTicket()]);

    await reconcileChargingTickets();

    expect(realtime.broadcastChargingProgress).not.toHaveBeenCalled();
  });

  it("re-arms a timer for a session that is genuinely still running", async () => {
    service.calculateChargingProgressPercent.mockReturnValue(40);
    findReturns([buildTicket()]);

    const result = await reconcileChargingTickets();

    expect(realtime.ensureChargingProgressTimer).toHaveBeenCalled();
    expect(service.finalizeChargingTicket).not.toHaveBeenCalled();
    expect(result.rearmed).toBe(1);
  });

  // Without this, a ticket whose duration cannot be resolved — or whose progress
  // maths never reaches 100 — pins its connector port for the lifetime of the
  // deployment. The ceiling is the backstop that guarantees release.
  it("finalizes a session older than the staleness ceiling even below 100%", async () => {
    service.calculateChargingProgressPercent.mockReturnValue(12);
    service.resolveChargingDurationMsForTicket.mockResolvedValue(9 * STALE_SESSION_CEILING_MS);
    findReturns([
      buildTicket({
        startedAt: new Date(Date.now() - STALE_SESSION_CEILING_MS - 60_000),
      }),
    ]);

    const result = await reconcileChargingTickets();

    expect(service.finalizeChargingTicket).toHaveBeenCalled();
    const [, , { endedAt }] = service.finalizeChargingTicket.mock.calls[0];
    expect(endedAt.getTime()).toBeLessThanOrEqual(Date.now());
    expect(realtime.ensureChargingProgressTimer).not.toHaveBeenCalled();
    expect(result.finalized).toBe(1);
  });

  it("skips a ticket with no startedAt rather than dividing by an unknown start", async () => {
    findReturns([buildTicket({ startedAt: null })]);

    const result = await reconcileChargingTickets();

    expect(service.finalizeChargingTicket).not.toHaveBeenCalled();
    expect(realtime.ensureChargingProgressTimer).not.toHaveBeenCalled();
    expect(result.skipped).toBe(1);
  });

  it("keeps going when one ticket fails so a single bad row cannot block the sweep", async () => {
    service.calculateChargingProgressPercent.mockReturnValue(100);
    service.finalizeChargingTicket
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(true);
    findReturns([
      buildTicket(),
      buildTicket({ _id: { toString: () => "ticket-2" }, id: "ticket-2" }),
    ]);

    const result = await reconcileChargingTickets();

    expect(service.finalizeChargingTicket).toHaveBeenCalledTimes(2);
    expect(result.finalized).toBe(1);
    expect(result.failed).toBe(1);
  });

  it("never throws, so a failed scan cannot stop the server booting", async () => {
    ChargingTicket.find.mockImplementation(() => {
      throw new Error("mongo down");
    });

    await expect(reconcileChargingTickets()).resolves.toEqual(
      expect.objectContaining({ failed: expect.any(Number) })
    );
  });
});
