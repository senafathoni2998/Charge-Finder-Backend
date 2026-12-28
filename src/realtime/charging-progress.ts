import type { IncomingMessage, Server as HttpServer } from "http";
import type { Request, RequestHandler, Response } from "express";
import type { SessionData } from "express-session";
import { WebSocketServer, WebSocket, type ServerOptions } from "ws";

import ChargingTicket from "../models/charging-ticket";
import {
  appendChargingBatteryPercentage,
  buildChargingTicketPayload,
  calculateChargingProgressPercent,
  finalizeChargingTicket,
  resolveChargingDurationMsForTicket,
  resolveChargingDurationMsFromSnapshot,
  updateVehicleBatteryPercentage,
} from "../services/charging-ticket-service";
import { checkAccount } from "../services/account-session";
import { tellAboutCharging } from "../services/push/charging-news";
import { isAllowedOrigin } from "../utils/origins";
import { logger } from "../logger";

type SubscriberKey = string;

const subscribers = new Map<SubscriberKey, Set<WebSocket>>();

// `null` means the slot is CLAIMED but the interval does not exist yet: the claim
// is taken synchronously in ensureChargingProgressTimer, while the interval can
// only be created after an await. Presence of the key — not its value — is what
// makes the dedupe guard correct across that gap.
const chargingTimers = new Map<string, NodeJS.Timeout | null>();

const CHARGING_PROGRESS_TICK_MS = 5000;

// How often every open socket is asked whether it is still there, and still allowed.
export const SOCKET_CHECK_MS = 30_000;

const SOCKET_OPTIONS = {
  noServer: true,
  // The page only listens. Whatever it does send is read and thrown away.
  maxPayload: 4 * 1024,
  // How long a phone gets to say goodbye back. The default is 30 seconds, longer than a
  // server that is stopping has. (Newer than the types.)
  closeTimeout: 1000,
} as ServerOptions;

const addChargingProgressSubscriber = (key: SubscriberKey, ws: WebSocket) => {
  const existing = subscribers.get(key);
  if (existing) {
    existing.add(ws);
    return;
  }

  subscribers.set(key, new Set([ws]));
};

const removeChargingProgressSubscriber = (key: SubscriberKey, ws: WebSocket) => {
  const existing = subscribers.get(key);
  if (!existing) {
    return;
  }

  existing.delete(ws);
  if (existing.size === 0) {
    subscribers.delete(key);
  }
};

// Live counts for the metrics endpoint. Both of these Maps are the process-local
// state that Phase 5 has to move into Redis, so watching them grow is also how
// you know when that work has become urgent.
export const countChargingProgressSubscribers = () => {
  let total = 0;
  for (const set of subscribers.values()) total += set.size;
  return total;
};

export const countChargingProgressTimers = () => chargingTimers.size;

export const buildChargingProgressKey = (userId: string, stationId: string) => {
  return `${userId}:${stationId}`;
};

export const broadcastChargingProgress = (
  key: SubscriberKey,
  payload: unknown
) => {
  const [user, station] = key.split(":");
  tellAboutCharging(user, station, payload);

  const existing = subscribers.get(key);
  if (!existing) {
    return;
  }

  const message = JSON.stringify(payload);
  for (const ws of existing) {
    if (ws.readyState !== WebSocket.OPEN) {
      existing.delete(ws);
      continue;
    }

    try {
      ws.send(message);
    } catch {
      existing.delete(ws);
    }
  }

  if (existing.size === 0) {
    subscribers.delete(key);
  }
};

/**
 * True when a charging session with a "notify me at X%" threshold has reached it.
 * Pure so the crossing rule is unit-testable in isolation; the once-only guarantee
 * comes from the atomic DB claim at the call site, not from this predicate.
 */
export const shouldNotifyTargetReached = (
  notifyAtPercent: unknown,
  batteryPercentage: unknown,
  startingBatteryPercent?: unknown
): boolean =>
  typeof notifyAtPercent === "number" &&
  Number.isFinite(notifyAtPercent) &&
  notifyAtPercent > 0 &&
  typeof batteryPercentage === "number" &&
  Number.isFinite(batteryPercentage) &&
  batteryPercentage >= notifyAtPercent &&
  // Suppress the alert when the battery was ALREADY at/above the threshold when
  // charging started — it never "reached" the threshold during this session.
  !(
    typeof startingBatteryPercent === "number" &&
    Number.isFinite(startingBatteryPercent) &&
    startingBatteryPercent >= notifyAtPercent
  );

