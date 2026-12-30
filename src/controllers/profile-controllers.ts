import type { Request, Response, NextFunction } from "express";
import mongoose, { type HydratedDocument } from "mongoose";
import HttpError, { toHttpError } from "../models/http-error";

import User from "../models/user";
import { keepSignedIn } from "../services/account-session";
import {
  fetchChargingHistoryBetween,
  fetchChargingHistoryForUser,
} from "../services/charging-history-service";
import { deleteAccount } from "../services/delete-account";
import { collectOwnData } from "../services/own-data";
import { forgetDevices } from "../services/push/push";
import { storedEmail } from "../routes/validators";
import { DEMO_USER } from "../startup/data/demo-data";
import { isDuplicateKeyError } from "../utils/duplicate-key";
import {
  deletePublicImageFile,
  getPublicImagePathFromFile,
} from "../utils/image-paths";

const bcrypt = require("bcryptjs");
const { validationResult } = require("express-validator");

const NO_PASSWORD = "This account has no password yet.";

/**
 * Saves what somebody changed with their password. Not when that is not the password any
 * more: whoever owns the address can have come for the account since we looked at it.
 */
const saveIfStillTheirs = async (user: HydratedDocument<unknown>, password: string) => {
  user.$where = { password };
  try {
    await user.save();
  } catch (err) {
    throw err instanceof mongoose.Error.DocumentNotFoundError
      ? new HttpError("Current password is incorrect.", 401)
      : err;
  }
};

/**
 * Retrieves the authenticated user's profile information
 * 
 * @purpose Endpoint for users to view their own profile details
 * @authentication Requires active session with user ID
 * @security Excludes password field from response
 * @returns JSON response with user profile data (password excluded)
 */
const getProfile = async (req: Request, res: Response, next: NextFunction) => {
  // Extract user ID from the current session
  // The session is set when user logs in and contains user.id
  const userId = req.session?.user?.id;

  // Check if user is authenticated (has valid session)
  // If no userId in session, user needs to login first
  if (!userId) {
    return next(new HttpError("Not authenticated.", 401));
  }

  // Initialize variable to hold user data from database
  let user;
  try {
    user = await User.findById(userId).select("+googleId");
  } catch (err) {
    // If database query fails, return 500 Internal Server Error
    // This could happen if DB connection is lost or query is malformed
    return next(
      new HttpError("Fetching profile failed, please try again.", 500, err)
    );
  }

  // Check if user exists in database
  // This shouldn't normally happen since userId comes from session,
  // but user could have been deleted after logging in
  if (!user) {
    return next(new HttpError("User not found.", 404));
  }

  // Neither the password nor the number at Google, but whether there is one. What the app
  // asks for depends on it.
  const { password, googleId, ...profile } = user.toJSON();
  res.status(200).json({
    user: { ...profile, hasPassword: Boolean(password), hasGoogle: Boolean(googleId) },
  });
};

/**
 * Updates a user's password after verifying current password
 * 
 * @purpose Endpoint for users to change their account password
 * @validates Validates input format through express-validator
 * @security Verifies current password before allowing change, hashes new password with bcrypt
 * @body userId, currentPassword, newPassword
 * @returns JSON response confirming password update
 */
