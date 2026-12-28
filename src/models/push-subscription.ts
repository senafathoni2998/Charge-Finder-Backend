import { Schema, model, Types } from "mongoose";

/** A browser that somebody lets us send notifications to. */
const pushSubscriptionSchema = new Schema(
  {
    user: { type: Types.ObjectId, ref: "User", required: true, index: true },
    // One browser has one address, whoever is signed in on it.
    endpoint: { type: String, required: true, unique: true },
    keys: {
      p256dh: { type: String, required: true },
      auth: { type: String, required: true },
    },
    language: { type: String, enum: ["en", "id"], default: "id" },
  },
  { timestamps: true }
);

export default model("PushSubscription", pushSubscriptionSchema);