// Atomically claims and broadcasts a one-shot "target-reached" event when a session
// with a notify-at threshold has crossed it. The claim (notifyAtReachedAt null ->
// timestamp) guarantees exactly-once delivery across ticks, a reconnect-spawned
// timer, and the completion paths (all of which call this before the ticket is
// finalized/deleted).
const broadcastTargetReachedIfCrossed = async (
  ticketId: string,
  key: SubscriberKey,
  snapshot: Record<string, unknown>
): Promise<void> => {
  const notifyAtPercent = snapshot.notifyAtPercent;
  const batteryPercentage = snapshot.batteryPercentage;
  if (
    !shouldNotifyTargetReached(
      notifyAtPercent,
      batteryPercentage,
      snapshot.startingBatteryPercent
    )
  ) {
    return;
  }
  try {
    const claim = await ChargingTicket.updateOne(
      { _id: ticketId, notifyAtReachedAt: null, notifyAtPercent: { $gt: 0 } },
      { $set: { notifyAtReachedAt: new Date() } }
    );
    if (claim.modifiedCount === 1) {
      broadcastChargingProgress(key, {
        type: "target-reached",
        notifyAtPercent,
        batteryPercentage,
        ticket: snapshot,
      });
    }
  } catch {
    // Non-fatal — a later tick retries the claim.
  }
};

const updateTicketProgressSnapshot = <T extends Record<string, unknown>>(
  snapshot: T,
  progressPercent: number
): T & {
  progressPercent: number;
  chargingStatus: "IN_PROGRESS";
  batteryPercentage?: number;
} => {
  const updatedSnapshot = {
    ...snapshot,
    progressPercent,
    chargingStatus: "IN_PROGRESS" as const,
  };

  return appendChargingBatteryPercentage(
    updatedSnapshot,
    progressPercent
  ) as T & {
    progressPercent: number;
    chargingStatus: "IN_PROGRESS";
    batteryPercentage?: number;
  };
};

export const clearChargingProgressTimer = (ticketId: string) => {
  // Keyed on presence, not truthiness: a claimed-but-not-yet-created slot holds
  // null, and deleting it is what tells the pending starter to stand down.
  if (!chargingTimers.has(ticketId)) {
    return;
  }

  const intervalId = chargingTimers.get(ticketId);
  if (intervalId) {
    clearInterval(intervalId);
  }
  chargingTimers.delete(ticketId);
};

