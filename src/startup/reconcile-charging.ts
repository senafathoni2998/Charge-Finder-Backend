import ChargingTicket from "../models/charging-ticket";
import {
  appendChargingBatteryPercentage,
  buildChargingTicketPayload,
  calculateChargingProgressPercent,
  finalizeChargingTicket,
  resolveChargingDurationMsForTicket,
  updateVehicleBatteryPercentage,
} from "../services/charging-ticket-service";
import { recordChargingHistory } from "../services/charging-history-service";
import {
  broadcastChargingProgress,
  buildChargingProgressKey,
  ensureChargingProgressTimer,
} from "../realtime/charging-progress";
import { logger } from "../logger";
import { incrementCounter } from "../observability/metrics";

/**
 * Recovers charging sessions that lost their in-process timer.
 *
 * `chargingTimers` in realtime/charging-progress.ts is a per-process Map, so any
 * restart, redeploy or crash forgets every running session. The ticket itself
 * survives as IN_PROGRESS, but nothing then advances or finalizes it: the
 * connector port it reserved is only released inside finalizeChargingTicket, the
 * vehicle stays CHARGING, and no ChargingHistory row is ever written.
 *
 * Before this existed, the only thing that could re-arm a timer was the user
 * happening to reopen that station's page. A user who did not come back left the
 * port pinned for the life of the deployment — and a connector pinned at 0 locks
 * out everyone, not just them.
 */

// A session that has been IN_PROGRESS for longer than this is finalized whatever
// its computed progress says. It is the backstop for tickets whose duration cannot
// be resolved (a deleted vehicle, a corrupt snapshot) and would otherwise never
// reach 100% and never release their port. Generous enough not to cut a real
// session short: the longest simulated session is 7 minutes.
export const STALE_SESSION_CEILING_MS = 6 * 60 * 60 * 1000;

export type ReconcileResult = {
  scanned: number;
  finalized: number;
  rearmed: number;
  skipped: number;
  failed: number;
};

const resolveId = (value: unknown): string | null => {
  if (!value) return null;
  if (typeof value === "string") return value;
  const asRef = value as { toString?: () => string; id?: string };
  if (typeof asRef.id === "string") return asRef.id;
  if (typeof asRef.toString === "function") return asRef.toString();
  return null;
};

const finalizeStranded = async (ticket: any, ticketId: string, userId: string) => {
  const completedAt = new Date();
  const payload = await buildChargingTicketPayload(ticket, {
    userId,
    stationId: resolveId(ticket.station) ?? "",
  });

  const completedTicket = appendChargingBatteryPercentage(
    {
      ...(payload ?? (typeof ticket.toObject === "function" ? ticket.toObject() : ticket)),
      progressPercent: 100,
      chargingStatus: "COMPLETED",
      completedAt,
    },
    100
  ) as { batteryPercentage?: number };

  // Pass the history through finalizeChargingTicket's own transaction rather than
  // firing it separately afterwards — the ticket row is deleted in there, so a
  // trailing write that fails would lose the session from history entirely.
  await finalizeChargingTicket(ticketId, userId, {
    ticketSnapshot: completedTicket,
    outcome: "COMPLETED",
    endedAt: completedAt,
  } as never);

  const vehicleId = resolveId(ticket.vehicle);
  if (vehicleId && typeof completedTicket.batteryPercentage === "number") {
    await updateVehicleBatteryPercentage(
      vehicleId,
      completedTicket.batteryPercentage
    ).catch(() => {});
  }

  const stationId = resolveId(ticket.station);
  if (stationId) {
    // Anyone still watching this station gets the completion they never received.
    broadcastChargingProgress(buildChargingProgressKey(userId, stationId), {
      type: "completed",
      ticket: null,
      completedTicket,
    });
  }
};

export const reconcileChargingTickets = async (): Promise<ReconcileResult> => {
  const result: ReconcileResult = {
    scanned: 0,
    finalized: 0,
    rearmed: 0,
    skipped: 0,
    failed: 0,
  };

  let tickets: any[] = [];
  try {
    tickets = (await ChargingTicket.find({
      chargingStatus: "IN_PROGRESS",
    })) as unknown as any[];
  } catch (err) {
    // Never throw: this runs on the boot path, and a failed scan must not stop the
    // server from coming up. The periodic sweep retries.
    logger.error({ err }, "Charging reconciliation scan failed");
    result.failed += 1;
    return result;
  }

  result.scanned = tickets.length;

  for (const ticket of tickets) {
    const ticketId = resolveId(ticket._id) ?? ticket.id;
    const userId = resolveId(ticket.user);

    if (!ticketId || !userId || !ticket.startedAt) {
      // No startedAt means progress cannot be computed at all; leave it for a human
      // rather than guessing a completion time onto a user's history.
      result.skipped += 1;
      continue;
    }

    try {
      const startedAt = new Date(ticket.startedAt);
      const elapsedMs = Date.now() - startedAt.getTime();
      const durationMs = await resolveChargingDurationMsForTicket(ticket);
      const progressPercent = calculateChargingProgressPercent(
        startedAt,
        Date.now(),
        durationMs
      );

      if (progressPercent >= 100 || elapsedMs >= STALE_SESSION_CEILING_MS) {
        await finalizeStranded(ticket, ticketId, userId);
        result.finalized += 1;
        continue;
      }

      // Still genuinely running — hand it back to the normal timer path so it
      // completes on its own schedule.
      ensureChargingProgressTimer(ticket);
      result.rearmed += 1;
    } catch (err) {
      // One bad row must not abort the sweep for every other stranded session.
      logger.error({ err, ticketId }, "Failed to reconcile charging ticket");
      result.failed += 1;
    }
  }

  // A stranded session pins a physical connector port and locks out every user of
  // that connector, so these counters are the difference between noticing it and
  // finding out from a support ticket. finalized > 0 on a routine sweep means
  // sessions are being lost somewhere upstream and is worth an alert.
  incrementCounter(
    "cf_charging_reconcile_scanned_total",
    result.scanned,
    "IN_PROGRESS charging tickets examined by the reconciliation sweep",
  );
  incrementCounter(
    "cf_charging_reconcile_finalized_total",
    result.finalized,
    "Stranded charging sessions finalized, releasing their connector port",
  );
  incrementCounter(
    "cf_charging_reconcile_rearmed_total",
    result.rearmed,
    "Live charging sessions handed back to a progress timer",
  );
  incrementCounter(
    "cf_charging_reconcile_failed_total",
    result.failed,
    "Charging tickets the reconciliation sweep could not process",
  );

  if (result.scanned > 0) {
    logger.info({ ...result }, "Charging reconciliation complete");
  }

  return result;
};
