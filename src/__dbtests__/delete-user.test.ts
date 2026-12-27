import ChargingTicket from "../models/charging-ticket";
import Reservation from "../models/reservation";
import User from "../models/user";
import Vehicle from "../models/vehicle";
import { deleteUser } from "../controllers/admin-controllers";
import { startCharging } from "../controllers/station/charging/start-charging";
import { logger } from "../logger";
import {
  countChargingProgressTimers,
  ensureChargingProgressTimer,
} from "../realtime/charging-progress";
import { deletePublicImageFile } from "../utils/image-paths";
import {
  call,
  makeCharging,
  makeStation,
  makeTicket,
  makeUser,
  makeVehicle,
  portsOf,
  useTestDatabase,
} from "./helpers";

jest.mock("../utils/image-paths", () => ({
  ...jest.requireActual("../utils/image-paths"),
  deletePublicImageFile: jest.fn(),
}));

useTestDatabase();

const remove = async (user: { id: string }) =>
  call(deleteUser, { user: await makeUser({ role: "admin" }), params: { userId: user.id } });

const hours = (n: number) => new Date(Date.now() + n * 3_600_000);

describe("deleting a user", () => {
  it("ends their charge, and gives the port back", async () => {
    const station = await makeStation();
    const { user, ticket } = await makeCharging(station._id);
    const other = await makeCharging(station._id);
    ensureChargingProgressTimer(ticket);
    expect(countChargingProgressTimers()).toBe(1);

    expect((await remove(user)).status).toBe(200);

    expect((await portsOf(station._id))?.[0]).toBe("CCS2 3/4");
    expect(countChargingProgressTimers()).toBe(0);
    expect(await User.countDocuments({ _id: user._id })).toBe(0);
    expect(await Vehicle.find().distinct("owner")).toEqual([other.user._id]);
    expect(await ChargingTicket.find().distinct("user")).toEqual([other.user._id]);
  });

  it("gives no port back for a ticket that was not used yet", async () => {
    const station = await makeStation();
    const user = await makeUser();
    await makeTicket(user._id, station._id);
    await makeCharging(station._id);

    await remove(user);

    expect((await portsOf(station._id))?.[0]).toBe("CCS2 3/4");
  });

  // A reservation holds a port, and nobody would come for it.
  it("cancels what they had reserved, but not what is over", async () => {
    const user = await makeUser();
    const other = await makeUser();
    const { _id: station } = await makeStation();
    const reserve = (owner: typeof user, from: number) =>
      Reservation.create({
        user: owner._id,
        station,
        connectorType: "CCS2",
        startTime: hours(from),
        endTime: hours(from + 1),
      });
    const past = await reserve(user, -5);
    const now = await reserve(user, -0.5);
    const later = await reserve(user, 5);
    const theirs = await reserve(other, 5);

    await remove(user);

    const status = async ({ _id }: typeof past) =>
      (await Reservation.findById(_id).lean())?.status;
    expect(await Promise.all([past, now, later, theirs].map(status))).toEqual([
      "ACTIVE",
      "CANCELLED",
      "CANCELLED",
      "ACTIVE",
    ]);
  });

  it("deletes nothing when one of the steps fails", async () => {
    const station = await makeStation();
    const { user } = await makeCharging(station._id);
    const cancel = jest
      .spyOn(Reservation, "updateMany")
      .mockRejectedValueOnce(new Error("mongo down"));

    expect((await remove(user)).status).toBe(500);
    cancel.mockRestore();

    expect(await User.countDocuments({ _id: user._id })).toBe(1);
    expect(await Vehicle.countDocuments({ owner: user._id })).toBe(1);
    expect(await ChargingTicket.countDocuments({ user: user._id })).toBe(1);
    expect((await portsOf(station._id))?.[0]).toBe("CCS2 3/4");
  });

  it("does not lose a port when they press Start in the same moment", async () => {
    for (let round = 0; round < 6; round += 1) {
      const station = await makeStation();
      const user = await makeUser();
      const vehicle = await makeVehicle(user._id);
      await makeTicket(user._id, station._id);

      const [removed] = await Promise.all([
        remove(user),
        call(startCharging, {
          user,
          body: { stationId: station.id, vehicleId: vehicle.id, connectorType: "CCS2" },
        }),
      ]);

      expect(removed.status).toBe(200);
      expect(await ChargingTicket.countDocuments()).toBe(0);
      expect((await portsOf(station._id))?.[0]).toBe("CCS2 4/4");
    }
  });

  it("is done even when their photo cannot be removed", async () => {
    const error = jest.spyOn(logger, "error").mockImplementation(() => {});
    (deletePublicImageFile as jest.Mock).mockRejectedValueOnce(new Error("EACCES"));
    const user = await makeUser({ image: "uploads/images/a.png" });

    expect((await remove(user)).status).toBe(200);

    expect(deletePublicImageFile).toHaveBeenCalledWith("uploads/images/a.png");
    expect(await User.countDocuments({ _id: user._id })).toBe(0);
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      expect.any(String),
    );
    error.mockRestore();
  });
});
