import { Schema, model, Types } from "mongoose";

const chargingTicketSchema = new Schema(
  {
    user: { type: Types.ObjectId, ref: "User", required: true },
    station: { type: Types.ObjectId, ref: "Station", required: true },
    vehicle: { type: Types.ObjectId, ref: "Vehicle" },
    connectorType: { type: String, enum: ["CCS2", "Type2", "CHAdeMO"] },
    chargingSpeed: {
      type: String,
      enum: ["NORMAL", "FAST", "ULTRA_FAST"],
      default: "NORMAL",
    },
    ticketKwh: { type: Number, min: 0 },
    // The part of it that the battery had room for when charging began. The rest is
    // paid for, but never delivered.
    deliverableKwh: { type: Number, min: 0 },
    // The price this ticket was sold at, frozen when it was requested.
    //
    // Until this existed the only price in the system was computed in the browser
    // and shown to the user; nothing server-side ever read station.pricing. The
    // number displayed and the number that would be charged were two independent
    // calculations — and an admin editing the station's rate in between would
    // silently change what the user paid after they had agreed to a figure.
    //
    // Whole rupiah: IDR is zero-decimal. Rounded exactly once, in
    // services/payment/pricing.ts, and never recomputed downstream — two roundings
    // of the same sale is how amounts drift apart.
    amountIdr: { type: Number, min: 0 },
    pricePerKwhIdr: { type: Number, min: 0 },
    // The part of amountIdr that the station asks once per session.
    serviceFeeIdr: { type: Number, min: 0 },
    quotedAt: { type: Date },
    // Only when it has to be paid for real, see services/payment. It is used when PAID.
    payment: { type: Types.ObjectId, ref: "Payment" },
    paymentMethod: { type: String },
    targetBatteryPercent: { type: Number, min: 0, max: 100 },
    // Optional "notify me at this battery %" threshold (1–99). When the live
    // batteryPercentage crosses it during charging, the progress timer emits a
    // one-shot "target-reached" WebSocket event. notifyAtReachedAt is the once-only
    // guard: it's null until the notification is claimed/sent, then a timestamp.
    notifyAtPercent: { type: Number, min: 1, max: 99, default: null },
    notifyAtReachedAt: { type: Date, default: null },
    status: {
      type: String,
      enum: ["REQUESTED", "PAID", "CANCELLED"],
      default: "REQUESTED",
    },
    chargingStatus: {
      type: String,
      enum: ["NOT_STARTED", "IN_PROGRESS", "COMPLETED"],
      default: "NOT_STARTED",
    },
    progressPercent: { type: Number, min: 0, max: 100, default: 0 },
    chargingDurationMs: { type: Number, min: 0 },
    startingBatteryPercent: { type: Number, min: 0, max: 100 },
    startedAt: { type: Date },
    completedAt: { type: Date },
    // True once this ticket has reserved a physical connector port (set when
    // charging starts). Port release on completion/cancel is gated on this so we
    // never free a port a ticket never reserved.
    portReserved: { type: Boolean, default: false },
  },
  { timestamps: true }
);

// Hot paths: "active ticket(s) for this user (optionally at this station)".
chargingTicketSchema.index({ user: 1, status: 1, chargingStatus: 1 });
chargingTicketSchema.index({ user: 1, station: 1, chargingStatus: 1 });
chargingTicketSchema.index({ station: 1 });
// Boot-time and periodic reconciliation of sessions whose in-process timer was
// lost to a restart. Without this the sweep is a collection scan on every tick.
chargingTicketSchema.index({ chargingStatus: 1, startedAt: 1 });
// One running session per account, whatever gets past the check in start-charging.
// Keep this one last: it cannot be made while an account still has two sessions from
// before this rule, and a refused index also stops the ones after it. The sweep in
// startup/charging-sweep.ts keeps trying.
chargingTicketSchema.index(
  { user: 1 },
  { unique: true, partialFilterExpression: { chargingStatus: "IN_PROGRESS" } }
);

export default model("ChargingTicket", chargingTicketSchema);
