import {
  signup,
  login,
  createAdmin,
  logout,
  getSession,
} from "../auth-controllers";
import User from "../../models/user";
import HttpError from "../../models/http-error";
import { validationResult } from "express-validator";
import bcrypt from "bcryptjs";
// @ts-expect-error it comes without types
import jwt from "jsonwebtoken";
import { getPublicImagePathFromFile } from "../../utils/image-paths";

jest.mock("express-validator", () => ({
  validationResult: jest.fn(),
}));

jest.mock("bcryptjs", () => ({
  hash: jest.fn(),
  compare: jest.fn(),
}));

jest.mock("jsonwebtoken", () => ({
  sign: jest.fn(),
}));

// Tested against a real database, in src/__dbtests__/push.test.ts.
jest.mock("../../services/push/push", () => ({ forgetDevices: jest.fn() }));

jest.mock("../../utils/image-paths", () => ({
  getPublicImagePathFromFile: jest.fn(),
}));

jest.mock("../../models/user", () => {
    const UserMock = jest.fn() as jest.Mock & {
        findOne: jest.Mock;
        findById: jest.Mock;
    };
    UserMock.findOne = jest.fn();
    UserMock.findById = jest.fn();
    return { __esModule: true, default: UserMock };
});

type MockResponse = {
  status: jest.Mock;
  json: jest.Mock;
  clearCookie: jest.Mock;
};

const buildRes = (): MockResponse => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn(),
  clearCookie: jest.fn(),
});

const UserMock = User as unknown as jest.Mock & {
  findOne: jest.Mock;
  findById: jest.Mock;
};

const validationResultMock = validationResult as unknown as jest.Mock;
const bcryptHashMock = bcrypt.hash as jest.Mock;
const bcryptCompareMock = bcrypt.compare as jest.Mock;
const jwtSignMock = jwt.sign as jest.Mock;
const getImagePathMock = getPublicImagePathFromFile as jest.Mock;

