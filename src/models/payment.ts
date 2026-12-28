import { Schema, model, Types } from "mongoose";

/**
 * What somebody paid, or still has to, for a ticket.
 *
 * On its own, because a ticket is deleted as soon as it is used up, and what happened to
 * the money has to be found long after that.
 */
const paymentSchema = new Schema(
  {
    ticket: { type: Types.ObjectId, ref: "ChargingTicket", required: true },
    // Nobody, once the account is deleted.
    user: { type: Types.ObjectId, ref: "User" },
    station: { type: Types.ObjectId, ref: "Station" },
    amountIdr: { type: Number, required: true, min: 0 },
    status: {
      type: String,
      enum: ["PENDING", "PAID", "FAILED", "REFUND_DUE", "REFUNDED"],
      default: "PENDING",
    },
    /** The page to pay on. */
    url: { type: String },
    expiresAt: { type: Date, required: true },
    /** As Midtrans calls it: "qris", "gopay", "credit_card". */
    method: { type: String },
    paidAt: { type: Date },
    refundReason: { type: String },
    refundedAt: { type: Date },
    /** When Midtrans was last asked about it. */
    checkedAt: { type: Date },
  },
  { timestamps: true }
);

// What still has to be looked into, every few minutes.
paymentSchema.index({ status: 1, checkedAt: 1 });
paymentSchema.index({ user: 1 });

export default model("Payment", paymentSchema);
