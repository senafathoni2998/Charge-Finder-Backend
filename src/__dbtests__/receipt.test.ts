import { Types } from "mongoose";

import { getChargingHistory } from "../controllers/profile-controllers";
import { getActiveTicketForStation } from "../controllers/station/charging/active-ticket";
import { cancelCharging } from "../controllers/station/charging/cancel-charging";
import { completeCharging } from "../controllers/station/charging/complete-charging";
import { requestChargingTicket } from "../controllers/station/charging/request-ticket";
import { startCharging } from "../controllers/station/charging/start-charging";
import ChargingHistory from "../models/charging-history";
import ChargingTicket from "../models/charging-ticket";
import Station from "../models/station";
import Vehicle from "../models/vehicle";
import { reconcileChargingTickets } from "../startup/reconcile-charging";
import { call, makeStation, makeUser, makeVehicle, useTestDatabase } from "./helpers";

// The timer of a session writes when it started, and these tests set that back.
jest.mock("../realtime/charging-progress", () => ({
  ...jest.requireActual("../realtime/charging-progress"),
  ensureChargingProgressTimer: jest.fn(),
}));

useTestDatabase();

type Person = Awaited<ReturnType<typeof makeUser>>;

const history = async (user: Person, query: Record<string, unknown> = {}) =>
  call(getChargingHistory, { user, query });

describe("the receipt of a session", () => {
  /** Somebody who has bought a ticket, and plugged in. */
  const plugIn = async (
    ticketKwh: number,
    { car = {}, speed = "NORMAL", pricing = { currency: "IDR", perKwh: 2500 } as object } = {},
  ) => {
    const [user, station] = [await makeUser(), await makeStation({ pricing })];
    const vehicle = await makeVehicle(user._id, car);
    const body = { stationId: station.id, connectorType: "CCS2", chargingSpeed: speed };
    expect((await call(requestChargingTicket, { user, body: { ...body, ticketKwh } })).status).toBe(201);
    expect((await call(startCharging, { user, body })).status).toBe(200);
    return { user, station, vehicle, here: { user, body: { stationId: station.id } } };
  };

  /** Lets this share of the time it takes go by. */
  const pass = async (user: Person, share: number) => {
    const ticket = await ChargingTicket.findOne({ user: user._id }).lean();
    const startedAt = new Date(Date.now() - (ticket?.chargingDurationMs ?? 0) * share);
    await ChargingTicket.updateOne({ _id: ticket?._id }, { $set: { startedAt } });
  };

  const receiptOf = async (user: Person) => (await history(user)).body.history[0];

  const PAID = { ticketKwh: 20, amountIdr: 50_000, pricePerKwhIdr: 2500, serviceFeeIdr: 0 };

  it("says what was delivered, and what it cost", async () => {
    const { user, here } = await plugIn(20);
    await pass(user, 1);
    const { body } = await call(completeCharging, here);
    const receipt = { ...PAID, deliveredKwh: 20 };
    expect(body.completedTicket).toMatchObject(receipt);
    expect(await receiptOf(user)).toMatchObject({ ...receipt, outcome: "COMPLETED" });
  });

  // The app says so before somebody stops: the rest of the ticket is gone.
  it("is for the whole ticket when somebody stopped half way", async () => {
    const { user, here } = await plugIn(20);
    await pass(user, 0.5);
    const { body } = await call(cancelCharging, here);
    const receipt = { ...PAID, deliveredKwh: 10 };
    expect(body.cancelledTicket).toMatchObject(receipt);
    expect(await receiptOf(user)).toMatchObject({ ...receipt, outcome: "CANCELLED" });
  });

  // It said "60 of 60 kWh" for a battery with room for 12.
  it.each([
    [1, 12],
    [0.5, 6],
  ])("never has more in it than the battery had room for, at %d", async (share, deliveredKwh) => {
    const { user, vehicle, here } = await plugIn(60, { car: { batteryPercent: 80 } });
    // What the car is changed into while it charges makes no difference.
    await Vehicle.updateOne({ _id: vehicle._id }, { $set: { batteryCapacity: 100 } });
    await pass(user, share);
    await call(share === 1 ? completeCharging : cancelCharging, here);
    expect(await receiptOf(user)).toMatchObject({ deliveredKwh, amountIdr: 150_000 });
  });

  it.each([{ batteryPercent: undefined }, { batteryCapacity: undefined }])(
    "takes the ticket for it when the car is %j",
    async (car) => {
      const { user, here } = await plugIn(20, { car });
      await pass(user, 0.25);
      await call(cancelCharging, here);
      expect(await receiptOf(user)).toMatchObject({ deliveredKwh: 5 });
    },
  );

  // Without the level, an empty battery is the most room there can be.
  it("is for no more than the whole battery when nobody knows its level", async () => {
    const { user, here } = await plugIn(100, { car: { batteryPercent: undefined } });
    await pass(user, 1);
    await call(completeCharging, here);
    expect(await receiptOf(user)).toMatchObject({ ticketKwh: 100, deliveredKwh: 60 });
  });

  // It ended when the server came back, which can be another day, or another month.
  it("is there as well when the server was down at the end, with the time it ended", async () => {
    const { user } = await plugIn(20);
    await pass(user, 3);
    await reconcileChargingTickets();
    const receipt = await receiptOf(user);
    expect(receipt).toMatchObject({ ...PAID, deliveredKwh: 20 });
    expect(receipt.endedAt.getTime() - receipt.startedAt.getTime()).toBe(
      receipt.chargingDurationMs,
    );
  });

  // Nothing wrote down how much there was room for before there were receipts.
  it("goes by the ticket for a session from before", async () => {
    const { user, here } = await plugIn(20);
    await ChargingTicket.updateOne({ user: user._id }, { $unset: { deliverableKwh: 1 } });
    await pass(user, 1);
    await call(completeCharging, here);
    expect(await receiptOf(user)).toMatchObject({ deliveredKwh: 20 });
  });

  it("is preceded by what is in the car so far", async () => {
    const { user, station } = await plugIn(20);
    await pass(user, 0.5);
    const { body } = await call(getActiveTicketForStation, {
      user,
      params: { stationId: station.id },
    });
    expect(body.ticket).toMatchObject({ progressPercent: 50, deliveredKwh: 10 });
  });

  it("has the service fee in it that was agreed to", async () => {
    const pricing = { currency: "IDR", perKwh: 2500, fastPerKwh: 3000, fastServiceFee: 25_000 };
    const { user, station, here } = await plugIn(20, { speed: "FAST", pricing });
    await Station.updateOne({ _id: station._id }, { $set: { "pricing.fastServiceFee": 57_000 } });
    await pass(user, 1);
    await call(completeCharging, here);
    expect(await receiptOf(user)).toMatchObject({
      pricePerKwhIdr: 3000,
      serviceFeeIdr: 25_000,
      amountIdr: 85_000,
    });
  });
});

