/** As much of Redis as the limiter uses: counts that end by themselves. */
export const createFakeLimiterClient = () => {
  const counts = new Map<string, { value: number; endsAt: number }>();

  const running = (key: string) => {
    const count = counts.get(key);
    if (count && count.endsAt <= Date.now()) {
      counts.delete(key);
      return undefined;
    }
    return count;
  };

  return {
    isReady: true,
    counts,
    del: async (key: string) => Number(counts.delete(key)),
    multi: () => {
      const steps: (() => unknown)[] = [];
      const batch = {
        set: (
          key: string,
          value: number,
          options: { condition: "NX"; expiration: { type: "PX"; value: number } },
        ) => {
          steps.push(() => {
            if (running(key)) return null;
            counts.set(key, { value, endsAt: Date.now() + options.expiration.value });
            return "OK";
          });
          return batch;
        },
        incrBy: (key: string, by: number) => {
          steps.push(() => {
            // Redis starts a missing count at 0, and that one never ends.
            const count = running(key) ?? { value: 0, endsAt: Infinity };
            count.value += by;
            counts.set(key, count);
            return count.value;
          });
          return batch;
        },
        pTTL: (key: string) => {
          steps.push(() => {
            const count = running(key);
            if (!count) return -2;
            return count.endsAt === Infinity ? -1 : count.endsAt - Date.now();
          });
          return batch;
        },
        execTyped: async () => steps.map((step) => step()),
      };
      return batch;
    },
  };
};
