// 🔑 MUST BE FIRST — no imports above this
import dotenv from "dotenv";
dotenv.config();

// ---- now safe to import everything else ----
import type { Request, Response, NextFunction } from "express";

import express from "express";
import bodyParser from "body-parser";
import compression from "compression";
import http from "http";
import mongoose from "mongoose";

import { connectRedis, disconnectRedis, redisReady } from "./session/redis";
import sessionMiddleware from "./session/session";
import {
  authMiddleware,
  optionalAuthMiddleware,
} from "./middleware/authMiddleware";
import { rejectForeignOrigin } from "./middleware/origin-check";
import { rateLimitMiddleware } from "./middleware/rateLimit";
import {
  closeChargingProgressSockets,
  countChargingProgressSubscribers,
  countChargingProgressTimers,
  initChargingProgressWebSocketServer,
} from "./realtime/charging-progress";
import {
  getStationById,
  getStationAvailability,
  getStations,
  listStationCheckIns,
  listStationReviews,
} from "./controllers/station-controllers";
import { ensureAdminUser } from "./startup/ensure-admin";
import { ensureStationsSeeded } from "./startup/ensure-stations";
import { ensureDemoData } from "./startup/ensure-demo-data";
import { refreshStaleTrust } from "./services/station-check-in-service";
import { ensureVehicleBatteryDefaults } from "./services/vehicle-battery-service";
import { sweepPayments } from "./services/payment/payments";
import { sweepWatches } from "./services/push/station-watch";
import { sweepCharging } from "./startup/charging-sweep";
import { createShutdownHandler } from "./startup/shutdown";
import { requestLogger } from "./middleware/request-logger";
import { databaseReady } from "./observability/database-ready";
import { registerGauge, renderMetrics } from "./observability/metrics";
import { notFoundHandler, errorHandler } from "./middleware/error-handler";
import { IMAGE_PUBLIC_ROOT, IMAGE_UPLOAD_ROOT } from "./utils/image-paths";
import { isAllowedOrigin } from "./utils/origins";
import { buildMongoUri } from "./utils/mongo-uri";
import { config } from "./config";
import { logger } from "./logger";
const authRoutes = require("./routes/auth-routes");
const adminRoutes = require("./routes/admin-routes");
const profileRoutes = require("./routes/profile-routes");
const vehicleRoutes = require("./routes/vehicle-routes");
const stationRoutes = require("./routes/station-routes");
const reservationRoutes = require("./routes/reservation-routes");
const tripRoutes = require("./routes/trip-routes");
const paymentRoutes = require("./routes/payment-routes");
const directionsRoutes = require("./routes/directions-routes");
const placeRoutes = require("./routes/place-routes");
const pushRoutes = require("./routes/push-routes");

const app = express();
const server = http.createServer(app);

// How often to re-scan for charging sessions that lost their timer.
const RECONCILE_INTERVAL_MS = 5 * 60 * 1000;

// Flipped by the shutdown handler so /ready starts failing while in-flight
// requests are still being served — the load balancer needs to stop routing here
// BEFORE the listener closes, not after.
let isDraining = false;

// Station list responses run to a few hundred KB of JSON, most of it repetitive
// (names, addresses, CSS gradient strings). Over Indonesian mobile networks that
// is the single largest cost of opening the map, and gzip is close to free here.
app.use(requestLogger);

app.use(compression());

app.use(bodyParser.json({ limit: "100kb" }));

// Baseline security response headers (helmet-equivalent, no extra dependency).
app.use((req: Request, res: Response, next: NextFunction) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-DNS-Prefetch-Control", "off");
  if (config.isProduction) {
    res.setHeader(
      "Strict-Transport-Security",
      "max-age=31536000; includeSubDomains",
    );
  }
  next();
});

// Every upload has a name of its own, so what is behind an address never changes. Only
// browsers may keep it: Cloudflare would go on showing a photo that was deleted.
app.use(
  `/${IMAGE_PUBLIC_ROOT}`,
  express.static(IMAGE_UPLOAD_ROOT, {
    cacheControl: false,
    setHeaders: (res) => {
      res.setHeader("Cache-Control", "private, max-age=2592000, immutable");
    },
  }),
);

// Each proxy adds the address it was called from, and the limits count by what this
// makes of it. One too few and all visitors share one allowance; one too many and
// everybody can write down an address of their own.
app.set("trust proxy", config.trustProxyHops);
// ✅ session middleware now sees SESSION_SECRET
app.use(sessionMiddleware);

initChargingProgressWebSocketServer(server, sessionMiddleware);

