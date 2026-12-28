import type { NextFunction, Request, Response } from "express";

jest.mock("../../utils/origins", () => ({
  __esModule: true,
  isAllowedOrigin: (origin: string | undefined) =>
    origin === "https://app.test",
}));

import { rejectForeignOrigin } from "../origin-check";

const send = (method: string, origin?: string) => {
  const req = {
    method,
    headers: origin === undefined ? {} : { origin },
  } as unknown as Request;
  const res = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn(),
  };
  const next = jest.fn();
  rejectForeignOrigin(
    req,
    res as unknown as Response,
    next as unknown as NextFunction,
  );
  return { res, next };
};

describe("rejectForeignOrigin", () => {
  // CORS only hides the ANSWER from another site. A plain HTML form still reaches
  // the handler with the person's cookie attached, and used to create an admin.
  it.each([
    ["POST", "https://evil.test"],
    ["PATCH", "https://evil.test"],
    ["PUT", "https://evil.test"],
    ["DELETE", "https://evil.test"],
    // A sandboxed frame, or a page that hides its referrer, sends the word "null".
    ["POST", "null"],
    ["POST", ""],
  ])("refuses a %s from %p", (method, origin) => {
    const { res, next } = send(method, origin);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ message: "Origin not allowed" });
    expect(next).not.toHaveBeenCalled();
  });

  it.each(["POST", "PATCH", "DELETE"])(
    "lets a %s from the app itself through",
    (method) => {
      const { res, next } = send(method, "https://app.test");

      expect(next).toHaveBeenCalledWith();
      expect(res.status).not.toHaveBeenCalled();
    },
  );

  it("lets a request without an Origin through, because it is not a browser", () => {
    const { res, next } = send("POST");

    expect(next).toHaveBeenCalledWith();
    expect(res.status).not.toHaveBeenCalled();
  });

  it.each(["GET", "HEAD", "OPTIONS"])(
    "leaves a %s alone, because it changes nothing",
    (method) => {
      const { res, next } = send(method, "https://evil.test");

      expect(next).toHaveBeenCalledWith();
      expect(res.status).not.toHaveBeenCalled();
    },
  );
});
