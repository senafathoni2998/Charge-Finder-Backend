import type { Request } from "express";
import { validationResult } from "express-validator";

import { NotFoundError, UnauthorizedError, ValidationError } from "../../errors";
import { asyncHandler } from "../../middleware/async-handler";
import HttpError from "../../models/http-error";
import Station from "../../models/station";
import StationWatch from "../../models/station-watch";
import Vehicle from "../../models/vehicle";
import { canHear } from "../../services/push/push";
import { watch } from "../../services/push/station-watch";
import { onlyAtSamples } from "../../services/real-stations";

const whoAndWhere = (req: Request) => {
  if (!validationResult(req).isEmpty()) throw new ValidationError();
  if (!req.user) throw new UnauthorizedError("Authentication required.");
  return { user: req.user.id, station: String(req.params.stationId) };
};

/** Whether this person hears of a free port here, until when, and whether they can. */
const getWatch = asyncHandler(async (req, res) => {
  const theirs = whoAndWhere(req);
  const available = await canHear(theirs.user);
  const waiting = available
    ? await StationWatch.findOne({ ...theirs, expiresAt: { $gt: new Date() } }).lean()
    : null;
  res.status(200).json({ available, until: waiting?.expiresAt ?? null });
});

/**
 * Tells somebody once when a port that fits their car is free here
 *
 * @params stationId
 * @body vehicleId (optional, otherwise the car in use)
 * @returns JSON response with `until`
 * @note Nothing is reserved, and everybody who waits is told at the same time
 */
const watchStation = asyncHandler(async (req, res) => {
  const { user, station: stationId } = whoAndWhere(req);
  if (!(await canHear(user))) {
    throw new HttpError("Notifications aren't available yet.", 503);
  }
  const station = await Station.findById(stationId, { source: 1 });
  if (!station) throw new NotFoundError("Station not found.");
  // Nobody says how many ports of a real one are free.
  onlyAtSamples(station);

  const { vehicleId } = req.body ?? {};
  const car = await Vehicle.findOne(
    { owner: user, ...(vehicleId ? { _id: vehicleId } : { active: true }) },
    { connector_type: 1 }
  ).lean();
  if (vehicleId && !car) throw new NotFoundError("Vehicle not found.");
  const until = await watch(user, station._id, car?.connector_type ?? []);
  res.status(201).json({ message: "You will hear when a port is free.", until });
});

const unwatchStation = asyncHandler(async (req, res) => {
  await StationWatch.deleteOne(whoAndWhere(req));
  res.status(200).json({ message: "You will not hear of a free port here." });
});

export { getWatch, unwatchStation, watchStation };
