import { config } from "../config";
import { logger } from "../logger";
import HttpError from "../models/http-error";
import type { LatLng } from "../utils/geo";
import type { Language } from "../utils/language";
import { createTurns } from "../utils/turns";
import { getCachedJson, setCachedJson } from "./station-cache";

/**
 * Finds places by name and addresses by place, with Nominatim of OpenStreetMap.
 *
 * It is free for everybody, under conditions: one request a second for the whole app
 * together, nothing twice, no search on every key press, and saying who is asking.
 * https://operations.osmfoundation.org/policies/nominatim/
 */
const DAY_SECONDS = 24 * 60 * 60;
const ANSWER_WITHIN_MS = 8000;
// Counted by this process alone. With more than one, each would send its own.
const takeTurn = createTurns(1000, 5000);

export type FoundPlace = LatLng & { label: string };

const FAILED = "Looking up places failed, please try again later.";

const askNominatim = async (
  path: string,
  params: Record<string, string>,
  leaves: AbortSignal
) => {
  const myTurn = await takeTurn(leaves);
  // Nobody reads this answer, and nothing went wrong.
  if (!myTurn && leaves.aborted) throw new HttpError(FAILED, 499);

  let reason: unknown = "too many waiting";
  try {
    if (myTurn) {
      const query = new URLSearchParams({ format: "jsonv2", ...params });
      const res = await fetch(`${config.nominatim.url}/${path}?${query}`, {
        headers: { "User-Agent": config.nominatim.userAgent },
        signal: AbortSignal.timeout(ANSWER_WITHIN_MS),
      });
      if (res.ok) return await res.json();
      reason = `status ${res.status}`;
    }
  } catch (err) {
    reason = err;
  }
  // Not what was looked for: that can be where somebody lives.
  logger.warn({ reason }, "Looking up a place failed");
  throw new HttpError(FAILED, 503);
};

/** The answer to this question from the last day, or a new one. */
const remembered = async <T>(key: string, find: () => Promise<T>): Promise<T> => {
  const known = await getCachedJson<{ answer: T }>(`place:${key}`);
  if (known) return known.answer;
  const answer = await find();
  await setCachedJson(`place:${key}`, { answer }, DAY_SECONDS);
  return answer;
};

/** Places in Indonesia with this name, at most five. `leaves` is whoever asks giving up. */
export const findPlaces = (text: string, language: Language, leaves: AbortSignal) => {
  const name = text.trim().replace(/\s+/g, " ");
  return remembered<FoundPlace[]>(`name:${language}:${name.toLowerCase()}`, async () => {
    const question = {
      "accept-language": language,
      q: name,
      countrycodes: "id",
      limit: "5",
    };
    const found = await askNominatim("search", question, leaves);
    return (Array.isArray(found) ? found : [])
      .map((place) => ({
        lat: Number(place?.lat),
        lng: Number(place?.lon),
        label: typeof place?.display_name === "string" ? place.display_name : "",
      }))
      .filter(
        (place) =>
          place.label && Number.isFinite(place.lat) && Number.isFinite(place.lng),
      );
  });
};

/** The address of a place, or null where there is none. */
export const findAddress = (point: LatLng, language: Language, leaves: AbortSignal) => {
  // About ten metres, so that a second tap on the same building asks nothing new.
  const [lat, lon] = [point.lat, point.lng].map((n) => n.toFixed(4));
  return remembered<string | null>(`at:${language}:${lat}:${lon}`, async () => {
    const question = { "accept-language": language, lat, lon, zoom: "18" };
    const found = await askNominatim("reverse", question, leaves);
    const address = found?.display_name;
    return (typeof address === "string" && address.trim()) || null;
  });
};
