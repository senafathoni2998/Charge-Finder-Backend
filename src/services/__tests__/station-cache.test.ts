jest.mock("../../session/redis", () => ({
  __esModule: true,
  cacheClient: { isOpen: false },
}));

import { stationGeoKey, stationByIdKey } from "../station-cache";

// The geo cache exists to keep a map pan from re-running $geoNear every time. It
// only does that if nearby requests actually collide on a key.
//
// At 3 decimal places a cell is ~110m, so two users on opposite pavements of the
// same street got different keys — with a 30s TTL the measured hit rate was
// effectively zero, and every map load paid for a full geo query plus a fat Redis
// write. Worse, `limit` and `radiusKm` went into the key unbucketed, so the key
// space was unbounded on a public endpoint.
describe("stationGeoKey", () => {
  it("gives two users in the same neighbourhood the same key", () => {
    // ~300m apart in central Jakarta.
    const a = stationGeoKey(-6.2001, 106.8167, 5, 300);
    const b = stationGeoKey(-6.2025, 106.8189, 5, 300);

    expect(a).toBe(b);
  });

  it("still separates genuinely different areas", () => {
    // Jakarta vs Bandung.
    expect(stationGeoKey(-6.2, 106.82, 5, 300)).not.toBe(
      stationGeoKey(-6.9, 107.6, 5, 300)
    );
  });

  // Any bucketing has boundaries — 5 and 5.4 legitimately land in different bands.
  // What matters is that a band collapses the values inside it.
  it("buckets the radius so near-identical searches share an entry", () => {
    expect(stationGeoKey(-6.2, 106.82, 6, 300)).toBe(
      stationGeoKey(-6.2, 106.82, 8.5, 300)
    );
  });

  it("keeps clearly different radii apart", () => {
    expect(stationGeoKey(-6.2, 106.82, 5, 300)).not.toBe(
      stationGeoKey(-6.2, 106.82, 50, 300)
    );
  });

  it("treats an absent radius as its own bucket", () => {
    expect(stationGeoKey(-6.2, 106.82, null, 300)).not.toBe(
      stationGeoKey(-6.2, 106.82, 5, 300)
    );
  });

  it("does not let an arbitrary limit multiply the key space", () => {
    // limit is clamped upstream, but the key must not carry a caller-chosen
    // number verbatim regardless.
    const keys = new Set(
      [11, 17, 23, 41, 99].map((limit) => stationGeoKey(-6.2, 106.82, 5, limit))
    );
    expect(keys.size).toBeLessThanOrEqual(2);
  });

  it("keys station detail by id", () => {
    expect(stationByIdKey("abc")).toContain("abc");
  });
});
