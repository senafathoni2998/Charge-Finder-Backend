import mongoose from "mongoose";

import Station from "../models/station";
import StationCheckIn from "../models/station-check-in";
import { isDuplicateKeyError } from "../utils/duplicate-key";
import { haversineKm } from "../utils/geo";
import { logger } from "../logger";
import { forgetRealStations } from "./real-stations";
import {
  CHECK_IN_OUTCOMES,
  MIN_CONFIDENT_SAMPLES,
  TRUST_WINDOW_MS,
  computeTrust,
  type CheckInOutcome,
  type TrustInput,
  type TrustResult,
} from "./station-trust";

/**
 * Check-in eligibility and the denormalised trust aggregate.
 *
 * Mirrors services/station-review-service.ts — same shape of "validate, write,
 * recompute an aggregate onto the Station document" — with the eligibility rule
 * inverted. Reviews require a COMPLETED session; a check-in must NOT, because the
 * most valuable report is from the driver who turned up and could not charge.
 */

// How close you have to be for a report to count as an observation. Generous
// enough for GPS drift in a multi-storey car park, tight enough that "I heard it's
// broken" from across the city cannot move a station's score.
export const CHECK_IN_MAX_DISTANCE_KM = 0.5;

export type CheckInRejection = "too-far" | "station-missing-location";

export const isWithinCheckInRange = (
  station: { lat?: unknown; lng?: unknown },
  reportedFrom: { lat: number; lng: number },
): { ok: true } | { ok: false; reason: CheckInRejection } => {
  const lat = station.lat;
  const lng = station.lng;
  if (typeof lat !== "number" || typeof lng !== "number") {
    // A station with no coordinates cannot be proximity-checked. Refusing is the
    // safe direction: accepting would let any station missing coordinates be
    // scored from anywhere.
    return { ok: false, reason: "station-missing-location" };
  }

  const distanceKm = haversineKm({ lat, lng }, reportedFrom);
  if (distanceKm > CHECK_IN_MAX_DISTANCE_KM) {
    return { ok: false, reason: "too-far" };
  }
  return { ok: true };
};

// Jakarta is seven hours ahead of UTC all year round.
const JAKARTA_OFFSET_MS = 7 * 60 * 60 * 1000;

/** The date in Jakarta, "2026-12-26". One person has one report per station on it. */
export const checkInDay = (now: Date): string =>
  new Date(now.getTime() + JAKARTA_OFFSET_MS).toISOString().slice(0, 10);

/**
 * Saves a report, in place of an earlier one by the same person on the same day.
 *
 * It replaces the whole document. Updating only what was sent would leave "the
 * cable is broken" attached to the report that says it works again.
 */
export const saveCheckIn = async (
  report: {
    user: string;
    station: string;
    outcome: CheckInOutcome;
    connectorType?: string;
    note?: string;
    reportedFrom: { lat: number; lng: number };
  },
  now: Date = new Date(),
) => {
  const day = checkInDay(now);
  const replace = () =>
    StationCheckIn.findOneAndReplace(
      { station: report.station, user: report.user, day },
      { ...report, day },
      {
        upsert: true,
        returnDocument: "after",
        runValidators: true,
        includeResultMetadata: true,
      },
    );

  let result;
  try {
    result = await replace();
  } catch (err) {
    if (!isDuplicateKeyError(err)) {
      throw err;
    }
    // A simultaneous report was first, so now there is one to replace.
    result = await replace();
  }

  if (!result.value) {
    throw new Error("The report was not stored");
  }
  return {
    checkIn: result.value,
    created: !result.lastErrorObject?.updatedExisting,
  };
};

const RECENT_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const LATEST_REPORTS = 5;

/** From when on a report is recent. */
export const recentSince = (now: Date) =>
  new Date(now.getTime() - RECENT_DAYS * DAY_MS);

/** Everybody's latest report, out of a list that has the newest first. */
export const latestPerPerson = <T extends { user: unknown }>(reports: T[]): T[] => {
  const seen = new Set<string>();
  return reports.filter(({ user }) => {
    const person = String(user);
    return !seen.has(person) && seen.add(person);
  });
};

/**
 * What still counts out of a list that has the newest first: everybody's latest report,
 * unless an admin has put the station back online since. That dealt with it.
 */
export const openReports = <
  T extends { user: unknown; outcome: CheckInOutcome; createdAt: Date },
>(
  reports: T[],
  reopenedAt: Date | null | undefined,
) => {
  const latest = latestPerPerson(reports).filter(
    ({ createdAt }) => !reopenedAt || createdAt >= reopenedAt,
  );
  const bad = latest.filter(
    ({ outcome }) => outcome === "BROKEN" || outcome === "INACCESSIBLE",
  );
  return {
    people: latest.length,
    bad,
    /** More of them could not charge than could. */
    broken: bad.length > latest.length - bad.length,
  };
};

/**
 * What drivers found at a station in the last week, for everybody to read.
 *
 * Everybody counts once, with their latest report, the same as in the trust score.
 * Who it was, where they stood and what they wrote stay out: nobody told them that
 * others would read it.
 */
