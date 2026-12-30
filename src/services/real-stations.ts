import HttpError from "../models/http-error";
import Station, { REAL_STATIONS, type ConnectorType } from "../models/station";
import { haversineKm, type LatLng } from "../utils/geo";

/**
 * Throws when a station is really there. This app cannot start a charger of somebody
 * else, so a ticket or a reservation for one would be worth nothing.
 */
export const onlyAtSamples = (station: { source?: unknown }): void => {
  if (station.source) {
    throw new HttpError(
      "This station is only here for information. Charge there with the app of its operator.",
      409,
    );
  }
};

const load = async () =>
  Station.find(REAL_STATIONS, {
    "source.id": 1,
    name: 1,
    address: 1,
    lat: 1,
    lng: 1,
    status: 1,
    operator: 1,
    connectors: 1,
    pricing: 1,
    trustScore: 1,
    trustSampleCount: 1,
    reportedBroken: 1,
    // Lists only show the first one.
    pictures: { $slice: 1 },
  }).lean();

// Together they are about a megabyte, and only an import changes them without this server
// knowing. A free database at Atlas also has a limit on how much may be read from it.
const KEEP_MS = 5 * 60_000;

let kept: { since: number; stations: ReturnType<typeof load> } | null = null;

/** All real stations that are still there. */
export const realStations = () => {
  if (kept && Date.now() - kept.since < KEEP_MS) return kept.stations;
  const loading = { since: Date.now(), stations: load() };
  kept = loading;
  // Whoever asks next tries again.
  loading.stations.catch(() => {
    if (kept === loading) kept = null;
  });
  return loading.stations;
};

/** For when this server changed one of them. */
export const forgetRealStations = (): void => {
  kept = null;
};

/** All of them within this distance, the nearest first. No `plugs` means that any will do. */
export const realStationsNear = async (
  from: LatLng,
  radiusKm: number,
  plugs: ConnectorType[] = [],
) =>
  (await realStations())
    .filter(
      ({ connectors }) =>
        !plugs.length || connectors.some(({ type }) => plugs.includes(type)),
    )
    .map((station) => ({ ...station, distanceKm: haversineKm(from, station) }))
    .filter(({ distanceKm }) => distanceKm <= radiusKm)
    .sort((a, b) => a.distanceKm - b.distanceKm);
