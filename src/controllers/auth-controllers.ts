import type { Request, Response, NextFunction } from "express";
import HttpError from "../models/http-error";

import { forgetWrongPasswords } from "../middleware/loginRateLimit";
import User from "../models/user";
import { logger } from "../logger";
import { checkAccount, startSession } from "../services/account-session";
import {
  canSendResetLinks,
  findByResetToken,
  sendResetLink,
} from "../services/password-reset";
import { forgetDevices } from "../services/push/push";
import { DEMO_USER } from "../startup/data/demo-data";
import { isDuplicateKeyError } from "../utils/duplicate-key";
import { getPublicImagePathFromFile } from "../utils/image-paths";
import { languageOf } from "../utils/language";
import { isPassword } from "../utils/password";
import { config } from "../config";

const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const { validationResult } = require("express-validator");

/**
 * Registers a new user account
 *
 * @purpose Public endpoint for new users to create an account
 * @validates Checks for duplicate email addresses before registration
 * @security Hashes password with bcrypt (12 salt rounds) before storing
 * @authentication Generates JWT token and creates session for immediate login after signup
 * @imageHandling Supports optional profile image upload during registration
 * @body name, email, password, region (optional)
 * @file Profile image file (optional, handled by multer middleware)
 * @returns JSON response with user details and JWT token (password excluded)
 */
const signup = async (req: Request, res: Response, next: NextFunction) => {
  // Check if signup is disabled via environment variable
  if (config.disableSignup) {
    return next(
      new HttpError("Service unavailable. User registration is currently disabled.", 503),
    );
  }

  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return next(
      new HttpError("Invalid inputs passed, please check your data.", 422),
    );
  }
  const { name, email, password, region } = req.body;

  // Check if user with this email already exists
  let existingUser;
  try {
    existingUser = await User.findOne({ email });
  } catch (err) {
    return next(new HttpError("Signing up failed, please try again.", 500, err));
  }

  if (existingUser) {
    return next(
      new HttpError("User exists already, please login instead.", 422),
    );
  }

  // Hash password for secure storage
  let hashedPassword;

  try {
    hashedPassword = await bcrypt.hash(password, 12);
  } catch (err) {
    const error = new HttpError("Could not create user, please try again", 500, err);
    return next(error);
  }

  const newUser = new User({
    name,
    email,
    password: hashedPassword,
    region: region || "",
    role: "user",
    image: req.file ? getPublicImagePathFromFile(req.file) : undefined,
  });

  try {
    await newUser.save();
  } catch (err) {
    // Somebody took the address since we looked.
    return next(
      isDuplicateKeyError(err)
        ? new HttpError("User exists already, please login instead.", 422)
        : new HttpError("Signing up failed, please try again 1.", 500, err),
    );
  }
  // The photo belongs to the account now. A request that fails takes its own along.
  req.file = undefined;

  // Generate JWT token for authentication
  let token;
  try {
    token = jwt.sign(
      { userId: newUser.id, email: newUser.email, name: newUser.name },
      config.jwtSecret,
      { expiresIn: "1d" },
    );
  } catch (err) {
    return next(new HttpError("Signing up failed, please try again 2.", 500, err));
  }

  const { password: _, ...userWithoutPassword } = newUser.toObject({
    getters: true,
  });

  const userData = { ...userWithoutPassword, token };

  // Create session for the new user
  try {
    await startSession(req, newUser);
  } catch (err) {
    return next(new HttpError("Session error", 500, err));
  }

  res
    .status(201)
    .json({ message: "User created successfully!", user: userData });
};

/**
 * Creates a new admin user account
 *
 * @purpose Internal/protected endpoint to create administrator accounts
 * @validates Checks for duplicate email addresses before creation
 * @security Hashes password with bcrypt (12 salt rounds), sets role to 'admin'
 * @imageHandling Supports optional profile image upload during admin creation
 * @body name, email, password, region (optional)
 * @file Profile image file (optional, handled by multer middleware)
 * @returns JSON response with admin user details (password excluded)
 * @note Does NOT create session or token (typically used for seeding or admin operations)
 */