export const recentReports = async (
  stationId: string,
  now: Date = new Date(),
) => {
  const reports = await StationCheckIn.find(
    { station: stationId, createdAt: { $gte: recentSince(now) } },
    { user: 1, outcome: 1, connectorType: 1, createdAt: 1 },
  )
    .sort({ createdAt: -1 })
    .lean();

  const latest = latestPerPerson(reports);

  return {
    days: RECENT_DAYS,
    people: latest.length,
    outcomes: Object.fromEntries(
      CHECK_IN_OUTCOMES.map((outcome) => [
        outcome,
        latest.filter((report) => report.outcome === outcome).length,
      ]),
    ) as Record<CheckInOutcome, number>,
    latest: latest
      .slice(0, LATEST_REPORTS)
      .map(({ outcome, connectorType, createdAt }) => ({
        outcome,
        connectorType: connectorType ?? null,
        createdAt,
      })),
  };
};

/**
 * Recomputes a station's trust score from its recent check-ins and denormalises
 * it onto the Station document.
 *
 * Same trade-off as recomputeStationRating: a concurrent write can interleave and
 * leave the aggregate one check-in stale, which self-corrects on the next report.
 * A per-station lock is not worth the cost for a number that is explicitly an
 * estimate.
 */
export const recomputeStationTrust = async (
  stationId: string,
  now: Date = new Date(),
): Promise<TrustResult> => {
  const empty: TrustResult = {
    score: null,
    sampleCount: 0,
    effectiveSamples: 0,
    confident: false,
  };

  if (!mongoose.Types.ObjectId.isValid(stationId)) {
    return empty;
  }

  let trust: TrustResult;
  let reportedBroken: boolean;
  let isReal: boolean;
  try {
    // Only the scoring window is read — older rows contribute a weight under 1%
    // and there is no reason to pull a year of history to ignore it.
    const since = new Date(now.getTime() - TRUST_WINDOW_MS);
    const [station, checkIns] = await Promise.all([
      Station.findById(stationId, { reopenedAt: 1, source: 1 }).lean(),
      StationCheckIn.find(
        { station: stationId, createdAt: { $gte: since } },
        { user: 1, outcome: 1, createdAt: 1 },
      )
        .sort({ createdAt: -1 })
        .lean(),
    ]);
    trust = computeTrust(checkIns as unknown as TrustInput[], now.getTime());
    const thisWeek = checkIns.filter(({ createdAt }) => createdAt >= recentSince(now));
    reportedBroken = openReports(thisWeek, station?.reopenedAt).broken;
    isReal = Boolean(station?.source);
  } catch (err) {
    logger.error({ err, stationId }, "Failed to recompute station trust");
    return empty;
  }

  try {
    await Station.findByIdAndUpdate(stationId, {
      // null when there is not enough evidence — NOT 0. "No reports" and
      // "everyone says it's broken" are opposite facts and must not collapse.
      trustScore: trust.score,
      trustSampleCount: trust.sampleCount,
      reportedBroken,
      trustUpdatedAt: now,
    });
    if (isReal) forgetRealStations();
  } catch (err) {
    logger.error({ err, stationId }, "Failed to persist station trust");
  }

  return trust;
};

// How old a score may get before it is worked out again.
const TRUST_MAX_AGE_MS = DAY_MS;

// The mark "reported as not working" is about a week, so a day late is a lot.
const BROKEN_MAX_AGE_MS = 60 * 60 * 1000;

// Per round. With a round every five minutes that is 57,600 stations a day, and one
// round stays short enough not to get in the way of someone starting a charge.
const TRUST_REFRESH_BATCH = 200;

/**
 * Works out again every score that is more than a day old, and every hour whether a
 * station that is reported as not working still is.
 *
 * A score is only computed when someone reports, but it also has to change when
 * nobody does: reports lose weight, and after 60 days they no longer count. Without
 * this, a station nobody visits any more keeps saying "100% works", or that it is broken.
 *
 * Runs from a timer, so it never throws. The cached station pages are left alone:
 * they expire by themselves within half a minute.
 */
export const refreshStaleTrust = async (
  now: Date = new Date(),
): Promise<number> => {
  let stale: { _id: unknown }[];
  try {
    stale = await Station.find(
      {
        $or: [
          {
            trustSampleCount: { $gt: 0 },
            trustUpdatedAt: { $lt: new Date(now.getTime() - TRUST_MAX_AGE_MS) },
          },
          {
            reportedBroken: true,
            trustUpdatedAt: { $lt: new Date(now.getTime() - BROKEN_MAX_AGE_MS) },
          },
        ],
      },
      { _id: 1 },
    )
      .sort({ trustUpdatedAt: 1 })
      .limit(TRUST_REFRESH_BATCH)
      .lean();
  } catch (err) {
    logger.error({ err }, "Failed to look for stale station trust");
    return 0;
  }

  for (const { _id } of stale) {
    await recomputeStationTrust(String(_id), now);
  }
  return stale.length;
};

export { MIN_CONFIDENT_SAMPLES };
