import ChargingTicket from "../models/charging-ticket";
import User from "../models/user";
import { requestChargingTicket } from "../controllers/station/charging/request-ticket";
import {
  call,
  makeCharging,
  makeStation,
  makeTicket,
  makeUser,
  makeVehicle,
  useTestDatabase,
} from "./helpers";

useTestDatabase();

type Person = Awaited<ReturnType<typeof makeUser>>;
type Place = Awaited<ReturnType<typeof makeStation>>;

const buy = (user: Person, station: Place, body: Record<string, unknown> = {}) =>
  call(requestChargingTicket, {
    user,
    body: { stationId: station.id, connectorType: "CCS2", ticketKwh: 20, ...body },
  });

const usable = (user: Person) =>
  ChargingTicket.find({ user: user.id, status: { $ne: "CANCELLED" } }).lean();

describe("buying a ticket", () => {
  it("fixes the price from the station's own rates", async () => {
    const user = await makeUser();
    const station = await makeStation({
      pricing: { currency: "IDR", perKwh: 2500, fastPerKwh: 3200 },
    });

    const { status, body } = await buy(user, station, { chargingSpeed: "FAST" });

    expect(status).toBe(201);
    const [ticket] = await usable(user);
    expect(ticket).toMatchObject({
      ticketKwh: 20,
      chargingSpeed: "FAST",
      connectorType: "CCS2",
      amountIdr: 64_000,
      pricePerKwhIdr: 3200,
      quotedAt: expect.any(Date),
      status: "REQUESTED",
      chargingStatus: "NOT_STARTED",
    });
    expect(body.ticket.id).toBe(String(ticket._id));
    expect((await User.findById(user._id).lean())?.tickets).toEqual([ticket._id]);
  });

  // The old one came back to life once the new one was used up.
  it("replaces the unused ticket for the same station", async () => {
    const user = await makeUser();
    const [station, other] = [await makeStation(), await makeStation()];
    await buy(user, station, { ticketKwh: 20 });
    await buy(user, other, { ticketKwh: 5 });

    expect((await buy(user, station, { ticketKwh: 10 })).status).toBe(201);

    const left = await usable(user);
    expect(left.map(({ ticketKwh }) => ticketKwh).sort()).toEqual([10, 5]);
    expect((await User.findById(user._id).lean())?.tickets.map(String).sort()).toEqual(
      left.map(({ _id }) => String(_id)).sort(),
    );
  });

  it("does not touch the ticket of somebody else", async () => {
    const [user, other] = [await makeUser(), await makeUser()];
    const station = await makeStation();
    await buy(other, station);

    await buy(user, station);

    expect(await usable(other)).toHaveLength(1);
  });

  it("leaves one ticket when five are bought at once", async () => {
    const user = await makeUser();
    const station = await makeStation();

    const answers = await Promise.all(Array.from({ length: 5 }, () => buy(user, station)));

    expect(answers.map(({ status }) => status)).toEqual(Array(5).fill(201));
    expect(await usable(user)).toHaveLength(1);
    expect((await User.findById(user._id).lean())?.tickets).toHaveLength(1);
  });

  it("never replaces a ticket that was paid for", async () => {
    const user = await makeUser();
    const station = await makeStation();
    await makeTicket(user._id, station._id, { status: "PAID" });
    await makeTicket(user._id, station._id);

    expect(await buy(user, station)).toEqual({
      status: 409,
      body: { message: "You already have a paid ticket for this station." },
    });
    expect(await usable(user)).toHaveLength(2);
  });

  it("waits until the running session there has ended", async () => {
    const station = await makeStation();
    const { user } = await makeCharging(station._id);

    expect(await buy(user, station)).toEqual({
      status: 409,
      body: {
        message: "You already have a charging session in progress at this station.",
      },
    });
    expect((await buy(user, await makeStation())).status).toBe(201);
  });

  it.each([
    ["has no price", { currency: "IDR", perKwh: -1 }, 409, "This station has no usable price."],
    [
      "is priced in dollars",
      { currency: "USD", perKwh: 1 },
      409,
      "This station is not priced in a supported currency.",
    ],
    [
      "asks more than any ticket may cost",
      { currency: "IDR", perKwh: 90_000_000 },
      422,
      "Requested ticket size is not valid.",
    ],
  ])("is refused when the station %s", async (_what, pricing, status, message) => {
    const user = await makeUser();
    const station = await makeStation({ pricing });
    await makeTicket(user._id, station._id);

    expect(await buy(user, station)).toEqual({ status, body: { message } });
    // The ticket they had is not lost over it.
    expect(await usable(user)).toHaveLength(1);
  });

  it("is refused while the station is offline", async () => {
    const user = await makeUser();

    expect(await buy(user, await makeStation({ status: "OFFLINE" }))).toEqual({
      status: 409,
      body: { message: "This station is offline." },
    });
  });

  it("is refused for a plug that is not on the car", async () => {
    const user = await makeUser();
    const station = await makeStation();
    const vehicle = await makeVehicle(user._id, { connector_type: ["Type2"] });

    expect(await buy(user, station, { vehicleId: vehicle.id })).toEqual({
      status: 422,
      body: { message: "This vehicle doesn't have the selected connector." },
    });
    expect(
      (await buy(user, station, { vehicleId: vehicle.id, connectorType: "Type2" })).status,
    ).toBe(201);
  });

  it("is refused for an account that has just been deleted", async () => {
    const user = await makeUser();
    await User.deleteOne({ _id: user._id });

    expect((await buy(user, await makeStation())).status).toBe(404);
    expect(await ChargingTicket.countDocuments()).toBe(0);
  });
});
