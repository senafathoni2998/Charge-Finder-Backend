import { isDeepStrictEqual } from "node:util";
import Station, {
  SAMPLE_STATIONS,
  toGeoPoint,
  type StationPicture,
} from "../models/station";
import { tellApart, type RealStation } from "./open-charge-map";
import { deletePictureFiles } from "./station-pictures";

// Also those that are gone.
const EVERY_REAL_STATION = { "source.id": { $exists: true } };

type Place = { name: string; address: string };
const placeOf = ({ name, address }: Place) => `${name}|${address}`;

/** Everything that Open Charge Map decides. What drivers and admins said is not in here. */
const fieldsOf = (station: RealStation, closedByAdmin: boolean) => {
  const { id, name, address, lat, lng, operator, connectors, perKwh, closed } = station;
  const verifiedAt = new Date(station.verified);
  return {
    name,
    address,
    lat,
    lng,
    location: toGeoPoint(lat, lng),
    operator,
    connectors,
    pricing: { currency: "IDR", ...(perKwh ? { perKwh } : {}) },
    status: closed || closedByAdmin ? "OFFLINE" : "UNKNOWN",
    lastUpdatedISO: verifiedAt.toISOString(),
    source: { id, verifiedAt, ...(closed ? { closed } : {}) },
  };
};

/**
 * Makes the real stations in the database the ones that are given. Without `write` it only
 * counts what it would do. Running it again does what an interrupted run left undone.
 */
export const importRealStations = async (
  stations: RealStation[],
  { write }: { write: boolean },
) => {
  const [saved, samples] = await Promise.all([
    Station.find(EVERY_REAL_STATION).lean(),
    Station.find(SAMPLE_STATIONS, { name: 1, address: 1 }).lean(),
  ]);
  const given = new Set(stations.map(({ id }) => id));
  const byNumber = new Map(saved.map((station) => [station.source?.id, station]));
  // The database does not take two stations with one name and address.
  const holders = new Map(saved.map((station) => [placeOf(station), station]));
  const ofSamples = new Set(samples.map(placeOf));

  /** What this station is now, if anything. */
  const find = (station: RealStation) => {
    const holder = holders.get(placeOf(station));
    // One that was deleted there and made again has another number. Its reports belong to
    // the place.
    const isRenumbered = holder?.source && !given.has(holder.source.id);
    return byNumber.get(station.id) ?? (isRenumbered ? holder : undefined);
  };

  const kept = new Set<unknown>();
  const added = [];
  const changed = [];
  const makeWay = [];
  for (const entry of stations) {
    const station = ofSamples.has(placeOf(entry)) ? tellApart(entry) : entry;
    const old = find(station);
    const fields = fieldsOf(station, Boolean(old?.closedByAdmin));
    if (!old) {
      added.push({ insertOne: { document: fields } });
      continue;
    }

    kept.add(old._id);
    const current = Object.fromEntries(
      Object.keys(fields).map((key) => [key, old[key as keyof typeof old]]),
    );
    if (isDeepStrictEqual(current, fields)) continue;
    const holder = holders.get(placeOf(station));
    if (holder && holder !== old) {
      // It is gone, or gets another name or address in a moment.
      const address = `${holder.address} (${holder.source?.id})`;
      makeWay.push({
        updateOne: { filter: { _id: holder._id }, update: { $set: { address } } },
      });
    }
    const { operator, ...others } = fields;
    changed.push({
      updateOne: {
        // An admin may close it, or open it, while this runs.
        filter: { _id: old._id, closedByAdmin: old.closedByAdmin ? true : { $ne: true } },
        update: operator ? { $set: fields } : { $set: others, $unset: { operator: 1 } },
      },
    });
  }

  const gone = saved
    .filter(({ _id, source }) => !kept.has(_id) && !source?.gone)
    .map(({ _id }) => ({
      updateOne: {
        filter: { _id },
        update: { $set: { "source.gone": true, status: "OFFLINE" } },
      },
    }));

  if (write) {
    // Changes first: a new station can have the name that another one had until now.
    for (const operations of [makeWay, [...changed, ...gone], added]) {
      if (operations.length) {
        await Station.bulkWrite(operations as never, { ordered: false });
      }
    }
  }

  return {
    added: added.length,
    changed: changed.length,
    same: stations.length - added.length - changed.length,
    gone: gone.length,
  };
};

/**
 * Takes all real stations away again. This comes before going back to a server that does not
 * know about them, because it would sell tickets there. What drivers reported about them
 * does not come back with the next import.
 */
export const removeRealStations = async ({ write }: { write: boolean }) => {
  const removed = await Station.countDocuments(EVERY_REAL_STATION);
  if (write) {
    const withPictures = await Station.find(
      { ...EVERY_REAL_STATION, "pictures.0": { $exists: true } },
      { pictures: 1 }
    ).lean<{ pictures: StationPicture[] }[]>();
    await Station.deleteMany(EVERY_REAL_STATION);
    await deletePictureFiles(withPictures.flatMap(({ pictures }) => pictures));
  }
  return { removed };
};
