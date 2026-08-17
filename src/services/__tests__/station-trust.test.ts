import {
  MIN_CONFIDENT_SAMPLES,
  TRUST_HALF_LIFE_MS,
  TRUST_WINDOW_MS,
  computeTrust,
  type CheckInOutcome,
} from "../station-trust";

const NOW = new Date("2026-08-12T10:00:00.000Z").getTime();
const DAY = 24 * 60 * 60 * 1000;

const at = (outcome: CheckInOutcome, ageMs: number) => ({
  outcome,
  createdAt: new Date(NOW - ageMs),
});

// Enough fresh reports to clear the confidence bar, so tests about scoring are
// not silently testing the withholding rule instead.
const fresh = (outcome: CheckInOutcome, count: number) =>
  Array.from({ length: count }, () => at(outcome, 0));

describe("computeTrust", () => {
  it("returns no score at all when there are no check-ins", () => {
    const result = computeTrust([], NOW);

    expect(result.score).toBeNull();
    expect(result.sampleCount).toBe(0);
    expect(result.confident).toBe(false);
  });

  // A score from two check-ins looks exactly as authoritative as one from two
  // hundred, and a confident wrong answer sends someone to a charger that does
  // not work. Withholding is the honest output, not 0 or 50.
  it("withholds the score below the confidence threshold", () => {
    const result = computeTrust(fresh("WORKING", MIN_CONFIDENT_SAMPLES - 1), NOW);

    expect(result.score).toBeNull();
    expect(result.confident).toBe(false);
    // The count is still exposed so the UI can say "not enough reports yet".
    expect(result.sampleCount).toBe(MIN_CONFIDENT_SAMPLES - 1);
  });

  it("answers once there is enough evidence", () => {
    const result = computeTrust(fresh("WORKING", MIN_CONFIDENT_SAMPLES), NOW);

    expect(result.confident).toBe(true);
    expect(result.score).toBe(100);
  });

  it("scores an all-broken station at zero", () => {
    expect(computeTrust(fresh("BROKEN", 5), NOW).score).toBe(0);
  });

  // A busy charger is a working charger — the driver who reported it usually
  // waited and charged. Treating it as a fault would make popular stations look
  // broken, which is the opposite of useful.
  it("treats OCCUPIED as mostly positive, not as a fault", () => {
    const occupied = computeTrust(fresh("OCCUPIED", 6), NOW).score ?? 0;
    const broken = computeTrust(fresh("BROKEN", 6), NOW).score ?? 0;

    expect(occupied).toBeGreaterThan(broken);
    expect(occupied).toBeGreaterThan(50);
  });

  // Whether the gate was locked or the charger was dead, the driver could not
  // charge. The score should say the same thing.
  it("scores INACCESSIBLE as badly as BROKEN", () => {
    expect(computeTrust(fresh("INACCESSIBLE", 6), NOW).score).toBe(
      computeTrust(fresh("BROKEN", 6), NOW).score
    );
  });

  describe("recency", () => {
    // The whole point of the decay: a station confirmed working this morning must
    // beat one that worked a month ago, even on identical raw counts.
    it("lets recent reports outweigh older contradicting ones", () => {
      const recentlyFixed = computeTrust(
        [
          ...Array.from({ length: 6 }, () => at("BROKEN", 30 * DAY)),
          ...Array.from({ length: 6 }, () => at("WORKING", 0)),
        ],
        NOW
      );

      expect(recentlyFixed.score).toBeGreaterThan(80);
    });

    it("lets a fresh fault outweigh a long history of working", () => {
      const justBroke = computeTrust(
        [
          ...Array.from({ length: 6 }, () => at("WORKING", 30 * DAY)),
          ...Array.from({ length: 6 }, () => at("BROKEN", 0)),
        ],
        NOW
      );

      expect(justBroke.score).toBeLessThan(20);
    });

    it("halves a report's weight every half-life", () => {
      const now = computeTrust(fresh("WORKING", 10), NOW).effectiveSamples;
      const oneHalfLife = computeTrust(
        Array.from({ length: 10 }, () => at("WORKING", TRUST_HALF_LIFE_MS)),
        NOW
      ).effectiveSamples;

      expect(oneHalfLife).toBeCloseTo(now / 2, 1);
    });

    it("drops reports older than the window entirely", () => {
      const result = computeTrust(
        Array.from({ length: 10 }, () => at("WORKING", TRUST_WINDOW_MS + DAY)),
        NOW
      );

      expect(result.sampleCount).toBe(0);
      expect(result.score).toBeNull();
    });

    // Stale reports still count toward confidence in proportion to their weight,
    // so an old-but-large history should not read as freshly confirmed.
    it("needs more old reports than fresh ones to reach confidence", () => {
      const threeOld = computeTrust(
        Array.from({ length: 3 }, () => at("WORKING", 2 * TRUST_HALF_LIFE_MS)),
        NOW
      );

      expect(threeOld.confident).toBe(false);
    });
  });

  describe("robustness", () => {
    it("ignores an unparseable timestamp rather than scoring it as fresh", () => {
      const result = computeTrust(
        [
          { outcome: "WORKING", createdAt: "not-a-date" },
          ...fresh("WORKING", 5),
        ],
        NOW
      );

      expect(result.sampleCount).toBe(5);
    });

    it("treats a clock-skewed future report as current, not as extra weight", () => {
      const future = computeTrust(
        Array.from({ length: 5 }, () => at("WORKING", -60_000)),
        NOW
      );
      const current = computeTrust(fresh("WORKING", 5), NOW);

      expect(future.effectiveSamples).toBeCloseTo(current.effectiveSamples, 2);
    });

    it("ignores an outcome outside the enum", () => {
      const result = computeTrust(
        [
          { outcome: "NONSENSE" as CheckInOutcome, createdAt: new Date(NOW) },
          ...fresh("WORKING", 5),
        ],
        NOW
      );

      expect(result.sampleCount).toBe(5);
    });
  });
});
