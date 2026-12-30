import mongoose, { type ClientSession } from "mongoose";

import { logger } from "../logger";
import ChargingHistory from "../models/charging-history";
import ChargingTicket from "../models/charging-ticket";
import Payment from "../models/payment";
import Reservation from "../models/reservation";
import StationCheckIn from "../models/station-check-in";
import StationReview from "../models/station-review";
import Trip from "../models/trip";
import User from "../models/user";
import Vehicle from "../models/vehicle";
import { clearChargingProgressTimer } from "../realtime/charging-progress";
import { deletePublicImageFile } from "../utils/image-paths";
import { adjustStationConnectorAvailability } from "./charging-ticket-service";
import { dropTickets, payBack } from "./payment/payments";
import { forgetAccount } from "./push/push";

// Longer than any request takes.
const EVERYBODY_IS_OUT_MS = 60_000;

/**
 * Everything of theirs but the tickets, which are about ports as well.
 *
 * Reviews and condition reports are about the station, so they stay, without a name and
 * without the position of whoever reported. What was paid stays too, without who paid it.
 */
const forgetEverythingOf = async (userId: string, session?: ClientSession) => {
  await Payment.updateMany({ user: userId }, { $unset: { user: 1 } }, { session });
  await Vehicle.deleteMany({ owner: userId }, { session });
  await ChargingHistory.deleteMany({ user: userId }, { session });
  await Reservation.deleteMany({ user: userId }, { session });
  await Trip.deleteMany({ user: userId }, { session });
  await forgetAccount(userId, session);

  // Under an id that is nobody's. One id for the whole account: the trust score counts
  // people, and a station has one review per person.
  const nobody = new mongoose.Types.ObjectId();
  const options = { session, timestamps: false };
  await StationReview.updateMany({ user: userId }, { $set: { user: nobody } }, options);
  await StationCheckIn.updateMany(
    { user: userId },
    { $set: { user: nobody }, $unset: { reportedFrom: 1 } },
    options,
  );
};

/** The account is gone, and nothing that goes wrong from here on brings it back. */
const afterwards = async (work: () => Promise<unknown>) => {
  try {
    await work();
  } catch (err) {
    logger.error({ err }, "Cleaning up after a deleted account failed");
  }
};

/**
 * Deletes an account and what the app kept about it, all of it or nothing.
 *
 * A running charge gives its port back, and money goes back for a ticket that was not used.
 */
export const deleteAccount = async (userId: string) => {
  const ended = await mongoose.connection.transaction(async (session) => {
    const { due } = await dropTickets({ user: userId }, "The account is gone.", session);
    const charging = await ChargingTicket.find({
      user: userId,
      chargingStatus: "IN_PROGRESS",
    }).session(session);
    await ChargingTicket.deleteMany({ user: userId }).session(session);
    for (const ticket of charging) {
      if (ticket.portReserved && ticket.connectorType) {
        await adjustStationConnectorAvailability(
          String(ticket.station),
          ticket.connectorType,
          1,
          session,
        );
      }
    }

    await forgetEverythingOf(userId, session);
    // As it is now: they can have uploaded another photo since somebody looked.
    const account = await User.findOneAndDelete({ _id: userId }, { session });

    return { tickets: charging.map((ticket) => ticket.id), due, image: account?.image };
  });

  ended.tickets.forEach(clearChargingProgressTimer);
  for (const payment of ended.due) await afterwards(() => payBack(payment));
  const { image } = ended;
  if (image) await deletePublicImageFile(image);

  // Nobody gets in any more, but another tab or device can still be inside: working out a
  // trip and saving it takes seconds. So once more now, and when that must be over.
  const onceMore = () => afterwards(() => forgetEverythingOf(userId));
  await onceMore();
  setTimeout(() => void onceMore(), EVERYBODY_IS_OUT_MS).unref();
};
