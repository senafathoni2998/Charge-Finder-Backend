import { config } from "../config";
import { logger } from "../logger";
import type { LatLng } from "../utils/geo";
import type { Language } from "../utils/language";
import { sayRoads } from "./direction-words";
import { mayAskRouteServer } from "./route-quota";
import { getCachedJson, setCachedJson } from "./station-cache";

/** How a step looks on the screen. */
export type StepKind =
  | "start"
  | "arrive"
  | "straight"
  | "slightRight"
  | "right"
  | "sharpRight"
  | "uturnRight"
  | "uturnLeft"
  | "sharpLeft"
  | "left"
  | "slightLeft"
  | "keepRight"
  | "keepLeft"
  | "merge"
  | "roundabout"
  | "roundaboutExit"
  | "ferry";

export type Step = {
  kind: StepKind;
  /** The point of the line where it begins. */
  at: number;
  /** From here to the next step. */
  km: number;
  seconds: number;
  /** On the screen. */
  text: string;
  /** Spoken well before it, right before it, and after it. The last one can be empty. */
  early: string;
  now: string;
  after: string;
};

export type Directions = {
  km: number;
  minutes: number;
  toll: boolean;
  ferry: boolean;
  /** An encoded polyline, with six digits after the point. */
  line: string;
  steps: Step[];
};

export type Way = {
  from: LatLng;
  to: LatLng;
  /** Which way a driving car is going, in degrees from the north. */
  heading?: number;
  language: Language;
};

const WITHIN_MS = 10_000;
const KEPT_SECONDS = 10 * 60;
// From the place that was asked about to the road that it starts on.
const MOST_METRES_OFF = 2000;
const HEADING_TOLERANCE = 60;
// Without one only the nearest road counts, and that can be the other side of a wide one.
const HEADING_RADIUS = 30;
// "Belok kiri. Lalu, Belok kanan ke Jalan Gardujati."
const NEXT_TURN = / (?:Lalu, |Then ).*$/;
const LANGUAGES: Record<Language, string> = { id: "id-ID", en: "en-GB" };

// https://valhalla.github.io/valhalla/api/turn-by-turn/api-reference/#trip-legs-and-maneuvers
const KINDS: Record<number, StepKind> = {
  1: "start",
  2: "start",
  3: "start",
  4: "arrive",
  5: "arrive",
  6: "arrive",
  9: "slightRight",
  10: "right",
  11: "sharpRight",
  12: "uturnRight",
  13: "uturnLeft",
  14: "sharpLeft",
  15: "left",
  16: "slightLeft",
  18: "slightRight",
  19: "slightLeft",
  20: "slightRight",
  21: "slightLeft",
  23: "keepRight",
  24: "keepLeft",
  25: "merge",
  26: "roundabout",
  27: "roundaboutExit",
  28: "ferry",
  29: "ferry",
  37: "merge",
  38: "merge",
};

// Why there is no way: no road near one of the places, none between them, or too far.
const REFUSALS: Record<number, "none" | "far"> = { 171: "none", 442: "none", 154: "far" };

type Answer = {
  error_code?: number;
  trip?: {
    summary?: { length?: unknown; time?: unknown; has_toll?: unknown; has_ferry?: unknown };
    legs?: { shape?: unknown; maneuvers?: Record<string, unknown>[] }[];
  };
};

const readDirections = (answer: Answer, language: Language): Directions | null => {
  const { summary, legs } = answer.trip ?? {};
  const leg = Array.isArray(legs) ? legs[0] : undefined;
  if (typeof leg?.shape !== "string" || !leg.shape || !Array.isArray(leg.maneuvers)) return null;

  const steps = leg.maneuvers.map((step): Step => {
    const say = (value: unknown) =>
      typeof value === "string" ? sayRoads(value, language) : "";
    const text = say(step.instruction);
    const kind = KINDS[Number(step.type)] ?? "straight";
    const now = say(step.verbal_pre_transition_instruction) || text;
    return {
      kind,
      at: Number(step.begin_shape_index),
      km: Number(step.length),
      seconds: Number(step.time),
      text,
      // Its own warning only has the first name of a road, and that can be a number.
      early:
        kind === "arrive"
          ? say(step.verbal_transition_alert_instruction) || text
          : now.replace(NEXT_TURN, ""),
      now,
      after: say(step.verbal_post_transition_instruction),
    };
  });
  const km = Number(summary?.length);
  const minutes = Math.round((Number(summary?.time) / 60) * 100) / 100;
  const isComplete =
    km >= 0 &&
    minutes >= 0 &&
    steps.length >= 2 &&
    steps.every(
      ({ at, km: length, seconds, text }, i) =>
        length >= 0 && seconds >= 0 && text && at >= (i ? steps[i - 1].at : 0)
    );
  return isComplete
    ? {
        km,
        minutes,
        toll: summary?.has_toll === true,
        ferry: summary?.has_ferry === true,
        line: leg.shape,
        steps,
      }
    : null;
};

/**
 * How to drive from one place to another, step by step, from a server with Valhalla. Only
 * when DIRECTIONS_URL says where one is.
 *
 * "none" when there is no way by road or ferry, "far" when the server does not go that far,
 * and null when nobody could say.
 */
export const findDirections = async (
  { from, to, heading, language }: Way,
  leaves?: AbortSignal,
  isGuest = false
): Promise<Directions | "none" | "far" | null> => {
  if (!config.directions.url) return null;
  const isDriving = heading !== undefined;
  // About ten metres, so that asking again from the same place asks nothing new. A car that
  // is driving asks only once from there, and ten metres can be the other side of the road.
  const digits = isDriving ? 5 : 4;
  const [start, end] = [from, to].map(({ lat, lng }) => ({
    lat: Number(lat.toFixed(digits)),
    lon: Number(lng.toFixed(digits)),
    search_cutoff: MOST_METRES_OFF,
  }));
  const key = `directions:${language}:${[start, end].map(({ lat, lon }) => `${lat},${lon}`).join(";")}`;
  const known = isDriving ? null : await getCachedJson<{ way: Directions }>(key);
  if (known) return known.way;

  const inTime = AbortSignal.any([
    AbortSignal.timeout(WITHIN_MS),
    ...(leaves ? [leaves] : []),
  ]);
  let reason: unknown = "too many waiting";
  try {
    if (await mayAskRouteServer(inTime, isGuest)) {
      const res = await fetch(`${config.directions.url}/route`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": config.nominatim.userAgent,
          ...(config.appUrl && { Referer: config.appUrl }),
        },
        body: JSON.stringify({
          locations: [
            {
              ...start,
              ...(isDriving && {
                heading,
                heading_tolerance: HEADING_TOLERANCE,
                radius: HEADING_RADIUS,
              }),
            },
            end,
          ],
          costing: "auto",
          directions_options: { units: "kilometers", language: LANGUAGES[language] },
        }),
        signal: inTime,
      });
      const answer = (await res.json()) as Answer;
      const refusal = REFUSALS[Number(answer?.error_code)];
      if (refusal) return refusal;
      const way = readDirections(answer ?? {}, language);
      if (way) {
        if (!isDriving) await setCachedJson(key, { way }, KEPT_SECONDS);
        return way;
      }
      reason = `status ${res.status}, error ${answer?.error_code}`;
    }
  } catch (err) {
    reason = err;
  }
  // Not between which places: that can be where somebody lives.
  if (!leaves?.aborted) logger.warn({ reason }, "Looking up directions failed");
  return null;
};
