import {
  MAX_TICKET_KWH,
  MAX_AMOUNT_IDR,
  quoteTicketAmount,
  resolvePerKwhIdr,
} from "../pricing";

// Fixtures are IDR because the product is IDR. The rest of the suite has never
// exercised a zero-decimal currency, which is exactly where the money bugs live.
const idrPricing = {
  currency: "IDR",
  perKwh: 2700,
  fastPerKwh: 3500,
  ultraFastPerKwh: 4500,
};

describe("resolvePerKwhIdr", () => {
  it("uses the base rate for NORMAL", () => {
    expect(resolvePerKwhIdr(idrPricing, "NORMAL")).toEqual({
      pricePerKwhIdr: 2700,
      tier: "base",
    });
  });

  it("uses the fast rate for FAST and the ultra rate for ULTRA_FAST", () => {
    expect(resolvePerKwhIdr(idrPricing, "FAST")).toEqual({
      pricePerKwhIdr: 3500,
      tier: "fast",
    });
    expect(resolvePerKwhIdr(idrPricing, "ULTRA_FAST")).toEqual({
      pricePerKwhIdr: 4500,
      tier: "ultraFast",
    });
  });

  it("falls back down the tier chain when a tier is absent", () => {
    const baseOnly = { currency: "IDR", perKwh: 2700 };
    expect(resolvePerKwhIdr(baseOnly, "FAST")).toEqual({
      pricePerKwhIdr: 2700,
      tier: "base",
    });
    // ULTRA_FAST prefers fast over base when ultraFastPerKwh is missing — this
    // mirrors the fallback the browser has always applied.
    expect(resolvePerKwhIdr({ ...baseOnly, fastPerKwh: 3500 }, "ULTRA_FAST")).toEqual({
      pricePerKwhIdr: 3500,
      tier: "fast",
    });
  });

  it("treats a negative rate as absent rather than honouring it", () => {
    // station-routes.ts validates the required perKwh with only .not().isEmpty(),
    // so a negative rate can reach the database. Falling back is loud; charging a
    // negative amount would be silent.
    expect(resolvePerKwhIdr({ currency: "IDR", perKwh: -500 }, "NORMAL")).toBeNull();
    expect(
      resolvePerKwhIdr({ currency: "IDR", perKwh: 2700, fastPerKwh: -1 }, "FAST")
    ).toEqual({ pricePerKwhIdr: 2700, tier: "base" });
  });

  it("returns null when no rate is usable", () => {
    expect(resolvePerKwhIdr({ currency: "IDR" }, "NORMAL")).toBeNull();
    expect(resolvePerKwhIdr(null, "NORMAL")).toBeNull();
  });
});

