import { Request, Response, NextFunction } from "express";
import { validationResult } from "express-validator";
import mongoose from "mongoose";

import HttpError from "../../models/http-error";
import Station from "../../models/station";
import StationCheckIn from "../../models/station-check-in";
import { invalidateStation } from "../../services/station-cache";
import {
  hasRecentCheckIn,
  isWithinCheckInRange,
  recomputeStationTrust,
} from "../../services/station-check-in-service";
import { MIN_CONFIDENT_SAMPLES } from "../../services/station-trust";
import { incrementCounter } from "../../observability/metrics";
import { logger } from "../../logger";

/**
 * Files a driver's report of what they found at a station.
 *
 * This is the correction for `availablePorts` only moving when someone charges
 * through this app. It is deliberately NOT gated on having charged here: the most
 * valuable report comes from the driver who arrived and could not.
 */
const createStationCheckIn = async (
  req: Request<{ stationId: string }> & { user?: { id: string } },
  res: Response,
  next: NextFunction,
) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return next(
      new HttpError("Invalid inputs passed, please check your data.", 422),
    );
  }

  const sessionUserId = req.user?.id ?? req.session?.user?.id;
  if (!sessionUserId) {
    return next(new HttpError("Authentication required.", 401));
  }

  const { stationId } = req.params;
  if (!mongoose.Types.ObjectId.isValid(stationId)) {
    return next(new HttpError("Invalid station id.", 422));
  }

  const { outcome, connectorType, note, lat, lng } = req.body;

  let station;
  try {
    station = await Station.findById(stationId).select({ lat: 1, lng: 1 });
  } catch (err) {
    return next(new HttpError("Saving your report failed, please try again.", 500));
  }

  if (!station) {
    return next(new HttpError("Station not found.", 404));
  }

  const range = isWithinCheckInRange(station, { lat, lng });
  if (!range.ok) {
    if (range.reason === "station-missing-location") {
      return next(
        new HttpError("This station has no location on file yet.", 409),
      );
    }
    return next(
      new HttpError("You need to be at the station to report on it.", 403),
    );
  }

  try {
    if (await hasRecentCheckIn(sessionUserId, stationId)) {
      // 429 rather than 403: this is a rate limit, not a permission problem, and
      // the difference tells the client whether waiting will help.
      return next(
        new HttpError("You've already reported on this station recently.", 429),
      );
    }
  } catch (err) {
    // A failed cooldown read must not block a genuine report. Duplicate reports
    // are self-limiting through the recency weighting; a lost fault report is not.
    logger.warn({ err, stationId }, "Check-in cooldown check failed; allowing");
  }

  let checkIn;
  try {
    checkIn = await StationCheckIn.create({
      user: sessionUserId,
      station: stationId,
      outcome,
      ...(connectorType ? { connectorType } : {}),
      ...(typeof note === "string" && note.trim() ? { note: note.trim() } : {}),
      reportedFrom: { lat, lng },
    });
  } catch (err) {
    return next(new HttpError("Saving your report failed, please try again.", 500));
  }

  incrementCounter(
    "cf_station_check_ins_total",
    1,
    "Driver reports filed about real-world station condition",
  );

  // The report is already saved, so neither of these may fail the request.
  const trust = await recomputeStationTrust(stationId);
  await invalidateStation(stationId).catch(() => {});

  res.status(201).json({
    message: "Thanks — that helps the next driver.",
    checkIn: {
      id: checkIn.id,
      outcome: checkIn.outcome,
      connectorType: checkIn.connectorType ?? null,
      note: checkIn.note ?? null,
      createdAt: checkIn.createdAt,
    },
    trust: {
      score: trust.score,
      sampleCount: trust.sampleCount,
      confident: trust.confident,
      minSamples: MIN_CONFIDENT_SAMPLES,
    },
  });
};

export { createStationCheckIn };
