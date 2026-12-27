// const mongoose = require("mongoose");
import { Schema, model, Types } from "mongoose";

const userSchema = new Schema({
  name: { type: String, required: true },
  region: { type: String },
  email: { type: String, required: true, unique: true },
  password: { type: String, required: true, minlength: 6 },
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
});

export default model("User", userSchema);
