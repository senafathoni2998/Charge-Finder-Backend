import { sphereKm, toSphere, type LatLng, type SpherePoint } from "../utils/geo";
import { POOR_SCORE } from "./station-trust";

/**
 * How much longer a road is than the straight line between two places. An estimate for
 * Indonesia, for when no routing engine says it. See plan-by-road.ts.
 */
export const ROAD_FACTOR = 1.4;

/** What is known about the roads of a trip. */
export type Roads = {
  /** How much longer than the straight line, where nobody measured them. */
  factor: number;
  /** How fast it goes there. Only used to compare one route with another. */
  speedKmh: number;
  measured: (RoadLeg & { from: LatLng; to: LatLng })[];
};
export type RoadLeg = { km: number; hours: number };

const ESTIMATE: Roads = { factor: ROAD_FACTOR, speedKmh: 60, measured: [] };
// No car goes faster than this on average, so a measured road never takes less.
const TOP_SPEED_KMH = 120;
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

type PlanPoint = LatLng & { label: string };

export type PlanLeg = {
  from: PlanPoint;
  to: PlanPoint;
  distanceKm: number;
  /** How long it takes to drive. Only when it was measured. */
  minutes?: number;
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
  /** The road itself, as an encoded polyline. Without it every distance is an estimate. */
  road?: { line: string; minutes: number };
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
  point: PlanPoint;
  key: string;
  sphere: SpherePoint;
  stop?: Omit<PlanStop, "distanceFromPrevKm" | "cumulativeKm" | "arrivalBatteryPercent">;
  unreliable: boolean;
  toDestinationKm: number;
  // The fastest way here that is known so far, and when one can leave again.
  hours: number;
  previous: Place | null;
  legKm: number;
  settled: boolean;
};

const keyOf = ({ lat, lng }: LatLng) => `${lat},${lng}`;

const placeAt = ({ lat, lng }: LatLng, label: string): Place => ({
  point: { lat, lng, label },
  key: keyOf({ lat, lng }),
  sphere: toSphere({ lat, lng }),
  unreliable: false,
  toDestinationKm: 0,
  hours: Infinity,
  previous: null,
  legKm: 0,
  settled: false,
});

/** How far the car gets, in km, always leaving the reserve in the battery. */
const rangesOf = ({
  fullRangeKm,
  startBatteryPercent,
  bufferPercent,
  chargeToPercent,
}: PlanParams) => {
  const reserveKm = fullRangeKm * (bufferPercent / 100);
  return {
    reserveKm,
    usableStartKm: fullRangeKm * (startBatteryPercent / 100) - reserveKm,
    perStopUsableKm: fullRangeKm * (chargeToPercent / 100) - reserveKm,
  };
};

/** A plan without a way to get there yet. */
const noRoute = (params: PlanParams, directKm: number): TripPlan => {
  const { reserveKm, usableStartKm, perStopUsableKm } = rangesOf(params);
  return {
    feasible: false,
    directDistanceKm: round2(directKm),
    totalDistanceKm: 0,
    totalStops: 0,
    reserveKm: round2(reserveKm),
    usableStartKm: round2(usableStartKm),
    perStopUsableKm: round2(perStopUsableKm),
    stops: [],
    legs: [],
  };
};

/** Why there is no plan, when that is not up to the car or the stations. */
export const impossible = (params: PlanParams, reason: string): TripPlan => ({
  ...noRoute(params, 0),
  reason,
});

/** The distances and the battery along a route, given how long each part of it is. */
const describeRoute = (
  params: PlanParams,
  points: PlanPoint[],
  stops: NonNullable<Place["stop"]>[],
  kms: number[]
): Pick<TripPlan, "totalDistanceKm" | "totalStops" | "stops" | "legs"> => {
  let totalKm = 0;
  let battery = params.startBatteryPercent;
  const planned: PlanStop[] = [];
  const legs = kms.map((km, i): PlanLeg => {
    totalKm += km;
    const arrivalBatteryPercent = round1(
      clampPercent(battery - (km / params.fullRangeKm) * 100)
    );
    if (stops[i]) {
      planned.push({
        ...stops[i],
        distanceFromPrevKm: round2(km),
        cumulativeKm: round2(totalKm),
        arrivalBatteryPercent,
      });
    }
    battery = params.chargeToPercent;
    return {
      from: points[i],
      to: points[i + 1],
      distanceKm: round2(km),
      arrivalBatteryPercent,
    };
  });
  return {
    totalDistanceKm: round2(totalKm),
    totalStops: planned.length,
    stops: planned,
    legs,
  };
};

