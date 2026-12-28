import type { ConnectorType } from "../models/station";
import { cacheClient } from "../session/redis";
import type { LatLng } from "../utils/geo";

/**
 * Lightweight Redis cache for station reads. All operations no-op gracefully when
 * Redis is unavailable (mirrors the rate limiter), so the app — and the tests —
 * keep working without a Redis connection.
 *
 * Station availability (availablePorts) changes during charging, so TTLs are kept
 * short; admin mutations also invalidate the per-id cache explicitly.
 */
const STATION_BY_ID_PREFIX = "station:byid:";
const STATION_GEO_PREFIX = "station:geo:";
const DEFAULT_TTL_SECONDS = 30;

const isReady = () => cacheClient.isReady;

export const getCachedJson = async <T>(key: string): Promise<T | null> => {
  if (!isReady()) return null;
  try {
    const raw = await cacheClient.get(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
};

export const setCachedJson = async (
  key: string,
  value: unknown,
  ttlSeconds: number = DEFAULT_TTL_SECONDS,
): Promise<void> => {
  if (!isReady()) return;
  try {
    await cacheClient.set(key, JSON.stringify(value), { EX: ttlSeconds });
  } catch {
    // ignore cache write failures
  }
};

export const stationByIdKey = (id: string): string =>
  `${STATION_BY_ID_PREFIX}${id}`;

// Quantize the request into a cache CELL, not a point.
//
// This used to round coordinates to 3 decimals (~110m) and put radiusKm and limit
// into the key verbatim. A ~110m cell means two users on opposite pavements of the
// same street miss each other, and with a 30s TTL the hit rate was effectively
// zero — every map load still paid for a full $geoNear plus a fat Redis write,
// which is the opposite of what a cache is for. The unbucketed radius and limit
// also left the key space unbounded on a public endpoint.
//
// 2 decimals is ~1.1km, roughly the scale at which "stations near me" stops being
// the same answer. The radius collapses onto a short ladder, so the whole key
// space is a few thousand entries rather than unbounded.
const RADIUS_BUCKETS_KM = [2, 5, 10, 25, 50, 100, 500];

// From the middle of a cell to its corner. The database also takes the earth to be a
// thousandth larger than haversineKm does.
const CELL_REACH_KM = 0.8;
const EARTH_SIZE_MARGIN = 1.002;

export type NearbyCell = {
  key: string;
  center: LatLng;
  /** Far enough for everybody who shares this cell. */
  radiusKm: number | null;
  /** One of these has to be there. None means that any will do. */
  plugs: ConnectorType[];
};

export const nearbyCell = (
  { lat, lng }: LatLng,
  radiusKm: number | null,
  wantedPlugs: ConnectorType[] = [],
): NearbyCell => {
  const middle = (n: number) => Math.round(n * 100) / 100;
  const center = { lat: middle(lat), lng: middle(lng) };
  const bucket =
    radiusKm === null
      ? null
      : (RADIUS_BUCKETS_KM.find((step) => radiusKm <= step) ?? radiusKm);
  const plugs = [...new Set(wantedPlugs)].sort();

  return {
    key: [
      `${STATION_GEO_PREFIX}${center.lat}`,
      center.lng,
      bucket ?? "all",
      ...plugs,
    ].join(":"),
    center,
    radiusKm:
      bucket === null ? null : (bucket + CELL_REACH_KM) * EARTH_SIZE_MARGIN,
    plugs,
  };
};

export const invalidateStation = async (id: string): Promise<void> => {
  if (!isReady() || !id) return;
  try {
    await cacheClient.del(stationByIdKey(id));
    // Geo-query caches expire via their short TTL (flushing by pattern is avoided
    // to keep invalidation O(1) on the hot admin path).
  } catch {
    // ignore
  }
};
