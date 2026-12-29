import { sphereKm, toSphere, type LatLng, type SpherePoint } from "../utils/geo";
import { POOR_SCORE } from "./station-trust";

/**
 * How much longer a road is than the straight line between two places. An estimate for
 * Indonesia: there is no routing engine that knows the roads.
 */
export const ROAD_FACTOR = 1.4;

// Only used to compare one route with another.
const SPEED_KMH = 60;
// Most cars here do not take more than this, whatever the charger could give.
const MOST_KW = 150;
// Leaving the road, plugging in and paying.
const STOP_HOURS = 10 / 60;
// For a stop where drivers say that one cannot charge. So long that a route only has one
// when there is no other way, and then as few as possible.
const UNRELIABLE_STOP_HOURS = 1000;

// Planner tuning / product defaults. Overridable per-request in the controller.
export const TRIP_DEFAULTS = {
  EFFICIENCY_KWH_PER_100KM: 18, // ~typical EV consumption
  BUFFER_PERCENT: 10, // always keep this much charge in reserve
  CHARGE_TO_PERCENT: 80, // assumed recharge target at each stop (fast-charge sweet spot)
  MAX_DETOUR_KM: 25, // how much longer one stop may make the trip
};

export type PlanStationConnector = { type: string; powerKW: number };
export type PlanStationTrust = {
  trustScore: number | null;
  trustSampleCount: number;
  reportedBroken: boolean;
};
export type PlanStation = {
  id: string;
  name?: string;
  address?: string;
  /** Who runs it, when it is a real one. */
  operator?: string;
  lat: number;
  lng: number;
  connectors: PlanStationConnector[];
  /** What drivers say about it, passed on with the stop. */
  trust?: PlanStationTrust;
};

export type PlanParams = {
  origin: LatLng;
  destination: LatLng;
  fullRangeKm: number;
  efficiencyKwhPer100Km: number;
  startBatteryPercent: number;
  bufferPercent: number;
  chargeToPercent: number;
  allowedConnectorTypes: string[];
  minPowerKW: number;
  maxDetourKm: number;
};

export type PlanStop = {
  station: {
    id: string;
    name?: string;
    address?: string;
    operator?: string;
    lat: number;
    lng: number;
  } & Partial<PlanStationTrust>;
  connectorType: string;
  powerKW: number;
  distanceFromPrevKm: number;
  cumulativeKm: number;
  detourKm: number;
  arrivalBatteryPercent: number;
  departBatteryPercent: number;
};

export type PlanLeg = {
  from: LatLng & { label: string };
  to: LatLng & { label: string };
  distanceKm: number;
  arrivalBatteryPercent: number;
};

export type TripPlan = {
  feasible: boolean;
  reason?: string;
  directDistanceKm: number;
  totalDistanceKm: number;
  totalStops: number;
  reserveKm: number;
  usableStartKm: number;
  perStopUsableKm: number;
  stops: PlanStop[];
  legs: PlanLeg[];
};

const round2 = (n: number) => Math.round(n * 100) / 100;
const round1 = (n: number) => Math.round(n * 10) / 10;
const clampPercent = (n: number) => Math.max(0, Math.min(100, n));

/**
 * Range (km) at 100% battery, derived from usable capacity (kWh) and consumption
 * (kWh/100km). Returns null when inputs are unusable.
 */
export const deriveRangeKm = (
  batteryCapacityKwh: number,
  efficiencyKwhPer100Km: number
): number | null => {
  if (
    !Number.isFinite(batteryCapacityKwh) ||
    batteryCapacityKwh <= 0 ||
    !Number.isFinite(efficiencyKwhPer100Km) ||
    efficiencyKwhPer100Km <= 0
  ) {
    return null;
  }
  return (batteryCapacityKwh * 100) / efficiencyKwhPer100Km;
};

// Best compatible connector at a station (highest power meeting the constraints), or null.
const selectConnector = (
  station: PlanStation,
  allowedTypes: string[],
  minPowerKW: number
): PlanStationConnector | null => {
  if (!Array.isArray(station.connectors)) {
    return null;
  }
  let best: PlanStationConnector | null = null;
  for (const c of station.connectors) {
    if (!c || typeof c.powerKW !== "number") {
      continue;
    }
    if (allowedTypes.length > 0 && !allowedTypes.includes(c.type)) {
      continue;
    }
    if (c.powerKW <= 0 || c.powerKW < minPowerKW) {
      continue;
    }
    if (!best || c.powerKW > best.powerKW) {
      best = { type: c.type, powerKW: c.powerKW };
    }
  }
  return best;
};

/** Whether drivers say that one cannot charge there. */
const isUnreliable = ({ trust }: PlanStation) =>
  trust !== undefined &&
  (trust.reportedBroken ||
    (trust.trustScore !== null && trust.trustScore < POOR_SCORE));

/** Somewhere the trip can go: its start, its destination, or a station to charge at. */
type Place = {
  point: LatLng;
  sphere: SpherePoint;
  label: string;
  stop?: { station: PlanStation; connector: PlanStationConnector; detourKm: number };
  toDestinationKm: number;
  // The fastest way here that is known so far, and when one can leave again.
  hours: number;
  previous: Place | null;
  legKm: number;
  settled: boolean;
};

const placeAt = (point: LatLng, label: string): Place => ({
  point,
  sphere: toSphere(point),
  label,
  toDestinationKm: 0,
  hours: Infinity,
  previous: null,
  legKm: 0,
  settled: false,
});

const roadKm = (from: Place, to: Place) =>
  sphereKm(from.sphere, to.sphere) * ROAD_FACTOR;

/** The least a trip through this place can take. */
const leastHours = (place: Place) => place.hours + place.toDestinationKm / SPEED_KMH;

