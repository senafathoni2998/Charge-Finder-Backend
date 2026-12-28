jest.mock("../../models/station", () => ({
  __esModule: true,
  default: { find: jest.fn(), findById: jest.fn(), findByIdAndUpdate: jest.fn() },
}));

jest.mock("../../models/station-check-in", () => ({
  __esModule: true,
  default: { find: jest.fn(), findOneAndReplace: jest.fn() },
}));

jest.mock("../../logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import {
  CHECK_IN_MAX_DISTANCE_KM,
  checkInDay,
  isWithinCheckInRange,
  recomputeStationTrust,
  refreshStaleTrust,
  saveCheckIn,
} from "../station-check-in-service";

const Station = require("../../models/station").default;
const StationCheckIn = require("../../models/station-check-in").default;

// Monas, central Jakarta.
const STATION = { lat: -6.1754, lng: 106.8272 };
const VALID_ID = "507f1f77bcf86cd799439011";
const DAY_MS = 24 * 60 * 60 * 1000;

const findReturns = (rows: unknown[]) => {
  StationCheckIn.find.mockReturnValue({
    sort: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(rows) }),
  });
};
const stationReturns = (station: unknown) => {
  Station.findById.mockReturnValue({ lean: jest.fn().mockResolvedValue(station) });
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

// Midnight in Jakarta is 17.00 UTC. Counting in UTC would start a new day at seven
// in the morning, in the middle of someone's commute.
describe("checkInDay", () => {
  it.each([
    ["2026-12-26T16:59:59.999Z", "2026-12-26"],
    ["2026-12-26T17:00:00.000Z", "2026-12-27"],
    ["2026-12-31T17:00:00.000Z", "2027-01-01"],
  ])("puts %s on %s", (moment, day) => {
    expect(checkInDay(new Date(moment))).toBe(day);
  });
});

describe("saveCheckIn", () => {
  const NOW = new Date("2026-12-26T03:00:00.000Z");
  const report = {
    user: "u1",
    station: VALID_ID,
    outcome: "BROKEN" as const,
    reportedFrom: STATION,
  };
  const stored = (updatedExisting: boolean) => ({
    value: { id: "c1" },
    lastErrorObject: { updatedExisting },
  });

  beforeEach(() => StationCheckIn.findOneAndReplace.mockReset());

  it("keeps one report per person, station and day", async () => {
    StationCheckIn.findOneAndReplace.mockResolvedValue(stored(false));

    expect(await saveCheckIn(report, NOW)).toEqual({
      checkIn: { id: "c1" },
      created: true,
    });

    const [key, document, options] =
      StationCheckIn.findOneAndReplace.mock.calls[0];
    expect(key).toEqual({ station: VALID_ID, user: "u1", day: "2026-12-26" });
    // The whole document, not a $set: "it works now" must not keep the note that
    // said what was broken this morning.
    expect(document).toEqual({ ...report, day: "2026-12-26" });
    expect(options).toEqual({
      upsert: true,
      runValidators: true,
      // Without these two the answer is the report from before, which does not exist
      // for the first one of the day, and it does not say which of the two it was.
      returnDocument: "after",
      includeResultMetadata: true,
    });
  });

  it("says when it replaced an earlier report", async () => {
    StationCheckIn.findOneAndReplace.mockResolvedValue(stored(true));

    expect((await saveCheckIn(report, NOW)).created).toBe(false);
  });

  // Both see nothing to replace and both insert. The index lets one of them win.
  it("replaces after all when another report got in at the same moment", async () => {
    StationCheckIn.findOneAndReplace
      .mockRejectedValueOnce(Object.assign(new Error("E11000"), { code: 11000 }))
      .mockResolvedValueOnce(stored(true));

    expect((await saveCheckIn(report, NOW)).created).toBe(false);
    expect(StationCheckIn.findOneAndReplace).toHaveBeenCalledTimes(2);
  });

  it("does not hide any other failure", async () => {
    StationCheckIn.findOneAndReplace.mockRejectedValue(new Error("mongo down"));

    await expect(saveCheckIn(report, NOW)).rejects.toThrow("mongo down");
    expect(StationCheckIn.findOneAndReplace).toHaveBeenCalledTimes(1);
  });
});

// The score was only computed when someone reported. A station that nobody visited
// again kept its "100% works" from last year.
describe("refreshStaleTrust", () => {
  const NOW = new Date("2026-12-26T03:00:00.000Z");
  const OTHER_ID = "507f1f77bcf86cd799439012";

  const staleStations = (ids: string[]) => {
    const chain = {
      sort: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue(ids.map((_id) => ({ _id }))),
    };
    Station.find.mockReturnValue(chain);
    return chain;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    Station.findByIdAndUpdate.mockResolvedValue({});
    stationReturns({});
    findReturns([]);
  });

  it("looks for scores older than a day, oldest first, 200 at a time", async () => {
    const chain = staleStations([]);

    await refreshStaleTrust(NOW);

    const [filter] = Station.find.mock.calls[0];
    expect(filter.$or[0]).toEqual({
      trustUpdatedAt: { $lt: new Date(NOW.getTime() - DAY_MS) },
      // A station without reports has no score that could expire.
      trustSampleCount: { $gt: 0 },
    });
    expect(chain.sort).toHaveBeenCalledWith({ trustUpdatedAt: 1 });
    // MongoDB takes 0 for "no limit".
    expect(chain.limit).toHaveBeenCalledWith(200);
  });

  it("takes the score away once every report is too old", async () => {
    staleStations([VALID_ID, OTHER_ID]);

    expect(await refreshStaleTrust(NOW)).toBe(2);

    for (const id of [VALID_ID, OTHER_ID]) {
      expect(Station.findByIdAndUpdate).toHaveBeenCalledWith(id, {
        trustScore: null,
        trustSampleCount: 0,
        reportedBroken: false,
        // Without a new time, every round would pick the same stations again.
        trustUpdatedAt: NOW,
      });
    }
  });

  it("goes on when one station fails", async () => {
    staleStations([VALID_ID, OTHER_ID]);
    Station.findByIdAndUpdate.mockRejectedValueOnce(new Error("write failed"));

    await refreshStaleTrust(NOW);

    expect(Station.findByIdAndUpdate).toHaveBeenCalledTimes(2);
  });

  // It runs from a timer, where an error has nobody to catch it.
  it("does not throw when the database cannot answer", async () => {
    Station.find.mockImplementation(() => {
      throw new Error("mongo down");
    });

    await expect(refreshStaleTrust(NOW)).resolves.toBe(0);
  });
});

