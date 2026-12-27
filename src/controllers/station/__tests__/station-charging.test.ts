// Buying and starting are tested against a real database, in src/__dbtests__.
import {
  getActiveTicketForStation,
  updateChargingProgress,
  cancelCharging,
  completeCharging,
} from "../station-charging";
import ChargingTicket from "../../../models/charging-ticket";
import HttpError from "../../../models/http-error";
import { validationResult } from "express-validator";
import {
  appendChargingBatteryPercentage,
  buildChargingTicketPayload,
  calculateChargingProgressPercent,
  setVehicleChargingStatus,
  setActiveVehicleChargingStatus,
  finalizeChargingTicket,
  resolveChargingDurationMsForTicket,
} from "../../../services/charging-ticket-service";
import {
  broadcastChargingProgress,
  buildChargingProgressKey,
  clearChargingProgressTimer,
  ensureChargingProgressTimer,
} from "../../../realtime/charging-progress";

jest.mock("express-validator", () => ({
  validationResult: jest.fn(),
}));

jest.mock("../../../models/charging-ticket", () => {
  const ChargingTicketMock = jest.fn() as jest.Mock & { findOne: jest.Mock };
  ChargingTicketMock.findOne = jest.fn();
  return { __esModule: true, default: ChargingTicketMock };
});

jest.mock("../../../services/charging-ticket-service", () => ({
  appendChargingBatteryPercentage: jest.fn(),
  buildChargingTicketPayload: jest.fn(),
  calculateChargingProgressPercent: jest.fn(),
  setVehicleChargingStatus: jest.fn(),
  setActiveVehicleChargingStatus: jest.fn(),
  finalizeChargingTicket: jest.fn(),
  resolveChargingDurationMsForTicket: jest.fn(),
}));

jest.mock("../../../realtime/charging-progress", () => ({
  broadcastChargingProgress: jest.fn(),
  buildChargingProgressKey: jest.fn(),
  clearChargingProgressTimer: jest.fn(),
  ensureChargingProgressTimer: jest.fn(),
}));

type MockResponse = {
  status: jest.Mock;
  json: jest.Mock;
};

const buildRes = (): MockResponse => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn(),
});

const buildSortQuery = (result: unknown) => ({
  sort: jest.fn().mockResolvedValue(result),
});

const ChargingTicketMock = ChargingTicket as unknown as jest.Mock & {
  findOne: jest.Mock;
};
const validationResultMock = validationResult as unknown as jest.Mock;

const appendChargingBatteryPercentageMock =
  appendChargingBatteryPercentage as jest.Mock;
const buildChargingTicketPayloadMock = buildChargingTicketPayload as jest.Mock;
const calculateChargingProgressPercentMock =
  calculateChargingProgressPercent as jest.Mock;
const setVehicleChargingStatusMock = setVehicleChargingStatus as jest.Mock;
const setActiveVehicleChargingStatusMock =
  setActiveVehicleChargingStatus as jest.Mock;
const finalizeChargingTicketMock = finalizeChargingTicket as jest.Mock;
const resolveChargingDurationMsForTicketMock =
  resolveChargingDurationMsForTicket as jest.Mock;
const broadcastChargingProgressMock = broadcastChargingProgress as jest.Mock;
const buildChargingProgressKeyMock = buildChargingProgressKey as jest.Mock;
const clearChargingProgressTimerMock = clearChargingProgressTimer as jest.Mock;
const ensureChargingProgressTimerMock = ensureChargingProgressTimer as jest.Mock;

