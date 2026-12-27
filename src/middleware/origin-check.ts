import type { NextFunction, Request, Response } from "express";

import { isAllowedOrigin } from "../utils/origins";

const READ_ONLY_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Refuses changes that another website asks for.
 *
 * CORS only keeps the other site from READING the answer. A plain HTML form is
 * sent anyway, with the person's session cookie attached (SameSite=None in
 * production, because the app and this API live on different sites), and that was
 * enough to create an admin account from any page an admin happened to open.
 *
 * Browsers always name the origin of such a request, and send "null" when they
 * hide it. No Origin at all means the caller is not a browser, so there is no
 * borrowed cookie to protect.
 */
export const rejectForeignOrigin = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const { origin } = req.headers;

  if (
    READ_ONLY_METHODS.has(req.method) ||
    origin === undefined ||
    isAllowedOrigin(origin)
  ) {
    return next();
  }

  return res.status(403).json({ message: "Origin not allowed" });
};
