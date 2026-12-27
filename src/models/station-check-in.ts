import { Schema, model, Types } from "mongoose";

import { CHECK_IN_OUTCOMES } from "../services/station-trust";

/**
 * A driver's report of what they actually found at a station.
 *
 * Modelled on StationReview, with two deliberate differences:
 *
 * 1. **One per person per DAY, not one per person forever.** A review is an
 *    opinion; a check-in is an event, and a driver who comes every week should
 *    leave a trace every week. Within a day the later report replaces the earlier
 *    one: what they found this afternoon is the correction of this morning. The
 *    index below enforces it, because a check in the controller let simultaneous
 *    reports through.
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
    // The date in Jakarta, "2026-12-26". Reports from before this field do not have
    // it; they are only ever read.
    day: { type: String, required: true },
    connectorType: { type: String, enum: ["CCS2", "Type2", "CHAdeMO"] },
    outcome: { type: String, enum: CHECK_IN_OUTCOMES, required: true },
    note: { type: String, maxlength: 500, trim: true },
    // Where the reporter was when they filed it. Kept so a proximity rule can be
    // audited or tightened later without losing the evidence. Goes when the account is
    // deleted.
    reportedFrom: {
      lat: { type: Number, min: -90, max: 90 },
      lng: { type: Number, min: -180, max: 180 },
    },
  },
  { timestamps: true },
);

// Hot path: recompute a station's trust score from its recent check-ins.
stationCheckInSchema.index({ station: 1, createdAt: -1 });
// One report per person per day. Reports from before `day` are left out, otherwise
// two of them from the same person would keep this index from being built.
stationCheckInSchema.index(
  { station: 1, user: 1, day: 1 },
  { unique: true, partialFilterExpression: { day: { $exists: true } } }
);

export default model("StationCheckIn", stationCheckInSchema);
