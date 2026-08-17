import { Schema, model, Types } from "mongoose";

import { CHECK_IN_OUTCOMES } from "../services/station-trust";

/**
 * A driver's report of what they actually found at a station.
 *
 * Modelled on StationReview, with two deliberate differences:
 *
 * 1. **No unique index on {station, user}.** A review is one opinion per person
 *    forever; a check-in is an EVENT, and the same driver visiting weekly should
 *    produce a week's worth of evidence. Abuse is bounded by a per-user-per-window
 *    rate limit in the controller instead, which is a product rule rather than a
 *    data-integrity one.
 *
 * 2. **Eligibility is proximity, not a completed session.** Reviews gate on
 *    hasCompletedChargingAtStation. Doing that here would exclude precisely the
 *    reports worth most — the driver who arrived and COULDN'T charge — so the
 *    controller checks the reporter was actually at the station instead.
 */
const stationCheckInSchema = new Schema(
  {
    user: { type: Types.ObjectId, ref: "User", required: true },
    station: { type: Types.ObjectId, ref: "Station", required: true },
    connectorType: { type: String, enum: ["CCS2", "Type2", "CHAdeMO"] },
    outcome: { type: String, enum: CHECK_IN_OUTCOMES, required: true },
    note: { type: String, maxlength: 500, trim: true },
    // Where the reporter was when they filed it. Kept so a proximity rule can be
    // audited or tightened later without losing the evidence.
    reportedFrom: {
      lat: { type: Number, min: -90, max: 90 },
      lng: { type: Number, min: -180, max: 180 },
    },
  },
  { timestamps: true },
);

// Hot path: recompute a station's trust score from its recent check-ins.
stationCheckInSchema.index({ station: 1, createdAt: -1 });
// Hot path: the per-user-per-station rate limit.
stationCheckInSchema.index({ station: 1, user: 1, createdAt: -1 });

export default model("StationCheckIn", stationCheckInSchema);
