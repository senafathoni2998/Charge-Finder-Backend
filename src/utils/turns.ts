/**
 * Lets callers through one at a time, with a pause in between. Whoever would have to wait
 * longer than `maxWaitMs` is turned away at once, with false. So is whoever leaves while
 * waiting, and the ones behind them move up.
 */
export const createTurns = (pauseMs: number, maxWaitMs: number) => {
  const waiting: (() => void)[] = [];
  let nextAt = 0;
  let timer: NodeJS.Timeout | undefined;

  const untilNext = () => Math.max(0, nextAt - Date.now());

  const wakeUp = () => {
    if (timer || !waiting.length) return;
    timer = setTimeout(() => {
      timer = undefined;
      const go = waiting.shift();
      if (go) nextAt = Date.now() + pauseMs;
      go?.();
      wakeUp();
    }, untilNext());
  };

  return (leaves?: AbortSignal) =>
    new Promise<boolean>((resolve) => {
      if (leaves?.aborted || untilNext() + waiting.length * pauseMs > maxWaitMs) {
        return resolve(false);
      }
      const go = () => resolve(true);
      leaves?.addEventListener("abort", () => {
        const at = waiting.indexOf(go);
        if (at < 0) return;
        waiting.splice(at, 1);
        resolve(false);
      });
      waiting.push(go);
      wakeUp();
    });
};
