import { Request, Response, NextFunction } from "express";
import { validationResult } from "express-validator";
import mongoose from "mongoose";

import HttpError, { toHttpError } from "../../../models/http-error";
import { dropTickets, payBack } from "../../../services/payment/payments";

const ANSWER_WITHIN_MS = 8000;

/**
 * Gives up a ticket that has not been used
 *
 * @purpose So that somebody who paid and does not go gets their money back
 * @body stationId
 * @returns JSON response with how the refund is going: "DONE", "PENDING", or null when
 *   nothing was paid
 * @note Once charging has begun the ticket is used, and stopping gives nothing back
 */
const cancelTicket = async (
  req: Request & { user?: { id: string } },
  res: Response,
  next: NextFunction
) => {
  if (!validationResult(req).isEmpty()) {
    return next(
      new HttpError("Invalid inputs passed, please check your data.", 422)
    );
  }
  const user = req.user?.id;
  if (!user) {
    return next(new HttpError("Authentication required.", 401));
  }

  let due;
  try {
    due = await mongoose.connection.transaction(async (session) => {
      const ended = await dropTickets(
        { user, station: req.body.stationId },
        "Cancelled before use.",
        session
      );
      if (!ended.dropped) {
        throw new HttpError("Active ticket not found.", 404);
      }
      return ended.due;
    });
  } catch (err) {
    return next(toHttpError(err, "Cancelling the ticket failed, please try again."));
  }

  // The ticket is gone either way. This goes on, and says how it went when that is soon.
  const paidBack = Promise.all(due.map(payBack));
  const tooLate = new Promise<false[]>((resolve) => {
    setTimeout(() => resolve([false]), ANSWER_WITHIN_MS).unref();
  });
  const done = (await Promise.race([paidBack, tooLate])).every(Boolean);
  const refund = due.length ? (done ? "DONE" : "PENDING") : null;
  res.status(200).json({ message: "Ticket cancelled.", refund });
};

export { cancelTicket };
