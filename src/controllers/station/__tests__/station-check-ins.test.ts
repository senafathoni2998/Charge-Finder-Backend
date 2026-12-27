jest.mock("express-validator", () => ({
  validationResult: () => ({ isEmpty: () => true }),
}));

jest.mock("../../../models/station", () => ({
  __esModule: true,
  default: { findById: jest.fn() },
}));

jest.mock("../../../services/station-check-in-service", () => ({
  ...jest.requireActual("../../../services/station-check-in-service"),
  recomputeStationTrust: jest.fn(),
  saveCheckIn: jest.fn(),
}));

jest.mock("../../../services/station-cache", () => ({
  invalidateStation: jest.fn().mockResolvedValue(undefined),
}));

import Station from "../../../models/station";
import { invalidateStation } from "../../../services/station-cache";
import {
  recomputeStationTrust,
  saveCheckIn,
} from "../../../services/station-check-in-service";
import { createStationCheckIn } from "../station-check-ins";

const findStation = Station.findById as unknown as jest.Mock;
const saveCheckInMock = saveCheckIn as unknown as jest.Mock;
const recomputeMock = recomputeStationTrust as unknown as jest.Mock;

const ID = "507f1f77bcf86cd799439011";
const HERE = { lat: -6.1754, lng: 106.8272 };
const SAVED_AT = new Date("2026-12-26T03:00:00.000Z");

const report = async (body: object = {}) => {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();
  await createStationCheckIn(
    {
      params: { stationId: ID },
      body: { outcome: "WORKING", ...HERE, ...body },
      user: { id: "u1" },
    } as never,
    res as never,
    next,
  );
  return { res, next };
};

beforeEach(() => {
  findStation.mockReturnValue({ select: jest.fn().mockResolvedValue(HERE) });
  saveCheckInMock.mockReset().mockResolvedValue({
    checkIn: { id: "c1", outcome: "WORKING", createdAt: SAVED_AT },
    created: true,
  });
  recomputeMock.mockReset().mockResolvedValue({
    score: null,
    sampleCount: 1,
    effectiveSamples: 1,
    confident: false,
  });
});

describe("createStationCheckIn", () => {
  it("saves a first report, and answers with the new score", async () => {
    const { res } = await report({ connectorType: "CCS2", note: "  Slow  " });

    expect(saveCheckInMock).toHaveBeenCalledWith({
      user: "u1",
      station: ID,
      outcome: "WORKING",
      connectorType: "CCS2",
      note: "Slow",
      reportedFrom: HERE,
    });
    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        checkIn: {
          id: "c1",
          outcome: "WORKING",
          connectorType: null,
          note: null,
          createdAt: SAVED_AT,
        },
        trust: { score: null, sampleCount: 1, confident: false, minSamples: 4 },
      }),
    );
  });

  // "Broken" in the morning, "works" in the afternoon: the second report used to be
  // refused for half an hour, and the first one stayed.
  it("takes a second report of the same day in place of the first", async () => {
    saveCheckInMock.mockResolvedValue({
      checkIn: { id: "c1", outcome: "WORKING", createdAt: SAVED_AT },
      created: false,
    });

    const { res, next } = await report();

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(recomputeMock).toHaveBeenCalledWith(ID);
    expect(invalidateStation).toHaveBeenCalledWith(ID);
  });

  it("does not save a report from somewhere else", async () => {
    const { next } = await report({ lat: -6.9, lng: 107.6 });

    expect(next.mock.calls[0][0].code).toBe(403);
    expect(saveCheckInMock).not.toHaveBeenCalled();
  });

  it("says so when the report could not be saved", async () => {
    saveCheckInMock.mockRejectedValue(new Error("mongo down"));

    const { next } = await report();

    expect(next.mock.calls[0][0].code).toBe(500);
    expect(recomputeMock).not.toHaveBeenCalled();
  });
});
