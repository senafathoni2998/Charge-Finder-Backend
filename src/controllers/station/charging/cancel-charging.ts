import { Request, Response, NextFunction } from "express";
import { validationResult } from "express-validator";

import HttpError from "../../../models/http-error";
import ChargingTicket from "../../../models/charging-ticket";
import {
  broadcastChargingProgress,
  buildChargingProgressKey,
  clearChargingProgressTimer,
} from "../../../realtime/charging-progress";
import {
  appendChargingBatteryPercentage,
  buildChargingTicketPayload,
  calculateChargingProgressPercent,
  finalizeChargingTicket,
  resolveChargingDurationMsForTicket,
} from "../../../services/charging-ticket-service";

/**
 * Cancels an ongoing charging session
 * 
 * @purpose Endpoint for users to stop charging before completion
 * @behavior Releases connector port, updates vehicle status, records history
 * @realtime Stops progress timer and broadcasts cancellation event via WebSocket
 * @body stationId
 * @returns JSON response confirming cancellation
 * @note Marks ticket as CANCELLED and records partial charge in history
 */
const cancelCharging = async (
  req: Request & { user?: { id: string } },
  res: Response,
  next: NextFunction
) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return next(
      new HttpError("Invalid inputs passed, please check your data.", 422)
    );
  }

  const { stationId } = req.body;
  const sessionUserId = req.user?.id;

  if (!sessionUserId) {
    return next(new HttpError("Authentication required.", 401));
  }

  let ticket;
  try {
    // Same IN_PROGRESS scoping as complete-charging. Cancelling writes outcome
    // CANCELLED, which the review gate does not match, so this is not the review
    // bypass — but without the filter a merely-requested ticket is still deleted
    // and a CANCELLED history row fabricated for a session that never ran.
    ticket = await ChargingTicket.findOne({
      station: stationId,
      user: sessionUserId,
      status: { $in: ["REQUESTED", "PAID"] },
      chargingStatus: "IN_PROGRESS",
    }).sort({ createdAt: -1 });
  } catch (err) {
    return next(
      new HttpError("Cancelling charging failed, please try again.", 500, err)
    );
  }

  if (!ticket) {
    return next(new HttpError("Active charging session not found.", 404));
  }

  const chargingDurationMs = await resolveChargingDurationMsForTicket(ticket);
  const progressPercent = calculateChargingProgressPercent(
    ticket.startedAt,
    Date.now(),
    chargingDurationMs
  );

  const cancelledAt = new Date();
  const cancelledPayload = await buildChargingTicketPayload(ticket, {
    userId: sessionUserId,
    stationId,
  });
  const cancelledTicket = appendChargingBatteryPercentage(
    {
      ...(cancelledPayload ?? ticket.toObject({ getters: true })),
      progressPercent,
      status: "CANCELLED",
      chargingStatus: "CANCELLED",
      cancelledAt,
    },
    progressPercent
  );
  const cancelledBatteryPercentage = (
    cancelledTicket as { batteryPercentage?: number }
  ).batteryPercentage;

  try {
    // History + battery are written inside the finalize transaction.
    const ended = await finalizeChargingTicket(ticket.id, sessionUserId, {
      ticketSnapshot: cancelledTicket,
      outcome: "CANCELLED",
      endedAt: cancelledAt,
      vehicleBatteryPercent:
        typeof cancelledBatteryPercentage === "number"
          ? cancelledBatteryPercentage
          : null,
    });
    clearChargingProgressTimer(ticket.id);
    if (!ended) {
      return next(new HttpError("Active charging session not found.", 404));
    }
  } catch (err) {
    return next(
      new HttpError("Cancelling charging failed, please try again.", 500, err)
    );
  }

  broadcastChargingProgress(
    buildChargingProgressKey(sessionUserId, stationId),
    {
      type: "cancelled",
      ticket: null,
      cancelledTicket,
    }
  );

  res.status(200).json({
    message: "Charging cancelled and ticket cleared successfully!",
    cancelledTicket,
  });
};

export { cancelCharging };
