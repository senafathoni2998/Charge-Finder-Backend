import {
  TRUST_HALF_LIFE_MS,
  TRUST_WINDOW_MS,
  computeTrust,
  type CheckInOutcome,
} from "../station-trust";

const NOW = new Date("2026-08-12T10:00:00.000Z").getTime();
const DAY = 24 * 60 * 60 * 1000;

// Every report comes from someone else, unless a test says who.
let people = 0;
const at = (
  outcome: CheckInOutcome,
  ageMs: number,
  user = `person-${(people += 1)}`,
) => ({
  user,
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
  it("withholds the score while only three people have reported", () => {
    const result = computeTrust(fresh("WORKING", 3), NOW);

    expect(result.score).toBeNull();
    expect(result.confident).toBe(false);
    // The count is still exposed so the UI can say "not enough reports yet".
    expect(result.sampleCount).toBe(3);
  });

  it("answers once a fourth person has", () => {
    const result = computeTrust(fresh("WORKING", 4), NOW);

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

    // The bar used to be the sum of the weights, so four people were never quite
    // enough: a report that is one minute old already weighs less than one.
    it("answers for four people, also when their reports are not brand new", () => {
      const result = computeTrust(
        Array.from({ length: 4 }, () => at("WORKING", 20 * DAY)),
        NOW
      );

      expect(result.confident).toBe(true);
      expect(result.score).toBe(100);
    });
  });

  // One angry driver could file report after report and take a station's score to 0.
  describe("one voice per person", () => {
    it("counts someone once, however often they report", () => {
      const result = computeTrust(
        Array.from({ length: 12 }, (_, i) => at("BROKEN", i * DAY, "angry")),
        NOW
      );

      expect(result.sampleCount).toBe(1);
      expect(result.score).toBeNull();
    });

    it("listens to their latest report, in whatever order the reports arrive", () => {
      const reports = [
        at("BROKEN", 3 * DAY, "budi"),
        at("WORKING", 0, "budi"),
        at("BROKEN", DAY, "budi"),
        ...fresh("WORKING", 3),
      ];

      expect(computeTrust(reports, NOW).score).toBe(100);
      expect(computeTrust([...reports].reverse(), NOW).score).toBe(100);
    });

    // An id from the database is an object, and two objects are never equal.
    it("recognises the same person by their id, not by the object holding it", () => {
      const id = (value: string) => ({ toString: () => value });
      const result = computeTrust(
        [
          { ...at("WORKING", 0), user: id("budi") },
          { ...at("WORKING", DAY), user: id("budi") },
        ],
        NOW
      );

      expect(result.sampleCount).toBe(1);
    });
  });

  describe("robustness", () => {
    it("ignores an unparseable timestamp rather than scoring it as fresh", () => {
      const result = computeTrust(
        [
          { ...at("WORKING", 0), createdAt: "not-a-date" },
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
          at("NONSENSE" as CheckInOutcome, 0),
          ...fresh("WORKING", 5),
        ],
        NOW
      );

      expect(result.sampleCount).toBe(5);
    });
  });
});