const createAdmin = async (req: Request, res: Response, next: NextFunction) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return next(
      new HttpError("Invalid inputs passed, please check your data.", 422),
    );
  }

  const { name, email, password, region } = req.body;

  // Check if user with this email already exists
  let existingUser;
  try {
    existingUser = await User.findOne({ email });
  } catch (err) {
    return next(new HttpError("Creating admin failed, please try again.", 500, err));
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
      new HttpError("Could not create admin, please try again.", 500, err),
    );
  }

  const newAdmin = new User({
    name,
    email,
    password: hashedPassword,
    region: region || "",
    role: "admin",
    image: req.file ? getPublicImagePathFromFile(req.file) : undefined,
  });

  try {
    await newAdmin.save();
  } catch (err) {
    return next(
      isDuplicateKeyError(err)
        ? new HttpError("User exists already.", 422)
        : new HttpError("Creating admin failed, please try again.", 500, err),
    );
  }

  const { password: _, ...userWithoutPassword } = newAdmin.toObject({
    getters: true,
  });

  res.status(201).json({
    message: "Admin created successfully!",
    user: userWithoutPassword,
  });
};

type Account = NonNullable<Awaited<ReturnType<typeof findByResetToken>>>;

/**
 * Signs somebody in on this device, and answers with who they are
 *
 * @security Regenerates the session; the password is left out of the answer
 */
const answerSignedIn = async (
  req: Request,
  res: Response,
  account: Account,
  message: string,
) => {
  const { id, email, name } = account;
  const token = jwt.sign({ userId: id, email, name }, config.jwtSecret, {
    expiresIn: "1d",
  });
  const { password, ...userWithoutPassword } = account.toObject({
    getters: true,
  });
  await startSession(req, account);
  res.status(200).json({
    message,
    user: { id, ...userWithoutPassword, hasPassword: Boolean(password), token },
  });
};

/**
 * Authenticates a user and creates a session
 *
 * @purpose Public endpoint for existing users to log into their account
 * @validates Verifies email format and password through express-validator
 * @security Compares provided password with hashed password using bcrypt. Answers the same,
 *   and as fast, whether the password is wrong or there is no such account
 * @authentication Generates JWT token and regenerates session on successful login
 * @body email, password
 * @returns JSON response with user details and JWT token (password excluded)
 */
const login = async (req: Request, res: Response, next: NextFunction) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    // If validation fails, forward a 422 error to the error handler
    return next(
      new HttpError("Invalid inputs passed, please check your data.", 422),
    );
  }

  const { email, password } = req.body;

  let identifiedUser;
  try {
    // Find the user by email
    identifiedUser = await User.findOne({ email: email });
  } catch (err) {
    const error = new HttpError(
      "Logging in failed, please try again later.",
      500,
      err,
    );
    return next(error);
  }

  // Compare the provided password with the hashed password stored in the database
  let isValidPassword: boolean;
  try {
    // Without an account as well, or without a password. Refusing that at once told who has one.
    isValidPassword = await isPassword(password, identifiedUser?.password ?? undefined);
  } catch (err) {
    // If an error occurs during password comparison, forward a 500 error
    const error = new HttpError(
      "Could not log you in, please check your credentials and try again",
      500,
      err,
    );
    return next(error);
  }

  // If user is not found or password does not match, forward a 401 error (unauthorized)
  if (!identifiedUser || !isValidPassword) {
    return next(
      new HttpError("Invalid credentials, could not log you in.", 401),
    );
  }

  // Only after the password matched: anyone could otherwise look up who is suspended.
  if (identifiedUser.status === "suspended") {
    return next(new HttpError("This account is suspended.", 403));
  }

  try {
    await answerSignedIn(req, res, identifiedUser, "Logged in successfully!");
  } catch (err) {
    return next(new HttpError("Session error", 500, err));
  }
};

/**
 * Sends a link for a new password to whoever reads the email of an account
 *
 * @purpose Public endpoint for people who cannot sign in any more
 * @security Answers the same, and as fast, whether or not there is such an account
 * @body email, language (optional, "en" or "id")
 * @returns 202, or 503 on a server that has no service to send email with
 */
