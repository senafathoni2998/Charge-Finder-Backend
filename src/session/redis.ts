import { setTimeout as sleep } from "timers/promises";
import { createClient } from "redis";

import { config } from "../config";
import { logger } from "../logger";

/**
 * Three Redis connections, not one.
 *
 * A single client multiplexes commands over one socket, so a slow or large
 * operation is head-of-line blocking for everything behind it. Sessions, the
 * station cache and the rate limiter have very different shapes — the cache
 * writes fat geo blobs, the limiter is on the hot path of every request, and
 * sessions gate authentication entirely. Sharing one connection meant a cache
 * write could sit in front of a login.
 *
 * They are duplicates of the same connection config, so this costs three sockets,
 * not three deployments.
 */
const sessionClient = createClient({
  url: config.redis.url,
  password: config.redis.password,
  // The client keeps trying to reach a Redis that is away. Without this, every command
  // waits for it to succeed, and so does the request that sent it.
  disableOfflineQueue: true,
});

const attachErrorLogging = (client: typeof sessionClient, role: string) => {
  client.on("error", (err) => {
    logger.error({ err, role }, "Redis error");
  });
  return client;
};

attachErrorLogging(sessionClient, "session");

// duplicate() copies the connection options without connecting; each still needs
// its own connect() call.
const cacheClient = attachErrorLogging(sessionClient.duplicate(), "cache");
const limiterClient = attachErrorLogging(sessionClient.duplicate(), "limiter");

const ALL_CLIENTS = [
  { client: sessionClient, role: "session" },
  { client: cacheClient, role: "cache" },
  { client: limiterClient, role: "limiter" },
];

const CHECK_EVERY_MS = 1000;
const MAX_SILENCE_MS = 2000;

/**
 * Hangs up on a Redis that stops answering, and tries to reach it again.
 *
 * One that is gone breaks its connections, and everything here can do without it. One
 * that is frozen keeps them, so every command waits, and so does the request behind it.
 * After this it counts as gone, until it answers again.
 */
const hangUpOnSilence = async ({ client, role }: (typeof ALL_CLIENTS)[number]) => {
  // An error is an answer too.
  const answered = client.ping().then(
    () => true,
    () => true,
  );
  if (await Promise.race([answered, sleep(MAX_SILENCE_MS, false, { ref: false })])) return;
  // Closed in the meantime.
  if (!client.isOpen) return;

  logger.error({ role }, "Redis does not answer, connecting again");
  client.destroy();
  // Every attempt that fails is logged above.
  client.connect().catch(() => {});
};

let checks: NodeJS.Timeout[] = [];

const checkRegularly = (entry: (typeof ALL_CLIENTS)[number]) => {
  let checking = false;
  const check = async () => {
    if (checking || !entry.client.isReady) return;
    checking = true;
    await hangUpOnSilence(entry);
    checking = false;
  };
  return setInterval(() => void check(), CHECK_EVERY_MS).unref();
};

export async function connectRedis() {
  await Promise.all(
    ALL_CLIENTS.map(async ({ client, role }) => {
      if (!client.isOpen) {
        await client.connect();
        logger.info({ role }, "Redis connected");
      }
    }),
  );
  checks = ALL_CLIENTS.map(checkRegularly);
}

export async function disconnectRedis() {
  checks.forEach(clearInterval);
  await Promise.allSettled(
    ALL_CLIENTS.map(async ({ client }) => {
      if (client.isReady) {
        // Waits for the answers that are still on their way, if they do come.
        await Promise.race([client.close(), sleep(1000, undefined, { ref: false })]);
      }
      client.destroy();
    }),
  );
}

// All three must be up for the instance to be genuinely ready: a down limiter now
// makes auth routes 503 (they fail closed), and a down cache turns every station
// read into a full geo query.
//
// isReady, not isOpen: a client that is still trying to reach Redis is open too.
export const redisReady = () => ALL_CLIENTS.every(({ client }) => client.isReady);

export { sessionClient, cacheClient, limiterClient };

// The session store is the historical default export; keep it so express-session
// wiring reads naturally.
export default sessionClient;
