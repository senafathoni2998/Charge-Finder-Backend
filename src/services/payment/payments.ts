import mongoose, { Types, type ClientSession } from "mongoose";

import { config } from "../../config";
import { logger } from "../../logger";
import ChargingTicket from "../../models/charging-ticket";
import HttpError from "../../models/http-error";
import Payment from "../../models/payment";
import User from "../../models/user";
import {
  askStatus,
  cancelOrder,
  isPaymentOn,
  openPage,
  refundOrder,
  type MidtransStatus,
} from "./midtrans";

const MINUTE_MS = 60_000;
const PAY_WITHIN_MINUTES = 30;
// Midtrans may take a moment to say that the time is up.
const LATE_MS = 2 * MINUTE_MS;
// Every page that is open asks for its ticket now and then.
const ASK_AGAIN_MS = 3000;
const MOST_PER_SWEEP = 20;
const WATCH_FAILED_MS = 24 * 60 * MINUTE_MS;

const orderOf = (id: Types.ObjectId) => `CF-${id}`;

/** Which payment Midtrans is talking about, if it is one of ours. */
export const paymentOfOrder = (order: unknown): Types.ObjectId | null => {
  const id = typeof order === "string" && /^CF-([0-9a-f]{24})$/.exec(order)?.[1];
  return id ? new Types.ObjectId(id) : null;
};

/** Notes that a ticket has to be paid, together with the ticket itself. */
export const requirePayment = async (
  payment: {
    _id: Types.ObjectId;
    ticket: Types.ObjectId;
    user: string;
    station: Types.ObjectId;
    amountIdr: number;
  },
  session: ClientSession
) => {
  const expiresAt = new Date(Date.now() + PAY_WITHIN_MINUTES * MINUTE_MS);
  await Payment.create([{ ...payment, expiresAt }], { session });
};

/** Opens the page to pay on. When that does not work, there is no ticket either. */
export const openPaymentPage = async (
  id: Types.ObjectId,
  { kwh, stationName }: { kwh?: number | null; stationName: string }
) => {
  const payment = await Payment.findById(id);
  if (!payment) return;
  try {
    payment.url = await openPage({
      id: orderOf(id),
      amountIdr: payment.amountIdr,
      item: { id: String(payment.ticket), name: `${kwh} kWh, ${stationName}` },
      backTo: `${config.appUrl}/station/${payment.station}`,
      from: payment.createdAt,
      minutes: PAY_WITHIN_MINUTES,
    });
    await payment.save();
  } catch (err) {
    await endUnpaid(id);
    throw new HttpError("The payment could not be started, please try again.", 502, err);
  }
};

/**
 * Ends tickets that can no longer be used, unless they are being used right now. Answers
 * which payments have to go back: see payBack, for when this is final.
 */
export const dropTickets = async (
  whose: { _id?: Types.ObjectId; user?: string; station?: string },
  reason: string,
  session: ClientSession
) => {
  const tickets = await ChargingTicket.find(
    { ...whose, status: { $in: ["REQUESTED", "PAID"] }, chargingStatus: "NOT_STARTED" },
    { user: 1, payment: 1 }
  )
    .session(session)
    .lean();
  if (!tickets.length) return { dropped: 0, due: [] };

  const ids = tickets.map(({ _id }) => _id);
  await ChargingTicket.updateMany(
    { _id: { $in: ids } },
    { $set: { status: "CANCELLED" } },
    { session }
  );
  await User.updateMany(
    { _id: { $in: tickets.map(({ user }) => user) } },
    { $pull: { tickets: { $in: ids } } },
    { session }
  );

  // One that is still pending is watched until its time is up: it can be paid until then.
  const paid = {
    _id: { $in: tickets.flatMap(({ payment }) => payment ?? []) },
    status: "PAID" as const,
  };
  const due = await Payment.find(paid, { _id: 1 }).session(session).lean();
  await Payment.updateMany(
    paid,
    { $set: { status: "REFUND_DUE", refundReason: reason } },
    { session }
  );
  return { dropped: ids.length, due: due.map(({ _id }) => _id) };
};

const endUnpaid = (id: Types.ObjectId) =>
  mongoose.connection.transaction(async (session) => {
    const payment = await Payment.findOneAndUpdate(
      { _id: id, status: "PENDING" },
      { $set: { status: "FAILED" } },
      { session }
    );
    if (payment) await dropTickets({ _id: payment.ticket }, "", session);
  });

/** The money is in. Answers whether it has to go back at once. */
const settle = (id: Types.ObjectId, method: string | undefined) =>
  mongoose.connection.transaction(async (session) => {
    // Also one that was given up: somebody can pay in the last second.
    const payment = await Payment.findOne({
      _id: id,
      status: { $in: ["PENDING", "FAILED"] },
    }).session(session);
    if (!payment) return false;

    const { matchedCount: usable } = await ChargingTicket.updateOne(
      { _id: payment.ticket, status: "REQUESTED" },
      { $set: { status: "PAID", paymentMethod: method } },
      { session }
    );
    payment.set({
      status: usable ? "PAID" : "REFUND_DUE",
      refundReason: usable ? undefined : "Paid when the ticket was gone.",
      method,
      paidAt: new Date(),
    });
    await payment.save({ session });
    return !usable;
  });

/** The money has gone back, by us or by hand. */
const markRefunded = (id: Types.ObjectId) =>
  mongoose.connection.transaction(async (session) => {
    const payment = await Payment.findOneAndUpdate(
      { _id: id, status: { $in: ["PAID", "REFUND_DUE"] } },
      { $set: { status: "REFUNDED", refundedAt: new Date() } },
      { session }
    );
    if (payment) await dropTickets({ _id: payment.ticket }, "", session);
  });

