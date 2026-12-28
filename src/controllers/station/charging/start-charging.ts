import { Request, Response, NextFunction } from "express";
import { validationResult } from "express-validator";
import mongoose, { type ClientSession } from "mongoose";

import HttpError, { toHttpError } from "../../../models/http-error";
import Station from "../../../models/station";
import ChargingTicket from "../../../models/charging-ticket";
import Vehicle from "../../../models/vehicle";
import {
  broadcastChargingProgress,
  buildChargingProgressKey,
  ensureChargingProgressTimer,
} from "../../../realtime/charging-progress";
import {
  MIN_CHARGING_DURATION_MS,
  adjustStationConnectorAvailability,
  buildChargingTicketPayload,
  calculateChargingDurationMs,
  setVehicleChargingStatus,
  updateVehicleBatteryPercentage,
} from "../../../services/charging-ticket-service";
import { checkOpenPayments } from "../../../services/payment/payments";
import { isDuplicateKeyError } from "../../../utils/duplicate-key";
import {
  carHasConnector,
  isChargingSpeedSupported,
  resolveChargingSpeed,
} from "../station-charging-helpers";
import { BUSY_HERE, resolveConnectorType } from "./shared";

const BUSY_ELSEWHERE =
  "You already have a charging session in progress at another station.";

// Optional "notify me at this battery %" threshold. Normalized to an integer in
// [1, 99], or null when absent/invalid (notifications are opt-in).
const parseNotifyAtPercent = (value: unknown) => {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  const percent = Math.round(Number(value));
  return Number.isFinite(percent) && percent >= 1 && percent <= 99
    ? percent
    : null;
};

type StartRequest = {
  userId: string;
  stationId: string;
  connectorType?: unknown;
  vehicleId?: unknown;
  /** The level the driver reads off the car now. */
  batteryPercent?: number | null;
  notifyAtPercent?: unknown;
};

/**
 * Turns an unused ticket into a running session, or throws why that cannot be done.
 * All of it runs in one transaction: the ticket, the port and the car change
 * together, or not at all.
 */
