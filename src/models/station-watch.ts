import { Schema, model, Types } from "mongoose";

/** Somebody wants to hear when a port is free at this station. Once, and not for long. */
const stationWatchSchema = new Schema({
  user: { type: Types.ObjectId, ref: "User", required: true },
  station: { type: Types.ObjectId, ref: "Station", required: true },
  // The plugs of their car. None means that any will do.
  connectorTypes: { type: [String], default: [] },
  expiresAt: { type: Date, required: true },
});

stationWatchSchema.index({ user: 1, station: 1 }, { unique: true });
stationWatchSchema.index({ station: 1 });
// MongoDB takes them away by itself.
stationWatchSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default model("StationWatch", stationWatchSchema);
