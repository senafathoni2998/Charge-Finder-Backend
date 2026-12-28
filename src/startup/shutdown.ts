import type { ServerResponse } from "http";

import { logger } from "../logger";

/**
 * Graceful shutdown.
 *
 * Nothing handled SIGTERM before this, so every deploy killed the process
 * mid-transaction, mid-WebSocket and mid-progress-tick — which is one of the ways
 * a charging session ends up stranded IN_PROGRESS with its connector port still
 * reserved (see startup/reconcile-charging.ts for the recovery side).
 *
 * Order matters: mark draining first so the readiness probe starts failing and the
 * load balancer stops routing new requests here, and only then stop listening. The
 * sockets are closed after that, or their pages would connect to this same process again.
 */

// How long to let in-flight work finish before giving up. A single hung keep-alive
// connection must not be able to hold a deploy open indefinitely.
export const SHUTDOWN_GRACE_MS = 15_000;

// How often to look for connections that nobody waits for, since the listener closed.
const IDLE_CHECK_MS = 50;

export type ShutdownDeps = {
  server: {
    on: (
      event: "request",
      listener: (req: unknown, res: ServerResponse) => void,
    ) => unknown;
    close: (cb?: (err?: Error) => void) => void;
    closeIdleConnections: () => void;
    closeAllConnections: () => void;
  };
  closeSockets: (code: number) => void;
  disconnectMongo: () => Promise<unknown>;
  disconnectRedis: () => Promise<unknown>;
  exit: (code: number) => void;
  onDraining: () => void;
};

// 1012 Service Restart — tells the client this is a deploy rather than a fault, so
// the frontend can reconnect quietly instead of surfacing an error.
const WS_SERVICE_RESTART = 1012;

export const createShutdownHandler = (deps: ShutdownDeps) => {
  let started = false;

  let answering = 0;
  deps.server.on("request", (_req, res) => {
    answering += 1;
    res.once("close", () => {
      answering -= 1;
    });
  });

  return async (signal: string): Promise<void> => {
    if (started) return;
    started = true;

    logger.info({ signal }, "Shutting down");

    const forceExit = setTimeout(() => {
      logger.warn(
        { signal, graceMs: SHUTDOWN_GRACE_MS },
        "Shutdown grace period expired — forcing exit",
      );
      deps.exit(1);
    }, SHUTDOWN_GRACE_MS);
    forceExit.unref?.();

    // Before closing anything: readiness must start failing while we can still
    // serve the requests already in flight.
    deps.onDraining();

    // Nobody new gets in from here on, but this is only done once every connection has
    // ended. Three kinds do not end by themselves: a charging screen, a browser that keeps
    // its connection for the next request, and one that opened it in advance.
    const closed = new Promise<void>((resolve) => {
      deps.server.close((err) => {
        if (err) logger.error({ err }, "HTTP server close failed");
        resolve();
      });
    });

    try {
      deps.closeSockets(WS_SERVICE_RESTART);
    } catch (err) {
      logger.error({ err }, "WebSocket close failed");
    }

    // Idle to Node is only a connection that has been used before.
    const idleCheck = setInterval(
      () =>
        answering
          ? deps.server.closeIdleConnections()
          : deps.server.closeAllConnections(),
      IDLE_CHECK_MS,
    );
    await closed;
    clearInterval(idleCheck);

    // Settled, not all-or-nothing: a store that refuses to disconnect must not
    // keep the process alive past the grace period.
    await Promise.allSettled([deps.disconnectMongo(), deps.disconnectRedis()]);

    clearTimeout(forceExit);
    logger.info({ signal }, "Shutdown complete");
    deps.exit(0);
  };
};