/** https://docs.midtrans.com/reference/handle-notifications: all three have to be right. */
const isPaid = (answer: MidtransStatus) =>
  answer.status_code === "200" &&
  ["settlement", "capture"].includes(answer.transaction_status ?? "") &&
  (answer.fraud_status ?? "accept").toLowerCase() === "accept";

// Nothing was taken, or it went back before it was. That can also be done by hand there.
const GONE = ["cancel", "expire", "failure"];
// Not when it was only a part: then somebody there decided what is fair.
const GIVEN_BACK = ["refund", "chargeback"];

/**
 * Asks Midtrans how a payment is going, and does what follows from it.
 *
 * Its own answer is all that counts. What it sends us by itself can come from anybody,
 * twice, or in the wrong order, so that is only a reason to ask.
 */
export const checkPayment = async (id: Types.ObjectId, { atOnce = false } = {}) => {
  if (!isPaymentOn()) return;
  const payment = await Payment.findOneAndUpdate(
    {
      _id: id,
      status: { $ne: "REFUNDED" },
      ...(!atOnce && { checkedAt: { $not: { $gt: new Date(Date.now() - ASK_AGAIN_MS) } } }),
    },
    { $set: { checkedAt: new Date() } },
    { timestamps: false }
  );
  if (!payment) return;

  let answer;
  try {
    answer = await askStatus(orderOf(id));
  } catch (err) {
    throw new HttpError("The payment could not be checked, please try again.", 503, err);
  }

  const state = answer?.transaction_status ?? "";
  if (answer && isPaid(answer)) {
    // It was opened for this amount, so another one means that something is very wrong.
    if (Number(answer.gross_amount) !== payment.amountIdr) {
      logger.error({ payment: id }, "Another amount was paid than asked for");
    } else if (await settle(id, answer.payment_type)) {
      await payBack(id);
    }
  } else if (GONE.includes(state) || GIVEN_BACK.includes(state)) {
    await endUnpaid(id);
    await markRefunded(id);
  } else if (Date.now() > payment.expiresAt.getTime() + LATE_MS) {
    // Until then anything can still turn into one of those, a refused card too: the page
    // lets people try another.
    await endUnpaid(id);
  }
};

/** Looks at what somebody still has to pay at this station, before anything goes by it. */
export const checkOpenPayments = async (user: string, station: string) => {
  if (!isPaymentOn()) return;
  const open = await ChargingTicket.find(
    { user, station, status: "REQUESTED", payment: { $exists: true } },
    { payment: 1 }
  ).lean();
  for (const { payment } of open) {
    if (payment) await checkPayment(payment);
  }
};

/**
 * Gives the money of a payment back. Answers whether that worked. If not it stays due,
 * and sweepPayments tries again.
 */
export const payBack = async (id: Types.ObjectId): Promise<boolean> => {
  const payment = await Payment.findOneAndUpdate(
    { _id: id, status: "REFUND_DUE" },
    { $set: { checkedAt: new Date() } },
    { timestamps: false }
  );
  if (!payment) return false;
  try {
    const answer = await askStatus(orderOf(id));
    // It did when this was paid. So the key is of another account now, or something is
    // very wrong, and either way the money has not gone back.
    if (!answer) throw new Error("Midtrans does not know this order any more");
    const state = answer.transaction_status ?? "";
    if (state === "settlement") {
      await refundOrder(orderOf(id), `refund-${id}`, payment.refundReason ?? "");
    } else if (["capture", "authorize", "pending"].includes(state)) {
      await cancelOrder(orderOf(id));
    }
    if (state.startsWith("partial_")) {
      throw new Error("A part has gone back already, so the rest has to be done by hand");
    }
    // Otherwise it has already gone back, or was never taken.
    await markRefunded(id);
    return true;
  } catch (err) {
    logger.error({ err, payment: id }, "Giving money back failed, trying again later");
    return false;
  }
};

/** Finds what nobody told us about, and gives back what is still due. Never throws. */
export const sweepPayments = async (): Promise<void> => {
  if (!isPaymentOn()) return;
  const notSince = (minutes: number) => ({
    $not: { $gt: new Date(Date.now() - minutes * MINUTE_MS) },
  });
  try {
    const due = await Payment.find(
      {
        $or: [
          // Somebody may still be paying the newest ones.
          { status: "PENDING", createdAt: notSince(2), checkedAt: notSince(2) },
          { status: "REFUND_DUE", checkedAt: notSince(5) },
          // The time was up here, and there somebody was just in time.
          {
            status: "FAILED",
            expiresAt: { $gt: new Date(Date.now() - WATCH_FAILED_MS) },
            checkedAt: notSince(60),
          },
        ],
      },
      { status: 1 }
    )
      .sort({ checkedAt: 1 })
      .limit(MOST_PER_SWEEP)
      .lean();
    for (const { _id, status } of due) {
      try {
        await (status === "REFUND_DUE" ? payBack(_id) : checkPayment(_id, { atOnce: true }));
      } catch (err) {
        logger.warn({ err, payment: _id }, "Checking a payment failed");
      }
    }
  } catch (err) {
    logger.error({ err }, "Checking the payments failed");
  }
};

/** What the page has to know about the payment of an unused ticket. */
export const describePayment = async (id: unknown) => {
  const payment = await Payment.findById(id, {
    _id: 0,
    status: 1,
    url: 1,
    expiresAt: 1,
    method: 1,
  }).lean();
  return payment ?? undefined;
};