describe("auth-controllers", () => {
  let req: any;

  beforeEach(() => {
    UserMock.findOne.mockReset();
    validationResultMock.mockReset();
    bcryptHashMock.mockReset();
    bcryptCompareMock.mockReset();
    jwtSignMock.mockReset();
    getImagePathMock.mockReset();

    validationResultMock.mockReturnValue({ 
        isEmpty: () => true,
        array: () => [] 
    });

    req = {
        body: {},
        session: {
            cookie: {},
            regenerate: jest.fn((cb) => cb(null)),
            destroy: jest.fn((cb) => cb(null)),
            save: jest.fn((cb) => cb(null)),
            user: null
        }
    };
  });

  describe("signup", () => {
    it("returns 422 if validation fails", async () => {
        validationResultMock.mockReturnValue({ 
            isEmpty: () => false,
            array: () => [{ msg: "Error" }] 
        });
        const res = buildRes();
        const next = jest.fn();

        await signup(req, res as any, next);

        expect(next).toHaveBeenCalledWith(expect.any(HttpError));
        expect(next.mock.calls[0][0].code).toBe(422);
    });

    it("returns 422 if email already exists", async () => {
        req.body = { email: "test@test.com" };
        const res = buildRes();
        const next = jest.fn();

        UserMock.findOne.mockResolvedValue({ id: "existing" });

        await signup(req, res as any, next);

        expect(next).toHaveBeenCalledWith(expect.any(HttpError));
        expect(next.mock.calls[0][0].code).toBe(422);
    });

    it("returns 500 if hashing fails", async () => {
        req.body = { email: "test@test.com", password: "pw" };
        const res = buildRes();
        const next = jest.fn();

        UserMock.findOne.mockResolvedValue(null);
        bcryptHashMock.mockRejectedValue(new Error("Hash Error"));

        await signup(req, res as any, next);

        expect(next).toHaveBeenCalledWith(expect.any(HttpError));
        expect(next.mock.calls[0][0].code).toBe(500);
    });

    it("creates user and session successfully", async () => {
        req.body = { 
            name: "New", 
            email: "new@test.com", 
            password: "pw"
        };
        const res = buildRes();
        const next = jest.fn();

        UserMock.findOne.mockResolvedValue(null);
        bcryptHashMock.mockResolvedValue("hashed_pw");
        jwtSignMock.mockReturnValue("token");

        const saveMock = jest.fn();
        const toObjectMock = jest.fn().mockReturnValue({ 
            id: "u1",
            name: "New", 
            email: "new@test.com", 
            role: "user"
        });
        
        UserMock.mockImplementation(() => ({
            id: "u1",
            name: "New",
            email: "new@test.com",
            role: "user",
            save: saveMock,
            toObject: toObjectMock
        }));

        await signup(req, res as any, next);

        expect(saveMock).toHaveBeenCalled();
        expect(jwtSignMock).toHaveBeenCalled();
        expect(req.session.regenerate).toHaveBeenCalled();
        expect(req.session.user).toEqual(expect.objectContaining({ id: "u1" }));
        expect(res.status).toHaveBeenCalledWith(201);
    });
  });

  describe("login", () => {
    it("returns 401 if user not found", async () => {
        req.body = { email: "test@test.com", password: "pw" };
        const res = buildRes();
        const next = jest.fn();

        UserMock.findOne.mockResolvedValue(null);
        // Whatever it is compared with, nobody gets in without an account.
        bcryptCompareMock.mockResolvedValue(true);

        await login(req, res as any, next);

        expect(next).toHaveBeenCalledWith(expect.any(HttpError));
        expect(next.mock.calls[0][0].code).toBe(401);
    });

    it("returns 401 if password invalid", async () => {
        req.body = { email: "test@test.com", password: "pw" };
        const res = buildRes();
        const next = jest.fn();

        UserMock.findOne.mockResolvedValue({ password: "hashed" });
        bcryptCompareMock.mockResolvedValue(false);

        await login(req, res as any, next);

        expect(next).toHaveBeenCalledWith(expect.any(HttpError));
        expect(next.mock.calls[0][0].code).toBe(401);
    });

    it("logs in successfully", async () => {
        req.body = { email: "test@test.com", password: "pw" };
        const res = buildRes();
        const next = jest.fn();

        const mockUser = {
            id: "u1",
            name: "User",
            email: "test@test.com",
            password: "hashed",
            role: "user",
            toObject: jest.fn().mockReturnValue({ id: "u1", name: "User" })
        };

        UserMock.findOne.mockResolvedValue(mockUser);
        bcryptCompareMock.mockResolvedValue(true);
        jwtSignMock.mockReturnValue("token");

        await login(req, res as any, next);

        expect(req.session.regenerate).toHaveBeenCalled();
        expect(req.session.user).toEqual(expect.objectContaining({ id: "u1" }));
        expect(res.status).toHaveBeenCalledWith(200);
    });
  });

  describe("login of a suspended account", () => {
    const suspended = {
        id: "u1",
        name: "User",
        password: "hashed",
        status: "suspended",
        toObject: jest.fn().mockReturnValue({ id: "u1", name: "User" })
    };

    it("is refused with the reason, and starts no session", async () => {
        req.body = { email: "test@test.com", password: "pw" };
        const res = buildRes();
        const next = jest.fn();
        UserMock.findOne.mockResolvedValue(suspended);
        bcryptCompareMock.mockResolvedValue(true);

        await login(req, res as any, next);

        expect(next.mock.calls[0][0]).toMatchObject({
            code: 403,
            message: "This account is suspended."
        });
        expect(req.session.regenerate).not.toHaveBeenCalled();
        expect(jwtSignMock).not.toHaveBeenCalled();
    });

    // Otherwise anyone could look up which accounts are suspended.
    it("does not say so to someone with the wrong password", async () => {
        req.body = { email: "test@test.com", password: "wrong" };
        const next = jest.fn();
        UserMock.findOne.mockResolvedValue(suspended);
        bcryptCompareMock.mockResolvedValue(false);

        await login(req, buildRes() as any, next);

        expect(next.mock.calls[0][0].code).toBe(401);
    });
  });

  it("login ties the session to the password it was started with", async () => {
      const changedAt = new Date("2026-12-26T03:00:00.000Z");
      req.body = { email: "test@test.com", password: "pw" };
      const res = buildRes();
      UserMock.findOne.mockResolvedValue({
          id: "u1",
          name: "User",
          password: "hashed",
          passwordChangedAt: changedAt,
          toObject: () => ({ id: "u1", name: "User" })
      });
      bcryptCompareMock.mockResolvedValue(true);

      await login(req, res as any, jest.fn());

      expect(res.status).toHaveBeenCalledWith(200);
      expect(req.session.passwordStamp).toBe(changedAt.getTime());
  });

  it.each(["regenerate", "save"])("login reports a session store that fails on %s", async (step) => {
      req.body = { email: "test@test.com", password: "pw" };
      req.session[step] = jest.fn((done) => done(new Error("redis")));
      const next = jest.fn();
      UserMock.findOne.mockResolvedValue({
          id: "u1", name: "User", password: "hashed", toObject: () => ({ id: "u1", name: "User" })
      });
      bcryptCompareMock.mockResolvedValue(true);

      await login(req, buildRes() as any, next);

      expect(next.mock.calls[0][0]).toMatchObject({ code: 500, message: "Session error" });
  });

  describe("createAdmin", () => {
    it("returns 201 on success", async () => {
         req.body = { 
            name: "Admin", 
            email: "admin@test.com", 
            password: "pw"
        };
        const res = buildRes();
        const next = jest.fn();

        UserMock.findOne.mockResolvedValue(null);
        bcryptHashMock.mockResolvedValue("hashed_pw");

        const saveMock = jest.fn();
        const toObjectMock = jest.fn().mockReturnValue({ 
            name: "Admin", 
            email: "admin@test.com"
        });
        
        UserMock.mockImplementation(() => ({
            save: saveMock,
            toObject: toObjectMock
        }));

        await createAdmin(req, res as any, next);

        expect(UserMock).toHaveBeenCalledWith(expect.objectContaining({ role: "admin" }));
        expect(saveMock).toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(201);
    });
  });

  describe("logout", () => {
      it("destroys session and clears cookie", async () => {
          const res = buildRes();

          await logout(req, res as any);

          expect(req.session.destroy).toHaveBeenCalled();
          expect(res.clearCookie).toHaveBeenCalledWith("sid");
          expect(res.status).toHaveBeenCalledWith(200);
      });

      // Without Redis there is no session to end, and it would still work afterwards.
      it("does not say it is done when the session could not be reached", async () => {
          const res = buildRes();

          await logout({} as any, res as any);

          expect(res.status).toHaveBeenCalledWith(503);
          expect(res.json).toHaveBeenCalledWith({ message: "Logout failed" });
          expect(res.clearCookie).not.toHaveBeenCalled();
      });
  });

  describe("getSession", () => {
      const ask = async (account: unknown) => {
          req.session.user = { id: "u1", username: "Budi", role: "admin" };
          req.sessionID = "sid123";
          UserMock.findById.mockReturnValue({
              select: () => ({
                  lean: account instanceof Error
                      ? jest.fn().mockRejectedValue(account)
                      : jest.fn().mockResolvedValue(account)
              })
          });
          const res = buildRes();
          await getSession(req, res as any);
          return res;
      };

      it("says who is signed in, with the role they have today", async () => {
          const res = await ask({ role: "user" });

          expect(res.status).toHaveBeenCalledWith(200);
          // Without the session's id: scripts on the page are not supposed to see it.
          expect(res.json).toHaveBeenCalledWith({
              user: { id: "u1", username: "Budi", role: "user" },
              isLoggedIn: true
          });
      });

      it.each([
          ["the password was changed since", { passwordChangedAt: new Date() }],
          ["the account is gone", null]
      ])("says nobody is signed in when %s", async (_why, account) => {
          const res = await ask(account);

          expect(res.status).toHaveBeenCalledWith(200);
          expect(res.json).toHaveBeenCalledWith({ user: null, isLoggedIn: false });
      });

      // Otherwise the app can only say "sign in again", which will not work either.
      it("says so when the account is suspended", async () => {
          const res = await ask({ status: "suspended" });

          expect(res.status).toHaveBeenCalledWith(200);
          expect(res.json).toHaveBeenCalledWith({
              user: null,
              isLoggedIn: false,
              message: "This account is suspended."
          });
      });

      // "Nobody" would sign the person out over a hiccup of the database.
      it("says it does not know when the database cannot answer", async () => {
          const res = await ask(new Error("no connection"));

          expect(res.status).toHaveBeenCalledWith(503);
          expect(res.json).toHaveBeenCalledWith({ message: "Authentication check failed." });
      });
  });
});