describe("recomputeStationTrust", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Station.findByIdAndUpdate.mockResolvedValue({});
    stationReturns({});
  });

  it("persists a confident score onto the station", async () => {
    findReturns(
      Array.from({ length: 6 }, (_, i) => ({
        user: `u${i}`,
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
    findReturns([{ user: "u1", outcome: "WORKING", createdAt: new Date() }]);

    const result = await recomputeStationTrust(VALID_ID);

    expect(result.score).toBeNull();
    expect(Station.findByIdAndUpdate).toHaveBeenCalledWith(
      VALID_ID,
      expect.objectContaining({ trustScore: null })
    );
  });

  it("reads the last 60 days, not all history", async () => {
    findReturns([]);

    const before = Date.now();
    await recomputeStationTrust(VALID_ID);
    const after = Date.now();

    const [filter, fields] = StationCheckIn.find.mock.calls[0];
    expect(filter.station).toBe(VALID_ID);
    const since = filter.createdAt.$gte.getTime();
    expect(since).toBeGreaterThanOrEqual(before - 60 * DAY_MS);
    expect(since).toBeLessThanOrEqual(after - 60 * DAY_MS);
    // Without the person, twelve reports from one driver look like twelve drivers.
    expect(fields).toMatchObject({ user: 1 });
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
      Array.from({ length: 6 }, (_, i) => ({
        user: `u${i}`,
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
