// Small, dependency-free geo helpers for the trip planner. Distances are in km.
// The planner approximates a route as the great-circle path between two points and
// selects charging stations within a corridor of that path — there is no road-network
// routing engine, so these are straight-line/geodesic approximations, accurate enough
// for corridor selection and range budgeting at city/inter-city scale.

export type LatLng = { lat: number; lng: number };

const EARTH_RADIUS_KM = 6371;
const toRad = (deg: number) => (deg * Math.PI) / 180;
const toDeg = (rad: number) => (rad * 180) / Math.PI;

export const isValidLatLng = (p: unknown): p is LatLng => {
  if (!p || typeof p !== "object") {
    return false;
  }
  const { lat, lng } = p as { lat?: unknown; lng?: unknown };
  return (
    typeof lat === "number" &&
    typeof lng === "number" &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
};

// Great-circle distance between two points, in km.
export const haversineKm = (a: LatLng, b: LatLng): number => {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
};

/** A place as a point on a ball with a radius of 1. */
export type SpherePoint = { x: number; y: number; z: number };

export const toSphere = ({ lat, lng }: LatLng): SpherePoint => {
  const aroundAxis = Math.cos(toRad(lat));
  return {
    x: aroundAxis * Math.cos(toRad(lng)),
    y: aroundAxis * Math.sin(toRad(lng)),
    z: Math.sin(toRad(lat)),
  };
};

/** The same distance as haversineKm, for when it is needed millions of times. */
export const sphereKm = (a: SpherePoint, b: SpherePoint): number => {
  const straight = Math.sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2);
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, straight / 2));
};

// The point this many km away from another, in a direction in degrees (0 is north).
export const pointAt = (from: LatLng, km: number, bearing: number): LatLng => {
  const angle = km / EARTH_RADIUS_KM;
  const direction = toRad(bearing);
  const lat1 = toRad(from.lat);
  const lat2 = Math.asin(
    Math.sin(lat1) * Math.cos(angle) +
      Math.cos(lat1) * Math.sin(angle) * Math.cos(direction)
  );
  const lng2 =
    toRad(from.lng) +
    Math.atan2(
      Math.sin(direction) * Math.sin(angle) * Math.cos(lat1),
      Math.cos(angle) - Math.sin(lat1) * Math.sin(lat2)
    );

  return { lat: toDeg(lat2), lng: ((toDeg(lng2) + 540) % 360) - 180 };
};

// One strip after another, because a single box around the country also holds Kuala
// Lumpur, and the sea where Jakarta ends up without its minus sign.
const INDONESIA = [
  { west: 94.5, east: 100.3, south: -4, north: 6.2 }, // Aceh, Medan, Nias
  { west: 100.3, east: 104.5, south: -6.5, north: 2.6 }, // Riau, Padang, Bengkulu
  { west: 104.5, east: 109.5, south: -8.9, north: 4.9 }, // Natuna, Lampung, Jakarta
  { west: 109.5, east: 114, south: -8.9, north: 2.2 }, // Pontianak, Surabaya
  { west: 114, east: 118.5, south: -9.5, north: 4.5 }, // Tarakan, Bali, Sumbawa
  { west: 118.5, east: 124.5, south: -11.2, north: 2.5 }, // Sulawesi, Flores, Sumba
  { west: 124.5, east: 127.5, south: -11.2, north: 5.7 }, // Talaud, Manado, Timor
  { west: 127.5, east: 141.1, south: -9.5, north: 2.8 }, // Maluku, Papua
];

export const inIndonesia = (lat: number, lng: number): boolean =>
  INDONESIA.some(
    ({ west, east, south, north }) =>
      lat >= south && lat <= north && lng >= west && lng <= east,
  );
