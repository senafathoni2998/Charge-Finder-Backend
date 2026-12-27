import HttpError from "../../../models/http-error";
import type { QuoteFailureReason } from "../../../services/payment/pricing";

/**
 * Validates and returns connector type from input
 * @param value Raw connector type value  
 * @returns Valid connector type or null
 */
const resolveConnectorType = (value: unknown) => {
  if (value === "CCS2" || value === "Type2" || value === "CHAdeMO") {
    return value;
  }

  return null;
};

const BUSY_HERE =
  "You already have a charging session in progress at this station.";

const QUOTE_FAILURES: Record<QuoteFailureReason, { message: string; code: number }> = {
  invalid_kwh: { message: "Requested ticket size is not valid.", code: 422 },
  amount_out_of_range: { message: "Requested ticket size is not valid.", code: 422 },
  missing_price: { message: "This station has no usable price.", code: 409 },
  unsupported_currency: {
    message: "This station is not priced in a supported currency.",
    code: 409,
  },
};

/** Why a ticket has no price, in the same words whether it is asked for or bought. */
const quoteRefusal = (reason: QuoteFailureReason) =>
  new HttpError(QUOTE_FAILURES[reason].message, QUOTE_FAILURES[reason].code);

/** A refusal of our own as it is, anything else as "it failed". */
const toHttpError = (err: unknown, failure: string) =>
  err instanceof HttpError ? err : new HttpError(failure, 500);

export { BUSY_HERE, quoteRefusal, resolveConnectorType, toHttpError };