export const ensureChargingProgressTimer = (ticket: any) => {
  if (!ticket?.startedAt || ticket.chargingStatus !== "IN_PROGRESS") {
    return;
  }

  const ticketId = ticket._id?.toString?.() ?? ticket.id;
  const userId = ticket.user?.toString?.() ?? ticket.user?.id ?? ticket.user;
  const stationId =
    ticket.station?.toString?.() ?? ticket.station?.id ?? ticket.station;
  const vehicleId =
    ticket.vehicle?.toString?.() ?? ticket.vehicle?.id ?? ticket.vehicle;

  if (!ticketId || !userId || !stationId) {
    return;
  }

  if (chargingTimers.has(ticketId)) {
    return;
  }

  // Claim the slot NOW, synchronously, before the first await below. Checking
  // `has` and writing the map on opposite sides of an await let two concurrent
  // callers both pass the guard and both create an interval — and since the
  // second `set` overwrote the first id, the first interval became unreachable
  // and could never be cleared, writing to Mongo every 5s for the life of the
  // process. Four call sites hit this on the happy path.
  chargingTimers.set(ticketId, null);

  (async () => {
    const startedAt = new Date(ticket.startedAt);
    const initialSnapshot = await buildChargingTicketPayload(ticket, {
      userId,
      stationId,
    });

    if (!initialSnapshot) {
      // Release the claim, or this ticket could never get a timer again.
      if (chargingTimers.get(ticketId) === null) {
        chargingTimers.delete(ticketId);
      }
      return;
    }

    // The session may have been completed or cancelled while we awaited, which
    // deletes the claim. Creating the interval now would resurrect a finished
    // session's timer.
    if (!chargingTimers.has(ticketId)) {
      return;
    }

    let ticketSnapshot = initialSnapshot as Record<string, unknown>;
    const chargingDurationMs =
      resolveChargingDurationMsFromSnapshot(ticketSnapshot);

    const key = buildChargingProgressKey(userId, stationId);

    // Captured so a tick can always stop ITSELF, even if the map entry has since
    // been deleted by someone else. Routing self-cancellation through the map
    // (as clearChargingProgressTimer does) is how a timer ends up unable to stop.
    let intervalId: NodeJS.Timeout | null = null;
    const stopSelf = () => {
      if (intervalId) {
        clearInterval(intervalId);
      }
      if (chargingTimers.get(ticketId) === intervalId) {
        chargingTimers.delete(ticketId);
      }
    };

    const tick = async () => {
      const progressPercent = calculateChargingProgressPercent(
        startedAt,
        Date.now(),
        chargingDurationMs
      );

      if (progressPercent >= 100) {
        const completedAt = new Date();
        const completedTicket = appendChargingBatteryPercentage(
          {
            ...ticketSnapshot,
            progressPercent: 100,
            chargingStatus: "COMPLETED",
            completedAt,
          },
          100
        );
        const completedBatteryPercentage = (
          completedTicket as { batteryPercentage?: number }
        ).batteryPercentage;

        try {
          // Fire a pending "target-reached" BEFORE finalizing (which deletes the
          // ticket) so a threshold crossed in the same tick as completion — common
          // for high thresholds / short charges — isn't silently dropped.
          await broadcastTargetReachedIfCrossed(ticketId, key, completedTicket);
          const ended = await finalizeChargingTicket(ticketId, userId, {
            ticketSnapshot: completedTicket,
            outcome: "COMPLETED",
            endedAt: completedAt,
            vehicleBatteryPercent: completedBatteryPercentage,
          });
          // Whoever ended it before this has already said so.
          if (ended) {
            broadcastChargingProgress(key, {
              type: "completed",
              ticket: null,
              completedTicket,
            });
          }
          stopSelf();
        } catch (err) {
          // The next tick tries again.
          logger.warn({ err, ticketId }, "Ending a charge that is full failed");
        }
        return;
      }

      const previousProgressPercent =
        typeof ticketSnapshot.progressPercent === "number"
          ? ticketSnapshot.progressPercent
          : null;
      ticketSnapshot = updateTicketProgressSnapshot(
        ticketSnapshot,
        progressPercent
      );

      try {
        const result = await ChargingTicket.updateOne(
          { _id: ticketId },
          {
            $set: {
              chargingStatus: "IN_PROGRESS",
              progressPercent,
              startedAt,
            },
          }
        );

        if (result.matchedCount === 0) {
          stopSelf();
          return;
        }
      } catch {
        // Ignore transient failures; the next tick will retry.
      }

      const batteryPercentage = (
        ticketSnapshot as { batteryPercentage?: number }
      ).batteryPercentage;
      if (
        vehicleId &&
        typeof batteryPercentage === "number" &&
        previousProgressPercent !== progressPercent
      ) {
        void updateVehicleBatteryPercentage(
          vehicleId,
          batteryPercentage
        ).catch(() => {});
      }

      broadcastChargingProgress(key, {
        type: "progress",
        ticket: ticketSnapshot,
      });

      await broadcastTargetReachedIfCrossed(ticketId, key, ticketSnapshot);
    };

    // Nobody waits for a tick either.
    const run = () =>
      void tick().catch((err) =>
        logger.warn({ err, ticketId }, "Following a charge failed"),
      );
    intervalId = setInterval(run, CHARGING_PROGRESS_TICK_MS);
    chargingTimers.set(ticketId, intervalId);
    run();
  })().catch((err) => {
    // Nobody waits for this, so an error that got any further would end the whole
    // process. Without its claim the ticket gets a new try from the sweep in app.ts.
    if (chargingTimers.get(ticketId) === null) {
      chargingTimers.delete(ticketId);
    }
    logger.warn({ err, ticketId }, "Failed to start charging progress");
  });
};

