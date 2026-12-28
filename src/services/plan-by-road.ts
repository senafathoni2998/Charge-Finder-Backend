import { haversineKm } from "../utils/geo";
import { findRoad } from "./road-search";
import {
  ROAD_FACTOR,
  impossible,
  measurePlan,
  planTrip,
  type PlanParams,
  type PlanStation,
  type Roads,
  type TripPlan,
} from "./trip-planner-service";

// Most trips need two: the direct road, and the one past the stops.
const MOST_QUESTIONS = 4;
const WITHIN_MS = 10_000;
// Hardly any road is straighter than this, and hardly any detour longer.
const LEAST_FACTOR = 1.1;
const MOST_FACTOR = 2;

/**
 * Plans a trip by the roads that are really there, as far as somebody knows them. A stop
 * is only chosen by estimate: once the road past the stops is measured, a part that is
 * too long for the battery makes it look for another way.
 *
 * Without an answer in time the plan goes by estimates alone, and has no `road`.
 */
export const planByRoad = async (
  params: PlanParams,
  stations: PlanStation[]
): Promise<TripPlan> => {
  const { origin, destination } = params;
  const straightKm = haversineKm(origin, destination);
  if (straightKm === 0) return planTrip(params, stations);

  const inTime = AbortSignal.timeout(WITHIN_MS);
  const direct = await findRoad([origin, destination], inTime);
  if (!direct) return planTrip(params, stations);
  if (direct === "none") {
    return impossible(params, "There is no road or ferry between these places.");
  }

  // How the roads are around here, going by the direct one.
  const [{ km, hours }] = direct.legs;
  const factor = Math.min(MOST_FACTOR, Math.max(LEAST_FACTOR, km / straightKm));
  const roads: Roads = {
    factor,
    speedKmh: hours > 0 ? km / hours : 60,
    measured: [{ from: origin, to: destination, km, hours }],
  };

  for (let questions = 1; ; ) {
    const plan = planTrip(params, stations, roads);
    if (!plan.feasible) {
      if (roads.factor === LEAST_FACTOR) return plan;
      // The direct road can be a detour that the ones between the stops are not.
      roads.factor = LEAST_FACTOR;
      continue;
    }

    let road: typeof direct | null = direct;
    if (plan.stops.length) {
      if (questions === MOST_QUESTIONS) break;
      questions += 1;
      const past = plan.stops.map(({ station }) => station);
      const answer = await findRoad([origin, ...past, destination], inTime);
      road = answer === "none" ? null : answer;
    }
    if (!road) break;
    const measured = measurePlan(params, plan, road);
    if (measured) return measured;
    plan.legs.forEach(({ from, to }, i) =>
      roads.measured.push({ from, to, ...road.legs[i] })
    );
  }
  return planTrip(params, stations, {
    ...roads,
    factor: Math.max(ROAD_FACTOR, factor),
  });
};
