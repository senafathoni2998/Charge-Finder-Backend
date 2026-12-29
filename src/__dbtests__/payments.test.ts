import type { Types } from "mongoose";

import { config } from "../config";
import { deleteUser, updateUser } from "../controllers/admin-controllers";
import { midtransNotification } from "../controllers/payment-controllers";
import { deleteStation } from "../controllers/station/station-admin";
import { getActiveTicketForStation } from "../controllers/station/charging/active-ticket";
import { cancelCharging } from "../controllers/station/charging/cancel-charging";
import { cancelTicket } from "../controllers/station/charging/cancel-ticket";
import { getTicketQuote } from "../controllers/station/charging/quote-ticket";
import { requestChargingTicket } from "../controllers/station/charging/request-ticket";
import { startCharging } from "../controllers/station/charging/start-charging";
import ChargingHistory from "../models/charging-history";
import ChargingTicket from "../models/charging-ticket";
import Payment from "../models/payment";
import Station from "../models/station";
import User from "../models/user";
import { clearChargingProgressTimer } from "../realtime/charging-progress";
import { sweepPayments } from "../services/payment/payments";
import { createFakeMidtrans } from "./fake-midtrans";
import {
  afterNextRead,
  call,
  makeStation,
  makeUser,
  makeVehicle,
  useTestDatabase,
} from "./helpers";

useTestDatabase();

const midtrans = createFakeMidtrans();
const before = { ...config.midtrans, appUrl: config.appUrl };

beforeAll(async () => {
  const url = await midtrans.start();
  Object.assign(config.midtrans, { serverKey: "SB-Mid-server-test", snapUrl: url, apiUrl: url });
  config.appUrl = "https://app.example.test";
});
beforeEach(() => midtrans.reset());
afterAll(() => {
  midtrans.stop();
  const { appUrl, ...settings } = before;
  Object.assign(config.midtrans, settings);
  config.appUrl = appUrl;
});

type Person = Awaited<ReturnType<typeof makeUser>>;
type Place = Awaited<ReturnType<typeof makeStation>>;

const buy = (user: Person, station: Place, body: object = {}) =>
  call(requestChargingTicket, {
    user,
    body: { stationId: station.id, connectorType: "CCS2", ticketKwh: 20, ...body },
  });
const start = (user: Person, station: Place) =>
  call(startCharging, { user, body: { stationId: station.id, batteryPercent: 20 } });
const active = async (user: Person, station: Place) =>
  (await call(getActiveTicketForStation, { user, params: { stationId: station.id } })).body.ticket;
const cancel = (user: Person, station: Place) =>
  call(cancelTicket, { user, body: { stationId: station.id } });
/** What Midtrans sends when something happened to an order. */
const notify = (order: string, body: object = {}) =>
  call(midtransNotification, { body: { order_id: order, ...body } });

const ticketOf = (user: Person) => ChargingTicket.findOne({ user: user._id }).sort({ _id: -1 }).lean();
const paymentsOf = (station: Place) => Payment.find({ station: station._id }).sort({ _id: 1 }).lean();
const orderOf = (payment: { _id: Types.ObjectId }) => `CF-${payment._id}`;
/** Nobody asks twice within a moment, so for the next question time has to pass. */
const later = (minutes: number) =>
  Payment.updateMany(
    {},
    [
      {
        $set: Object.fromEntries(
          ["checkedAt", "expiresAt", "createdAt"].map((field) => [
            field,
            { $dateSubtract: { startDate: `$${field}`, unit: "minute", amount: minutes } },
          ]),
        ),
      },
    ],
    { timestamps: false, updatePipeline: true },
  );

let places = 0;
const scene = async () => {
  const user = await makeUser();
  await makeVehicle(user._id, { active: true });
  const station = await makeStation({ name: "Rest Area KM 57", address: `Jl. Tol ${places++}` });
  return { user, station };
};
/** A ticket that somebody has paid for, and that we know of. */
const paid = async () => {
  const { user, station } = await scene();
  await buy(user, station);
  const [payment] = await paymentsOf(station);
  midtrans.set(orderOf(payment), { status: "settlement" });
  await notify(orderOf(payment));
  return { user, station, payment, order: orderOf(payment) };
};

