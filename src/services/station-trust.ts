/**
 * Recency-weighted trust score for a station.
 *
 * `availablePorts` only moves when someone charges through this app, so for any
 * station with other traffic — which is every real station — the availability the
 * map shows is fiction. Check-ins are the crowdsourced correction, and the score
 * below is how many of them add up to an answer.
 *
 * The two properties that make this different from the star rating:
 *
 * 1. **It decays.** A review from six months ago is still a valid opinion; a
 *    check-in from six months ago says nothing about whether the charger works
 *    this morning. Weight halves every HALF_LIFE_MS.
 * 2. **It refuses to answer on thin evidence.** A score computed from two
 *    check-ins looks authoritative and is noise, and a wrong confident answer
 *    sends someone to a charger that does not work. Below MIN_CONFIDENT_SAMPLES
 *    the caller is told the count and nothing else.
 */

export const CHECK_IN_OUTCOMES = [
  "WORKING",
  "BROKEN",
  "OCCUPIED",
  "INACCESSIBLE",
] as const;

export type CheckInOutcome = (typeof CHECK_IN_OUTCOMES)[number];

/**
 * How much each outcome says about "can I charge here".
 *
 * OCCUPIED is deliberately neutral-positive rather than negative: a busy charger
 * is a working charger, and the driver who reported it usually waited and
 * charged. Penalising it would make popular stations look broken.
 *
 * INACCESSIBLE (gate locked, blocked by a parked car, mall closed) scores as
 * badly as BROKEN, because the outcome for the driver is identical.
 */
const OUTCOME_SCORE: Record<CheckInOutcome, number> = {
  WORKING: 1,
  OCCUPIED: 0.6,
  INACCESSIBLE: 0,
  BROKEN: 0,
};

// A week. Long enough that a station is not written off by one bad night; short
// enough that last month's reports cannot outvote this morning's.
export const TRUST_HALF_LIFE_MS = 7 * 24 * 60 * 60 * 1000;

// Below this many effective samples the score is withheld rather than shown.
export const MIN_CONFIDENT_SAMPLES = 4;

// Reports older than this contribute nothing worth the arithmetic (weight < 1%).
export const TRUST_WINDOW_MS = 60 * 24 * 60 * 60 * 1000;

export type TrustInput = {
  outcome: CheckInOutcome;
  createdAt: Date | string | number;
};

export type TrustResult = {
  /** 0–100, or null when there is not enough evidence to answer. */
  score: number | null;
  /** Raw number of check-ins considered. */
  sampleCount: number;
  /** Sum of recency weights — what actually decides confidence. */
  effectiveSamples: number;
  confident: boolean;
};

const weightFor = (createdAt: Date | string | number, now: number): number => {
  const ts = new Date(createdAt).getTime();
  if (!Number.isFinite(ts)) return 0;
  const ageMs = now - ts;
  // A clock-skewed future timestamp is treated as "now", not as extra weight.
  if (ageMs <= 0) return 1;
  if (ageMs > TRUST_WINDOW_MS) return 0;
  return Math.pow(0.5, ageMs / TRUST_HALF_LIFE_MS);
};

export const computeTrust = (
  checkIns: TrustInput[],
  now: number = Date.now(),
): TrustResult => {
  let weightedScore = 0;
  let effectiveSamples = 0;
  let sampleCount = 0;

  for (const checkIn of checkIns) {
    const weight = weightFor(checkIn.createdAt, now);
    if (weight <= 0) continue;
    const outcomeScore = OUTCOME_SCORE[checkIn.outcome];
    if (outcomeScore === undefined) continue;

    sampleCount += 1;
    effectiveSamples += weight;
    weightedScore += weight * outcomeScore;
  }

  const confident = effectiveSamples >= MIN_CONFIDENT_SAMPLES;

  return {
    // Withheld, not defaulted to 0 or 50: a made-up number is indistinguishable
    // from a measured one once it reaches the UI.
    score:
      confident && effectiveSamples > 0
        ? Math.round((weightedScore / effectiveSamples) * 100)
        : null,
    sampleCount,
    effectiveSamples: Math.round(effectiveSamples * 100) / 100,
    confident,
  };
};
