import { Request, Response, NextFunction } from "express";
import { validationResult } from "express-validator";

import HttpError, { toHttpError } from "../../../models/http-error";
import Station from "../../../models/station";
import { isPayable } from "../../../services/payment/midtrans";
import { quoteTicketAmount } from "../../../services/payment/pricing";
import { onlyAtSamples } from "../../../services/real-stations";
import { quoteRefusal } from "./shared";

/**
 * Quotes the price of a charging ticket
 *
 * @purpose The authoritative, server-computed price the user will be charged
 * @behavior Reads the station's own rate card and prices the requested kWh + speed
 * @money Whole rupiah only; the client never supplies or influences an amount
 * @query chargingSpeed, ticketKwh
 * @returns JSON response with the quote, and whether it has to be paid for real
 */
const getTicketQuote = async (
  req: Request<{ stationId: string }> & { user?: { id: string } },
  res: Response,
  next: NextFunction
) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return next(
      new HttpError("Invalid inputs passed, please check your data.", 422)
    );
  }

  const { stationId } = req.params;

  let station;
  try {
    station = await Station.findById(stationId).select("pricing source");
    if (station) onlyAtSamples(station);
  } catch (err) {
    return next(toHttpError(err, "Quoting a ticket failed, please try again."));
  }

  if (!station) {
    return next(new HttpError("Station not found.", 404));
  }

  // Coerced here rather than via a .toFloat() sanitizer: Express 5 exposes req.query
  // as a getter, so a sanitizer's write-back is not something to depend on. Junk
  // coerces to NaN, which quoteTicketAmount rejects as invalid_kwh.
  const result = quoteTicketAmount({
    pricing: station.pricing,
    chargingSpeed: req.query.chargingSpeed,
    ticketKwh: Number(req.query.ticketKwh),
  });

  if (!result.ok) {
    return next(quoteRefusal(result.reason));
  }

  res.status(200).json({
    quote: result.quote,
    payment: isPayable(result.quote.amountIdr) ? "MIDTRANS" : "SIMULATED",
  });
};

export { getTicketQuote };
