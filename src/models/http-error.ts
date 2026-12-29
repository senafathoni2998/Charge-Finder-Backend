class HttpError extends Error {
  public code: number;

  /** `cause` is what went wrong underneath. It goes into the log, never into the answer. */
  constructor(message: string, errorCode: number, cause?: unknown) {
    super(message, { cause });
    this.code = errorCode;
  }
}

/** A refusal of our own as it is, anything else as "it failed". */
export const toHttpError = (err: unknown, failure: string) =>
  err instanceof HttpError ? err : new HttpError(failure, 500, err);

export default HttpError;