app.use((req: Request, res: Response, next: NextFunction) => {
  const origin = req.headers.origin;

  // Only set CORS headers when the origin is explicitly allowlisted (fail closed,
  // regardless of NODE_ENV). The allowlist lives in utils/origins so the WebSocket
  // upgrade handler — which no Express middleware ever sees — shares it exactly.
  if (isAllowedOrigin(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Vary", "Origin");

    const requestHeaders = req.headers["access-control-request-headers"];
    res.setHeader(
      "Access-Control-Allow-Headers",
      typeof requestHeaders === "string"
        ? requestHeaders
        : "Origin, X-Requested-With, Content-Type, Accept, Authorization",
    );
    res.setHeader(
      "Access-Control-Allow-Methods",
      "GET, POST, PATCH, DELETE, OPTIONS",
    );
  }

  if (req.method === "OPTIONS") {
    if (isAllowedOrigin(origin)) {
      return res.sendStatus(204);
    }
    // Origin not allowed - reject preflight
    return res.status(403).json({ message: "Origin not allowed" });
  }

  next();
});

// CORS above only decides who may read an answer; this decides who may ask for a
// change.
app.use(rejectForeignOrigin);

// Liveness: is the process up at all? Deliberately does NOT check dependencies —
// a Redis blip should not get the container killed and restarted.
app.get("/health", (_req: Request, res: Response) => {
  res.status(200).json({ status: "ok" });
});

// Readiness: should this instance receive traffic right now? /health answered 200
// from the moment Express was up — before Mongo or Redis connected, and while
// draining — so a load balancer could not tell booting from healthy from going
// away.
app.get("/ready", async (_req: Request, res: Response) => {
  const mongoReady = await databaseReady();
  const redisUp = redisReady();
  const ready = mongoReady && redisUp && !isDraining;

  res.status(ready ? 200 : 503).json({
    status: ready ? "ready" : "not-ready",
    draining: isDraining,
    mongo: mongoReady,
    redis: redisUp,
  });
});

// Prometheus scrape. The two gauges are the process-local Maps that Phase 5 has
// to move into Redis, so watching them is also how you know when horizontal
// scaling has stopped being optional.
registerGauge(
  "cf_charging_ws_subscribers",
  "Open charging-progress WebSocket subscribers on this instance",
  countChargingProgressSubscribers,
);
registerGauge(
  "cf_charging_active_timers",
  "Charging progress timers running on this instance",
  countChargingProgressTimers,
);

// Registered before authMiddleware so a scraper needs no session, which means it
// needs its own gate: subscriber counts and reconciliation stats are internal
// operational detail, not something to publish. Open in development for
// convenience; in production it requires METRICS_TOKEN and 404s without it (404
// rather than 401, so the endpoint's existence is not advertised).
app.get("/metrics", (req: Request, res: Response) => {
  if (config.isProduction) {
    const presented = req.headers["x-metrics-token"];
    if (!config.metricsToken || presented !== config.metricsToken) {
      return res.status(404).json({ message: "Not found" });
    }
  }

  res.set("Content-Type", "text/plain; version=0.0.4");
  res.send(renderMetrics());
});

app.use("/api", rateLimitMiddleware);

app.use("/api/auth", authRoutes);

// Midtrans cannot sign in. See payment-controllers.ts for why that is all right.
app.use("/api/payments", paymentRoutes);

// Public stations list (no login required). Someone who is signed in also sees where
// they are charging, so the session still has to be checked.
app.get("/api/stations", optionalAuthMiddleware, getStations);
// Live connector availability (no login required) — registered before the
// :stationId detail route; both are distinct paths so order is not significant.
app.get("/api/stations/:stationId/availability", getStationAvailability);
app.get("/api/stations/:stationId", optionalAuthMiddleware, getStationById);
// Public reviews list for a station (no login required).
app.get("/api/stations/:stationId/reviews", listStationReviews);
// And what drivers found there lately.
app.get("/api/stations/:stationId/check-ins", listStationCheckIns);

// How to get to one (no login required).
app.use("/api/directions", directionsRoutes);

// Protect everything below
app.use(authMiddleware);

app.use("/api/admin", adminRoutes);

app.use("/api/profile", profileRoutes);

app.use("/api/vehicles", vehicleRoutes);

app.use("/api/stations", stationRoutes);

app.use("/api/reservations", reservationRoutes);

app.use("/api/trips", tripRoutes);

app.use("/api/places", placeRoutes);

app.use("/api/push", pushRoutes);

app.use(notFoundHandler);

app.use(errorHandler);

const start = async () => {
  await mongoose.connect(buildMongoUri());
  await connectRedis();
  logger.info("Connected to MongoDB");

  // Seeding is a migration, not part of booting. It previously ran on every
  // start of every replica and blocked listen; outside development there is
  // nothing to seed after the first run.
  if (config.runMigrations) {
    await ensureAdminUser();
    await ensureStationsSeeded();
    await ensureDemoData();
    try {
      await ensureVehicleBatteryDefaults();
    } catch (err) {
      logger.error({ err }, "Failed to init vehicle batteries");
    }
  } else {
    logger.info("Skipping seeders (RUN_MIGRATIONS is off)");
  }

  // Recover charging sessions whose progress timer died with the previous
  // process. Until this ran, a restart left every in-flight session
  // IN_PROGRESS forever with its connector port still reserved.
  await sweepCharging();
  // ...and again on a schedule, so a session stranded *during* uptime (a
  // failed tick, a lost timer) is also released rather than waiting for the
  // next deploy.
  const reconcileTimer = setInterval(() => {
    void sweepCharging();
    void sweepPayments();
    void sweepWatches();
    void refreshStaleTrust();
  }, RECONCILE_INTERVAL_MS);
  reconcileTimer.unref?.();

  server.listen(config.port, () => {
    logger.info(`Server is running on port ${config.port}`);
    // Not before: Midtrans can be slow, and nobody needs it to look at the map.
    void sweepPayments();
  });

  const shutdown = createShutdownHandler({
    server,
    closeSockets: closeChargingProgressSockets,
    disconnectMongo: () => mongoose.disconnect(),
    disconnectRedis: () => disconnectRedis(),
    exit: (code) => process.exit(code),
    onDraining: () => {
      isDraining = true;
      clearInterval(reconcileTimer);
    },
  });

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
};

start().catch((err: unknown) => {
  logger.fatal({ err }, "The server could not start");
  // Docker only starts a process again that has ended. One that stayed would keep the
  // site down, also after the database is back.
  process.exit(1);
});
