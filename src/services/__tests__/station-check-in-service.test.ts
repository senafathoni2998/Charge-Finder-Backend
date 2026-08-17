jest.mock("../../models/station", () => ({
  __esModule: true,
  default: { findByIdAndUpdate: jest.fn() },
}));

jest.mock("../../models/station-check-in", () => ({
  __esModule: true,
  default: { find: jest.fn(), exists: jest.fn() },
}));

jest.mock("../../logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import {
  CHECK_IN_COOLDOWN_MS,
  CHECK_IN_MAX_DISTANCE_KM,
  hasRecentCheckIn,
  isWithinCheckInRange,
  recomputeStationTrust,
} from "../station-check-in-service";

const Station = require("../../models/station").default;
const StationCheckIn = require("../../models/station-check-in").default;

// Monas, central Jakarta.
const STATION = { lat: -6.1754, lng: 106.8272 };
const VALID_ID = "507f1f77bcf86cd799439011";

const findReturns = (rows: unknown[]) => {
  StationCheckIn.find.mockReturnValue({
    lean: jest.fn().mockResolvedValue(rows),
  });
};

describe("isWithinCheckInRange", () => {
  it("accepts a report from the station itself", () => {
    expect(isWithinCheckInRange(STATION, STATION)).toEqual({ ok: true });
  });

  it("accepts GPS drift inside the radius", () => {
    // ~200m north — the kind of error a multi-storey car park produces.
    expect(
      isWithinCheckInRange(STATION, { lat: STATION.lat + 0.0018, lng: STATION.lng })
    ).toEqual({ ok: true });
  });

  // Without this, "I heard it's broken" from across the city could move a
  // station's score, and the whole point is that a check-in is an observation.
  it("rejects a report from far away", () => {
    // Bandung, ~120km away.
    expect(isWithinCheckInRange(STATION, { lat: -6.9, lng: 107.6 })).toEqual({
      ok: false,
      reason: "too-far",
    });
  });

  it("rejects rather than accepts when the station has no coordinates", () => {
    // Accepting would make every coordinate-less station scoreable from anywhere,
    // so the safe direction is refusal.
    expect(isWithinCheckInRange({}, STATION)).toEqual({
      ok: false,
      reason: "station-missing-location",
    });
    expect(isWithinCheckInRange({ lat: -6.1, lng: null }, STATION)).toEqual({
      ok: false,
      reason: "station-missing-location",
    });
  });

  it("is bounded by the documented radius, not an arbitrary one", () => {
    // Just outside: ~0.6km east.
    const justOutside = {
      lat: STATION.lat,
      lng: STATION.lng + (CHECK_IN_MAX_DISTANCE_KM + 0.1) / 111,
    };
    expect(isWithinCheckInRange(STATION, justOutside).ok).toBe(false);
  });
});

describe("hasRecentCheckIn", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("looks only inside the cooldown window", async () => {
    StationCheckIn.exists.mockResolvedValue(null);
    const now = new Date("2026-08-12T10:00:00.000Z");

    await hasRecentCheckIn("u1", "st1", now);

    const filter = StationCheckIn.exists.mock.calls[0][0];
    expect(filter.user).toBe("u1");
    expect(filter.station).toBe("st1");
    expect(filter.createdAt.$gte.getTime()).toBe(
      now.getTime() - CHECK_IN_COOLDOWN_MS
    );
  });

  it("reports a recent check-in", async () => {
    StationCheckIn.exists.mockResolvedValue({ _id: "c1" });
    expect(await hasRecentCheckIn("u1", "st1")).toBe(true);
  });

  it("does not query without both ids", async () => {
    expect(await hasRecentCheckIn("", "st1")).toBe(false);
    expect(StationCheckIn.exists).not.toHaveBeenCalled();
  });
});

describe("recomputeStationTrust", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Station.findByIdAndUpdate.mockResolvedValue({});
  });

  it("persists a confident score onto the station", async () => {
    findReturns(
      Array.from({ length: 6 }, () => ({
        outcome: "WORKING",
        createdAt: new Date(),
      }))
    );

    const result = await recomputeStationTrust(VALID_ID);

    expect(result.score).toBe(100);
    expect(Station.findByIdAndUpdate).toHaveBeenCalledWith(
      VALID_ID,
      expect.objectContaining({ trustScore: 100, trustSampleCount: 6 })
    );
  });

  // "No reports" and "everyone says it's broken" are opposite facts. Writing 0
  // for the first would make them indistinguishable to every consumer.
  it("writes null, not zero, when there is not enough evidence", async () => {
    findReturns([{ outcome: "WORKING", createdAt: new Date() }]);

    const result = await recomputeStationTrust(VALID_ID);

    expect(result.score).toBeNull();
    expect(Station.findByIdAndUpdate).toHaveBeenCalledWith(
      VALID_ID,
      expect.objectContaining({ trustScore: null })
    );
  });

  it("reads only the scoring window, not all history", async () => {
    findReturns([]);

    await recomputeStationTrust(VALID_ID);

    const filter = StationCheckIn.find.mock.calls[0][0];
    expect(filter.createdAt.$gte).toBeInstanceOf(Date);
  });

  it("returns an empty result for a malformed id without querying", async () => {
    const result = await recomputeStationTrust("not-an-id");

    expect(result.score).toBeNull();
    expect(StationCheckIn.find).not.toHaveBeenCalled();
  });

  // This runs after a user's check-in has already been written. Throwing would
  // fail their request even though their report was saved.
  it("does not throw when the aggregate read fails", async () => {
    StationCheckIn.find.mockImplementation(() => {
      throw new Error("mongo down");
    });

    await expect(recomputeStationTrust(VALID_ID)).resolves.toEqual(
      expect.objectContaining({ score: null })
    );
  });

  it("does not throw when persisting the aggregate fails", async () => {
    findReturns(
      Array.from({ length: 6 }, () => ({
        outcome: "WORKING",
        createdAt: new Date(),
      }))
    );
    Station.findByIdAndUpdate.mockRejectedValue(new Error("write failed"));

    await expect(recomputeStationTrust(VALID_ID)).resolves.toEqual(
      expect.objectContaining({ score: 100 })
    );
  });
});
