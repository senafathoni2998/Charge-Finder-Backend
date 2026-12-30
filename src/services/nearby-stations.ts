import { config } from "../config";
import Station, { SAMPLE_STATIONS, type ConnectorType } from "../models/station";
import { haversineKm, type LatLng } from "../utils/geo";
import { addDemoStations } from "./demo-stations";
import {
  getCachedJson,
  nearbyCell,
  setCachedJson,
  type NearbyCell,
} from "./station-cache";

// This is a public endpoint, so both have an end. The radius is far past any distance
// that somebody would drive to charge.
const MAX_NEARBY_STATIONS = 300;
export const MAX_NEARBY_RADIUS_KM = 500;

type NearbyStation = LatLng & { _id: unknown };

/** What anybody in this cell could be shown. */
const stationsAround = ({ center, radiusKm, plugs }: NearbyCell) =>
  Station.aggregate<NearbyStation>([
    {
      $geoNear: {
        near: { type: "Point", coordinates: [center.lng, center.lat] },
        distanceField: "distanceMeters",
        spherical: true,
        ...(radiusKm !== null ? { maxDistance: radiusKm * 1000 } : {}),
        // Here, and not in the app. A city has more stations than the list holds.
        query: {
          ...SAMPLE_STATIONS,
          ...(plugs.length ? { "connectors.type": { $in: plugs } } : {}),
        },
      },
    },
    { $limit: MAX_NEARBY_STATIONS },
    // Lists only show the first one.
    { $set: { pictures: { $slice: [{ $ifNull: ["$pictures", []] }, 1] } } },
    // The list does need `notes`: the app finds out from there what is a demo station.
    {
      $project: {
        // Colours from before there were photos, and most of a station's size.
        photos: 0,
        location: 0,
        reservationSeq: 0,
        __v: 0,
        distanceMeters: 0,
      },
    },
  ]);

/**
 * The samples nearest to a place, with how far each of them is. For stations that are
 * really there see real-stations.ts.
 *
 * Everybody in the same cell shares one entry in the cache. What is in it has to be
 * enough for all of them, so the selection for one person comes after that: how far they
 * look, how many they want, and the distance from where they are.
 */
export const findNearbyStations = async (
  from: LatLng,
  wantedRadiusKm: number | null,
  wantedLimit: number | null,
  plugs: ConnectorType[] = [],
) => {
  const radiusKm =
    wantedRadiusKm === null
      ? null
      : Math.min(wantedRadiusKm, MAX_NEARBY_RADIUS_KM);
  const limit = Math.min(
    Math.floor(wantedLimit ?? MAX_NEARBY_STATIONS),
    MAX_NEARBY_STATIONS,
  );
  const forThisPerson = (stations: NearbyStation[]) =>
    stations
      .map((station) => ({ ...station, distanceKm: haversineKm(from, station) }))
      .filter(({ distanceKm }) => radiusKm === null || distanceKm <= radiusKm)
      .sort((a, b) => a.distanceKm - b.distanceKm)
      .slice(0, limit);

  const cell = nearbyCell(from, radiusKm, plugs);
  const lookAgain = async () => {
    const stations = await stationsAround(cell);
    await setCachedJson(cell.key, stations);
    return forThisPerson(stations);
  };

  const cached = await getCachedJson<NearbyStation[]>(cell.key);
  const nearby = cached ? forThisPerson(cached) : await lookAgain();
  // Nothing for this plug does not mean that the map is empty.
  if (nearby.length || plugs.length || !config.enableDemoData) {
    return nearby;
  }

  await addDemoStations(cell.center);
  return lookAgain();
};