describe("buying a ticket", () => {
  it("opens a page of Midtrans for exactly its price", async () => {
    const { user, station } = await scene();
    const { status, body } = await buy(user, station);

    expect(status).toBe(201);
    const [payment] = await paymentsOf(station);
    expect(payment).toMatchObject({ status: "PENDING", amountIdr: 50_000, user: user._id });
    expect(body.ticket).toMatchObject({
      status: "REQUESTED",
      amountIdr: 50_000,
      payment: {
        status: "PENDING",
        url: `https://pay.example.test/${orderOf(payment)}`,
        expiresAt: payment.expiresAt,
      },
    });
    expect(Number(payment.expiresAt) - Date.now()).toBeGreaterThan(29 * 60_000);

    const [{ key, body: asked }] = midtrans.calls("open");
    expect(key).toBe(`Basic ${Buffer.from("SB-Mid-server-test:").toString("base64")}`);
    expect(asked).toEqual({
      transaction_details: { order_id: orderOf(payment), gross_amount: 50_000 },
      item_details: [
        { id: String(payment.ticket), price: 50_000, quantity: 1, name: "20 kWh, Rest Area KM 57" },
      ],
      // Midtrans can give the money back for each of these by itself.
      enabled_payments: ["credit_card", "gopay", "shopeepay", "other_qris"],
      callbacks: { finish: `https://app.example.test/station/${station.id}` },
      expiry: {
        start_time: expect.stringMatching(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d \+0700$/),
        unit: "minutes",
        duration: 30,
      },
    });
  });

  it("says beforehand that it is really paid", async () => {
    const { user, station } = await scene();
    const ask = () =>
      call(getTicketQuote, { user, params: { stationId: station.id }, query: { ticketKwh: "20" } });
    expect((await ask()).body).toMatchObject({ quote: { amountIdr: 50_000 }, payment: "MIDTRANS" });
    config.midtrans.serverKey = undefined;
    expect((await ask()).body.payment).toBe("SIMULATED");
    config.midtrans.serverKey = "SB-Mid-server-test";
  });

  it("leaves no ticket behind when there is no page to pay on", async () => {
    const { user, station } = await scene();
    midtrans.refuse(401);
    expect(await buy(user, station)).toEqual({
      status: 502,
      body: { message: "The payment could not be started, please try again." },
    });
    expect(await ticketOf(user)).toMatchObject({ status: "CANCELLED" });
    expect((await User.findById(user._id).lean())?.tickets).toEqual([]);
    expect(await paymentsOf(station)).toEqual([expect.objectContaining({ status: "FAILED" })]);

    midtrans.refuse(null);
    expect((await buy(user, station)).status).toBe(201);
  });

  // Midtrans refuses a price of nothing, and there is nothing to pay.
  it("asks nothing for a ticket that is free", async () => {
    const { user, station } = await scene();
    await Station.updateOne({ _id: station._id }, { $set: { "pricing.perKwh": 0 } });
    const quote = { user, params: { stationId: station.id }, query: { ticketKwh: "20" } };
    expect((await call(getTicketQuote, quote)).body).toMatchObject({
      quote: { amountIdr: 0 },
      payment: "SIMULATED",
    });
    const { status, body } = await buy(user, station);
    expect(status).toBe(201);
    expect(body.ticket.payment).toBeUndefined();
    expect((await start(user, station)).status).toBe(200);
    clearChargingProgressTimer(body.ticket.id);
  });

  // Whoever paid for it could neither use it nor find a page to cancel it on.
  it("leaves no ticket for a station that is deleted in the same moment", async () => {
    const { user, station } = await scene();
    const admin = await makeUser();
    const remove = () => call(deleteStation, { user: admin, body: { stationId: station.id } });
    let removed: ReturnType<typeof remove> | undefined;
    afterNextRead(Station, "findById", () => (removed = remove()));
    await buy(user, station);
    await (removed ?? remove());
    jest.restoreAllMocks();

    expect(await Station.exists({ _id: station._id })).toBeNull();
    expect(await ChargingTicket.countDocuments({ status: { $ne: "CANCELLED" } })).toBe(0);
  });

  it("is a simulation without a key", async () => {
    config.midtrans.serverKey = undefined;
    const { user, station } = await scene();
    const { status, body } = await buy(user, station);
    config.midtrans.serverKey = "SB-Mid-server-test";

    expect(status).toBe(201);
    expect(body.ticket.payment).toBeUndefined();
    expect(await Payment.countDocuments()).toBe(0);
    expect((await start(user, station)).status).toBe(200);
    clearChargingProgressTimer(body.ticket.id);
  });
});

