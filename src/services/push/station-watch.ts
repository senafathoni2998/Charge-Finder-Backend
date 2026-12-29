import type { Types } from "mongoose";

import { logger } from "../../logger";
import Station from "../../models/station";
import StationWatch from "../../models/station-watch";
import { isPushOn, tell, type News } from "./push";
import type { Language } from "../../utils/language";

const WATCH_HOURS = 3;
// Somebody else has it by then.
const TTL_SECONDS = 10 * 60;

/** Tells this person when a plug of theirs is free here, in the next few hours. */
export const watch = async (
  user: string,
  station: Types.ObjectId,
  connectorTypes: string[]
): Promise<Date> => {
  const expiresAt = new Date(Date.now() + WATCH_HOURS * 3_600_000);
  await StationWatch.updateOne(
    { user, station },
    { $set: { connectorTypes, expiresAt } },
    { upsert: true }
  );
  return expiresAt;
};

const portIsFree =
  (station: { _id: unknown; name: string }, plugs: string[]) =>
  (language: Language): News => ({
    ...(language === "en"
      ? {
          title: "A port is free",
          body: `${plugs.join(", ")} at ${station.name} is free now. It is not reserved for you, so somebody else can take it first.`,
        }
      : {
          title: "Ada port kosong",
          body: `${plugs.join(", ")} di ${station.name} sekarang kosong. Portnya tidak dipesankan, jadi bisa keduluan orang lain.`,
        }),
    tag: `port-free-${station._id}`,
    url: `/station/${station._id}`,
  });

/**
 * Tells whoever waits for a port at this station, if there is one now. Looked up at the
 * last moment, because it can be taken again. Never throws.
 */
export const tellWatchers = async (
  stationId: Types.ObjectId | string | null
): Promise<void> => {
  if (!stationId || !isPushOn()) return;
  try {
    const waiting = await StationWatch.find({
      station: stationId,
      expiresAt: { $gt: new Date() },
    }).lean();
    if (!waiting.length) return;

    const station = await Station.findById(stationId, {
      name: 1,
      status: 1,
      connectors: 1,
    }).lean();
    if (!station || station.status === "OFFLINE") return;
    const free = [
      ...new Set(
        station.connectors
          .filter(({ availablePorts }) => (availablePorts ?? 0) > 0)
          .map(({ type }) => type as string)
      ),
    ];

    await Promise.all(
      waiting.map(async ({ _id, user, connectorTypes }) => {
        const plugs = connectorTypes.length
          ? free.filter((type) => connectorTypes.includes(type))
          : free;
        if (!plugs.length) return;
        // Whoever takes it away tells them, so that they hear it once.
        const { deletedCount } = await StationWatch.deleteOne({ _id });
        if (deletedCount) await tell(user, portIsFree(station, plugs), TTL_SECONDS);
      })
    );
  } catch (err) {
    logger.warn({ err }, "Telling people about a free port failed");
  }
};

/** For whatever made room without saying so. Never throws. */
export const sweepWatches = async (): Promise<void> => {
  if (!isPushOn()) return;
  try {
    for (const station of await StationWatch.distinct("station")) {
      await tellWatchers(station);
    }
  } catch (err) {
    logger.warn({ err }, "Looking for free ports failed");
  }
};
