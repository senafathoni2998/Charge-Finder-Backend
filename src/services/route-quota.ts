import { createTurns } from "../utils/turns";

/**
 * What the app may ask of the servers that know the roads.
 *
 * The public ones are free for everybody, under conditions: one question a second and ten a
 * minute on average, for the whole app together and whichever of the servers it asks.
 * https://www.fossgis.de/arbeitsgruppen/osm-server/nutzungsbedingungen/
 */
// Counted by this process alone. With more than one, each would ask as much.
const takeTurn = createTurns(1000, 5000);
const MOST = 50;
const MOST_WITHIN_MS = 5 * 60_000;
const askedAt: number[] = [];

const isWithinLimit = () => {
  const now = Date.now();
  while (askedAt.length && askedAt[0] <= now - MOST_WITHIN_MS) askedAt.shift();
  return askedAt.length < MOST && Boolean(askedAt.push(now));
};

/** Waits for a turn. False when there is none in time, or whoever asks has left. */
export const mayAskRouteServer = async (leaves?: AbortSignal): Promise<boolean> =>
  (await takeTurn(leaves)) && isWithinLimit();
