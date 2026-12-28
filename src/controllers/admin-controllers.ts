import type { Request, Response, NextFunction } from "express";
import { validationResult } from "express-validator";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";

import HttpError from "../models/http-error";
import User from "../models/user";
import Vehicle from "../models/vehicle";
import ChargingHistory from "../models/charging-history";
import ChargingTicket from "../models/charging-ticket";
import Payment from "../models/payment";
import Reservation from "../models/reservation";
import StationCheckIn from "../models/station-check-in";
import StationReview from "../models/station-review";
import Trip from "../models/trip";
import { clearChargingProgressTimer } from "../realtime/charging-progress";
import { keepSignedIn } from "../services/account-session";
import { adjustStationConnectorAvailability } from "../services/charging-ticket-service";
import { dropTickets, payBack } from "../services/payment/payments";
import { forgetAccount, forgetDevices } from "../services/push/push";
import { findStationIssues } from "../services/station-issues";
import { isDuplicateKeyError } from "../utils/duplicate-key";
import {
  deletePublicImageFile,
  getPublicImagePathFromFile,
} from "../utils/image-paths";

/**
 * Retrieves all users from the database
 * 
 * @purpose Admin endpoint to fetch the complete list of registered users
 * @returns JSON response containing array of users (passwords excluded)
 * @security Only excludes password field from response for security
 */
// An unbounded User.find() loaded every account — each carrying its embedded
// vehicles and tickets arrays — into memory and serialized the lot. At any real
// user count that is not a slow page but an out-of-memory crash of the whole
// process, triggered by an admin opening a screen.
const DEFAULT_USER_PAGE = 100;
const MAX_USER_PAGE = 500;

const parsePositiveInt = (value: unknown): number | null => {
  const parsed = Number(Array.isArray(value) ? value[0] : value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : null;
};

const getUsers = async (req: Request, res: Response, next: NextFunction) => {
  const requestedLimit = parsePositiveInt(req.query?.limit);
  const limit = Math.min(
    requestedLimit && requestedLimit > 0 ? requestedLimit : DEFAULT_USER_PAGE,
    MAX_USER_PAGE,
  );
  const offset = parsePositiveInt(req.query?.offset) ?? 0;

  try {
    const [users, total] = await Promise.all([
      User.find()
        .select("-password")
        // _id is monotonic and unique, so pages cannot overlap or skip rows the
        // way an unstable sort key can.
        .sort({ _id: 1 })
        .skip(offset)
        .limit(limit)
        .lean(),
      User.countDocuments(),
    ]);

    // `total` is returned so the client can say "showing N of M" instead of
    // presenting a truncated list as the entire user base.
    res.status(200).json({ users, total, limit, offset });
  } catch (err) {
    return next(new HttpError("Fetching users failed, please try again.", 500, err));
  }
};

/**
 * Creates a new user account (admin or regular user)
 * 
 * @purpose Admin endpoint to manually create user accounts with specified role
 * @validates Checks for duplicate email addresses before creation
 * @security Hashes password with bcrypt (12 salt rounds) before storing
 * @body name, email, password, region (optional), role (admin/user)
 * @returns JSON response with created user details (password excluded)
 */
const createUser = async (req: Request, res: Response, next: NextFunction) => {
  // Validate request data (from express-validator middleware)
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return next(
      new HttpError("Invalid inputs passed, please check your data.", 422)
    );
  }

  const { name, email, password, region, role } = req.body;

  // Check if user with this email already exists
  let existingUser;
  try {
    existingUser = await User.findOne({ email });
  } catch (err) {
    return next(new HttpError("Creating user failed, please try again.", 500, err));
  }

  if (existingUser) {
    return next(new HttpError("User exists already.", 422));
  }

  // Hash password for secure storage
  let hashedPassword;
  try {
    hashedPassword = await bcrypt.hash(password, 12);
  } catch (err) {
    return next(
      new HttpError("Could not create user, please try again.", 500, err)
    );
  }

  // Create new user instance with sanitized role
  const newUser = new User({
    name,
    email,
    password: hashedPassword,
    region: region || "",
    role: role === "admin" ? "admin" : "user", // Only allow 'admin' or default to 'user'
  });

  try {
    await newUser.save();
  } catch (err) {
    return next(
      isDuplicateKeyError(err)
        ? new HttpError("User exists already.", 422)
        : new HttpError("Creating user failed, please try again.", 500, err)
    );
  }

  // Remove password from response object
  const { password: _, ...userWithoutPassword } = newUser.toObject({
    getters: true,
  });

  res.status(201).json({
    message: "User created successfully!",
    user: userWithoutPassword,
  });
};

