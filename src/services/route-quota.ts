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
// Anybody can ask for directions, and five guests could use up everything. The trip planner
// asks the same servers, for people with an account.
const KEPT_FOR_ACCOUNTS = 20;
const MOST_WITHIN_MS = 5 * 60_000;
const askedAt: number[] = [];

const isAnyLeft = (isGuest: boolean) => {
  const now = Date.now();
  while (askedAt.length && askedAt[0] <= now - MOST_WITHIN_MS) askedAt.shift();
  return askedAt.length < (isGuest ? MOST - KEPT_FOR_ACCOUNTS : MOST);
};

/** Waits for a turn. False when there is none in time, or whoever asks has left. */
export const mayAskRouteServer = async (
  leaves?: AbortSignal,
  isGuest = false
): Promise<boolean> => {
  // Before the waiting too. Whoever may not ask anyway would only hold up the others.
  if (!isAnyLeft(isGuest) || !(await takeTurn(leaves)) || !isAnyLeft(isGuest)) return false;
  askedAt.push(Date.now());
  return true;
};