describe("a ticket", () => {
  it("cannot be used before it is paid", async () => {
    const { user, station } = await scene();
    await buy(user, station);
    expect(await start(user, station)).toEqual({
      status: 402,
      body: { message: "This ticket has not been paid for yet." },
    });
  });

  // The message of Midtrans can be late, or never come.
  it("can be used at once when it is, also when nobody told us", async () => {
    const { user, station } = await scene();
    await buy(user, station);
    const [payment] = await paymentsOf(station);
    midtrans.set(orderOf(payment), { status: "settlement", method: "gopay" });

    const { status, body } = await start(user, station);
    expect(status).toBe(200);
    clearChargingProgressTimer(body.ticket.id);
    expect(await ticketOf(user)).toMatchObject({ status: "PAID", chargingStatus: "IN_PROGRESS" });

    // The receipt says how it was paid.
    await call(cancelCharging, { user, body: { stationId: station.id } });
    expect(await ChargingHistory.findOne({ user: user._id }).lean()).toMatchObject({
      amountIdr: 50_000,
      paymentMethod: "gopay",
    });
    // Stopping halfway gives nothing back, as before.
    expect(midtrans.calls("refund")).toHaveLength(0);
  });

  it("is shown as paid as soon as somebody comes back", async () => {
    const { user, station } = await scene();
    await buy(user, station);
    const [payment] = await paymentsOf(station);
    midtrans.set(orderOf(payment), { status: "settlement" });

    expect(await active(user, station)).toMatchObject({
      status: "PAID",
      payment: { status: "PAID", method: "qris" },
    });
  });

  it("asks Midtrans no more than once in a few seconds", async () => {
    const { user, station } = await scene();
    await buy(user, station);
    for (let i = 0; i < 5; i += 1) await active(user, station);
    expect(midtrans.calls("status")).toHaveLength(1);
  });

  it("is still there when Midtrans does not answer", async () => {
    const { user, station } = await scene();
    await buy(user, station);
    midtrans.refuse(500);
    expect(await active(user, station)).toMatchObject({ payment: { status: "PENDING" } });
  });

  it("is kept for as long as it can be paid, and gone after that", async () => {
    const { user, station } = await scene();
    await buy(user, station);
    await later(20);
    expect(await active(user, station)).toMatchObject({ payment: { status: "PENDING" } });
    await later(20);
    expect(await active(user, station)).toBeNull();
    expect(await paymentsOf(station)).toEqual([expect.objectContaining({ status: "FAILED" })]);
    expect((await User.findById(user._id).lean())?.tickets).toEqual([]);
  });
});

