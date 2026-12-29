import { Request, Response, NextFunction } from "express";
import { validationResult } from "express-validator";
import mongoose, { type ClientSession } from "mongoose";

import HttpError, { toHttpError } from "../../models/http-error";
import Vehicle from "../../models/vehicle";
import User from "../../models/user";
import { batteryLevel } from "../../services/vehicle-battery-service";

const MAX_VEHICLES_PER_USER = 3;

/** This vehicle, or why this person cannot change it. */
const findOwnVehicle = async (
  vehicleId: string,
  userId: string,
  notTheirs: string,
  session: ClientSession | null = null
) => {
  const vehicle = await Vehicle.findById(vehicleId).session(session);
  if (!vehicle) {
    throw new HttpError("Vehicle not found.", 404);
  }
  if (vehicle.owner.toString() !== userId) {
    throw new HttpError(notTheirs, 403);
  }
  return vehicle;
};

/**
 * Adds a new vehicle to a user's account
 * 
 * @purpose Endpoint for users to register a new electric vehicle
 * @validates Validates input format and enforces vehicle limit per user
 * @limit Maximum 3 vehicles per user (configurable via MAX_VEHICLES_PER_USER)
 * @transaction Uses MongoDB session to ensure atomic creation of vehicle and user update
 * @body name, connector_type, min_power, userId, batteryCapacity (optional), batteryPercent (optional)
 * @returns JSON response with created vehicle details
 */
const addNewVehicle = async (
  req: Request & { user?: { id: string } },
  res: Response,
  next: NextFunction
) => {
  // Validate request data
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return next(
      new HttpError("Invalid inputs passed, please check your data.", 422)
    );
  }

  // Authorization: attach the vehicle to the authenticated session user only —
  // never trust a userId from the request body (prevents IDOR).
  const ownerId = req.user?.id ?? req.session?.user?.id;
  if (!ownerId) {
    return next(new HttpError("Authentication required.", 401));
  }
  const { name, connector_type, min_power, batteryCapacity, batteryPercent } =
    req.body;

  let newVehicle;
  try {
    newVehicle = await mongoose.connection.transaction(async (session) => {
      const count = await Vehicle.countDocuments({ owner: ownerId }).session(session);
      if (count >= MAX_VEHICLES_PER_USER) {
        throw new HttpError(
          `Vehicle limit reached. Max ${MAX_VEHICLES_PER_USER} vehicles allowed.`,
          422
        );
      }

      const vehicle = new Vehicle({
        name,
        connector_type,
        min_power,
        batteryCapacity,
        ...(batteryPercent !== undefined && batteryLevel(batteryPercent)),
        owner: ownerId,
      });
      await vehicle.save({ session });

      // Two at the same time meet here, and then the second one counts again.
      const { matchedCount } = await User.updateOne(
        { _id: ownerId },
        { $push: { vehicles: vehicle._id } },
        { session }
      );
      if (matchedCount === 0) {
        throw new HttpError("User does not exist, please signup instead.", 422);
      }
      return vehicle;
    });
  } catch (err) {
    return next(toHttpError(err, "Creating vehicle failed, please try again."));
  }

  res
    .status(201)
    .json({ message: "New vehicle added successfully!", vehicle: newVehicle });
};

/**
 * Updates an existing vehicle's details
 * 
 * @purpose Endpoint for users to modify their registered vehicle information
 * @validates Validates input and ensures user owns the vehicle
 * @authorization Verifies user has permission to update the specified vehicle
 * @body vehicleId, and what changes: name, connector_type, min_power, batteryCapacity, batteryPercent
 * @returns JSON response with updated vehicle details
 */
