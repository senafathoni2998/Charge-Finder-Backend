import type { RequestHandler } from "express";
import session from "express-session";
import { RedisStore } from "connect-redis";
import redisClient from "./redis";
import { config } from "../config";
import { logger } from "../logger";

// connect-redis 8+ exposes RedisStore as a named export. Stay on 10.x: 11 dropped
// its CommonJS build, and this backend still compiles to CommonJS.

const withSession = session({
  name: "sid",
  store: new RedisStore({
    client: redisClient,
    prefix: "sess:",
  }),
  secret: config.sessionSecret,
  resave: false,
  saveUninitialized: false,
  // Everything that somebody does starts their time over. See account-session.ts for how
  // long that is.
  rolling: true,
  proxy: config.isProduction,
  cookie: {
    httpOnly: true,
    secure: config.isProduction,
    // The SPA is deployed cross-site from this API (Vercel frontend, separate API
    // host), and a Lax cookie is simply not attached to a cross-site request — so
    // every authenticated call and the charging WebSocket would 401 while the UI
    // still looked signed in. None is the only value that works for this topology.
    //
    // None is ignored by browsers unless the cookie is also Secure, which is why
    // it is gated on the same flag: over plain-HTTP local dev, Lax is both correct
    // and same-site anyway.
    sameSite: config.isProduction ? "none" : "lax",
    maxAge: 1000 * 60 * 60 * 24,
  },
});

/**
 * Gives every request its session, a guest's too.
 *
 * While Redis is away, or refuses, a request goes on without any. The map and the station
 * pages need none and keep working, and checkAccount refuses whatever does need one.
 */
const sessionMiddleware: RequestHandler = (req, res, next) => {
  if (!redisClient.isReady) return next();

  let wentOn = false;
  withSession(req, res, (err?: unknown) => {
    if (err) logger.warn({ err }, "Session store error");
    // Called once more when the session cannot be stored afterwards. The answer is on its
    // way by then, and an error would cut it off.
    if (wentOn) return;
    wentOn = true;
    next();
  });
};

export default sessionMiddleware;