describe("a message from Midtrans", () => {
  it("makes the ticket paid, once", async () => {
    const { user, station, payment, order } = await paid();
    expect(await ticketOf(user)).toMatchObject({ status: "PAID" });
    const known = await paymentsOf(station);
    expect(known).toEqual([
      expect.objectContaining({ status: "PAID", method: "qris", paidAt: expect.any(Date) }),
    ]);

    expect(await notify(order)).toMatchObject({ status: 200 });
    // An older message can arrive last. Midtrans still says that it is paid.
    expect(await notify(order, { transaction_status: "pending" })).toMatchObject({ status: 200 });
    expect((await paymentsOf(station))[0].paidAt).toEqual(known[0].paidAt);
    expect(await ChargingTicket.countDocuments({ _id: payment.ticket, status: "PAID" })).toBe(1);
  });

  // Anybody can send one.
  it("is only believed when Midtrans says the same", async () => {
    const { user, station } = await scene();
    await buy(user, station);
    const [payment] = await paymentsOf(station);
    midtrans.set(orderOf(payment), { status: "pending" });
    await notify(orderOf(payment), {
      transaction_status: "settlement",
      status_code: "200",
      gross_amount: "50000.00",
    });
    expect(await ticketOf(user)).toMatchObject({ status: "REQUESTED" });
  });

  it.each([
    ["another amount", { status: "settlement", amount: 500 }],
    ["a card that somebody still has to look at", { status: "capture", fraud: "challenge" }],
    ["a card that was refused, so that another can be tried", { status: "deny" }],
  ])("does not make it paid with %s", async (_what, change) => {
    const { user, station } = await scene();
    await buy(user, station);
    const [payment] = await paymentsOf(station);
    midtrans.set(orderOf(payment), change);
    await notify(orderOf(payment));
    expect(await ticketOf(user)).toMatchObject({ status: "REQUESTED" });
    expect((await paymentsOf(station))[0].status).toBe("PENDING");
  });

  // It waited for ever, with a link that no longer worked.
  it.each([
    ["a card that was refused", { status: "deny" }],
    ["a card that nobody ever looked at", { status: "capture", fraud: "challenge" }],
  ])("lets go of the ticket when the time is over after %s", async (_what, change) => {
    const { user, station } = await scene();
    await buy(user, station);
    const [payment] = await paymentsOf(station);
    midtrans.set(orderOf(payment), change);
    await later(40);
    expect(await active(user, station)).toBeNull();
    expect((await paymentsOf(station))[0].status).toBe("FAILED");

    // Midtrans accepts it after all, and nobody says so.
    midtrans.set(orderOf(payment), { status: "settlement", fraud: "accept" });
    await later(90);
    await sweepPayments();
    expect(midtrans.calls("refund")).toHaveLength(1);
    expect((await paymentsOf(station))[0].status).toBe("REFUNDED");
  });

  it("stops looking for a payment that failed after a day", async () => {
    const { user, station } = await scene();
    await buy(user, station);
    await later(40);
    await active(user, station);
    const asked = midtrans.calls("status").length;
    await later(24 * 60);
    await sweepPayments();
    expect(midtrans.calls("status")).toHaveLength(asked);
  });

  // Somebody did it by hand, in the dashboard of Midtrans.
  it.each(["cancel", "refund"])("ends a paid ticket when the money went back by hand: %s", async (status) => {
    const { user, station, order } = await paid();
    midtrans.set(order, { status });
    await notify(order);
    expect((await paymentsOf(station))[0].status).toBe("REFUNDED");
    expect(await ticketOf(user)).toMatchObject({ status: "CANCELLED" });
    expect(midtrans.calls("refund")).toHaveLength(0);
  });

  it("leaves a ticket alone when only a part went back", async () => {
    const { user, station, order } = await paid();
    midtrans.set(order, { status: "partial_refund" });
    await notify(order);
    expect((await paymentsOf(station))[0].status).toBe("PAID");
    expect(await ticketOf(user)).toMatchObject({ status: "PAID" });
  });

  it.each(["expire", "cancel", "failure"])("ends the ticket with %s", async (status) => {
    const { user, station } = await scene();
    await buy(user, station);
    const [payment] = await paymentsOf(station);
    midtrans.set(orderOf(payment), { status });
    await notify(orderOf(payment));
    expect(await ticketOf(user)).toMatchObject({ status: "CANCELLED" });
    expect(await active(user, station)).toBeNull();
  });

  it.each(["CF-000000000000000000000000", "payment_notif_test_1", "", undefined, { $ne: "" }])(
    "about %j is taken, and leads to nothing",
    async (order) => {
      const answer = await call(midtransNotification, { body: { order_id: order } });
      expect(answer).toEqual({ status: 200, body: { message: "Received." } });
      expect(midtrans.calls()).toHaveLength(0);
    },
  );

  // Then it is sent again.
  it("is not taken while Midtrans cannot be asked", async () => {
    const { station, user } = await scene();
    await buy(user, station);
    const [payment] = await paymentsOf(station);
    midtrans.refuse(500);
    expect((await notify(orderOf(payment))).status).toBe(503);
  });
});