describe("station-charging controllers", () => {
  beforeEach(() => {
    ChargingTicketMock.mockReset();
    ChargingTicketMock.findOne.mockReset();
    validationResultMock.mockReset();
    appendChargingBatteryPercentageMock.mockReset();
    buildChargingTicketPayloadMock.mockReset();
    calculateChargingProgressPercentMock.mockReset();
    setVehicleChargingStatusMock.mockReset();
    setActiveVehicleChargingStatusMock.mockReset();
    finalizeChargingTicketMock.mockReset();
    resolveChargingDurationMsForTicketMock.mockReset();
    broadcastChargingProgressMock.mockReset();
    buildChargingProgressKeyMock.mockReset();
    clearChargingProgressTimerMock.mockReset();
    ensureChargingProgressTimerMock.mockReset();

    validationResultMock.mockReturnValue({ isEmpty: () => true });
    buildChargingTicketPayloadMock.mockResolvedValue(null);
    resolveChargingDurationMsForTicketMock.mockResolvedValue(10000);
    calculateChargingProgressPercentMock.mockReturnValue(0);
    appendChargingBatteryPercentageMock.mockImplementation((ticket) => ticket);
    buildChargingProgressKeyMock.mockReturnValue("progress-key");
    setVehicleChargingStatusMock.mockResolvedValue(undefined);
    setActiveVehicleChargingStatusMock.mockResolvedValue(undefined);
    finalizeChargingTicketMock.mockResolvedValue(true);
  });

  it("returns the active ticket payload for a station", async () => {
    const ticketDoc = {
      chargingStatus: "REQUESTED",
      toObject: jest.fn().mockReturnValue({ id: "ticket-2" }),
    };
    ChargingTicketMock.findOne.mockReturnValue(buildSortQuery(ticketDoc));
    buildChargingTicketPayloadMock.mockResolvedValue({ id: "ticket-2" });

    const req = {
      params: { stationId: "station-1" },
      user: { id: "user-1" },
    };
    const res = buildRes();
    const next = jest.fn();

    await getActiveTicketForStation(req as any, res as any, next);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ ticket: { id: "ticket-2" } });
    expect(next).not.toHaveBeenCalled();
  });

  it("completes charging progress when the session is done", async () => {
    const ticketDoc = {
      id: "ticket-3",
      startedAt: new Date(Date.now() - 1000),
      status: "PAID",
      chargingStatus: "IN_PROGRESS",
      toObject: jest.fn().mockReturnValue({ id: "ticket-3" }),
      vehicle: null,
    };
    ChargingTicketMock.findOne.mockReturnValue(buildSortQuery(ticketDoc));
    calculateChargingProgressPercentMock.mockReturnValue(100);
    buildChargingTicketPayloadMock.mockResolvedValue({ id: "ticket-3" });

    const req = {
      body: { stationId: "station-1" },
      user: { id: "user-1" },
    };
    const res = buildRes();
    const next = jest.fn();

    await updateChargingProgress(req as any, res as any, next);

    expect(finalizeChargingTicketMock).toHaveBeenCalledWith(
      "ticket-3",
      "user-1",
      expect.objectContaining({ outcome: "COMPLETED" })
    );
    expect(clearChargingProgressTimerMock).toHaveBeenCalledWith("ticket-3");
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      message: "Charging completed and ticket cleared successfully!",
    });
    expect(next).not.toHaveBeenCalled();
  });

  it("only matches an already-started session when updating progress", async () => {
    ChargingTicketMock.findOne.mockReturnValue(buildSortQuery(null));

    const req = {
      body: { stationId: "station-1" },
      user: { id: "user-1" },
    };
    const res = buildRes();
    const next = jest.fn();

    await updateChargingProgress(req as any, res as any, next);

    // Scoping to IN_PROGRESS is what stops a bare PATCH from starting a session
    // behind start-charging's port reservation and connector validation.
    expect(ChargingTicketMock.findOne).toHaveBeenCalledWith(
      expect.objectContaining({ chargingStatus: "IN_PROGRESS" })
    );
    expect(res.status).not.toHaveBeenCalled();
    const error = next.mock.calls[0][0] as HttpError;
    expect(error.code).toBe(404);
  });

  it("cancels an active charging session", async () => {
    const ticketDoc = {
      id: "ticket-4",
      startedAt: new Date(Date.now() - 1000),
      status: "PAID",
      chargingStatus: "IN_PROGRESS",
      toObject: jest.fn().mockReturnValue({ id: "ticket-4" }),
      vehicle: null,
    };
    ChargingTicketMock.findOne.mockReturnValue(buildSortQuery(ticketDoc));
    calculateChargingProgressPercentMock.mockReturnValue(45);
    buildChargingTicketPayloadMock.mockResolvedValue({ id: "ticket-4" });

    const req = {
      body: { stationId: "station-1" },
      user: { id: "user-1" },
    };
    const res = buildRes();
    const next = jest.fn();

    await cancelCharging(req as any, res as any, next);

    expect(finalizeChargingTicketMock).toHaveBeenCalledWith(
      "ticket-4",
      "user-1",
      expect.objectContaining({ outcome: "CANCELLED" })
    );
    expect(clearChargingProgressTimerMock).toHaveBeenCalledWith("ticket-4");
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      message: "Charging cancelled and ticket cleared successfully!",
      cancelledTicket: expect.any(Object),
    });
    expect(next).not.toHaveBeenCalled();
  });

  it("completes an active charging session", async () => {
    const ticketDoc = {
      id: "ticket-5",
      status: "PAID",
      chargingStatus: "IN_PROGRESS",
      toObject: jest.fn().mockReturnValue({ id: "ticket-5" }),
      vehicle: null,
    };
    ChargingTicketMock.findOne.mockReturnValue(buildSortQuery(ticketDoc));
    calculateChargingProgressPercentMock.mockReturnValue(100);
    buildChargingTicketPayloadMock.mockResolvedValue({ id: "ticket-5" });

    const req = {
      body: { stationId: "station-1" },
      user: { id: "user-1" },
    };
    const res = buildRes();
    const next = jest.fn();

    await completeCharging(req as any, res as any, next);

    expect(finalizeChargingTicketMock).toHaveBeenCalledWith(
      "ticket-5",
      "user-1",
      expect.objectContaining({ outcome: "COMPLETED" })
    );
    expect(clearChargingProgressTimerMock).toHaveBeenCalledWith("ticket-5");
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      message: "Charging completed and ticket cleared successfully!",
      completedTicket: expect.any(Object),
    });
    expect(next).not.toHaveBeenCalled();
  });

  // A ticket is created by request-ticket with chargingStatus NOT_STARTED, for
  // free and without reserving a port. Without a chargingStatus filter here, that
  // ticket can be driven straight to COMPLETED — which writes a ChargingHistory
  // row with outcome COMPLETED, and that row is exactly the credential
  // hasCompletedChargingAtStation checks to allow a station review. The result is
  // rating manipulation with no charging, no payment and no visit.
  it("refuses to complete a session that never started", async () => {
    ChargingTicketMock.findOne.mockReturnValue(buildSortQuery(null));

    const req = { body: { stationId: "station-1" }, user: { id: "user-1" } };
    const res = buildRes();
    const next = jest.fn();

    await completeCharging(req as any, res as any, next);

    expect(ChargingTicketMock.findOne).toHaveBeenCalledWith(
      expect.objectContaining({ chargingStatus: "IN_PROGRESS" })
    );
    expect(finalizeChargingTicketMock).not.toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
    expect((next.mock.calls[0][0] as HttpError).code).toBe(404);
  });

  // cancelCharging writes outcome CANCELLED, which the review gate does not
  // match — so this is not the review bypass. It is still wrong: it fabricates
  // history rows and deletes a merely-requested ticket.
  it("refuses to cancel a session that never started", async () => {
    ChargingTicketMock.findOne.mockReturnValue(buildSortQuery(null));

    const req = { body: { stationId: "station-1" }, user: { id: "user-1" } };
    const res = buildRes();
    const next = jest.fn();

    await cancelCharging(req as any, res as any, next);

    expect(ChargingTicketMock.findOne).toHaveBeenCalledWith(
      expect.objectContaining({ chargingStatus: "IN_PROGRESS" })
    );
    expect(finalizeChargingTicketMock).not.toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
    expect((next.mock.calls[0][0] as HttpError).code).toBe(404);
  });
});
