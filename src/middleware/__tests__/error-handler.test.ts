import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { errorHandler, notFoundHandler } from "../error-handler";
import HttpError, { toHttpError } from "../../models/http-error";
import { NotFoundError } from "../../errors";
import { logger } from "../../logger";

const buildRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.headersSent = false;
  return res;
};

const waitFor = async (ready: () => boolean) => {
  const end = Date.now() + 2000;
  while (!ready()) {
    if (Date.now() > end) throw new Error("It did not happen.");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

describe("error-handler middleware", () => {
  let consoleSpy: jest.SpyInstance;

  beforeEach(() => {
    consoleSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  describe("notFoundHandler", () => {
    it("forwards a 404 error", () => {
      const next = jest.fn();
      notFoundHandler({} as any, {} as any, next);
      expect(next).toHaveBeenCalledWith(expect.any(HttpError));
      expect(next.mock.calls[0][0].code).toBe(404);
    });
  });

  describe("errorHandler", () => {
    it("uses an HttpError's status and message", () => {
      const res = buildRes();
      errorHandler(new HttpError("nope", 403), {} as any, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({ message: "nope" });
    });

    it("uses a semantic error's status (NotFoundError -> 404)", () => {
      const res = buildRes();
      errorHandler(new NotFoundError("gone"), {} as any, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({ message: "gone" });
    });

    it("maps a Mongoose CastError to 400", () => {
      const res = buildRes();
      errorHandler({ name: "CastError" }, {} as any, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(400);
    });

    it("maps a Mongoose ValidationError to 422", () => {
      const res = buildRes();
      errorHandler({ name: "ValidationError" }, {} as any, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(422);
    });

    it("maps a duplicate-key error to 409", () => {
      const res = buildRes();
      errorHandler({ code: 11000 }, {} as any, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(409);
    });

    it("maps a Multer error (string code) to 400, not an invalid status", () => {
      const res = buildRes();
      errorHandler(
        { name: "MulterError", code: "LIMIT_FILE_SIZE", message: "File too large" },
        {} as any,
        res,
        jest.fn()
      );
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({ message: "File too large" });
    });

    // What went wrong inside the server is not for whoever is on the other side: a
    // database error names hosts, collections and values.
    it.each([
      [500, new Error("connect ECONNREFUSED mongodb.internal:27017")],
      [503, Object.assign(new Error("pool of 10.0.0.4 is closed"), { statusCode: 503 })],
      [500, Object.assign(new Error("/app/dist/secret.js"), { code: 500 })],
    ])("keeps the details of a %i that nobody wrote for a visitor", (status, err) => {
      const logged = jest.spyOn(logger, "error").mockImplementation(() => undefined);
      const res = buildRes();
      errorHandler(err, {} as any, res, jest.fn());

      expect(res.status).toHaveBeenCalledWith(status);
      expect(res.json).toHaveBeenCalledWith({ message: "An unknown error occurred!" });
      expect(logged).toHaveBeenCalledWith({ err }, "Unhandled error");
      logged.mockRestore();
    });

    // "Updating station failed" says that it failed. The log has to say why.
    it("logs why something failed, and does not tell the visitor", () => {
      const logged = jest.spyOn(logger, "error").mockImplementation(() => undefined);
      const res = buildRes();
      const why = new Error("connect ECONNREFUSED mongodb.internal:27017");
      errorHandler(new HttpError("Updating station failed", 500, why), {} as any, res, jest.fn());

      expect(res.json).toHaveBeenCalledWith({ message: "Updating station failed" });
      const [{ err }] = logged.mock.calls[0] as unknown as [{ err: Error }];
      expect(err.cause).toBe(why);
      logged.mockRestore();
    });

    it("keeps why a request failed when that was not a refusal of our own", () => {
      const why = new Error("timed out");
      expect(toHttpError(why, "It failed").cause).toBe(why);
      const refusal = new HttpError("nope", 409);
      expect(toHttpError(refusal, "It failed")).toBe(refusal);
    });

    it("passes on what was written for a visitor, also in a 5xx", () => {
      const res = buildRes();
      errorHandler(new HttpError("Logout failed", 503), {} as any, res, jest.fn());
      expect(res.json).toHaveBeenCalledWith({ message: "Logout failed" });
    });

    // multer stores it before the rest of the request is looked at.
    it("deletes the photo of a request that is refused", async () => {
      const photo = path.join(mkdtempSync(path.join(tmpdir(), "photo-")), "a.png");
      writeFileSync(photo, "picture");

      errorHandler(new HttpError("nope", 422), { file: { path: photo } } as any, buildRes(), jest.fn());

      await waitFor(() => !existsSync(photo));
    });

    it("delegates to next when headers are already sent", () => {
      const res = buildRes();
      res.headersSent = true;
      const next = jest.fn();
      const err = new Error("late");
      errorHandler(err, {} as any, res, next);
      expect(next).toHaveBeenCalledWith(err);
      expect(res.status).not.toHaveBeenCalled();
    });
  });
});