describe("the money goes back", () => {
  const refundOf = (order: string) => midtrans.calls("refund").filter((call) => call.order === order);

  it("when a paid ticket is cancelled before it is used", async () => {
    const { user, station, payment, order } = await paid();
    expect(await cancel(user, station)).toEqual({
      status: 200,
      body: { message: "Ticket cancelled.", refund: "DONE" },
    });
    expect(await active(user, station)).toBeNull();
    expect(refundOf(order)).toEqual([
      expect.objectContaining({
        // No amount and no destination: all of it, to where it came from.
        body: { refund_key: `refund-${payment._id}`, reason: "Cancelled before use." },
      }),
    ]);
    expect((await paymentsOf(station))[0]).toMatchObject({
      status: "REFUNDED",
      refundedAt: expect.any(Date),
    });
  });

  // It was not settled yet, and then there is nothing to give back.
  it("by letting go of a card that has not been charged yet", async () => {
    const { user, station, order } = await paid();
    midtrans.set(order, { status: "capture", method: "credit_card" });
    expect((await cancel(user, station)).body.refund).toBe("DONE");
    expect(midtrans.calls("cancel")).toHaveLength(1);
    expect(refundOf(order)).toHaveLength(0);
  });

  it("later, when Midtrans does not answer now", async () => {
    const { user, station, order } = await paid();
    midtrans.refuse(500);
    expect((await cancel(user, station)).body.refund).toBe("PENDING");
    expect((await paymentsOf(station))[0].status).toBe("REFUND_DUE");

    await sweepPayments();
    midtrans.refuse(null);
    // Not every time it looks: they may be having a bad day.
    await sweepPayments();
    expect(refundOf(order)).toHaveLength(0);
    await later(10);
    await sweepPayments();
    expect(refundOf(order)).toHaveLength(1);
    expect((await paymentsOf(station))[0].status).toBe("REFUNDED");
    await later(10);
    await sweepPayments();
    expect(refundOf(order)).toHaveLength(1);
  });

  // The page of the first one was still open in another tab.
  it("when somebody pays for a ticket that another one has replaced", async () => {
    const { user, station } = await scene();
    await buy(user, station);
    await buy(user, station, { ticketKwh: 10 });
    const [old, current] = await paymentsOf(station);
    midtrans.set(orderOf(old), { status: "settlement" });
    await notify(orderOf(old));

    expect(refundOf(orderOf(old))).toHaveLength(1);
    expect(await paymentsOf(station)).toEqual([
      expect.objectContaining({ status: "REFUNDED" }),
      expect.objectContaining({ status: "PENDING", ticket: current.ticket }),
    ]);
    expect(await active(user, station)).toMatchObject({ id: String(current.ticket) });
  });

  it("when somebody pays after cancelling", async () => {
    const { user, station } = await scene();
    await buy(user, station);
    expect((await cancel(user, station)).body.refund).toBeNull();
    const [payment] = await paymentsOf(station);
    midtrans.set(orderOf(payment), { status: "settlement" });
    // Nobody says so, and it is found all the same.
    await later(5);
    await sweepPayments();
    expect(refundOf(orderOf(payment))).toHaveLength(1);
  });

  it("when the station is deleted", async () => {
    const { user, station, order } = await paid();
    const { user: other } = await scene();
    await buy(other, station);
    const deleted = await call(deleteStation, { user, body: { stationId: station.id } });
    expect(deleted.status).toBe(200);
    expect(refundOf(order)).toHaveLength(1);
    expect(await ChargingTicket.countDocuments({ status: { $ne: "CANCELLED" } })).toBe(0);
  });

  // They can neither use it nor cancel it.
  it("when an admin suspends the account", async () => {
    const { user, station, order } = await paid();
    const admin = await makeUser();
    const body = { status: "suspended" };
    expect((await call(updateUser, { user: admin, params: { userId: user.id }, body })).status).toBe(200);
    expect(refundOf(order)).toHaveLength(1);
    expect((await paymentsOf(station))[0].status).toBe("REFUNDED");
    expect(await ticketOf(user)).toMatchObject({ status: "CANCELLED" });
  });

  // Another account of Midtrans was filled in since. That is no reason to call it paid back.
  it("not without Midtrans knowing the order", async () => {
    const { user, station } = await paid();
    midtrans.reset();
    expect((await cancel(user, station)).body.refund).toBe("PENDING");
    expect((await paymentsOf(station))[0].status).toBe("REFUND_DUE");
  });

  it("without keeping anybody waiting for a slow Midtrans", async () => {
    const { user, station } = await paid();
    midtrans.delay(12_000);
    const from = Date.now();
    expect((await cancel(user, station)).body.refund).toBe("PENDING");
    expect(Date.now() - from).toBeLessThan(9000);
    midtrans.delay(0);
  });

  it("when the account is deleted, and then the payment is nobody's", async () => {
    const { user, station, order } = await paid();
    const admin = await makeUser();
    const deleted = await call(deleteUser, { user: admin, params: { userId: user.id } });
    expect(deleted.status).toBe(200);
    expect(refundOf(order)).toHaveLength(1);
    const [payment] = await paymentsOf(station);
    expect(payment).toMatchObject({ status: "REFUNDED", amountIdr: 50_000 });
    expect(payment.user).toBeUndefined();
  });
});