const beginSession = async (request: StartRequest, session: ClientSession) => {
  const { userId, stationId } = request;

  const running = await ChargingTicket.findOne({
    user: userId,
    chargingStatus: "IN_PROGRESS",
  })
    .select({ station: 1 })
    .session(session);
  if (running) {
    throw new HttpError(
      running.station.equals(stationId) ? BUSY_HERE : BUSY_ELSEWHERE,
      409
    );
  }

  const ticket = await ChargingTicket.findOne({
    station: stationId,
    user: userId,
    status: { $in: ["REQUESTED", "PAID"] },
    chargingStatus: "NOT_STARTED",
  })
    .sort({ createdAt: -1 })
    .session(session);
  if (!ticket) {
    throw new HttpError("Active ticket not found.", 404);
  }
  if (ticket.payment && ticket.status !== "PAID") {
    throw new HttpError("This ticket has not been paid for yet.", 402);
  }

  const connectorType = resolveConnectorType(
    typeof request.connectorType === "string"
      ? request.connectorType
      : ticket.connectorType
  );
  if (!connectorType) {
    throw new HttpError("Connector type is required to start charging.", 422);
  }

  const station = await Station.findById(stationId).session(session);
  if (!station) {
    throw new HttpError("Station not found.", 404);
  }
  if (station.status === "OFFLINE") {
    throw new HttpError("This station is offline.", 409);
  }
  if (!station.connectors.some(({ type }) => type === connectorType)) {
    throw new HttpError(
      "Requested connector type is not available at this station.",
      422
    );
  }

  const chargingSpeed = resolveChargingSpeed(ticket.chargingSpeed);
  if (!isChargingSpeedSupported(station, chargingSpeed, connectorType)) {
    throw new HttpError(
      "Requested charging speed is not supported for the selected connector.",
      422
    );
  }

  // The car that was picked, else the one on the ticket, else the one in use.
  const namedVehicle =
    typeof request.vehicleId === "string" ? request.vehicleId : ticket.vehicle;
  const vehicle = await Vehicle.findOne({
    owner: userId,
    ...(namedVehicle ? { _id: namedVehicle } : { active: true }),
  })
    .sort({ _id: -1 })
    .session(session);
  if (!vehicle) {
    throw namedVehicle
      ? new HttpError("Vehicle not found.", 404)
      : new HttpError("Vehicle is required to start charging.", 422);
  }
  if (!carHasConnector(vehicle, connectorType)) {
    throw new HttpError(
      "This vehicle doesn't have the selected connector.",
      422
    );
  }

  const given = await updateVehicleBatteryPercentage(
    vehicle._id,
    request.batteryPercent,
    session
  );
  const batteryPercent = given.batteryPercent ?? vehicle.batteryPercent ?? null;

  // Nothing can be added, so the session would end at once and take the ticket.
  if (batteryPercent !== null && batteryPercent >= 100) {
    throw new HttpError("This vehicle's battery is already full.", 409);
  }

  const percentFromKwh =
    ticket.ticketKwh && vehicle.batteryCapacity
      ? (ticket.ticketKwh / vehicle.batteryCapacity) * 100
      : null;
  const targetBatteryPercent =
    batteryPercent === null || percentFromKwh === null
      ? null
      : Math.min(100, batteryPercent + percentFromKwh);

  // An empty battery is the most room there can be, when the level is not known.
  const roomKwh = vehicle.batteryCapacity
    ? (vehicle.batteryCapacity * (100 - (batteryPercent ?? 0))) / 100
    : Infinity;

  // Never less than the minimum. The level, the ticket and the capacity all come from
  // the driver, and a session that is over at once opens the station's reviews.
  // Without a level only the time for the ticket's kWh is known.
  const chargingDurationMs = Math.max(
    MIN_CHARGING_DURATION_MS,
    batteryPercent === null && percentFromKwh !== null
      ? calculateChargingDurationMs(0, chargingSpeed, percentFromKwh)
      : calculateChargingDurationMs(
          batteryPercent,
          chargingSpeed,
          targetBatteryPercent
        )
  );

  // Cap the notify-at threshold to the battery % this session can actually reach
  // (its target). A threshold above the reachable target could never fire as a
  // distinct event; capping makes the alert deliverable (at/just before completion).
  let notifyAtPercent = parseNotifyAtPercent(request.notifyAtPercent);
  if (notifyAtPercent !== null && targetBatteryPercent !== null) {
    const reachable = Math.round(targetBatteryPercent);
    if (notifyAtPercent > reachable) {
      notifyAtPercent = reachable >= 1 ? reachable : null;
    }
  }

  const port = await adjustStationConnectorAvailability(
    stationId,
    connectorType,
    -1,
    session
  );
  if (!port.ok) {
    throw new HttpError(
      "No available ports for the selected connector type.",
      409
    );
  }

  ticket.set({
    vehicle: vehicle._id,
    connectorType,
    chargingSpeed,
    chargingStatus: "IN_PROGRESS",
    portReserved: true,
    startedAt: new Date(),
    progressPercent: 0,
    chargingDurationMs,
    deliverableKwh: ticket.ticketKwh
      ? Math.min(ticket.ticketKwh, roomKwh)
      : undefined,
    startingBatteryPercent: batteryPercent ?? undefined,
    targetBatteryPercent: targetBatteryPercent ?? undefined,
    notifyAtPercent,
    notifyAtReachedAt: null,
  });
  await ticket.save({ session });
  await setVehicleChargingStatus(vehicle.id, "CHARGING", session);

  return ticket;
};

/**
 * Starts a charging session at a station
 * 
 * @purpose Endpoint to begin charging after ticket is requested/paid
 * @validation One running session per account; station online, plug on the car, port free
 * @behavior Reserves connector port, calculates charging duration, updates vehicle status
 * @realtime Starts progress timer and broadcasts charging started event via WebSocket
 * @body stationId, connectorType, vehicleId, batteryPercent, notifyAtPercent (all but the first optional)
 * @returns JSON response with started charging ticket details
 * @note Automatically uses active vehicle if vehicleId not provided
 */
const startCharging = async (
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

  let ticket: Awaited<ReturnType<typeof beginSession>>;
  try {
    // They can be back from paying before anybody told us.
    await checkOpenPayments(sessionUserId, stationId);
    // Starts over when it meets another write, such as the same request from a
    // second tab. That one then finds the session of the first.
    ticket = await mongoose.connection.transaction((session) =>
      beginSession({ ...req.body, userId: sessionUserId }, session)
    );
  } catch (err) {
    return next(
      isDuplicateKeyError(err)
        ? new HttpError(BUSY_HERE, 409)
        : toHttpError(err, "Starting charging failed, please try again.")
    );
  }

  const ticketPayload = await buildChargingTicketPayload(ticket, {
    userId: sessionUserId,
    stationId,
  });

  broadcastChargingProgress(
    buildChargingProgressKey(sessionUserId, stationId),
    {
      type: "started",
      ticket: ticketPayload,
    }
  );

  ensureChargingProgressTimer(ticket);

  res.status(200).json({
    message: "Charging started successfully!",
    ticket: ticketPayload,
  });
};

export { startCharging };
