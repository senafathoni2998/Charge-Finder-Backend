import { resolveChargingSpeed, type ChargingSpeed } from "../charging-ticket/constants";

// The authoritative price of a charging ticket. Until this module existed the only
// price in the system was computed in the browser (StationDetail/index.tsx) and
// shown to the user; nothing server-side ever read station.pricing. Every amount
// that reaches a payment gateway, a receipt, or a webhook amount check must come
// from here.
//
// Rupiah is a zero-decimal currency: Rp 76.950 is 76,950 whole rupiah, not
// 7,695,000 "cents". `exponent: 0` travels with every quote so a future non-IDR
// adapter has to confront the scale question instead of guessing.

export type PricingTier = "base" | "fast" | "ultraFast";

export type StationPricingInput = {
  currency?: string | null;
  perKwh?: number | null;
  fastPerKwh?: number | null;
  ultraFastPerKwh?: number | null;
  fastServiceFee?: number | null;
  ultraFastServiceFee?: number | null;
};

export type TicketQuote = {
  /** All of it: the energy, and the service fee. */
  amountIdr: number;
  currency: "IDR";
  exponent: 0;
  pricePerKwhIdr: number;
  serviceFeeIdr: number;
  ticketKwh: number;
  chargingSpeed: ChargingSpeed;
  tier: PricingTier;
};

export type QuoteFailureReason =
  | "unsupported_currency"
  | "missing_price"
  | "invalid_kwh"
  | "amount_out_of_range";

export type QuoteResult =
  | { ok: true; quote: TicketQuote }
  | { ok: false; reason: QuoteFailureReason };

// A 120 kWh pack is a large EV today; 500 leaves generous headroom while keeping a
// fat-fingered or hostile kWh out of the gateway. The ceiling exists so no quote can
// reach an amount the gateway would reject or that would overflow display anywhere.
export const MIN_TICKET_KWH = 0.1;
export const MAX_TICKET_KWH = 500;
export const MAX_AMOUNT_IDR = 100_000_000;

// The per-speed fallback chain, mirroring what the browser has always done
// (StationDetail/index.tsx: FAST -> fast ?? base, ULTRA_FAST -> ultra ?? fast ?? base).
const TIER_FALLBACKS: Record<ChargingSpeed, PricingTier[]> = {
  NORMAL: ["base"],
  FAST: ["fast", "base"],
  ULTRA_FAST: ["ultraFast", "fast", "base"],
};

// What the station asks once per session, on top of the energy. A rate has to come from
// somewhere, so it falls back. A fee does not: empty means that there is none.
const SERVICE_FEES = {
  NORMAL: null,
  FAST: "fastServiceFee",
  ULTRA_FAST: "ultraFastServiceFee",
} as const;

// A negative rate is treated as absent rather than honoured. station-routes.ts
// validates the required pricing.perKwh with only .not().isEmpty(), so a negative
// rate can genuinely reach the database; falling back (and ultimately failing with
// missing_price) is loud, where charging a negative amount would be silent.
const rateOrNull = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

const resolvePerKwhIdr = (
  pricing: StationPricingInput | null | undefined,
  chargingSpeed: unknown
): { pricePerKwhIdr: number; tier: PricingTier } | null => {
  const rates: Record<PricingTier, number | null> = {
    base: rateOrNull(pricing?.perKwh),
    fast: rateOrNull(pricing?.fastPerKwh),
    ultraFast: rateOrNull(pricing?.ultraFastPerKwh),
  };

  for (const tier of TIER_FALLBACKS[resolveChargingSpeed(chargingSpeed)]) {
    const pricePerKwhIdr = rates[tier];
    if (pricePerKwhIdr != null) {
      return { pricePerKwhIdr, tier };
    }
  }

  return null;
};

const quoteTicketAmount = ({
  pricing,
  chargingSpeed,
  ticketKwh,
}: {
  pricing: StationPricingInput | null | undefined;
  chargingSpeed: unknown;
  ticketKwh: unknown;
}): QuoteResult => {
  // No FX exists anywhere in this system. A non-IDR station must fail loudly rather
  // than have its number passed to an IDR gateway as if the unit were the same.
  const currency =
    typeof pricing?.currency === "string" ? pricing.currency.trim().toUpperCase() : "";
  if (currency !== "IDR") {
    return { ok: false, reason: "unsupported_currency" };
  }

  if (
    typeof ticketKwh !== "number" ||
    !Number.isFinite(ticketKwh) ||
    ticketKwh < MIN_TICKET_KWH ||
    ticketKwh > MAX_TICKET_KWH
  ) {
    return { ok: false, reason: "invalid_kwh" };
  }

  const speed = resolveChargingSpeed(chargingSpeed);
  const rate = resolvePerKwhIdr(pricing, speed);
  if (!rate) {
    return { ok: false, reason: "missing_price" };
  }

  // A ticket of 1.15 kWh would be shown as 1.2, next to the price of 1.15.
  const soldKwh = Math.round(ticketKwh * 10) / 10;

  // Rounded exactly once, here. Downstream consumers (Snap's gross_amount, the
  // frozen receipt, the webhook's amount comparison) read this integer and must
  // never recompute it — two roundings of the same sale is how amounts drift apart.
  const feeField = SERVICE_FEES[speed];
  const serviceFeeIdr = Math.round((feeField && rateOrNull(pricing?.[feeField])) ?? 0);
  const amountIdr = Math.round(rate.pricePerKwhIdr * soldKwh) + serviceFeeIdr;
  if (!Number.isInteger(amountIdr) || amountIdr < 0 || amountIdr > MAX_AMOUNT_IDR) {
    return { ok: false, reason: "amount_out_of_range" };
  }

  return {
    ok: true,
    quote: {
      amountIdr,
      currency: "IDR",
      exponent: 0,
      pricePerKwhIdr: rate.pricePerKwhIdr,
      serviceFeeIdr,
      ticketKwh: soldKwh,
      chargingSpeed: speed,
      tier: rate.tier,
    },
  };
};

export { quoteTicketAmount, resolvePerKwhIdr };