// An admin who removes themselves may be the last one, and then nobody is left to
// undo it. Compares with the id from the database, because the address can spell
// the same id in capitals.
const isOwnAccount = (req: Pick<Request, "user">, user: { id: string }) =>
  req.user !== undefined && req.user.id === user.id;

/**
 * Updates an existing user's information
 * 
 * @purpose Admin endpoint to modify user details including role, profile image, and password
 * @validates Checks email uniqueness if email is being changed
 * @security Re-hashes password if provided, validates role changes
 * @behavior Suspending cancels the reservations that are not over yet. Activating the
 *   account again does not bring them back
 * @imageHandling Supports profile image upload via multer, deletes old image on update
 * @params userId - User ID from URL params
 * @body name, region, email, role, password (all optional)
 * @file Profile image file (optional, handled by multer middleware)
 * @returns JSON response with updated user details (password excluded)
 */
const updateUser = async (req: Request<{ userId: string }>, res: Response, next: NextFunction) => {
  // Validate request data
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return next(
      new HttpError("Invalid inputs passed, please check your data.", 422)
    );
  }

  const { userId } = req.params;
  const { name, region, email, role, password, status } = req.body;

  // Fetch user to update
  let user;
  try {
    user = await User.findById(userId);
  } catch (err) {
    return next(new HttpError("Updating user failed, please try again.", 500, err));
  }

  if (!user) {
    return next(new HttpError("User not found.", 404));
  }

  const ownAccount = isOwnAccount(req, user);
  if (ownAccount && status === "suspended") {
    return next(new HttpError("You can't suspend your own account.", 409));
  }
  if (ownAccount && role === "user") {
    return next(new HttpError("You can't remove your own admin role.", 409));
  }

  // If email is being changed, verify it's not already in use
  if (typeof email === "string" && email !== user.email) {
    let existingUser;
    try {
      existingUser = await User.findOne({ email });
    } catch (err) {
      return next(
        new HttpError("Updating user failed, please try again.", 500, err)
      );
    }

    if (existingUser) {
      return next(new HttpError("Email is already in use.", 422));
    }

    user.email = email;
  }

  // Update basic fields if provided
  if (typeof name === "string") {
    user.name = name;
  }

  if (typeof region === "string") {
    user.region = region;
  }

  // Handle profile image update
  const nextImagePath = req.file
    ? getPublicImagePathFromFile(req.file)
    : user.image;
  const previousImagePath = user.image;
  if (req.file) {
    user.image = nextImagePath;
  }

  // Update role if valid value provided
  if (role === "admin" || role === "user") {
    user.role = role;
  }

  // The admin UI has been sending this field since before it existed on the
  // schema, so the suspend/activate toggle silently no-opped and the chip snapped
  // back. authMiddleware now enforces it on the next request.
  if (status === "active" || status === "suspended") {
    user.status = status;
  }

  // Update password if provided (re-hash for security)
  if (typeof password === "string") {
    try {
      user.password = await bcrypt.hash(password, 12);
      user.passwordChangedAt = new Date();
    } catch (err) {
      return next(
        new HttpError("Updating user failed, please try again.", 500, err)
      );
    }
  }

  // Save updated user to database
  let due: mongoose.Types.ObjectId[];
  try {
    due = await mongoose.connection.transaction(async (session) => {
      await user.save({ session });
      if (status === "suspended") {
        // They would keep ports from others, for somebody who cannot sign in.
        await Reservation.updateMany(
          { user: userId, status: "ACTIVE", endTime: { $gt: new Date() } },
          { status: "CANCELLED" },
          { session }
        );
        // And they could neither use a ticket nor get their money back for it.
        const tickets = await dropTickets(
          { user: userId },
          "The account is suspended.",
          session
        );
        return tickets.due;
      }
      return [];
    });
  } catch (err) {
    return next(
      isDuplicateKeyError(err)
        ? new HttpError("Email is already in use.", 422)
        : new HttpError("Updating user failed, please try again.", 500, err)
    );
  }

  if (ownAccount && typeof password === "string") {
    await keepSignedIn(req, user);
  }
  if (typeof password === "string" || status === "suspended") {
    await forgetDevices(userId);
  }
  for (const payment of due) await payBack(payment);

  // Clean up old profile image if it was replaced
  if (req.file && previousImagePath && previousImagePath !== nextImagePath) {
    await deletePublicImageFile(previousImagePath);
  }

  // Remove password from response
  const { password: _, ...userWithoutPassword } = user.toObject({
    getters: true,
  });

  res.status(200).json({
    message: "User updated successfully!",
    user: userWithoutPassword,
  });
};

