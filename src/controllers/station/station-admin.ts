import { Request, Response, NextFunction } from "express";
import { validationResult } from "express-validator";
import mongoose, { type ClientSession } from "mongoose";

import HttpError, { toHttpError } from "../../models/http-error";
import ChargingTicket from "../../models/charging-ticket";
import Reservation from "../../models/reservation";
import Station, { toGeoPoint } from "../../models/station";
import { possibleFreePorts } from "../../services/free-ports";
import { dropTickets, payBack } from "../../services/payment/payments";
import { tellWatchers } from "../../services/push/station-watch";
import { forgetRealStations } from "../../services/real-stations";
import { invalidateStation } from "../../services/station-cache";
import { isDuplicateKeyError } from "../../utils/duplicate-key";
import {
  deletePublicImageFile,
  getPublicImagePathFromFile,
} from "../../utils/image-paths";

const saveError = (err: unknown, failure: string) =>
  isDuplicateKeyError(err)
    ? new HttpError(
        "There is a station with this name at this address already.",
        409
      )
    : toHttpError(err, failure);

/**
 * Creates a new charging station
 * 
 * @purpose Admin endpoint to add new charging stations to the network
 * @validates Validates all station details including connectors, pricing, and location
 * @body name, lat, lng, address, connectors, status, lastUpdatedISO, photos, pricing, amenities, notes
 * @returns JSON response with created station details
 */
const addStation = async (req: Request, res: Response, next: NextFunction) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return next(
      new HttpError("Invalid inputs passed, please check your data.", 422)
    );
  }

  const {
    name,
    lat,
    lng,
    address,
    connectors,
    status,
    lastUpdatedISO,
    photos = [],
    pricing,
    amenities = [],
    notes,
  } = req.body;

  const newStation = new Station({
    name,
    lat,
    lng,
    address,
    connectors,
    status,
    lastUpdatedISO,
    photos,
    // Set from the uploaded multipart file when present (utils/image-paths gives
    // the public path); omitted otherwise so gradient photos remain the fallback.
    ...(req.file ? { featuredImage: getPublicImagePathFromFile(req.file) } : {}),
    pricing,
    amenities,
    notes,
    location: toGeoPoint(lat, lng),
  });

  try {
    await newStation.save();
  } catch (err) {
    return next(saveError(err, "Creating station failed, please try again."));
  }

  res.status(201).json({
    message: "New station added successfully!",
    station: newStation.toObject({ getters: true }),
  });
};

// The next import would undo it.
const refuseReal = (station: { source?: unknown }) => {
  if (station.source) {
    throw new HttpError(
      "This station comes from Open Charge Map. Correct it there.",
      409
    );
  }
};

/** Changes what the request names, and answers the station with the photo it had. */
const changeStation = async (req: Request, session: ClientSession) => {
  const {
    stationId,
    name,
    lat,
    lng,
    address,
    connectors,
    status,
    lastUpdatedISO,
    photos,
    pricing,
    amenities,
    notes,
    removeFeaturedImage,
  } = req.body;

  const station = await Station.findById(stationId).session(session);
  if (!station) {
    throw new HttpError("Station not found.", 404);
  }
  refuseReal(station);

  const previousImagePath = station.featuredImage;
  if (req.file) {
    station.featuredImage = getPublicImagePathFromFile(req.file);
  } else if (removeFeaturedImage === true) {
    station.featuredImage = null;
  }

  if (typeof name === "string") {
    station.name = name;
  }

  if (lat !== undefined) {
    station.lat = lat;
  }

  if (lng !== undefined) {
    station.lng = lng;
  }

  // The search finds a station by this copy of its place. Always, so that saving a
  // station that lost it brings it back.
  station.set("location", toGeoPoint(station.lat, station.lng));

  if (typeof address === "string") {
    station.address = address;
  }

  // People plug in and leave while the form is open, so the free ports in it can be
  // more than there are. Fewer is allowed: that is how a broken port is closed.
  if (Array.isArray(connectors)) {
    const free = await possibleFreePorts(station._id, connectors, session);
    station.set(
      "connectors",
      connectors.map((row, i) => ({ ...row, availablePorts: free[i] }))
    );
  }

  if (status === "AVAILABLE" || status === "BUSY" || status === "OFFLINE") {
    if (station.status === "OFFLINE" && status !== "OFFLINE") {
      station.reopenedAt = new Date();
      station.reportedBroken = false;
    }
    station.status = status;
  }

  if (typeof lastUpdatedISO === "string") {
    station.lastUpdatedISO = lastUpdatedISO;
  }

  if (Array.isArray(photos)) {
    station.set("photos", photos);
  }

  // A price that is left out stays, and null takes it away.
  if (pricing) {
    const merged = { ...station.toObject().pricing, ...pricing };
    station.pricing = Object.fromEntries(
      Object.entries(merged).filter(([, price]) => price !== null)
    ) as typeof merged;
  }

  if (Array.isArray(amenities)) {
    station.amenities = amenities;
  }

  if (typeof notes === "string") {
    station.notes = notes;
  }

  await station.save({ session });
  return { station, previousImagePath };
};