/**
 * Plans a range-aware trip: the fastest way to the destination that never touches the
 * last `bufferPercent` of the battery, with a stop to charge wherever that is needed.
 * It avoids the stations where drivers could not charge, as far as that is possible.
 *
 * The car leaves every stop with the same charge, `chargeToPercent`, so what can follow
 * a stop does not depend on how one got there. That makes this a shortest path problem
 * in which every station is looked at only once (A*, with the drive that is left as the
 * least it can still take). It finds a route whenever there is one.
 *
 * Pure: candidate stations are supplied by the caller (the controller does the geo
 * query). Returns a feasible plan or `{ feasible: false, reason }`.
 */
export const planTrip = (
  params: PlanParams,
  stations: PlanStation[]
): TripPlan => {
  const {
    origin,
    destination,
    fullRangeKm,
    startBatteryPercent,
    bufferPercent,
    chargeToPercent,
    allowedConnectorTypes,
    minPowerKW,
    maxDetourKm,
  } = params;

  const percentFor = (km: number) => (km / fullRangeKm) * 100;
  const batteryKwh = (fullRangeKm * params.efficiencyKwhPer100Km) / 100;
  const reserveKm = fullRangeKm * (bufferPercent / 100);
  const usableStartKm = fullRangeKm * (startBatteryPercent / 100) - reserveKm;
  const perStopUsableKm = fullRangeKm * (chargeToPercent / 100) - reserveKm;
  const start = placeAt(origin, "origin");
  const end = placeAt(destination, "destination");
  const directDistanceKm = roadKm(start, end);

  const base: Omit<TripPlan, "feasible" | "reason"> = {
    directDistanceKm: round2(directDistanceKm),
    totalDistanceKm: 0,
    totalStops: 0,
    reserveKm: round2(reserveKm),
    usableStartKm: round2(usableStartKm),
    perStopUsableKm: round2(perStopUsableKm),
    stops: [],
    legs: [],
  };
  const infeasible = (reason: string): TripPlan => ({ ...base, feasible: false, reason });

  // Trivial: same place.
  if (directDistanceKm === 0) {
    return { ...base, feasible: true };
  }
  // Can we even leave the origin toward anything useful?
  if (usableStartKm <= 0) {
    return infeasible(
      "Starting charge does not clear the reserve buffer — charge before departing."
    );
  }

  const places = [end];
  for (const station of stations) {
    const connector = selectConnector(station, allowedConnectorTypes, minPowerKW);
    if (!connector) continue;
    const place = placeAt(
      { lat: station.lat, lng: station.lng },
      station.name ?? station.id
    );
    place.toDestinationKm = roadKm(place, end);
    const detourKm = roadKm(start, place) + place.toDestinationKm - directDistanceKm;
    if (detourKm > maxDetourKm) continue;
    place.stop = { station, connector, detourKm };
    places.push(place);
  }

  let here = start;
  here.hours = 0;
  while (here !== end) {
    here.settled = true;
    const usableKm = here === start ? usableStartKm : perStopUsableKm;
    const battery = here === start ? startBatteryPercent : chargeToPercent;
    let best: Place | null = null;
    for (const next of places) {
      if (next.settled) continue;
      const km = roadKm(here, next);
      if (km <= usableKm) {
        let hours = here.hours + km / SPEED_KMH;
        if (next.stop) {
          const missing = chargeToPercent - (battery - percentFor(km));
          hours +=
            (isUnreliable(next.stop.station) ? UNRELIABLE_STOP_HOURS : STOP_HOURS) +
            ((Math.max(0, missing) / 100) * batteryKwh) /
              Math.min(next.stop.connector.powerKW, MOST_KW);
        }
        if (hours < next.hours) {
          next.hours = hours;
          next.previous = here;
          next.legKm = km;
        }
      }
      if (next.previous && (!best || leastHours(next) < leastHours(best))) {
        best = next;
      }
    }
    if (!best) {
      return infeasible(
        perStopUsableKm <= 1
          ? "Charge target does not clear the reserve buffer by enough to make progress — raise chargeToPercent or lower bufferPercent."
          : "No feasible route found within the range, corridor and connector constraints. " +
              "Try a larger detour, a lower minimum power, more connector types, or a higher charge target."
      );
    }
    here = best;
  }

  const route: Place[] = [];
  for (let place: Place | null = end; place; place = place.previous) {
    route.unshift(place);
  }

  const stops: PlanStop[] = [];
  const legs: PlanLeg[] = [];
  let totalKm = 0;
  let battery = startBatteryPercent;
  route.slice(1).forEach((to, i) => {
    const from = route[i];
    totalKm += to.legKm;
    const arrivalBatteryPercent = round1(
      clampPercent(battery - percentFor(to.legKm))
    );
    legs.push({
      from: { ...from.point, label: from.label },
      to: { ...to.point, label: to.label },
      distanceKm: round2(to.legKm),
      arrivalBatteryPercent,
    });
    if (!to.stop) return;
    const { station, connector, detourKm } = to.stop;
    stops.push({
      station: {
        id: station.id,
        name: station.name,
        address: station.address,
        operator: station.operator,
        lat: station.lat,
        lng: station.lng,
        ...station.trust,
      },
      connectorType: connector.type,
      powerKW: connector.powerKW,
      distanceFromPrevKm: round2(to.legKm),
      cumulativeKm: round2(totalKm),
      detourKm: round2(detourKm),
      arrivalBatteryPercent,
      departBatteryPercent: round1(chargeToPercent),
    });
    battery = chargeToPercent;
  });

  return {
    ...base,
    feasible: true,
    totalDistanceKm: round2(totalKm),
    totalStops: stops.length,
    stops,
    legs,
  };
};