/**
 * Deletes a user and what the app kept about them
 * 
 * @purpose Admin endpoint to completely remove a user from the system
 * @cascade Deletes the user's vehicles, charging tickets, charging history, reservations
 *   and trips, and gives the port of a running session back. Reviews and condition
 *   reports stay without a name, and the reports without the reporter's position. What
 *   was paid stays too, without who paid it, and goes back for a ticket that was not used
 * @transaction Uses MongoDB session to ensure atomic deletion of related data
 * @cleanup Removes user's profile image from file system after successful deletion
 * @params userId - User ID from URL params
 * @returns JSON response confirming deletion
 */
const deleteUser = async (req: Request<{ userId: string }>, res: Response, next: NextFunction) => {
  // Validate request data
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return next(
      new HttpError("Invalid inputs passed, please check your data.", 422)
    );
  }

  const { userId } = req.params;

  // Fetch user to delete
  let user;
  try {
    user = await User.findById(userId);
  } catch (err) {
    return next(new HttpError("Deleting user failed, please try again.", 500, err));
  }

  if (!user) {
    return next(new HttpError("User not found.", 404));
  }

  if (isOwnAccount(req, user)) {
    return next(new HttpError("You can't delete your own account.", 409));
  }

  let ended: { tickets: string[]; due: mongoose.Types.ObjectId[] };
  try {
    ended = await mongoose.connection.transaction(async (session) => {
      const { due } = await dropTickets({ user: userId }, "The account is gone.", session);
      await Payment.updateMany({ user: userId }, { $unset: { user: 1 } }, { session });
      const charging = await ChargingTicket.find({
        user: userId,
        chargingStatus: "IN_PROGRESS",
      }).session(session);
      await ChargingTicket.deleteMany({ user: userId }).session(session);
      for (const ticket of charging) {
        if (ticket.portReserved && ticket.connectorType) {
          await adjustStationConnectorAvailability(
            String(ticket.station),
            ticket.connectorType,
            1,
            session
          );
        }
      }

      await Vehicle.deleteMany({ owner: userId }).session(session);
      await ChargingHistory.deleteMany({ user: userId }).session(session);
      await Reservation.deleteMany({ user: userId }).session(session);
      await Trip.deleteMany({ user: userId }).session(session);
      await forgetAccount(userId, session);

      // Reviews and condition reports are about the station, so they stay, under an id
      // that is nobody's. One id for the whole account: the trust score counts people,
      // and a station has one review per person.
      const nobody = new mongoose.Types.ObjectId();
      const options = { session, timestamps: false };
      await StationReview.updateMany(
        { user: userId },
        { $set: { user: nobody } },
        options
      );
      await StationCheckIn.updateMany(
        { user: userId },
        { $set: { user: nobody }, $unset: { reportedFrom: 1 } },
        options
      );

      await User.deleteOne({ _id: userId }).session(session);

      return { tickets: charging.map((ticket) => ticket.id), due };
    });
  } catch (err) {
    return next(new HttpError("Deleting user failed, please try again.", 500, err));
  }

  ended.tickets.forEach(clearChargingProgressTimer);
  for (const payment of ended.due) await payBack(payment);

  if (user.image) {
    await deletePublicImageFile(user.image);
  }

  res.status(200).json({ message: "User deleted successfully!" });
};

/** Which stations probably have something wrong in their data, the worst first. */
const getStationIssues = async (
  _req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    res.status(200).json(await findStationIssues());
  } catch (err) {
    return next(
      new HttpError("Checking the stations failed, please try again.", 500, err),
    );
  }
};

export {
  getStationIssues,
  getUsers,
  createUser,
  updateUser,
  deleteUser,
};
