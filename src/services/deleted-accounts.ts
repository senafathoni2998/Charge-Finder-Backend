import ChargingHistory from "../models/charging-history";
import Reservation from "../models/reservation";
import StationCheckIn from "../models/station-check-in";
import Trip from "../models/trip";
import User from "../models/user";

/** Whose data there is without an account that it belongs to. */
const findDeletedAccounts = async () => {
  const owners = await Promise.all([
    ChargingHistory.distinct("user"),
    Trip.distinct("user"),
    Reservation.distinct("user"),
    StationCheckIn.distinct("user", { reportedFrom: { $exists: true } }),
  ]);
  const ids = [...new Set(owners.flat().filter(Boolean).map(String))];

  // After collecting them, so that somebody who signs up meanwhile is not in there.
  const present = await User.find({ _id: { $in: ids } }, { _id: 1 }).lean();
  const stillThere = new Set(present.map(({ _id }) => String(_id)));
  return ids.filter((id) => !stillThere.has(id));
};

/**
 * Finishes what deleting an account did not do in earlier versions, which left the charging
 * history, trips, reservations and the places somebody reported from.
 *
 * Counts, and deletes only when it is really meant. Reviews and reports about a station
 * stay, as they do when an account is deleted today.
 */
export const cleanDeletedAccounts = async ({ really }: { really: boolean }) => {
  // Everybody would seem to be gone.
  if (!(await User.exists({}))) {
    throw new Error("This database has no accounts at all. Is it the right one?");
  }

  const user = { $in: await findDeletedAccounts() };
  const positions = { user, reportedFrom: { $exists: true } };
  const found = {
    accounts: user.$in.length,
    history: await ChargingHistory.countDocuments({ user }),
    trips: await Trip.countDocuments({ user }),
    reservations: await Reservation.countDocuments({ user }),
    positions: await StationCheckIn.countDocuments(positions),
  };

  if (really) {
    await ChargingHistory.deleteMany({ user });
    await Trip.deleteMany({ user });
    await Reservation.deleteMany({ user });
    await StationCheckIn.updateMany(
      positions,
      { $unset: { reportedFrom: 1 } },
      { timestamps: false },
    );
  }
  return found;
};
