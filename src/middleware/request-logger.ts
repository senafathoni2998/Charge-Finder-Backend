import { randomUUID } from "crypto";
import pinoHttp from "pino-http";

import { logger } from "../logger";

/**
 * Per-request structured logging with a correlation id.
 *
 * Before this there was no request logging at all: every failure mode the audit
 * found — stranded charging sessions, rate-limit rejections, cache misses,
 * suspended accounts being turned away — was invisible in production. You cannot
 * trust a capacity estimate for a system you cannot see.
 *
 * The id is echoed back as X-Request-Id so a user reporting a problem can quote
 * something that finds the exact request in the logs.
 */
export const requestLogger = pinoHttp({
  logger,

  genReqId: (req, res) => {
    // Honour an upstream id when a proxy already assigned one, so a trace is not
    // broken at our edge.
    const existing = req.headers["x-request-id"];
    const id =
      typeof existing === "string" && existing.trim() ? existing : randomUUID();
    res.setHeader("X-Request-Id", id);
    return id;
  },

  // Health and readiness are polled constantly by the load balancer; logging them
  // at info would bury everything else.
  autoLogging: {
    ignore: (req) => req.url === "/health" || req.url === "/ready",
  },

  customLogLevel: (_req, res, err) => {
    if (err || res.statusCode >= 500) return "error";
    if (res.statusCode >= 400) return "warn";
    return "info";
  },

  // Never log the Cookie header: it carries the session id, and anyone with log
  // access could otherwise replay it.
  redact: {
    paths: [
      "req.headers.cookie",
      "req.headers.authorization",
      "res.headers['set-cookie']",
    ],
    remove: true,
  },

  serializers: {
    req: (req) => ({
      id: req.id,
      method: req.method,
      url: req.url,
    }),
    res: (res) => ({ statusCode: res.statusCode }),
  },
});
