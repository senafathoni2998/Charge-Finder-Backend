import { cacheClient } from "../session/redis";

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

const isReady = () => cacheClient.isOpen;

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
// the same answer. Radius and limit collapse onto short ladders, so the whole key
// space is a few thousand entries rather than unbounded.
const RADIUS_BUCKETS_KM = [2, 5, 10, 25, 50, 100, 500];
const LIMIT_BUCKETS = [50, 300];

const bucket = (value: number, ladder: number[]) =>
  ladder.find((step) => value <= step) ?? ladder[ladder.length - 1];

export const stationGeoKey = (
  lat: number,
  lng: number,
  radiusKm: number | null,
  limit: number,
): string => {
  const cell = (n: number) => Math.round(n * 100) / 100;
  const radiusKey =
    radiusKm === null ? "all" : String(bucket(radiusKm, RADIUS_BUCKETS_KM));
  const limitKey = bucket(limit, LIMIT_BUCKETS);

  return `${STATION_GEO_PREFIX}${cell(lat)}:${cell(lng)}:${radiusKey}:${limitKey}`;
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
