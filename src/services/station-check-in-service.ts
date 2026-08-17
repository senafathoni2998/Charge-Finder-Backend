import mongoose from "mongoose";

import Station from "../models/station";
import StationCheckIn from "../models/station-check-in";
import { haversineKm } from "../utils/geo";
import { logger } from "../logger";
import {
  MIN_CONFIDENT_SAMPLES,
  TRUST_WINDOW_MS,
  computeTrust,
  type CheckInOutcome,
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

// One report per user per station per window. A check-in is an event, so repeats
// are legitimate — but not every thirty seconds, and not as a way to bury someone
// else's report under your own.
export const CHECK_IN_COOLDOWN_MS = 30 * 60 * 1000;

export type CheckInRejection =
  | "too-far"
  | "too-soon"
  | "station-missing-location";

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

export const hasRecentCheckIn = async (
  userId: string,
  stationId: string,
  now: Date = new Date(),
): Promise<boolean> => {
  if (!userId || !stationId) return false;

  const since = new Date(now.getTime() - CHECK_IN_COOLDOWN_MS);
  const existing = await StationCheckIn.exists({
    user: userId,
    station: stationId,
    createdAt: { $gte: since },
  });
  return Boolean(existing);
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
  try {
    // Only the scoring window is read — older rows contribute a weight under 1%
    // and there is no reason to pull a year of history to ignore it.
    const since = new Date(Date.now() - TRUST_WINDOW_MS);
    const checkIns = await StationCheckIn.find(
      { station: stationId, createdAt: { $gte: since } },
      { outcome: 1, createdAt: 1 },
    ).lean();

    trust = computeTrust(
      checkIns as unknown as { outcome: CheckInOutcome; createdAt: Date }[],
    );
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
      trustUpdatedAt: new Date(),
    });
  } catch (err) {
    logger.error({ err, stationId }, "Failed to persist station trust");
  }

  return trust;
};

export { MIN_CONFIDENT_SAMPLES };
