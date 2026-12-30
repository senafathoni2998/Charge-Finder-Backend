import type { Request } from "express";

jest.mock("../../models/user", () => ({
  __esModule: true,
  default: { findById: jest.fn() },
}));

import User from "../../models/user";
import { checkAccount, startSession } from "../account-session";

const findById = User.findById as unknown as jest.Mock;

const accountInDatabase = (account: unknown) => {
  const select = jest.fn().mockReturnValue({
    lean: jest.fn().mockResolvedValue(account),
  });
  findById.mockReturnValue({ select });
  return select;
};

const CHANGED = new Date("2026-12-26T03:00:00.000Z");
const user = { id: "u1", role: "user" as const };

beforeEach(() => findById.mockReset());

describe("checkAccount", () => {
  it("turns away a visitor who is not signed in, without asking the database", async () => {
    expect(await checkAccount({})).toEqual({
      ok: false,
      status: 401,
      message: "Unauthorized",
    });
    expect(findById).not.toHaveBeenCalled();
  });

  // Every request gets a session, a guest's too. None at all means that Redis could not
  // be asked, and "you are signed out" would be a guess.
  it("does not call it signed out when the session could not be looked up", async () => {
    expect(await checkAccount(undefined)).toEqual({
      ok: false,
      status: 503,
      message: "Authentication check failed.",
    });
  });

  it("turns away a session whose account is gone", async () => {
    accountInDatabase(null);

    expect(await checkAccount({ user })).toMatchObject({
      ok: false,
      status: 401,
    });
  });

  it("turns away a suspended account, and says why", async () => {
    accountInDatabase({ role: "user", status: "suspended" });

    expect(await checkAccount({ user })).toEqual({
      ok: false,
      status: 403,
      message: "This account is suspended.",
    });
  });

  it("does not call an unreachable database a signed-out person", async () => {
    findById.mockImplementation(() => {
      throw new Error("no connection");
    });

    expect(await checkAccount({ user })).toEqual({
      ok: false,
      status: 503,
      message: "Authentication check failed.",
    });
  });

  it("takes the role from the database, not from the day they signed in", async () => {
    accountInDatabase({ role: "user", status: "active" });

    expect(
      await checkAccount({ user: { ...user, role: "admin" } }),
    ).toEqual({ ok: true, user: { ...user, role: "user" } });
  });

  describe("after a password change", () => {
    const select = () =>
      accountInDatabase({ role: "user", passwordChangedAt: CHANGED });

    it("reads when the password was changed", async () => {
      const selected = select();
      await checkAccount({ user, passwordStamp: CHANGED.getTime() });

      expect(selected).toHaveBeenCalledWith(
        expect.objectContaining({ passwordChangedAt: 1 }),
      );
    });

    it("keeps a session that was started with the password of today", async () => {
      select();

      expect(
        await checkAccount({ user, passwordStamp: CHANGED.getTime() }),
      ).toMatchObject({ ok: true });
    });

    it("ends a session that was started with an earlier password", async () => {
      select();

      expect(
        await checkAccount({ user, passwordStamp: CHANGED.getTime() - 1 }),
      ).toEqual({ ok: false, status: 401, message: "Unauthorized" });
    });

    // Someone signing in with the OLD password while it is being changed ends up
    // with a session that is newer than the change. The stamp is not a clock, so
    // it does not matter which of the two finished last.
    it("ends a session with an unknown stamp, even one from the future", async () => {
      select();

      expect(
        await checkAccount({ user, passwordStamp: CHANGED.getTime() + 60_000 }),
      ).toMatchObject({ ok: false, status: 401 });
    });

    it("ends a session from before stamps existed", async () => {
      select();

      expect(await checkAccount({ user })).toMatchObject({
        ok: false,
        status: 401,
      });
    });
  });

  it("keeps a session from before stamps existed while the password is the same", async () => {
    accountInDatabase({ role: "user" });

    expect(await checkAccount({ user })).toMatchObject({ ok: true });
  });
});

describe("startSession", () => {
  const request = (fail?: "regenerate" | "save") => {
    const fresh: Record<string, unknown> = {
      cookie: {},
      save: jest.fn((done: (err?: Error) => void) =>
        done(fail === "save" ? new Error("redis") : undefined),
      ),
    };
    const req = {
      session: {
        user: { id: "someone-else" },
        regenerate: jest.fn((done: (err?: Error) => void) => {
          if (fail === "regenerate") return done(new Error("redis"));
          req.session = fresh as never;
          done();
        }),
      },
    } as unknown as Request;
    return { req, fresh, old: req.session };
  };

  it("signs in under a new session id, stamped with the current password", async () => {
    const { req, fresh, old } = request();

    const account = { id: "u1", name: "Budi", role: "admin", passwordChangedAt: CHANGED } as const;
    await startSession(req, account);

    expect(old.regenerate).toHaveBeenCalled();
    // Not the name: a session of a device that never comes back would keep it for a month
    // after the account is deleted.
    expect(fresh.user).toEqual({ id: "u1", role: "admin" });
    expect(fresh.passwordStamp).toBe(CHANGED.getTime());
    expect(fresh.save).toHaveBeenCalled();
  });

  // Whoever finds the phone of an admin gets everybody's accounts with it.
  it.each([
    ["user", 30],
    ["admin", 1],
  ] as const)("lasts for as long as a %s stays away: %i days", async (role, days) => {
    const { req, fresh } = request();
    await startSession(req, { id: "u1", role });
    expect(fresh.cookie).toEqual({ maxAge: days * 24 * 60 * 60 * 1000 });
    // Nothing to extend for the next hour.
    expect(Date.now() - (fresh.extendedAt as number)).toBeLessThan(5000);
  });

  // Those from before kept it, for up to a month.
  it("takes the name out of an older session", async () => {
    accountInDatabase({ role: "user" });
    const old = { user: { id: "u1", username: "Budi", role: "user" } };
    expect(await checkAccount(old as never)).toEqual({ ok: true, user: { id: "u1", role: "user" } });
    expect(old.user).toEqual({ id: "u1", role: "user" });
  });

  it("makes a session that checkAccount accepts, also for a password never changed", async () => {
    const { req, fresh } = request();
    await startSession(req, { id: "u1" });
    accountInDatabase({ role: "user" });

    expect(await checkAccount(fresh as never)).toMatchObject({ ok: true });
  });

  it.each(["regenerate", "save"] as const)(
    "reports a session store that fails on %s",
    async (step) => {
      await expect(
        startSession(request(step).req, { id: "u1" }),
      ).rejects.toThrow("redis");
    },
  );
});
