import { validationResult } from "express-validator";

import { UnauthorizedError, ValidationError } from "../errors";
import { asyncHandler } from "../middleware/async-handler";
import HttpError from "../models/http-error";
import PushSubscription from "../models/push-subscription";
import { isPushOn, pushKey, rememberDevice } from "../services/push/push";
import { encrypt, isPushService } from "../services/push/web-push";
import { languageOf } from "../utils/language";

/** Which key our messages are signed with, or null while this server sends none. */
const getPushKey = asyncHandler(async (_req, res) => {
  res.status(200).json({ key: pushKey() });
});

/**
 * Lets this browser get notifications
 *
 * @body endpoint and keys, as the browser gives them, and the language of the page
 * @note The address has to be one of a browser maker: we send a request to it later
 */
const saveDevice = asyncHandler(async (req, res) => {
  if (!req.user) throw new UnauthorizedError("Authentication required.");
  if (!isPushOn()) {
    throw new HttpError("Notifications aren't available yet.", 503);
  }
  const { endpoint, keys } = req.body;
  const { p256dh, auth } = keys ?? {};
  const texts = [endpoint, p256dh, auth].every((part) => typeof part === "string");
  if (!validationResult(req).isEmpty() || !texts || !isPushService(endpoint)) {
    throw new ValidationError();
  }
  try {
    // Found out now, and not when there is something to say.
    encrypt("", { p256dh, auth });
  } catch {
    throw new ValidationError();
  }
  await rememberDevice(req.user.id, { endpoint, keys: { p256dh, auth } }, languageOf(req));
  res.status(201).json({ message: "This device gets notifications now." });
});

/** Ends them on this browser, before somebody signs out. */
const forgetDevice = asyncHandler(async (req, res) => {
  if (!req.user) throw new UnauthorizedError("Authentication required.");
  const { endpoint } = req.body;
  if (typeof endpoint !== "string") throw new ValidationError();
  await PushSubscription.deleteOne({ endpoint, user: req.user.id });
  res.status(200).json({ message: "This device gets no notifications any more." });
});

export { forgetDevice, getPushKey, saveDevice };