describe("quoteTicketAmount", () => {
  it("quotes whole rupiah with an explicit zero exponent", () => {
    const result = quoteTicketAmount({
      pricing: idrPricing,
      chargingSpeed: "NORMAL",
      ticketKwh: 28.5,
    });

    expect(result).toEqual({
      ok: true,
      quote: {
        amountIdr: 76950,
        currency: "IDR",
        exponent: 0,
        pricePerKwhIdr: 2700,
        serviceFeeIdr: 0,
        ticketKwh: 28.5,
        chargingSpeed: "NORMAL",
        tier: "base",
      },
    });
  });

  it("rounds float artifacts to whole rupiah", () => {
    // 2700 * 0.7 is 1889.9999999999998 in IEEE-754, not 1890. Math.floor here
    // would silently undercharge by a rupiah; rounding once is what fixes it.
    expect(2700 * 0.7).not.toBe(1890);

    const result = quoteTicketAmount({
      pricing: idrPricing,
      chargingSpeed: "NORMAL",
      ticketKwh: 0.7,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.quote.amountIdr).toBe(1890);
    expect(Number.isInteger(result.quote.amountIdr)).toBe(true);
  });

  // "1,2 kWh x Rp 3.000 = Rp 3.450" stood on the receipt of a ticket of 1.15 kWh.
  it("sells by the tenth of a kWh, which is what people get to see", () => {
    const quote = (ticketKwh: number) => {
      const result = quoteTicketAmount({
        pricing: { currency: "IDR", perKwh: 3000 },
        chargingSpeed: "NORMAL",
        ticketKwh,
      });
      return result.ok && [result.quote.ticketKwh, result.quote.amountIdr];
    };
    expect(quote(1.15)).toEqual([1.2, 3600]);
    expect(quote(12.04)).toEqual([12, 36_000]);
  });

  it("always produces an integer amount across the realistic kWh range", () => {
    for (let tenths = 1; tenths <= 4000; tenths += 1) {
      const result = quoteTicketAmount({
        pricing: idrPricing,
        chargingSpeed: "ULTRA_FAST",
        ticketKwh: tenths / 10,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(Number.isInteger(result.quote.amountIdr)).toBe(true);
    }
  });

  it("refuses a non-IDR station instead of guessing the scale", () => {
    // No FX exists in this system; passing a USD number to an IDR gateway as if
    // the unit were the same is the failure this guards.
    expect(
      quoteTicketAmount({
        pricing: { ...idrPricing, currency: "USD" },
        chargingSpeed: "NORMAL",
        ticketKwh: 20,
      })
    ).toEqual({ ok: false, reason: "unsupported_currency" });
  });

  it("accepts a free station at zero rupiah", () => {
    const result = quoteTicketAmount({
      pricing: { currency: "IDR", perKwh: 0 },
      chargingSpeed: "NORMAL",
      ticketKwh: 20,
    });

    expect(result).toMatchObject({ ok: true, quote: { amountIdr: 0 } });
  });

  describe("the service fee of a station", () => {
    const quote = (pricing: object, chargingSpeed: string, ticketKwh = 10) => {
      const result = quoteTicketAmount({
        pricing: { ...idrPricing, ...pricing },
        chargingSpeed,
        ticketKwh,
      });
      return result.ok ? result.quote : result.reason;
    };
    const FEES = { fastServiceFee: 25_000, ultraFastServiceFee: 57_000 };

    it.each([
      ["NORMAL", 0, 27_000],
      ["FAST", 25_000, 60_000],
      ["ULTRA_FAST", 57_000, 102_000],
    ])("comes on top once, for %s", (speed, serviceFeeIdr, amountIdr) => {
      expect(quote(FEES, speed)).toMatchObject({ serviceFeeIdr, amountIdr });
    });

    // A price has to come from somewhere. A fee does not: empty means that there is none.
    it.each([
      ["FAST", { ultraFastServiceFee: 57_000 }],
      ["ULTRA_FAST", { fastServiceFee: 25_000 }],
      ["FAST", { fastServiceFee: 0 }],
      ["FAST", { fastServiceFee: null }],
      ["FAST", { fastServiceFee: -1 }],
      ["FAST", { fastServiceFee: "25000" }],
    ])("is nothing for %s with %j", (speed, pricing) => {
      expect(quote(pricing, speed)).toMatchObject({ serviceFeeIdr: 0 });
    });

    it("is whole rupiah, like the rest of the price", () => {
      expect(quote({ fastPerKwh: 3500.25, fastServiceFee: 999.5 }, "FAST")).toMatchObject({
        serviceFeeIdr: 1000,
        amountIdr: 35_003 + 1000,
      });
    });

    it("counts towards the most that a ticket may cost", () => {
      const pricing = { fastPerKwh: MAX_AMOUNT_IDR / 10, fastServiceFee: 1 };
      expect(quote({ ...pricing, fastServiceFee: 0 }, "FAST")).toMatchObject({
        amountIdr: MAX_AMOUNT_IDR,
      });
      expect(quote(pricing, "FAST")).toBe("amount_out_of_range");
    });
  });

  it("rejects kWh outside the accepted range", () => {
    for (const ticketKwh of [0, -5, MAX_TICKET_KWH + 1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        quoteTicketAmount({ pricing: idrPricing, chargingSpeed: "NORMAL", ticketKwh })
      ).toEqual({ ok: false, reason: "invalid_kwh" });
    }
  });

  it("rejects a non-numeric kWh rather than coercing it", () => {
    expect(
      quoteTicketAmount({ pricing: idrPricing, chargingSpeed: "NORMAL", ticketKwh: "20" })
    ).toEqual({ ok: false, reason: "invalid_kwh" });
  });

  it("rejects an amount beyond the sanity ceiling", () => {
    expect(
      quoteTicketAmount({
        pricing: { currency: "IDR", perKwh: MAX_AMOUNT_IDR },
        chargingSpeed: "NORMAL",
        ticketKwh: 10,
      })
    ).toEqual({ ok: false, reason: "amount_out_of_range" });
  });

  it("fails when the station has no usable rate", () => {
    expect(
      quoteTicketAmount({
        pricing: { currency: "IDR" },
        chargingSpeed: "NORMAL",
        ticketKwh: 20,
      })
    ).toEqual({ ok: false, reason: "missing_price" });
  });

  it("defaults an unknown speed to NORMAL rather than failing", () => {
    // resolveChargingSpeed is the house-wide coercion; a junk speed must not
    // silently select a more expensive tier.
    const result = quoteTicketAmount({
      pricing: idrPricing,
      chargingSpeed: "TURBO",
      ticketKwh: 10,
    });

    expect(result).toMatchObject({
      ok: true,
      quote: { chargingSpeed: "NORMAL", tier: "base", amountIdr: 27000 },
    });
  });
});