const HANDSHAKE_REFUSALS = {
  401: "401 Unauthorized",
  403: "403 Forbidden",
  503: "503 Service Unavailable",
} as const;

const parseStationId = (request: IncomingMessage) => {
  const url = request.url ?? "";
  const parsed = new URL(url, "http://localhost");
  return parsed.searchParams.get("stationId");
};

const parseSessionUser = (request: IncomingMessage) => {
  return (request as IncomingMessage & { session?: { user?: { id: string } } })
    .session?.user;
};

// Lets graceful shutdown reach the open sockets. Without this the deploy simply
// severs them, and the client cannot tell a restart from a network fault.
let activeWss: WebSocketServer | null = null;

export const closeChargingProgressSockets = (code: number) => {
  for (const set of subscribers.values()) {
    for (const ws of set) {
      try {
        ws.close(code, "Server restarting");
      } catch {
        // Already gone — nothing to do.
      }
    }
  }
  subscribers.clear();
  for (const ticketId of [...chargingTimers.keys()]) {
    clearChargingProgressTimer(ticketId);
  }
  activeWss?.close();
  activeWss = null;
};

// The session middleware wants a response to put its cookie on. A handshake has none.
const noResponse = () =>
  ({
    getHeader: () => undefined,
    setHeader: () => {},
    end: () => {},
  }) as unknown as Response;

