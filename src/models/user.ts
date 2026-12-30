// const mongoose = require("mongoose");
import { Schema, model, Types } from "mongoose";

const userSchema = new Schema({
  name: { type: String, required: true },
  region: { type: String },
  email: { type: String, required: true, unique: true },
  // None for whoever only signs in with Google.
  password: { type: String, minlength: 6 },
  // The number of their account at Google, which unlike the address never changes.
  googleId: { type: String, select: false },
  // When somebody showed that they read this address: with a link that was sent there, or
  // because Google runs the mailbox. Signing up does not show it. Empty after a change.
  emailProvenAt: { type: Date, select: false },
  // Set on every password change, and left empty until the first one. A session
  // carries a copy, so changing the password signs every other device out.
  passwordChangedAt: { type: Date },
  role: { type: String, enum: ["admin", "user"], default: "user" },
  // The admin UI has had a suspend/activate control since before this field
  // existed: it PATCHed a `status` the controller never read and the schema did
  // not define, so the toggle always no-opped and the chip snapped back.
  status: { type: String, enum: ["active", "suspended"], default: "active" },
  vehicles: [{ type: Types.ObjectId, ref: "Vehicle" }],
  tickets: [{ type: Types.ObjectId, ref: "ChargingTicket" }],
  image: { type: String },
  // Raised with every reservation of this person, like the one of a station. Two at the same
  // time, or one while the account is suspended or deleted, cannot miss each other then.
  reservationSeq: { type: Number, select: false },
});

// Only for those who have one: "none" is not a number that can be taken. With $type in
// here, MongoDB would not use it to find somebody, and look at everybody instead.
userSchema.index(
  { googleId: 1 },
  { unique: true, partialFilterExpression: { googleId: { $exists: true } } },
);

export default model("User", userSchema);