describe("the history of a month", () => {
  /** A session that ended then. */
  const ended = (user: Person, endedAt: string | Date, over: Record<string, unknown> = {}) => ({
    user: user._id,
    ticketId: new Types.ObjectId(),
    endedAt,
    outcome: "COMPLETED" as const,
    ticketKwh: 20,
    deliveredKwh: 20,
    amountIdr: 50_000,
    pricePerKwhIdr: 2500,
    serviceFeeIdr: 0,
    ...over,
  });

  // December in Jakarta.
  const from = "2026-11-30T17:00:00.000Z";
  const to = "2026-12-31T17:00:00.000Z";

  it("has the sessions that ended in it, and what they come to", async () => {
    const [user, stranger] = [await makeUser(), await makeUser()];
    await ChargingHistory.create([
      ended(user, "2026-11-30T16:59:59.999Z"),
      ended(user, from, { deliveredKwh: 0.1, amountIdr: 250 }),
      ended(user, "2026-12-31T16:59:59.999Z", { deliveredKwh: 0.2, amountIdr: 500 }),
      ended(user, to),
      ended(stranger, "2026-12-15T00:00:00.000Z"),
    ]);

    const { status, body } = await history(user, { from, to });
    expect(status).toBe(200);
    expect(body.history.map(({ amountIdr }: { amountIdr: number }) => amountIdr)).toEqual([500, 250]);
    expect(body.total).toEqual({ sessions: 2, deliveredKwh: 0.3, amountIdr: 750, unpriced: 0 });
  });

  // Nobody wrote the price down before there were receipts. That is not the same as free.
  it("says how many sessions it has no price of", async () => {
    const user = await makeUser();
    const unknown = { deliveredKwh: undefined, amountIdr: undefined, pricePerKwhIdr: undefined };
    await ChargingHistory.create([
      ended(user, from, unknown),
      ended(user, from, { ...unknown, deliveredKwh: 7 }),
      ended(user, from, { amountIdr: 0 }),
      ended(user, from),
    ]);
    // What they delivered counts all the same.
    expect((await history(user, { from, to })).body.total).toEqual({
      sessions: 4,
      deliveredKwh: 47,
      amountIdr: 50_000,
      unpriced: 2,
    });
  });

  it("adds up all of them, and lists the latest hundred", async () => {
    const user = await makeUser();
    const start = new Date(from).getTime();
    await ChargingHistory.insertMany(
      Array.from({ length: 130 }, (_, i) => ended(user, new Date(start + i * 3_600_000))),
    );
    const { body } = await history(user, { from, to });
    expect(body.history).toHaveLength(100);
    expect(new Date(body.history[0].endedAt).getTime()).toBe(start + 129 * 3_600_000);
    expect(body.total).toMatchObject({ sessions: 130, amountIdr: 6_500_000 });
  });

  it("is empty when nobody charged", async () => {
    expect((await history(await makeUser(), { from, to })).body).toEqual({
      history: [],
      total: { sessions: 0, deliveredKwh: 0, amountIdr: 0, unpriced: 0 },
    });
  });

  it("can be of the longest month there is", async () => {
    // October in Berlin, where the clock is set back an hour in it.
    const october = { from: "2026-09-30T22:00:00.000Z", to: "2026-10-31T23:00:00.000Z" };
    expect((await history(await makeUser(), october)).status).toBe(200);
  });

  it.each([
    ["only a start", { from }],
    ["only an end", { to }],
    ["the end first", { from: to, to: from }],
    ["no time at all", { from, to: from }],
    ["more than a month", { from, to: "2027-01-02T17:00:00.000Z" }],
    ["words", { from: "december", to: "january" }],
    ["two starts", { from: [from, from], to }],
    ["something else", { from: { $ne: null }, to }],
  ])("refuses %s", async (_what, query) => {
    expect((await history(await makeUser(), query)).status).toBe(422);
  });

  // An app from before this asks without, to find out how the last session ended.
  it("is the last three days when the request names none", async () => {
    const user = await makeUser();
    const ago = (days: number) => new Date(Date.now() - days * 24 * 3_600_000);
    await ChargingHistory.create([ended(user, ago(0)), ended(user, ago(2.9)), ended(user, ago(3.1))]);
    expect((await history(user)).body.history).toHaveLength(2);
  });
});
