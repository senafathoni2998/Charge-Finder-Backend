import { Request, Response, NextFunction } from "express";

import User from "../models/user";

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
 * rather than "eventually".
 */
export async function authMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
) {
  if (req.method === "OPTIONS") {
    return next();
  }

  if (!req.session || !req.session.user) {
    return res.status(401).json({ message: "Unauthorized" });
  }

  const sessionUser = req.session.user;

  type AccountSnapshot = { role?: "admin" | "user"; status?: string };
  let account: AccountSnapshot | null = null;
  try {
    account = (await User.findById(sessionUser.id)
      .select({ role: 1, status: 1 })
      .lean()) as AccountSnapshot | null;
  } catch (err) {
    return res.status(503).json({ message: "Authentication check failed." });
  }

  if (!account) {
    // The account was deleted while the cookie was still valid.
    return res.status(401).json({ message: "Unauthorized" });
  }

  if (account.status === "suspended") {
    return res.status(403).json({ message: "This account is suspended." });
  }

  // Role comes from the database, not the login-time snapshot, so a demotion
  // applies to the very next request.
  req.user = { ...sessionUser, role: account.role ?? sessionUser.role };
  next();
}

export function adminMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
) {
  if (req.method === "OPTIONS") {
    return next();
  }

  const user = req.user ?? req.session?.user;
  if (!user) {
    return res.status(401).json({ message: "Unauthorized" });
  }

  if (user.role !== "admin") {
    return res.status(403).json({ message: "Forbidden" });
  }

  req.user = user;
  next();
}