export const initChargingProgressWebSocketServer = (
  server: HttpServer,
  sessionMiddleware: RequestHandler
) => {
  const wss = new WebSocketServer(SOCKET_OPTIONS);
  activeWss = wss;

  /** Asks who sent this handshake, as things are now. */
  const checkAgain = async ({ url, headers }: IncomingMessage) => {
    // The handshake itself still has the session of back then, so this is a new request
    // with the same cookie.
    const request = { url, headers } as Request;
    await new Promise<void>((resolve, reject) => {
      sessionMiddleware(request, noResponse(), (err?: unknown) =>
        err ? reject(err) : resolve()
      );
    });
    return checkAccount(request.session);
  };

  /**
   * A phone that loses its signal says nothing, and neither does a password change, so
   * both have to be asked for as long as the socket is open.
   */
  const keepChecking = (ws: WebSocket, request: IncomingMessage) => {
    let answered = true;
    ws.on("pong", () => {
      answered = true;
    });

    const check = async () => {
      if (!answered) {
        ws.terminate();
        return;
      }
      answered = false;
      ws.ping();

      const account = await checkAgain(request);
      // Not knowing is no reason to hang up.
      if (!account.ok && account.status !== 503) {
        ws.close(1008, account.message);
      }
    };

    const timer = setInterval(() => {
      check().catch((err) => {
        logger.warn({ err }, "Failed to check an open socket");
      });
    }, SOCKET_CHECK_MS);
    timer.unref();
    ws.on("close", () => clearInterval(timer));
  };

  server.on("upgrade", (request, socket, head) => {
    // Node takes its own error handler off the socket for an upgrade, and ws only
    // adds one in handleUpgrade. In between, a phone that loses its signal is an
    // 'error' event that nobody listens to, and that ends the whole process.
    const dropSocket = () => {
      socket.destroy();
    };
    socket.on("error", dropSocket);

    const refuse = (status: string) => {
      socket.write(`HTTP/1.1 ${status}\r\n\r\n`);
      socket.destroy();
    };

    if (!request.url?.startsWith("/ws/charging-progress")) {
      socket.destroy();
      return;
    }

    // This handler is attached to the raw http.Server, so NONE of the Express
    // stack runs for it — not the CORS allowlist in app.ts, not the rate limiter.
    // Browsers do not apply CORS to a WebSocket handshake either: a cross-origin
    // `new WebSocket(...)` is sent with cookies and its frames are delivered to
    // the calling page. Without this check any site could open an authenticated
    // socket in a logged-in victim's browser and read their live location and
    // vehicle telemetry — and drive the completion path below (CWE-1385).
    //
    // Checked before the session middleware so an unauthorized origin never costs
    // a session-store round-trip.
    if (!isAllowedOrigin(request.headers.origin)) {
      refuse("403 Forbidden");
      return;
    }

    const openSocket = async () => {
      // authMiddleware never sees a handshake, so the account is checked here.
      const check = await checkAccount(
        (request as IncomingMessage & { session?: Partial<SessionData> }).session,
      );
      if (!check.ok) {
        refuse(HANDSHAKE_REFUSALS[check.status]);
        return;
      }
      if (!parseStationId(request)) {
        refuse(HANDSHAKE_REFUSALS[401]);
        return;
      }

      socket.removeListener("error", dropSocket);
      wss.handleUpgrade(request, socket, head, (ws: WebSocket) => {
        wss.emit("connection", ws, request);
      });
    };

    sessionMiddleware(request as any, noResponse(), (err) => {
      if (err) {
        refuse("500 Internal Server Error");
        return;
      }
      openSocket().catch(dropSocket);
    });
  });

  const welcome = async (ws: WebSocket, request: IncomingMessage) => {
    const user = parseSessionUser(request);
    const stationId = parseStationId(request);

    if (!user?.id || !stationId) {
      ws.close(1008, "Unauthorized");
      return;
    }

    const key = buildChargingProgressKey(user.id, stationId);
    addChargingProgressSubscriber(key, ws);

    ws.on("close", () => {
      removeChargingProgressSubscriber(key, ws);
    });

    ws.on("error", () => {
      removeChargingProgressSubscriber(key, ws);
    });

    let activeTicket = await ChargingTicket.findOne({
      station: stationId,
      user: user.id,
      status: { $in: ["REQUESTED", "PAID"] },
    }).sort({ createdAt: -1 });

    if (
      activeTicket?.chargingStatus === "IN_PROGRESS" &&
      activeTicket.startedAt
    ) {
      const chargingDurationMs =
        await resolveChargingDurationMsForTicket(activeTicket);
      const progressPercent = calculateChargingProgressPercent(
        activeTicket.startedAt,
        Date.now(),
        chargingDurationMs
      );

      if (progressPercent >= 100) {
        const completedAt = new Date();
        const completedPayload = await buildChargingTicketPayload(activeTicket, {
          userId: user.id,
          stationId,
        });
        const completedTicket = appendChargingBatteryPercentage(
          {
            ...(completedPayload ?? activeTicket.toObject({ getters: true })),
            progressPercent: 100,
            chargingStatus: "COMPLETED",
            completedAt,
          },
          100
        );
        const completedBatteryPercentage = (
          completedTicket as { batteryPercentage?: number }
        ).batteryPercentage;

        try {
          // Also deliver a pending "target-reached" on the reconnect-completion
          // recovery path, before the ticket is finalized/deleted.
          await broadcastTargetReachedIfCrossed(
            activeTicket.id,
            key,
            completedTicket as Record<string, unknown>
          );
          const ended = await finalizeChargingTicket(activeTicket.id, user.id, {
            ticketSnapshot: completedTicket,
            outcome: "COMPLETED",
            endedAt: completedAt,
            vehicleBatteryPercent: completedBatteryPercentage,
          });
          activeTicket = null;
          if (ended) {
            broadcastChargingProgress(key, {
              type: "completed",
              ticket: null,
              completedTicket,
            });
          }
        } catch (err) {
          // Then this goes on with the ticket as it is.
          logger.warn({ err }, "Ending a charge that is full failed");
        }
      } else {
        activeTicket.progressPercent = progressPercent;
        ensureChargingProgressTimer(activeTicket);
      }
    }

    const initialTicket = activeTicket
      ? await buildChargingTicketPayload(activeTicket, {
          userId: user.id,
          stationId,
        })
      : null;

    if (ws.readyState === WebSocket.OPEN) {
      ws.send(
        JSON.stringify({
          type: "initial",
          ticket: initialTicket,
        })
      );
    }
  };

  wss.on("connection", (ws: WebSocket, request: IncomingMessage) => {
    keepChecking(ws, request);
    welcome(ws, request).catch((err) => {
      // Nobody waits for this either. The socket stays open for later progress, but it
      // is told nothing now: "no ticket" would be a guess.
      logger.warn(
        { err, stationId: parseStationId(request) },
        "Failed to send the current ticket to a new socket"
      );
    });
  });
};
