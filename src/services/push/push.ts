import type { Request } from "express";
import type { ClientSession, Types } from "mongoose";

import { config } from "../../config";
import { logger } from "../../logger";
import PushSubscription from "../../models/push-subscription";
import StationWatch from "../../models/station-watch";
import User from "../../models/user";
import { DEMO_USER } from "../../startup/data/demo-data";
import { isDuplicateKeyError } from "../../utils/duplicate-key";
import type { Language } from "../../utils/language";
import { maxAgeFor } from "../account-session";
import { publicKeyOf, sendTo, type PushDevice } from "./web-push";

const MOST_DEVICES = 10;
// The service of a browser can take some seconds to know its new address, and says until
// then that nobody is there. Whoever told us about it less than this ago is.
const KNOWN_AFTER_MS = 60_000;

export const isPushOn = () => Boolean(config.push.privateKey);

/**
 * Whether this account can get notifications. Not the example one: everybody can sign in on
 * that, and would go on hearing about the cars of others.
 */
export const canHear = async (user: string) =>
  isPushOn() && !(await User.exists({ _id: user, email: DEMO_USER.email }));

/** What a browser needs to let us, and nobody else, send it messages. */
export const pushKey = () =>
  config.push.privateKey ? publicKeyOf(config.push.privateKey) : null;

/**
 * Remembers a browser. Whoever had it before gets nothing there any more.
 *
 * Not longer than they stay signed in there without using it. The app tells us again
 * whenever it opens, and a computer where somebody forgot to sign out does not.
 */
export const rememberDevice = async (
  { id: user, role }: NonNullable<Request["user"]>,
  { endpoint, keys }: PushDevice,
  language: Language
) => {
  const expiresAt = new Date(Date.now() + maxAgeFor(role));
  const save = () =>
    PushSubscription.updateOne(
      { endpoint },
      { $set: { user, keys, language, expiresAt } },
      { upsert: true }
    );
  // The same browser twice at the same moment, from two tabs.
  await save().catch((err) => {
    if (!isDuplicateKeyError(err)) throw err;
    return save();
  });

  const old = await PushSubscription.find({ user }, { _id: 1 })
    .sort({ updatedAt: -1 })
    .skip(MOST_DEVICES)
    .lean();
  await PushSubscription.deleteMany({ _id: { $in: old.map(({ _id }) => _id) } });
};

/**
 * Ends every notification of an account. Whoever has one of its devices is signed out by
 * then, and what somebody's car does is not for them.
 */
export const forgetAccount = async (user: string, session?: ClientSession) => {
  await PushSubscription.deleteMany({ user }, { session });
  await StationWatch.deleteMany({ user }, { session });
};

/** The same, after a change that is final and must not fail because of this. */
export const forgetDevices = async (user: string) => {
  try {
    await forgetAccount(user);
  } catch (err) {
    logger.warn({ err }, "Forgetting the devices of an account failed");
  }
};

export type News = {
  title: string;
  body: string;
  /** Another one with the same tag takes its place. */
  tag: string;
  /** What opens when somebody taps it. */
  url: string;
};

/**
 * Tells somebody something on each of their devices. Never throws, and nobody should wait
 * for it: it depends on the servers of others.
 */
export const tell = async (
  user: Types.ObjectId | string,
  news: (language: Language) => News,
  ttlSeconds: number
): Promise<void> => {
  const { privateKey: key } = config.push;
  if (!key) return;
  try {
    const devices = await PushSubscription.find({ user, expiresAt: { $gt: new Date() } }).lean();
    const contact = config.appUrl ?? "";
    await Promise.all(
      devices.map(async (device) => {
        const { _id, endpoint, language } = device;
        const keys = device.keys as PushDevice["keys"];
        const text = JSON.stringify(news(language));
        const outcome = await sendTo({ endpoint, keys }, text, { key, contact, ttlSeconds });
        if (outcome === "gone") {
          const updatedAt = { $lt: new Date(Date.now() - KNOWN_AFTER_MS) };
          await PushSubscription.deleteOne({ _id, updatedAt });
        }
      })
    );
  } catch (err) {
    logger.warn({ err }, "Sending notifications failed");
  }
};