const updateVehicle = async (
  req: Request & { user?: { id: string } },
  res: Response,
  next: NextFunction
) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return next(
      new HttpError("Invalid inputs passed, please check your data.", 422)
    );
  }

  const {
    vehicleId,
    name,
    connector_type,
    min_power,
    userId,
    batteryCapacity,
    batteryPercent,
  } = req.body;
  const sessionUserId = req.user?.id;
  const effectiveUserId = userId || sessionUserId;

  if (!effectiveUserId) {
    return next(new HttpError("Authentication required.", 401));
  }

  // Verify session user is authorized to update this vehicle
  if (sessionUserId && userId && sessionUserId !== userId) {
    return next(new HttpError("Not authorized to update this vehicle.", 403));
  }

  let vehicle;
  try {
    vehicle = await findOwnVehicle(
      vehicleId,
      effectiveUserId,
      "Not authorized to update this vehicle."
    );
  } catch (err) {
    return next(toHttpError(err, "Updating vehicle failed, please try again."));
  }

  if (typeof name === "string") {
    vehicle.name = name;
  }

  if (Array.isArray(connector_type)) {
    vehicle.connector_type = connector_type;
  }

  if (min_power !== undefined) {
    vehicle.min_power = min_power;
  }

  if (typeof batteryCapacity === "number" && Number.isFinite(batteryCapacity)) {
    vehicle.batteryCapacity = batteryCapacity;
  }

  if (batteryPercent !== undefined) {
    vehicle.set(batteryLevel(batteryPercent));
  }

  try {
    await vehicle.save();
  } catch (err) {
    return next(
      new HttpError("Updating vehicle failed, please try again.", 500, err)
    );
  }

  res.status(200).json({
    message: "Vehicle updated successfully!",
    vehicle: vehicle.toObject({ getters: true }),
  });
};

/**
 * Sets a vehicle as the active/default vehicle for the user
 * 
 * @purpose Endpoint to designate which vehicle is currently in use
 * @behavior When activating a vehicle, automatically deactivates all other user vehicles
 * @transaction Uses MongoDB session to ensure only one vehicle is active at a time
 * @authorization Verifies user owns the vehicle before allowing status change
 * @body vehicleId, active (boolean), userId
 * @returns JSON response with updated vehicle details
 */
const setActiveVehicle = async (
  req: Request & { user?: { id: string } },
  res: Response,
  next: NextFunction
) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return next(
      new HttpError("Invalid inputs passed, please check your data.", 422)
    );
  }

  const { vehicleId, active, userId } = req.body;
  const sessionUserId = req.user?.id;
  const effectiveUserId = userId || sessionUserId;

  if (!effectiveUserId) {
    return next(new HttpError("Authentication required.", 401));
  }

  if (sessionUserId && userId && sessionUserId !== userId) {
    return next(new HttpError("Not authorized to update this vehicle.", 403));
  }

  const nextActive = typeof active === "boolean" ? active : true;

  let vehicle;
  try {
    vehicle = await mongoose.connection.transaction(async (session) => {
      const chosen = await findOwnVehicle(
        vehicleId,
        effectiveUserId,
        "Not authorized to update this vehicle.",
        session
      );
      if (nextActive) {
        await Vehicle.updateMany(
          { owner: effectiveUserId, _id: { $ne: chosen._id }, active: true },
          { $set: { active: false } },
          { session }
        );
      }
      chosen.active = nextActive;
      return chosen.save({ session });
    });
  } catch (err) {
    return next(toHttpError(err, "Updating vehicle failed, please try again."));
  }

  res.status(200).json({
    message: "Vehicle active status updated successfully!",
    vehicle: vehicle.toObject({ getters: true }),
  });
};

/**
 * Deletes a vehicle from the user's account
 * 
 * @purpose Endpoint for users to remove a registered vehicle
 * @authorization Verifies user owns the vehicle before allowing deletion
 * @transaction Uses MongoDB session to ensure atomic deletion from both vehicle and user collections
 * @cascade Removes vehicle reference from user's vehicles array
 * @body vehicleId, userId
 * @returns JSON response confirming deletion
 */
const deleteVehicle = async (
  req: Request & { user?: { id: string } },
  res: Response,
  next: NextFunction
) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return next(
      new HttpError("Invalid inputs passed, please check your data.", 422)
    );
  }

  const { vehicleId, userId } = req.body;
  const sessionUserId = req.user?.id;
  const effectiveUserId = userId || sessionUserId;

  if (!effectiveUserId) {
    return next(new HttpError("Authentication required.", 401));
  }

  if (sessionUserId && userId && sessionUserId !== userId) {
    return next(new HttpError("Not authorized to delete this vehicle.", 403));
  }

  try {
    await mongoose.connection.transaction(async (session) => {
      const vehicle = await findOwnVehicle(
        vehicleId,
        effectiveUserId,
        "Not authorized to delete this vehicle.",
        session
      );
      await vehicle.deleteOne({ session });
      await User.updateOne(
        { _id: vehicle.owner },
        { $pull: { vehicles: vehicle._id } },
        { session }
      );
    });
  } catch (err) {
    return next(toHttpError(err, "Deleting vehicle failed, please try again."));
  }

  res.status(200).json({ message: "Vehicle deleted successfully!" });
};

export {
  addNewVehicle,
  updateVehicle,
  setActiveVehicle,
  deleteVehicle,
};