const passwordUpdate = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  // Validate request data using express-validator middleware rules
  // This checks if userId, currentPassword, and newPassword are present and valid
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    // Return 422 Unprocessable Entity if validation fails
    // This means request format is wrong (e.g., missing fields, invalid types)
    return next(
      new HttpError("Invalid inputs passed, please check your data.", 422)
    );
  }
  
  // Authorization: always act on the authenticated session user — never trust a
  // userId from the request body (prevents IDOR: changing another account's password).
  const userId = req.session?.user?.id;
  if (!userId) {
    return next(new HttpError("Not authenticated.", 401));
  }
  const { currentPassword, newPassword } = req.body;

  // Initialize variable to hold user document from database
  let user;
  try {
    // Find user by ID - this time we DON'T exclude password
    // because we need to compare it with currentPassword
    user = await User.findById(userId);
  } catch (err) {
    // If database query fails, return 500 error
    return next(
      new HttpError("Password update failed, please try again.", 500, err)
    );
  }

  // Verify user exists in database
  if (!user) {
    return next(new HttpError("User not found.", 404));
  }

  if (!user.password) {
    return next(new HttpError(NO_PASSWORD, 409));
  }

  // Verify current password is correct before allowing change
  // This is a critical security step - prevents unauthorized password changes
  let isValidPassword: boolean;
  try {
    // Use bcrypt.compare to check if currentPassword matches stored hash
    // bcrypt.compare(plaintext, hash) returns true if they match
    // This is secure because we never decrypt the stored password
    isValidPassword = await bcrypt.compare(currentPassword, user.password);
  } catch (err) {
    // If bcrypt comparison fails (rare), return 500 error
    const error = new HttpError(
      "Could not update password, please try again",
      500,
      err,
    );
    return next(error);
  }

  // If current password doesn't match, reject the request
  // Return 401 Unauthorized - user cannot prove they own this account
  if (!isValidPassword) {
    return next(new HttpError("Current password is incorrect.", 401));
  }

  // Hash new password for secure storage
  // NEVER store passwords in plain text!
  let hashedNewPassword;
  try {
    // Use bcrypt to hash password with salt rounds = 12
    // Higher salt rounds = more secure but slower
    // 12 is a good balance between security and performance
    hashedNewPassword = await bcrypt.hash(newPassword, 12);
  } catch (err) {
    // If hashing fails, return 500 error
    const error = new HttpError(
      "Could not update password, please try again",
      500,
      err,
    );
    return next(error);
  }

  // Update user's password field with the new hashed password
  // We replace the old hash with the new hash
  const provenWith = user.password;
  user.password = hashedNewPassword;
  user.passwordChangedAt = new Date();

  try {
    await saveIfStillTheirs(user, provenWith);
  } catch (err) {
    // The password hasn't been changed in this case
    return next(toHttpError(err, "Password update failed, please try again."));
  }

  // Every session of this account just stopped counting, this one included.
  await keepSignedIn(req, user);
  await forgetDevices(user.id);

  // Send success response
  // Status 200 = OK, password has been successfully changed
  res.status(200).json({ message: "Password updated successfully!" });
};

/**
 * Changes the address that an account signs in with
 *
 * @purpose Endpoint for users to change their email address
 * @security Needs the current password. A link for a new password that was sent to the old
 *   address stops working
 * @body email, currentPassword
 * @returns JSON response with the address the way it is kept
 * @note Nobody checks that it can be read, the same as when signing up
 */
const emailUpdate = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  if (!validationResult(req).isEmpty()) {
    return next(
      new HttpError("Invalid inputs passed, please check your data.", 422)
    );
  }
  const userId = req.session?.user?.id;
  if (!userId) {
    return next(new HttpError("Not authenticated.", 401));
  }
  const { email, currentPassword } = req.body;

  try {
    const user = await User.findById(userId);
    if (!user) {
      throw new HttpError("User not found.", 404);
    }
    if (!user.password) {
      throw new HttpError(NO_PASSWORD, 409);
    }
    if (!(await bcrypt.compare(currentPassword, user.password))) {
      throw new HttpError("Current password is incorrect.", 401);
    }
    if (user.email === DEMO_USER.email) {
      throw new HttpError("The example account keeps its address.", 403);
    }
    user.email = email;
    // Nobody has shown yet that they read the new one, and Google came with the old one.
    user.set({ emailProvenAt: undefined, googleId: undefined });
    await saveIfStillTheirs(user, user.password);
  } catch (err) {
    return next(
      isDuplicateKeyError(err)
        ? new HttpError("Email is already in use.", 422)
        : toHttpError(err, "Updating the email failed, please try again.")
    );
  }

  res.status(200).json({ message: "Email updated successfully!", email });
};