describe("a payment that we have not heard of yet", () => {
  it("counts when somebody wants to buy another ticket", async () => {
    const { user, station } = await scene();
    await buy(user, station);
    const [payment] = await paymentsOf(station);
    midtrans.set(orderOf(payment), { status: "settlement" });
    expect(await buy(user, station)).toEqual({
      status: 409,
      body: { message: "You already have a paid ticket for this station." },
    });
  });

  it("is found by looking every few minutes, and nothing stops that", async () => {
    const { user, station } = await scene();
    await buy(user, station);
    await sweepPayments();
    // Somebody is still paying.
    expect(midtrans.calls("status")).toHaveLength(0);

    await later(5);
    midtrans.refuse(500);
    await expect(sweepPayments()).resolves.toBeUndefined();
    midtrans.refuse(null);
    midtrans.set(orderOf((await paymentsOf(station))[0]), { status: "settlement" });
    await later(5);
    await sweepPayments();
    expect(await ticketOf(user)).toMatchObject({ status: "PAID" });
  });
});

describe("cancelling a ticket", () => {
  it("is not for one that is being used", async () => {
    const { user, station } = await paid();
    const { body } = await start(user, station);
    clearChargingProgressTimer(body.ticket.id);
    expect((await cancel(user, station)).status).toBe(404);
    expect(midtrans.calls("refund")).toHaveLength(0);
  });

  it("is not for that of somebody else", async () => {
    const { station } = await paid();
    expect((await cancel(await makeUser(), station)).status).toBe(404);
  });

  // Both at the same moment: it is used, or the money goes back. Never both.
  it("does not give the money back for a charge that has just begun", async () => {
    for (let i = 0; i < 4; i += 1) {
      const { user, station, order } = await paid();
      const [started, cancelled] = await Promise.all([start(user, station), cancel(user, station)]);
      if (started.status === 200) clearChargingProgressTimer(started.body.ticket.id);
      expect([started.status === 200, cancelled.status === 200].filter(Boolean)).toHaveLength(1);
      expect(refundOf(order)).toHaveLength(cancelled.status === 200 ? 1 : 0);
    }
  });
  const refundOf = (order: string) => midtrans.calls("refund").filter((call) => call.order === order);
});
