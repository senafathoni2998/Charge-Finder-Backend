import { Request, Response, NextFunction } from "express";

const mockFindById = jest.fn();
jest.mock("../../models/user", () => ({
  __esModule: true,
  default: { findById: (...args: any[]) => mockFindById(...args) },
}));

import {
  adminMiddleware,
  authMiddleware,
  optionalAuthMiddleware,
} from "../authMiddleware";

// authMiddleware now re-reads the account on each authenticated request. It is one
// index-covered _id lookup, and it buys two things the session snapshot could not:
// a suspension takes effect immediately, and a demoted admin stops being an admin
// before their 24h cookie expires.
const mockUserLookup = (
  user: { status?: string; role?: string } | null = { status: "active", role: "user" }
) => {
  mockFindById.mockReturnValue({
    select: jest.fn().mockReturnValue({
      lean: jest.fn().mockResolvedValue(user),
    }),
  });
};

// Use 'any' for mock types to avoid TypeScript strict type checking on test mocks
type MockRequest = {
  method: string;
  session?: any;
  headers: Record<string, string | undefined>;
  sessionID?: string;
  user?: any;
};

type MockResponse = {
  status: jest.Mock;
  json: jest.Mock;
};

const buildReq = (overrides: Partial<MockRequest> = {}): MockRequest => ({
  method: "GET",
  session: {} as any,
  headers: {},
  sessionID: "test-session-id",
  ...overrides,
});

const buildRes = (): MockResponse => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn(),
});

