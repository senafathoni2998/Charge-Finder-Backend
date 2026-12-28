import { Request, Response, NextFunction } from "express";
import { validationResult } from "express-validator";
import mongoose, { Types, type ClientSession } from "mongoose";

import { logger } from "../../../logger";
import HttpError, { toHttpError } from "../../../models/http-error";
import Station from "../../../models/station";
import User from "../../../models/user";
import ChargingTicket from "../../../models/charging-ticket";
import Vehicle from "../../../models/vehicle";
import { buildChargingTicketPayload } from "../../../services/charging-ticket-service";
import { isPayable } from "../../../services/payment/midtrans";
import {
  checkOpenPayments,
  dropTickets,
  openPaymentPage,
  requirePayment,
} from "../../../services/payment/payments";
import { quoteTicketAmount } from "../../../services/payment/pricing";
import { onlyAtSamples } from "../../../services/real-stations";
import {
  carHasConnector,
  isChargingSpeedSupported,
  resolveChargingSpeed,
} from "../station-charging-helpers";
import { BUSY_HERE, quoteRefusal, resolveConnectorType } from "./shared";

type TicketRequest = {
  userId: string;
  stationId: string;
  connectorType?: unknown;
  vehicleId?: unknown;
  chargingSpeed?: unknown;
  ticketKwh?: unknown;
  /** The price that somebody had on their screen when they said yes. */
  expectedAmountIdr?: unknown;
};

/**
 * Makes the ticket, or throws why it is not sold. One transaction, so that an unused
 * ticket is only given up when the new one is there to replace it.
 */
const sellTicket = async (request: TicketRequest, session: ClientSession) => {
  const { userId, stationId } = request;
  const connectorType = resolveConnectorType(request.connectorType);

  // Writes to it, so that deleting it at the same moment and this cannot both go through.
  const station = await Station.findByIdAndUpdate(
    stationId,
    { $inc: { reservationSeq: 1 } },
    { session }
  );
  if (!station) {
    throw new HttpError("Station not found.", 404);
  }
  onlyAtSamples(station);
  if (station.status === "OFFLINE") {
    throw new HttpError("This station is offline.", 409);
  }
  if (
    connectorType &&
    !station.connectors.some(({ type }) => type === connectorType)
  ) {
    throw new HttpError(
      "Requested connector type is not available at this station.",
      422
    );
  }

  const chargingSpeed = resolveChargingSpeed(request.chargingSpeed);
  if (!isChargingSpeedSupported(station, chargingSpeed, connectorType)) {
    throw new HttpError(
      "Requested charging speed is not supported at this station.",
      422
    );
  }

  let vehicle = null;
  if (typeof request.vehicleId === "string") {
    vehicle = await Vehicle.findOne({
      _id: request.vehicleId,
      owner: userId,
    }).session(session);
    if (!vehicle) {
      throw new HttpError("Vehicle not found.", 404);
    }
    if (connectorType && !carHasConnector(vehicle, connectorType)) {
      throw new HttpError(
        "This vehicle doesn't have the selected connector.",
        422
      );
    }
  }

  // Price the ticket HERE, from the station's own rate card, and freeze the result
  // onto the document. The client never supplies or influences an amount: it can
  // only ask what a size costs (GET /stations/:id/quote), and the answer it is
  // shown is the same computation that is stored here. Without a price there is no
  // ticket, and neither is there when it is not the price that was shown.
  const quoted = quoteTicketAmount({
    pricing: station.pricing,
    chargingSpeed,
    ticketKwh: request.ticketKwh,
  });
  if (!quoted.ok) {
    throw quoteRefusal(quoted.reason);
  }
  const { expectedAmountIdr = quoted.quote.amountIdr } = request;
  if (expectedAmountIdr !== quoted.quote.amountIdr) {
    throw new HttpError(
      "The price has changed. Check the new one, then buy the ticket again.",
      409
    );
  }

  const theirs = { user: userId, station: stationId };
  const current = await ChargingTicket.find({
    ...theirs,
    status: { $in: ["REQUESTED", "PAID"] },
  })
    .select({ status: 1, chargingStatus: 1 })
    .session(session);
  if (current.some((ticket) => ticket.chargingStatus === "IN_PROGRESS")) {
    throw new HttpError(BUSY_HERE, 409);
  }
  if (current.some((ticket) => ticket.status === "PAID")) {
    throw new HttpError("You already have a paid ticket for this station.", 409);
  }

  // Left alone, the unused ticket came back once the new one was used up.
  await dropTickets(theirs, "", session);

  const payment = isPayable(quoted.quote.amountIdr) ? new Types.ObjectId() : undefined;
  const [ticket] = await ChargingTicket.create(
    [
      {
        station: station._id,
        user: userId,
        connectorType: connectorType ?? undefined,
        vehicle: vehicle?._id,
        chargingSpeed,
        ticketKwh: quoted.quote.ticketKwh,
        amountIdr: quoted.quote.amountIdr,
        pricePerKwhIdr: quoted.quote.pricePerKwhIdr,
        serviceFeeIdr: quoted.quote.serviceFeeIdr,
        quotedAt: new Date(),
        payment,
      },
    ],
    { session }
  );
  if (payment) {
    const { amountIdr } = quoted.quote;
    await requirePayment(
      { _id: payment, ticket: ticket._id, user: userId, station: station._id, amountIdr },
      session
    );
  }
  // Two purchases at once both write here, so the second one starts over and finds
  // the ticket of the first.
  const account = await User.updateOne(
    { _id: userId },
    { $push: { tickets: ticket._id } },
    { session }
  );
  if (account.matchedCount === 0) {
    throw new HttpError("User not found.", 404);
  }

  return { ticket, stationName: station.name };
};

/**
 * Creates a new charging ticket request for a station
 * 
 * @purpose Endpoint for users to request permission to charge at a station
 * @validates Station online, plug and speed available there, size within bounds, price known
 * @authentication Requires active session
 * @transaction Replaces the user's unused ticket for this station, and adds the new one
 * @body stationId, ticketKwh, connectorType, vehicleId (optional), chargingSpeed, expectedAmountIdr (optional)
 * @returns JSON response with created ticket details
 * @note This creates a REQUESTED ticket - user must call startCharging to begin. With
 *   MIDTRANS_SERVER_KEY set it has a `payment` with a `url`, and has to be paid there first
 */
const requestChargingTicket = async (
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

  try {
    await checkOpenPayments(sessionUserId, stationId);
  } catch (err) {
    // Then the page to pay on cannot be opened either, and that says so.
    logger.warn({ err }, "Checking the payment of an earlier ticket failed");
  }

  let ticket: Awaited<ReturnType<typeof sellTicket>>["ticket"];
  try {
    const sold = await mongoose.connection.transaction((session) =>
      sellTicket({ ...req.body, userId: sessionUserId }, session)
    );
    ticket = sold.ticket;
    if (ticket.payment) {
      await openPaymentPage(ticket.payment, {
        kwh: ticket.ticketKwh,
        stationName: sold.stationName,
      });
    }
  } catch (err) {
    return next(
      toHttpError(err, "Requesting ticket failed, please try again.")
    );
  }

  const ticketPayload = await buildChargingTicketPayload(ticket, {
    userId: sessionUserId,
    stationId,
  });

  res.status(201).json({
    message: "Charging ticket requested successfully!",
    ticket: ticketPayload ?? ticket.toObject({ getters: true }),
  });
};

export { requestChargingTicket };