/**
 * Updates an existing charging station's information
 * 
 * @purpose Admin endpoint to modify station details, availability, pricing, etc.
 * @validates Validates input and checks station exists
 * @body stationId, name, lat, lng, address, connectors, status, lastUpdatedISO, photos, pricing, amenities, notes (all optional except stationId)
 * @returns JSON response with updated station details
 * @note All fields are optional except stationId - only provided fields are updated
 */
const updateStation = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return next(
      new HttpError("Invalid inputs passed, please check your data.", 422)
    );
  }

  let changed: Awaited<ReturnType<typeof changeStation>>;
  try {
    changed = await mongoose.connection.transaction((session) =>
      changeStation(req, session)
    );
  } catch (err) {
    return next(saveError(err, "Updating station failed, please try again."));
  }

  const { station, previousImagePath } = changed;
  if (previousImagePath && previousImagePath !== station.featuredImage) {
    await deletePublicImageFile(previousImagePath);
  }

  await invalidateStation(station.id);
  // It can be open again, or have more ports.
  void tellWatchers(station.id);

  res.status(200).json({
    message: "Station updated successfully!",
    station: station.toObject({ getters: true }),
  });
};

/**
 * Deletes a charging station from the network
 * 
 * @purpose Admin endpoint to remove a station from the system
 * @validates The station exists, and nobody is charging there
 * @behavior Cancels the reservations that are not over yet, and the tickets that were not
 *   used. Whoever paid for one gets their money back
 * @body stationId
 * @returns JSON response confirming deletion
 */
const deleteStation = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return next(
      new HttpError("Invalid inputs passed, please check your data.", 422)
    );
  }

  const { stationId } = req.body;

  let station;
  try {
    station = await Station.findById(stationId);
    if (station) refuseReal(station);
  } catch (err) {
    return next(toHttpError(err, "Deleting station failed, please try again."));
  }

  if (!station) {
    return next(new HttpError("Station not found.", 404));
  }

  const featuredImagePath = station.featuredImage;

  let due;
  try {
    // In one step with the check. Starting to charge writes to the station as well, so
    // when both happen at once, one of them starts over and sees what the other did.
    due = await mongoose.connection.transaction(async (session) => {
      const inUse = await ChargingTicket.exists({
        station: stationId,
        chargingStatus: "IN_PROGRESS",
      }).session(session);
      if (inUse) {
        throw new HttpError(
          "Somebody is charging at this station. Take it offline, and delete it when they are done.",
          409
        );
      }
      await Station.deleteOne({ _id: stationId }, { session });
      await Reservation.updateMany(
        { station: stationId },
        { stationName: station.name },
        { session }
      );
      await Reservation.updateMany(
        { station: stationId, status: "ACTIVE", endTime: { $gt: new Date() } },
        { status: "CANCELLED" },
        { session }
      );
      const tickets = await dropTickets(
        { station: stationId },
        "The station is gone.",
        session
      );
      return tickets.due;
    });
  } catch (err) {
    return next(toHttpError(err, "Deleting station failed, please try again."));
  }

  if (featuredImagePath) {
    await deletePublicImageFile(featuredImagePath);
  }

  await invalidateStation(stationId);
  for (const payment of due) await payBack(payment);

  res.status(200).json({ message: "Station deleted successfully!" });
};

/**
 * Closes a station that is really there, or opens it again
 *
 * @purpose All that an admin can change about one. The rest comes from Open Charge Map
 * @params stationId
 * @body closed
 * @returns JSON response with the station
 * @note Opening it deals with the reports there are, the same as at a sample. A station that
 *   is out of order according to Open Charge Map stays offline.
 */
const setStationClosed = async (
  req: Request<{ stationId: string }>,
  res: Response,
  next: NextFunction
) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return next(
      new HttpError("Invalid inputs passed, please check your data.", 422)
    );
  }

  const { stationId } = req.params;
  const { closed } = req.body as { closed: boolean };

  let station;
  try {
    station = await Station.findById(stationId);
    if (!station?.source) {
      return next(new HttpError("Station not found.", 404));
    }
    station.closedByAdmin = closed || undefined;
    if (!closed) {
      station.reopenedAt = new Date();
      station.reportedBroken = false;
    }
    station.status =
      closed || station.source.closed || station.source.gone ? "OFFLINE" : "UNKNOWN";
    await station.save();
  } catch (err) {
    return next(new HttpError("Updating station failed, please try again.", 500, err));
  }

  forgetRealStations();
  await invalidateStation(stationId);

  res.status(200).json({
    message: closed ? "Station closed." : "Station opened again.",
    station: station.toObject({ getters: true }),
  });
};

export { addStation, updateStation, deleteStation, setStationClosed };
