import type { Request } from "express";
import type { SessionData } from "express-session";

import { logger } from "../logger";
import User from "../models/user";

type SessionUser = NonNullable<SessionData["user"]>;

export type AccountCheck =
  | { ok: true; user: SessionUser }
  | { ok: false; status: 401 | 403 | 503; message: string };

const SIGNED_OUT: AccountCheck = {
  ok: false,
  status: 401,
  message: "Unauthorized",
};

const NOT_CHECKED: AccountCheck = {
  ok: false,
  status: 503,
  message: "Authentication check failed.",
};

/**
 * Marks which password a session was started with.
 *
 * Only ever compared for equality, never for "older than". Someone who signs in
 * with the old password while it is being changed gets a session that is newer
 * than the change, and two servers do not agree on the time to the millisecond.
 * An account whose password never changed is 0, and so is a session from before
 * this field existed: it keeps working until the password does change.
 */
const stampOf = (passwordChangedAt?: Date | null) =>
  passwordChangedAt ? passwordChangedAt.getTime() : 0;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** How long somebody can stay away without having to sign in again. */
export const maxAgeFor = (role: SessionUser["role"]) =>
  role === "admin" ? DAY_MS : 30 * DAY_MS;

const extend = (session: Partial<SessionData>, role: SessionUser["role"]) => {
  if (!session.cookie) return;
  session.extendedAt = Date.now();
  session.cookie.maxAge = maxAgeFor(role);
};

/**
 * Starts the time of a session over while somebody uses it, once an hour.
 *
 * Not with every answer, as the session library can do by itself. An answer that took a
 * while would put the cookie of a session back that has ended meanwhile, in place of the
 * one from signing in again.
 */
const keepGoing = (session: Partial<SessionData>, role: SessionUser["role"]) => {
  const isOld = Date.now() - (session.extendedAt ?? 0) >= HOUR_MS;
  // They became an admin, or are no longer one.
  const isOther = session.cookie?.originalMaxAge !== maxAgeFor(role);
  if (isOld || isOther) extend(session, role);
};

/**
 * Decides whether a session still speaks for an account, by asking the database.
 *
 * Every way in uses this one check: the signed-in API, the public pages that show
 * a little more to their owner, and the WebSocket, which no Express middleware
 * ever sees. The cost is one _id lookup.
 */
export const checkAccount = async (
  session?: Partial<SessionData> | null,
): Promise<AccountCheck> => {
  // Every request has a session, unless Redis could not be asked for it.
  if (!session) {
    return NOT_CHECKED;
  }

  const sessionUser = session.user;
  if (!sessionUser) {
    return SIGNED_OUT;
  }

  type AccountSnapshot = {
    role?: "admin" | "user";
    status?: string;
    passwordChangedAt?: Date | null;
  };
  let account: AccountSnapshot | null;
  try {
    account = (await User.findById(sessionUser.id)
      .select({ role: 1, status: 1, passwordChangedAt: 1 })
      .lean()) as AccountSnapshot | null;
  } catch {
    return NOT_CHECKED;
  }

  if (
    // The account was deleted while the cookie was still valid.
    !account ||
    stampOf(account.passwordChangedAt) !== (session.passwordStamp ?? 0)
  ) {
    return SIGNED_OUT;
  }

  if (account.status === "suspended") {
    return { ok: false, status: 403, message: "This account is suspended." };
  }

  // Role comes from the database, not the login-time snapshot, so a demotion
  // applies to the very next request.
  const user = { id: sessionUser.id, role: account.role ?? sessionUser.role };
  // A session from before January 2027 has the name in it as well. See startSession.
  if ("username" in sessionUser) session.user = user;
  keepGoing(session, user.role);
  return { ok: true, user };
};

type SignedInAccount = {
  id: string;
  role?: "admin" | "user" | null;
  passwordChangedAt?: Date | null;
};

/** Signs an account in on this device, under a new session id. */
export const startSession = async (
  req: Pick<Request, "session">,
  account: SignedInAccount,
): Promise<void> => {
  await new Promise<void>((resolve, reject) => {
    req.session.regenerate((err) => (err ? reject(err) : resolve()));
  });

  const role = account.role ?? "user";
  // Not the name. Nothing asks for it, and it would outlive the account in here.
  req.session.user = { id: account.id, role };
  extend(req.session, role);
  req.session.passwordStamp = stampOf(account.passwordChangedAt);

  await new Promise<void>((resolve, reject) => {
    req.session.save((err) => (err ? reject(err) : resolve()));
  });
};

/**
 * Keeps the person who just changed their own password signed in on this device.
 *
 * The new session id also makes a stolen copy of the old cookie useless. The new
 * password is already saved by now, so a session store that fails here costs one
 * more sign-in. It must not turn the change into an error: "failed, try again"
 * would send them back with a password that no longer works.
 */
export const keepSignedIn = async (
  req: Pick<Request, "session">,
  account: SignedInAccount,
): Promise<void> => {
  try {
    await startSession(req, account);
  } catch (err) {
    logger.warn({ err }, "Password changed, but its new session was not saved");
  }
};
