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
    // As long as they stay signed in there without opening the app.
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);

// MongoDB takes them away by itself.
pushSubscriptionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default model("PushSubscription", pushSubscriptionSchema);