/**
 * The same plan by what was measured instead of what was estimated. Null when the car
 * does not make it that way.
 */
export const measurePlan = (
  params: PlanParams,
  plan: TripPlan,
  { legs, line }: { legs: RoadLeg[]; line: string }
): TripPlan | null => {
  const { usableStartKm, perStopUsableKm } = rangesOf(params);
  if (legs.some(({ km }, i) => km > (i === 0 ? usableStartKm : perStopUsableKm))) {
    return null;
  }
  const minutes = legs.map(({ hours }) => Math.round(hours * 60));
  const points = [plan.legs[0].from, ...plan.legs.map(({ to }) => to)];
  const measured = describeRoute(params, points, plan.stops, legs.map(({ km }) => km));
  return {
    ...plan,
    ...measured,
    legs: measured.legs.map((leg, i) => ({ ...leg, minutes: minutes[i] })),
    road: { line, minutes: minutes.reduce((sum, n) => sum + n, 0) },
  };
};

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
 * query), and so is what is known about the roads. Returns a feasible plan or
 * `{ feasible: false, reason }`.
 */
export const planTrip = (
  params: PlanParams,
  stations: PlanStation[],
  roads: Roads = ESTIMATE
): TripPlan => {
  const {
    origin,
    destination,
    fullRangeKm,
    startBatteryPercent,
    chargeToPercent,
    allowedConnectorTypes,
    minPowerKW,
    maxDetourKm,
  } = params;

  const percentFor = (km: number) => (km / fullRangeKm) * 100;
  const batteryKwh = (fullRangeKm * params.efficiencyKwhPer100Km) / 100;
  const { usableStartKm, perStopUsableKm } = rangesOf(params);
  const start = placeAt(origin, "origin");
  const end = placeAt(destination, "destination");

  const measuredFrom = new Map<string, Map<string, RoadLeg>>();
  for (const { from, to, ...leg } of roads.measured) {
    const known = measuredFrom.get(keyOf(from)) ?? new Map<string, RoadLeg>();
    measuredFrom.set(keyOf(from), known.set(keyOf(to), leg));
  }
  const estimateKm = (from: Place, to: Place) =>
    sphereKm(from.sphere, to.sphere) * roads.factor;
  const estimatedDirectKm = estimateKm(start, end);

  /** The least a trip through this place can take. */
  const leastHours = (place: Place) =>
    place.hours +
    (roads.measured.length
      ? place.toDestinationKm / roads.factor / TOP_SPEED_KMH
      : place.toDestinationKm / roads.speedKmh);

  const base = noRoute(
    params,
    measuredFrom.get(start.key)?.get(end.key)?.km ?? estimatedDirectKm
  );
  const infeasible = (reason: string): TripPlan => ({ ...base, reason });

  // Trivial: same place.
  if (estimatedDirectKm === 0) {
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
    place.toDestinationKm = estimateKm(place, end);
    const detourKm =
      estimateKm(start, place) + place.toDestinationKm - estimatedDirectKm;
    if (detourKm > maxDetourKm) continue;
    place.unreliable = isUnreliable(station);
    place.stop = {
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
      detourKm: round2(detourKm),
      departBatteryPercent: round1(chargeToPercent),
    };
    places.push(place);
  }

  let here = start;
  here.hours = 0;
  while (here !== end) {
    here.settled = true;
    const usableKm = here === start ? usableStartKm : perStopUsableKm;
    const battery = here === start ? startBatteryPercent : chargeToPercent;
    const measured = measuredFrom.get(here.key);
    let best: Place | null = null;
    for (const next of places) {
      if (next.settled) continue;
      const leg = measured?.get(next.key);
      const km = leg?.km ?? estimateKm(here, next);
      if (km <= usableKm) {
        let hours = here.hours + (leg?.hours ?? km / roads.speedKmh);
        if (next.stop) {
          const missing = chargeToPercent - (battery - percentFor(km));
          hours +=
            (next.unreliable ? UNRELIABLE_STOP_HOURS : STOP_HOURS) +
            ((Math.max(0, missing) / 100) * batteryKwh) /
              Math.min(next.stop.powerKW, MOST_KW);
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

  return {
    ...base,
    feasible: true,
    ...describeRoute(
      params,
      route.map(({ point }) => point),
      route.flatMap(({ stop }) => stop ?? []),
      route.slice(1).map(({ legKm }) => legKm)
    ),
  };
};
