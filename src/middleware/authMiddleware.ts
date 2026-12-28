import { Request, Response, NextFunction } from "express";

import { checkAccount } from "../services/account-session";

/**
 * Authenticates the session AND re-checks the account behind it.
 *
 * The session used to be the whole story: role and identity were frozen into the
 * cookie at login and never revisited. That meant a demoted admin kept admin
 * rights until their 24h cookie expired, a deleted user kept creating records,
 * and suspension did nothing whatsoever.
 *
 * The cost is one index-covered _id lookup per authenticated request. At this
 * scale that is negligible, and it is what makes revocation take effect now
 * rather than "eventually". The check itself lives in services/account-session.
 */
export async function authMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
) {
  if (req.method === "OPTIONS") {
    return next();
  }

  const check = await checkAccount(req.session);
  if (!check.ok) {
    return res.status(check.status).json({ message: check.message });
  }

  req.user = check.user;
  next();
}

/**
 * For pages that anyone may read, but that show a little more to their owner.
 *
 * A session that no longer counts makes the visitor a guest instead of an error,
 * and so does a database that cannot answer: showing less is always safe here.
 */
export async function optionalAuthMiddleware(
  req: Request,
  _res: Response,
  next: NextFunction
) {
  const check = await checkAccount(req.session);
  if (check.ok) {
    req.user = check.user;
  }
  next();
}

/**
 * Runs after authMiddleware, and believes only what that read from the database.
 * The session still says "admin" for someone who was demoted this morning.
 */
export function adminMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
) {
  if (req.method === "OPTIONS") {
    return next();
  }

  const { user } = req;
  if (!user) {
    return res.status(401).json({ message: "Unauthorized" });
  }

  if (user.role !== "admin") {
    return res.status(403).json({ message: "Forbidden" });
  }

  next();
}
