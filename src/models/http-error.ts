class HttpError extends Error {
  public code: number;

  constructor(message: string, errorCode: number) {
    super(message);
    this.code = errorCode;
  }
}

/** A refusal of our own as it is, anything else as "it failed". */
export const toHttpError = (err: unknown, failure: string) =>
  err instanceof HttpError ? err : new HttpError(failure, 500);

export default HttpError;