const forgotPassword = async (req: Request, res: Response, next: NextFunction) => {
  if (!validationResult(req).isEmpty()) {
    return next(
      new HttpError("Invalid inputs passed, please check your data.", 422),
    );
  }
  if (!canSendResetLinks()) {
    logger.warn(
      "Somebody forgot their password, but APP_URL, EMAIL_API_KEY and EMAIL_FROM are not all set",
    );
    return next(new HttpError("Password reset isn't available yet.", 503));
  }

  let account;
  try {
    account = await User.findOne({ email: req.body.email });
  } catch (err) {
    return next(
      new HttpError("Asking for a new password failed, please try again.", 500, err),
    );
  }

  res.status(202).json({
    message: "If there is an account with this email address, a link is on its way.",
  });
  // After the answer. The time that it takes would tell who has an account.
  // Not for the example account: everybody shares it, and its mailbox is not ours.
  if (account && account.email !== DEMO_USER.email) {
    await sendResetLink(account, languageOf(req));
  }
};

/**
 * Sets a new password for whoever has the link, and signs them in
 *
 * @purpose Public endpoint, for the page that the link in the email leads to
 * @security The link works once. All other sessions of the account end
 * @authentication Signing in here is not a shortcut: whoever forgot their password has often
 * used up the wrong ones that they get, and /login then refuses the right one as well
 * @body token (from the link), password
 * @returns JSON response with user details and JWT token, like login
 */
const resetPassword = async (req: Request, res: Response, next: NextFunction) => {
  if (!validationResult(req).isEmpty()) {
    return next(
      new HttpError("Invalid inputs passed, please check your data.", 422),
    );
  }
  const { token, password } = req.body;

  let account;
  try {
    const found = await findByResetToken(token);
    const isInside = found !== null && req.session?.user?.id === found.id;
    if (found?.status === "suspended") {
      return next(new HttpError("This account is suspended.", 403));
    }
    account =
      found &&
      (await User.findOneAndUpdate(
        // Not when the link was used by somebody else since we looked, or when the account
        // moved to another address. Null finds one that never had a password.
        { _id: found._id, password: found.password ?? null, email: found.email },
        {
          $set: {
            password: await bcrypt.hash(password, 12),
            passwordChangedAt: new Date(),
            // The link was sent there.
            emailProvenAt: new Date(),
          },
          // Whoever came in with Google can have been another owner of this mailbox. Not
          // when it is the same person, who is still inside. And if Google runs the mailbox,
          // all it takes to have it back is to come in with it once more.
          ...(!isInside && { $unset: { googleId: 1 } }),
        },
        { returnDocument: "after" },
      ));
  } catch (err) {
    return next(
      new HttpError("Password update failed, please try again.", 500, err),
    );
  }
  if (!account) {
    return next(
      new HttpError("This link no longer works. Ask for a new one.", 422),
    );
  }
  await forgetDevices(account.id);
  await forgetWrongPasswords(account.email, req);

  try {
    await answerSignedIn(req, res, account, "Password updated successfully!");
  } catch (err) {
    // The link is used up. "Try again" would lead nowhere.
    return next(
      new HttpError("Your password was changed. Sign in with the new one.", 500, err),
    );
  }
};

/**
 * Logs out a user by destroying their session
 *
 * @purpose Endpoint to end user's authenticated session
 * @security Destroys server-side session and clears session cookie
 * @returns JSON response confirming logout
 * @note Client should also delete JWT token from local storage
 */
const logout = async (req: Request, res: Response) => {
  // Redis is away, so the session is still there and would work again afterwards.
  if (!req.session) {
    return res.status(503).json({ message: "Logout failed" });
  }

  // Destroy session and clear cookie
  req.session.destroy((err) => {
    if (err) return res.status(500).json({ message: "Logout failed" });

    res.clearCookie("sid");
    res.status(200).json({ message: "Logged out" });
  });
};

/**
 * Retrieves current session information
 *
 * @purpose Endpoint to check if user is logged in and get session details
 * @returns JSON response with user info and login status, and why not when the account
 * is suspended
 * @note The frontend asks this when it opens, and when another request is refused
 */
const getSession = async (req: Request, res: Response) => {
  const check = await checkAccount(req.session);

  // Not knowing is not the same as being signed out.
  if (!check.ok && check.status === 503) {
    return res.status(503).json({ message: check.message });
  }

  if (check.ok) {
    return res.status(200).json({ user: check.user, isLoggedIn: true });
  }

  res.status(200).json({
    user: null,
    isLoggedIn: false,
    // Signing in again does not help somebody who is suspended.
    ...(check.status === 403 ? { message: check.message } : {}),
  });
};

export {
  signup,
  login,
  logout,
  createAdmin,
  forgotPassword,
  getSession,
  resetPassword,
};
