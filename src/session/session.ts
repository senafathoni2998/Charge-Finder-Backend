import session from "express-session";
import { RedisStore } from "connect-redis";
import redisClient from "./redis";
import { config } from "../config";

// connect-redis 8+ exposes RedisStore as a named export. Stay on 10.x: 11 dropped
// its CommonJS build, and this backend still compiles to CommonJS.

const sessionMiddleware = session({
  name: "sid",
  store: new RedisStore({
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
    maxAge: 1000 * 60 * 60 * 24,
  },
});

export default sessionMiddleware;
