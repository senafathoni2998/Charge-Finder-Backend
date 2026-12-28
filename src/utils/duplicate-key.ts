/** Two writes raced for the same unique index, and this one came second. */
export const isDuplicateKeyError = (err: unknown): boolean =>
  (err as { code?: number })?.code === 11000;
