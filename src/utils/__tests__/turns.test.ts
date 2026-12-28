import { createTurns } from "../turns";

beforeEach(() => jest.useFakeTimers({ now: 1_000_000 }));
afterEach(() => jest.useRealTimers());

/** After how many milliseconds each caller was let through, or that it was turned away. */
const waits = async (turn: ReturnType<typeof createTurns>, callers: number) => {
  const from = Date.now();
  const answers = Array.from({ length: callers }, () =>
    turn().then((mine) => (mine ? Date.now() - from : "turned away")),
  );
  await jest.advanceTimersByTimeAsync(60_000);
  return Promise.all(answers);
};

it("lets one through at a time, with a pause in between", async () => {
  expect(await waits(createTurns(1000, 5000), 3)).toEqual([0, 1000, 2000]);
});

it("does not make the first one wait after a quiet time", async () => {
  const turn = createTurns(1000, 5000);
  await waits(turn, 2);
  expect(await waits(turn, 1)).toEqual([0]);
});

it("turns away whoever would have to wait too long, and keeps no place for them", async () => {
  const turn = createTurns(1000, 2000);
  expect(await waits(turn, 5)).toEqual([0, 1000, 2000, "turned away", "turned away"]);
  expect(await waits(turn, 1)).toEqual([0]);
});

// Somebody who searches three times in a row waits for the last one only. The other two
// used up the turns of everybody else.
it("keeps no place for whoever has left", async () => {
  const turn = createTurns(1000, 2000);
  const leaving = [new AbortController(), new AbortController()];
  const first = turn();
  const left = leaving.map(({ signal }) => turn(signal));
  await jest.advanceTimersByTimeAsync(0);
  expect(await first).toBe(true);
  leaving.forEach((person) => person.abort());

  expect(await waits(turn, 3)).toEqual([1000, 2000, "turned away"]);
  expect(await Promise.all(left)).toEqual([false, false]);
  expect(await turn(AbortSignal.abort())).toBe(false);
});

it("still counts the turn of somebody who leaves after it", async () => {
  const turn = createTurns(1000, 5000);
  const person = new AbortController();
  const theirs = turn(person.signal);
  await jest.advanceTimersByTimeAsync(0);
  expect(await theirs).toBe(true);
  person.abort();
  expect(await waits(turn, 1)).toEqual([1000]);
});
