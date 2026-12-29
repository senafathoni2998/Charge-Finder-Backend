import { config } from "../config";
import { logger } from "../logger";
import type { LatLng } from "../utils/geo";
import { createTurns } from "../utils/turns";
import { getCachedJson, setCachedJson } from "./station-cache";
import type { RoadLeg } from "./trip-planner-service";

/**
 * How far it is by road, from a server with OSRM. Only when ROUTING_URL says where one is.
 *
 * The public one is free for everybody, under conditions: one question a second and ten a
 * minute on average for the whole app together, saying who is asking, a link to repair the
 * map, and an address on the page to reach whoever runs it.
 * https://www.fossgis.de/arbeitsgruppen/osm-server/nutzungsbedingungen/
 */
const DAY_SECONDS = 24 * 60 * 60;
// Counted by this process alone. With more than one, each would ask as much.
const takeTurn = createTurns(1000, 5000);
const MOST = 50;
const MOST_WITHIN_MS = 5 * 60_000;
const askedAt: number[] = [];

const mayAsk = () => {
  const now = Date.now();
  while (askedAt.length && askedAt[0] <= now - MOST_WITHIN_MS) askedAt.shift();
  return askedAt.length < MOST && Boolean(askedAt.push(now));
};

/** The road past these points, as an encoded polyline, and each part of it. */
export type Road = { legs: RoadLeg[]; line: string };

// From the place that was asked about to the road that it starts on.
const MOST_METRES_OFF = 2000;

type Answer = {
  code?: string;
  waypoints?: { distance?: unknown }[];
  routes?: { legs?: { distance?: unknown; duration?: unknown }[]; geometry?: unknown }[];
};

const readRoad = (answer: Answer, parts: number): Road | null => {
  const [route] = Array.isArray(answer?.routes) ? answer.routes : [];
  const legs = (route?.legs ?? []).map(({ distance, duration }) => ({
    km: Number(distance) / 1000,
    hours: Number(duration) / 3600,
  }));
  // Otherwise it begins somewhere else, and nobody says how far that still is.
  const isNear = (answer?.waypoints ?? []).every(
    ({ distance }) => !(Number(distance) > MOST_METRES_OFF)
  );
  return isNear &&
    typeof route?.geometry === "string" &&
    legs.length === parts &&
    legs.every(({ km, hours }) => km >= 0 && hours >= 0)
    ? { legs, line: route.geometry }
    : null;
};

/**
 * The road past these points, in this order. "none" when there is no way by road or
 * ferry, and null when nobody could say.
 */
export const findRoad = async (
  points: LatLng[],
  inTime: AbortSignal
): Promise<Road | "none" | null> => {
  if (!config.routing.url) return null;
  // About ten metres, so that the same trip from the next room asks nothing new.
  const path = points
    .map(({ lat, lng }) => [lng, lat].map((n) => Number(n.toFixed(4))).join())
    .join(";");
  const known = await getCachedJson<{ road: Road | "none" }>(`road:${path}`);
  if (known) return known.road;

  let reason: unknown = "too many waiting";
  try {
    if ((await takeTurn(inTime)) && mayAsk()) {
      const res = await fetch(
        `${config.routing.url}/route/v1/driving/${path}?overview=simplified&geometries=polyline`,
        {
          headers: {
            "User-Agent": config.nominatim.userAgent,
            ...(config.appUrl && { Referer: config.appUrl }),
          },
          signal: inTime,
        }
      );
      const answer = (await res.json()) as Answer;
      const road = answer?.code === "NoRoute" ? "none" : readRoad(answer, points.length - 1);
      if (road) {
        await setCachedJson(`road:${path}`, { road }, DAY_SECONDS);
        return road;
      }
      reason = `status ${res.status}`;
    }
  } catch (err) {
    reason = err;
  }
  // Not between which places: that can be where somebody lives.
  logger.warn({ reason }, "Looking up a road failed");
  return null;
};
