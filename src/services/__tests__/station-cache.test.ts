// Open and ready are not the same: the client calls itself open while it is still trying
// to reach Redis.
const mockCache = { isOpen: true, isReady: true, get: jest.fn(), set: jest.fn() };
jest.mock("../../session/redis", () => ({ __esModule: true, cacheClient: mockCache }));

import {
  getCachedJson,
  setCachedJson,
  nearbyCell,
  stationByIdKey,
} from "../station-cache";

describe("while Redis is away", () => {
  beforeEach(() => {
    mockCache.isReady = false;
  });

  afterEach(() => {
    mockCache.isReady = true;
  });

  it("there is nothing cached, and nobody asks", async () => {
    expect(await getCachedJson("key")).toBeNull();
    await setCachedJson("key", { id: 1 });

    expect(mockCache.get).not.toHaveBeenCalled();
    expect(mockCache.set).not.toHaveBeenCalled();
  });
});

// The geo cache exists to keep a map pan from re-running $geoNear every time. It
// only does that if nearby requests actually collide on a key.
//
// At 3 decimal places a cell is ~110m, so two users on opposite pavements of the
// same street got different keys — with a 30s TTL the measured hit rate was
// effectively zero, and every map load paid for a full geo query plus a fat Redis
// write. Worse, `limit` and `radiusKm` went into the key unbucketed, so the key
// space was unbounded on a public endpoint.
describe("nearbyCell", () => {
  const JAKARTA = { lat: -6.2, lng: 106.82 };
  const keyFor = (from: typeof JAKARTA, radiusKm: number | null) =>
    nearbyCell(from, radiusKm).key;

  it("is the same for two users in the same neighbourhood", () => {
    // ~300m apart in central Jakarta.
    const here = nearbyCell({ lat: -6.2001, lng: 106.8167 }, 5);
    const there = nearbyCell({ lat: -6.2025, lng: 106.8189 }, 5);

    expect(here).toEqual(there);
    expect(here.center).toEqual(JAKARTA);
  });

  it("still separates genuinely different areas", () => {
    // Jakarta vs Bandung.
    expect(keyFor(JAKARTA, 5)).not.toBe(keyFor({ lat: -6.9, lng: 107.6 }, 5));
  });

  // Any bucketing has boundaries — 5 and 5.4 legitimately land in different bands.
  // What matters is that a band collapses the values inside it.
  it("buckets the radius so near-identical searches share an entry", () => {
    expect(keyFor(JAKARTA, 6)).toBe(keyFor(JAKARTA, 8.5));
  });

  // The entry has to be enough for everybody who gets it.
  it("reaches further than anybody in it asked for", () => {
    for (const radiusKm of [0, 2, 5.2, 10, 20, 50, 500]) {
      expect(nearbyCell(JAKARTA, radiusKm).radiusKm).toBeGreaterThan(radiusKm);
    }
  });

  it("keeps clearly different radii apart", () => {
    expect(keyFor(JAKARTA, 5)).not.toBe(keyFor(JAKARTA, 50));
  });

  it("treats an absent radius as its own bucket", () => {
    expect(nearbyCell(JAKARTA, null).radiusKm).toBeNull();
    expect(keyFor(JAKARTA, null)).not.toBe(keyFor(JAKARTA, 500));
  });
});

it("keys station detail by id", () => {
  expect(stationByIdKey("abc")).toContain("abc");
});