describe("authMiddleware", () => {
  beforeEach(() => {
    mockFindById.mockReset();
    mockUserLookup();
  });

  let consoleSpy: jest.SpyInstance;

  beforeEach(() => {
    consoleSpy = jest.spyOn(console, "log").mockImplementation();
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  describe("authMiddleware", () => {
    it("calls next and skips authentication for OPTIONS requests", async () => {
      const req = buildReq({ method: "OPTIONS" });
      const res = buildRes();
      const next = jest.fn();

      await authMiddleware(req as any, res as any, next);

      expect(next).toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
    });

    it("returns 503 if the session could not be looked up", async () => {
      const req = buildReq({
        method: "GET",
        session: undefined,
      });
      const res = buildRes();
      const next = jest.fn();

      await authMiddleware(req as any, res as any, next);

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith({ message: "Authentication check failed." });
      expect(next).not.toHaveBeenCalled();
    });

    it("returns 401 if session.user is not present", async () => {
      const req = buildReq({
        method: "GET",
        session: {},
      });
      const res = buildRes();
      const next = jest.fn();

      await authMiddleware(req as any, res as any, next);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({ message: "Unauthorized" });
      expect(next).not.toHaveBeenCalled();
    });

    it("sets req.user and calls next if session.user is present", async () => {
      const mockUser = {
        id: "user-123",
        username: "testuser",
        role: "user" as const,
      };
      const req = buildReq({
        method: "GET",
        session: { user: mockUser },
      });
      const res = buildRes();
      const next = jest.fn();

      await authMiddleware(req as any, res as any, next);

      expect(req.user).toEqual(mockUser);
      expect(next).toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
    });

    // NOTE: the previous "logs authentication check details" test was removed —
    // authMiddleware deliberately no longer logs the raw cookie/session (it leaked
    // valid session credentials into logs). See app.ts / Sprint 0 security fixes.
  });

  describe("account status enforcement", () => {
    it("rejects a suspended account even though its session is still valid", async () => {
      mockUserLookup({ status: "suspended", role: "user" });
      const req = buildReq({ session: { user: { id: "u1", role: "user" } } });
      const res = buildRes();
      const next = jest.fn();

      await authMiddleware(req as any, res as any, next);

      // Suspension previously did nothing at all: the admin UI PATCHed a `status`
      // field the controller never read and the schema did not have.
      expect(res.status).toHaveBeenCalledWith(403);
      expect(next).not.toHaveBeenCalled();
    });

    it("rejects a session whose account no longer exists", async () => {
      mockUserLookup(null);
      const req = buildReq({ session: { user: { id: "gone", role: "user" } } });
      const res = buildRes();
      const next = jest.fn();

      await authMiddleware(req as any, res as any, next);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(next).not.toHaveBeenCalled();
    });

    it("takes the role from the database, not the session snapshot", async () => {
      // A demoted admin previously kept admin rights until their 24h cookie
      // expired, because the role was frozen into the session at login.
      mockUserLookup({ status: "active", role: "user" });
      const req = buildReq({ session: { user: { id: "u1", role: "admin" } } });
      const res = buildRes();
      const next = jest.fn();

      await authMiddleware(req as any, res as any, next);

      expect(next).toHaveBeenCalled();
      expect(req.user.role).toBe("user");
    });

    it("lets an active account through", async () => {
      mockUserLookup({ status: "active", role: "user" });
      const req = buildReq({ session: { user: { id: "u1", role: "user" } } });
      const res = buildRes();
      const next = jest.fn();

      await authMiddleware(req as any, res as any, next);

      expect(next).toHaveBeenCalled();
    });
  });

  describe("a session from before the password was changed", () => {
    it("is signed out", async () => {
      mockFindById.mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest
            .fn()
            .mockResolvedValue({ role: "user", passwordChangedAt: new Date() }),
        }),
      });
      const req = buildReq({
        session: { user: { id: "u1", role: "user" }, passwordStamp: 0 },
      });
      const res = buildRes();
      const next = jest.fn();

      await authMiddleware(req as any, res as any, next);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(next).not.toHaveBeenCalled();
    });
  });

  // For pages that anyone may read, but that show a little more to their owner.
  describe("optionalAuthMiddleware", () => {
    const visit = async (session: unknown) => {
      const req = buildReq({ session });
      const res = buildRes();
      const next = jest.fn();
      await optionalAuthMiddleware(req as any, res as any, next);
      expect(next).toHaveBeenCalledWith();
      expect(res.status).not.toHaveBeenCalled();
      return req.user;
    };
    const session = { user: { id: "u1", username: "Budi", role: "user" } };

    it("knows someone who is signed in", async () => {
      expect(await visit(session)).toEqual(session.user);
    });

    it("treats everyone else as a guest", async () => {
      expect(await visit(undefined)).toBeUndefined();
      expect(await visit({})).toBeUndefined();
      mockUserLookup({ status: "suspended", role: "user" });
      expect(await visit(session)).toBeUndefined();
      mockUserLookup(null);
      expect(await visit(session)).toBeUndefined();
      mockFindById.mockImplementation(() => {
        throw new Error("no connection");
      });
      expect(await visit(session)).toBeUndefined();
    });
  });

  describe("adminMiddleware", () => {
    it("calls next and skips authentication for OPTIONS requests", async () => {
      const req = buildReq({ method: "OPTIONS" });
      const res = buildRes();
      const next = jest.fn();

      adminMiddleware(req as any, res as any, next);

      expect(next).toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
    });

    it("returns 401 if authMiddleware did not find an account", async () => {
      const req = buildReq({
        method: "GET",
        session: {},
        user: undefined,
      });
      const res = buildRes();
      const next = jest.fn();

      adminMiddleware(req as any, res as any, next);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({ message: "Unauthorized" });
      expect(next).not.toHaveBeenCalled();
    });

    it("returns 403 if user role is not admin", () => {
      const mockUser = {
        id: "user-123",
        username: "regularuser",
        role: "user" as const,
      };
      const req = buildReq({
        method: "GET",
        user: mockUser,
      });
      const res = buildRes();
      const next = jest.fn();

      adminMiddleware(req as any, res as any, next);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({ message: "Forbidden" });
      expect(next).not.toHaveBeenCalled();
    });

    it("sets req.user and calls next if user is admin", () => {
      const adminUser = {
        id: "admin-123",
        username: "adminuser",
        role: "admin" as const,
      };
      const req = buildReq({
        method: "GET",
        user: adminUser,
      });
      const res = buildRes();
      const next = jest.fn();

      adminMiddleware(req as any, res as any, next);

      expect(req.user).toEqual(adminUser);
      expect(next).toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
    });

    // The session says what someone was when they signed in. A suspended or demoted
    // admin could still create admins, because this trusted it when authMiddleware
    // had not run first.
    it("does not take the word of the session for being an admin", () => {
      const req = buildReq({
        method: "GET",
        session: { user: { id: "admin-456", role: "admin" } },
        user: undefined,
      });
      const res = buildRes();
      const next = jest.fn();

      adminMiddleware(req as any, res as any, next);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(next).not.toHaveBeenCalled();
    });
  });
});