/**
 * Updates user profile information (name, region, image)
 * 
 * @purpose Endpoint for users to update their profile details
 * @validates Validates input format through express-validator
 * @imageHandling Supports profile image upload, deletes old image when replaced
 * @body userId, name (optional), region (optional)
 * @file Profile image file (optional, handled by multer middleware)
 * @returns JSON response confirming profile update
 */
const profileUpdate = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  // Validate request data using express-validator middleware rules
  // Checks if required fields are present and properly formatted
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    // Return 422 if validation fails (invalid data format)
    return next(
      new HttpError("Invalid inputs passed, please check your data.", 422)
    );
  }

  // Authorization: act on the authenticated session user only — ignore any body
  // userId (prevents IDOR: editing another user's profile).
  const userId = req.session?.user?.id;
  if (!userId) {
    return next(new HttpError("Not authenticated.", 401));
  }
  const { name, region } = req.body;
  
  // Initialize variable to hold user document
  let user;
  try {
    // Find user by their ID in MongoDB
    user = await User.findById(userId);
  } catch (err) {
    // Database query failed - return 500 error
    return next(new HttpError("Profile update failed, please try again.", 500, err));
  }

  // Check if user exists in database
  if (!user) {
    // User not found - return 404 error
    return next(new HttpError("User not found.", 404));
  }

  // Update name only if provided (name || user.name means: use new name if provided, otherwise keep old name)
  // This allows partial updates - user can update just name, just region, or both
  user.name = name || user.name;
  
  // Update region only if provided. Unlike the name it may be empty
  if (typeof region === "string") {
    user.region = region;
  }
  
  // Handle profile image update
  // Check if a new image file was uploaded via multer middleware
  const nextImagePath = req.file
    ? getPublicImagePathFromFile(req.file) // If file uploaded, get its public URL path
    : user.image; // If no file, keep existing image path
  
  // Store the old image path so we can delete it later
  // This is important to avoid filling up disk space with orphaned images
  const previousImagePath = user.image;
  
  // Update user's image path to the new one (or keep same if no upload)
  user.image = nextImagePath;

  try {
    // Save all profile updates to MongoDB
    // This persists changes to name, region, and image path
    await user.save();
  } catch (err) {
    // Database save failed - return 500 error
    // No changes have been persisted in this case
    return next(new HttpError("Profile update failed, please try again.", 500, err));
  }

  // Clean up old profile image if it was replaced
  // Only delete if:
  // 1. A new file was uploaded (req.file exists)
  // 2. User had a previous image (previousImagePath exists)
  // 3. The new path is different from old path (image actually changed)
  if (req.file && previousImagePath && previousImagePath !== nextImagePath) {
    // Delete the old image file from the file system
    // This prevents accumulation of unused image files
    await deletePublicImageFile(previousImagePath);
  }

  // Send success response
  // Status 200 = OK, profile has been successfully updated
  res.status(200).json({ message: "Profile updated successfully!" });
};

/**
 * Gives somebody a copy of everything that the app keeps about them
 *
 * @purpose Endpoint for people to take their data along, or to see what there is
 * @returns JSON, which the app saves as a file. Without the password and the keys of devices
 */
const getOwnData = async (req: Request, res: Response, next: NextFunction) => {
  const userId = req.session?.user?.id;
  if (!userId) {
    return next(new HttpError("Not authenticated.", 401));
  }

  try {
    const user = await User.findById(userId).select("+googleId +emailProvenAt").lean();
    if (!user) {
      throw new HttpError("User not found.", 404);
    }
    const copy = await collectOwnData(user);
    res.set("Cache-Control", "no-store");
    res.status(200).json(copy);
  } catch (err) {
    next(toHttpError(err, "Collecting your data failed, please try again."));
  }
};

