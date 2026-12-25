import { Request, Response, NextFunction } from "express";
import { validationResult } from "express-validator";

import HttpError from "../../../models/http-error";
import Station from "../../../models/station";
import {
  quoteTicketAmount,
  type QuoteFailureReason,
} from "../../../services/payment/pricing";

const QUOTE_FAILURES: Record<QuoteFailureReason, { message: string; code: number }> = {
  invalid_kwh: { message: "Requested ticket size is not valid.", code: 422 },
  amount_out_of_range: { message: "Requested ticket size is not valid.", code: 422 },
  missing_price: { message: "This station has no usable price.", code: 409 },
  unsupported_currency: {
    message: "This station is not priced in a supported currency.",
    code: 409,
  },
};

/**
 * Quotes the price of a charging ticket
 *
 * @purpose The authoritative, server-computed price the user will be charged
 * @behavior Reads the station's own rate card and prices the requested kWh + speed
 * @money Whole rupiah only; the client never supplies or influences an amount
 * @query chargingSpeed, ticketKwh
 * @returns JSON response with the quote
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
    station = await Station.findById(stationId).select("pricing");
  } catch (err) {
    return next(new HttpError("Quoting a ticket failed, please try again.", 500));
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
    const failure = QUOTE_FAILURES[result.reason];
    return next(new HttpError(failure.message, failure.code));
  }

  res.status(200).json({ quote: result.quote });
};

export { getTicketQuote };
