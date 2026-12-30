import type { Model, Types } from "mongoose";

import ChargingHistory from "../models/charging-history";
import ChargingTicket from "../models/charging-ticket";
import Payment from "../models/payment";
import PushSubscription from "../models/push-subscription";
import Reservation from "../models/reservation";
import Station from "../models/station";
import StationCheckIn from "../models/station-check-in";
import StationReview from "../models/station-review";
import StationWatch from "../models/station-watch";
import Trip from "../models/trip";
import Vehicle from "../models/vehicle";
import { readPublicImage } from "../utils/image-paths";

/** Every collection that belongs to somebody, by the name under which they get it. */
export const KEPT_ABOUT_SOMEBODY = {
  vehicles: { model: Vehicle, whose: "owner" },
  tickets: { model: ChargingTicket, whose: "user" },
  chargingHistory: { model: ChargingHistory, whose: "user" },
  reservations: { model: Reservation, whose: "user" },
  trips: { model: Trip, whose: "user" },
  reviews: { model: StationReview, whose: "user" },
  conditionReports: { model: StationCheckIn, whose: "user" },
  stationsWaitedFor: { model: StationWatch, whose: "user" },
  notificationDevices: { model: PushSubscription, whose: "user" },
  payments: { model: Payment, whose: "user" },
} as const;

type Row = Record<string, unknown>;

/** Without who it belongs to, and without what only the database and the server need. */
const forTheirEyes = ({ _id, __v, user, owner, endpoint, keys, ...rest }: Row): Row => ({
  id: String(_id),
  ...(typeof endpoint === "string" && { service: new URL(endpoint).hostname }),
  ...rest,
});

type Account = {
  _id: Types.ObjectId;
  name: string;
  email: string;
  region?: string | null;
  role?: string | null;
  image?: string | null;
  googleId?: string | null;
  emailProvenAt?: Date | null;
};

/** Everything that the app keeps about somebody, for them to take along. */
export const collectOwnData = async (account: Account) => {
  const kept = await Promise.all(
    Object.entries(KEPT_ABOUT_SOMEBODY).map(async ([name, { model, whose }]) => {
      const rows: Row[] = await (model as unknown as Model<Row>)
        .find({ [whose]: account._id })
        .sort({ _id: 1 })
        .lean();
      return [name, rows] as const;
    }),
  );

  // An id says nothing to anybody. One that is gone has no name any more.
  const ids = kept.flatMap(([, rows]) => rows.map(({ station }) => station)).filter(Boolean);
  const stations = await Station.find({ _id: { $in: ids } }, { name: 1, address: 1 }).lean();
  const known = new Map(
    stations.map(({ _id, name, address }) => [String(_id), { id: String(_id), name, address }]),
  );
  const named = ({ station, ...rest }: Row): Row =>
    station ? { station: known.get(String(station)) ?? { id: String(station) }, ...rest } : rest;

  return {
    exportedAt: new Date(),
    account: {
      id: String(account._id),
      name: account.name,
      email: account.email,
      region: account.region ?? "",
      role: account.role ?? "user",
      createdAt: account._id.getTimestamp(),
      emailProvenAt: account.emailProvenAt ?? null,
      googleId: account.googleId ?? null,
      // In the file itself. A link would stop working when the account goes.
      photo: account.image ? await readPublicImage(account.image) : null,
    },
    ...Object.fromEntries(kept.map(([name, rows]) => [name, rows.map(forTheirEyes).map(named)])),
  };
};