/**
 * Deletes the account of whoever asks for it
 *
 * @purpose Endpoint for people to leave, without having to ask an admin
 * @security Needs the current password: a phone that is still signed in is not enough. An
 *   account without one needs its address instead, so that at least nobody slips
 * @body currentPassword, or email for an account without a password
 * @cascade What goes and what stays: services/delete-account.ts
 */
const deleteOwnAccount = async (req: Request, res: Response, next: NextFunction) => {
  if (!validationResult(req).isEmpty()) {
    return next(
      new HttpError("Invalid inputs passed, please check your data.", 422)
    );
  }
  const userId = req.session?.user?.id;
  if (!userId) {
    return next(new HttpError("Not authenticated.", 401));
  }

  try {
    const user = await User.findById(userId);
    if (!user) {
      throw new HttpError("User not found.", 404);
    }
    const { currentPassword, email } = req.body;
    if (typeof (user.password ? currentPassword : email) !== "string") {
      throw new HttpError("Invalid inputs passed, please check your data.", 422);
    }
    if (user.password && !(await bcrypt.compare(currentPassword, user.password))) {
      throw new HttpError("Current password is incorrect.", 401);
    }
    if (!user.password && (await storedEmail(email.trim())) !== user.email) {
      throw new HttpError("That is not the address of this account.", 401);
    }
    if (user.role === "admin") {
      throw new HttpError("An admin can only be deleted by another admin.", 409);
    }
    if (user.email === DEMO_USER.email) {
      throw new HttpError("The example account cannot be deleted.", 403);
    }
    await deleteAccount(user.id);
  } catch (err) {
    return next(toHttpError(err, "Deleting your account failed, please try again."));
  }

  // Whether or not it can be ended: a session without an account opens nothing any more.
  req.session.destroy(() => {
    res.clearCookie("sid");
    res.status(200).json({ message: "Your account is deleted." });
  });
};

// What a request without a period gets. The app looks in it for how the last session
// ended, when it was not there to see it.
const RECENT_HISTORY_MS = 3 * 24 * 60 * 60 * 1000;

// The longest month, and a day for a clock that goes back in the middle of it.
const MAX_HISTORY_PERIOD_MS = 32 * 24 * 60 * 60 * 1000;

/** The time that was asked for, or null when the request does not name one. */
const historyPeriodOf = ({ from, to }: Request["query"]) => {
  if (from === undefined && to === undefined) {
    return null;
  }

  const [start, end] = [from, to].map(
    (time) => new Date(typeof time === "string" ? time : NaN)
  );
  const length = end.getTime() - start.getTime();
  // Also when one of them is no time at all: then this is not a number.
  if (!(length > 0 && length <= MAX_HISTORY_PERIOD_MS)) {
    throw new HttpError("Invalid inputs passed, please check your data.", 422);
  }

  return { start, end };
};

/**
 * Retrieves the user's charging history: of the last days, or of a period
 * 
 * @purpose Endpoint to fetch user's past charging sessions, with their receipts
 * @authentication Requires active session with user ID
 * @query from, to (both or neither, ISO times, at most 32 days; `to` is not included)
 * @returns JSON response with the sessions, newest first. For a period at most 100 of them, and the total of all
 */
const getChargingHistory = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  const userId = req.session?.user?.id;
  if (!userId) {
    return next(new HttpError("Not authenticated.", 401));
  }

  let answer;
  try {
    const period = historyPeriodOf(req.query);
    answer = period
      ? await fetchChargingHistoryBetween(userId, period.start, period.end)
      : {
          history: await fetchChargingHistoryForUser(
            userId,
            new Date(Date.now() - RECENT_HISTORY_MS)
          ),
        };
  } catch (err) {
    return next(
      toHttpError(err, "Fetching charging history failed, please try again later.")
    );
  }

  res.status(200).json(answer);
};

export {
  emailUpdate,
  passwordUpdate,
  profileUpdate,
  getProfile,
  getChargingHistory,
  getOwnData,
  deleteOwnAccount,
};
