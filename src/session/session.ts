import type { RequestHandler } from "express";
import session from "express-session";
import { RedisStore } from "connect-redis";
import redisClient from "./redis";
import { config } from "../config";
import { logger } from "../logger";

// connect-redis 8+ exposes RedisStore as a named export. Stay on 10.x: 11 dropped
// its CommonJS build, and this backend still compiles to CommonJS.

/**
 * Lets a session that has ended stay that way.
 *
 * An answer can take longer than the session behind it lasts. Somebody signs out, and the
 * answer that was still on its way would store the session again, for whoever has its
 * cookie. So one that came out of Redis only goes back while it is still in there.
 */
class SessionStore extends RedisStore {
  private readonly fromRedis = new WeakSet<object>();

  createSession(...args: Parameters<RedisStore["createSession"]>) {
    const known = super.createSession(...args);
    this.fromRedis.add(known);
    return known;
  }

  async set(...args: Parameters<RedisStore["set"]>): Promise<void> {
    const [sid, data, done] = args;
    // It has just begun.
    if (!this.fromRedis.has(data)) return super.set(...args);
    await redisClient
      .set(this.prefix + sid, JSON.stringify(data), {
        condition: "XX",
        expiration: { type: "PX", value: Number(data.cookie.expires) - Date.now() },
      })
      .then(() => done?.(), done);
  }
}

const withSession = session({
  name: "sid",
  store: new SessionStore({
    client: redisClient,
    prefix: "sess:",
  }),
  secret: config.sessionSecret,
  resave: false,
  saveUninitialized: false,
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
    // Only until account-session.ts says how long it really is.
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
