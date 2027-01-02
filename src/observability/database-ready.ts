import mongoose from "mongoose";

import { logger } from "../logger";
import Station from "../models/station";

const MAX_SILENCE_MS = 2000;

// Anybody may ask, as often as they like. Much longer would let a monitor, which looks again
// within seconds, count one bad moment twice.
const KEEP_MS = 1000;

let answer: Promise<boolean> | undefined;

const read = async () => {
  try {
    await Promise.race([
      Station.collection.findOne({}, { projection: { _id: 1 } }),
      new Promise((_resolve, reject) => {
        setTimeout(
          () => reject(new Error(`No answer within ${MAX_SILENCE_MS} ms`)),
          MAX_SILENCE_MS,
        ).unref();
      }),
    ]);
    return true;
  } catch (err) {
    logger.error({ err }, "The database cannot be read");
    return false;
  } finally {
    setTimeout(() => {
      answer = undefined;
    }, KEEP_MS).unref();
  }
};

/**
 * Whether the database lets itself be read.
 *
 * Being connected is not enough. When the login of this server is deleted, its connections
 * stay, and every read is refused. That kept the site down for two days once.
 */
export const databaseReady = async () => {
  // A read would wait for the connection to come back.
  if (mongoose.connection.readyState !== 1) return false;
  answer ??= read();
  return answer;
};
