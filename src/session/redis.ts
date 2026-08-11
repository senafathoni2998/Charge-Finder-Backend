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

export async function connectRedis() {
  await Promise.all(
    ALL_CLIENTS.map(async ({ client, role }) => {
      if (!client.isOpen) {
        await client.connect();
        logger.info({ role }, "Redis connected");
      }
    }),
  );
}

export async function disconnectRedis() {
  await Promise.allSettled(
    ALL_CLIENTS.map(({ client }) => (client.isOpen ? client.quit() : undefined)),
  );
}

// All three must be up for the instance to be genuinely ready: a down limiter now
// makes auth routes 503 (they fail closed), and a down cache turns every station
// read into a full geo query.
export const redisReady = () => ALL_CLIENTS.every(({ client }) => client.isOpen);

export { sessionClient, cacheClient, limiterClient };

// The session store is the historical default export; keep it so express-session
// wiring reads naturally.
export default sessionClient;
