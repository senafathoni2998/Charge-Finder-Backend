import { Schema, model, Types } from "mongoose";

const chargingHistorySchema = new Schema(
  {
    user: { type: Types.ObjectId, ref: "User", required: true },
    ticketId: {
      type: Types.ObjectId,
      ref: "ChargingTicket",
      required: true,
      unique: true,
    },
    station: { type: Types.ObjectId, ref: "Station" },
    stationName: { type: String },
    stationAddress: { type: String },
    vehicle: { type: Types.ObjectId, ref: "Vehicle" },
    vehicleName: { type: String },
    connectorType: { type: String, enum: ["CCS2", "Type2", "CHAdeMO"] },
    chargingSpeed: { type: String, enum: ["NORMAL", "FAST", "ULTRA_FAST"] },
    ticketKwh: { type: Number, min: 0 },
    // The receipt. Sessions from before there were receipts have none of these four,
    // which is not the same as a session that was free.
    deliveredKwh: { type: Number, min: 0 },
    amountIdr: { type: Number, min: 0 },
    pricePerKwhIdr: { type: Number, min: 0 },
    serviceFeeIdr: { type: Number, min: 0 },
    // How it was paid, as Midtrans calls it. Without it the payment was a simulation.
    paymentMethod: { type: String },
    startedAt: { type: Date },
    endedAt: { type: Date, required: true },
    outcome: { type: String, enum: ["COMPLETED", "CANCELLED"], required: true },
    progressPercent: { type: Number, min: 0, max: 100 },
    startingBatteryPercent: { type: Number, min: 0, max: 100 },
    batteryPercentage: { type: Number, min: 0, max: 100 },
    chargingDurationMs: { type: Number, min: 0 },
  },
  { timestamps: true }
);

// Hot path: a user's recent charging history, newest first.
chargingHistorySchema.index({ user: 1, createdAt: -1 });
// The history query filters and sorts on endedAt, not createdAt, so the index
// above could not serve it — Mongo fell back to an in-memory blocking SORT.
chargingHistorySchema.index({ user: 1, endedAt: -1 });

export default model("ChargingHistory", chargingHistorySchema);
