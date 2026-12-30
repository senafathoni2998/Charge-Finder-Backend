import type { Request, Response } from "express";

import { config } from "../config";
import { logger } from "../logger";
import { startSession } from "../services/account-session";
import {
  BACK_WITHIN_MS,
  canSignInWithGoogle,
  googleErrand,
  whoCameBack,
} from "../services/google";
import { accountForGoogle, type Refusal } from "../services/google-sign-in";

/** A page of the app itself, or the first one. Never another site. */
const pageOfTheApp = (next: unknown) =>
  typeof next === "string" && next.length <= 500 && /^\/(?![/\\])[^\\\s]*$/.test(next)
    ? next
    : "/";

/** Shows a page of the app. These two addresses are opened by the browser, not by a page. */
const show = (res: Response, path: string, query: Record<string, string>) => {
  const address = new URL(path, config.appUrl);
  address.search = new URLSearchParams(query).toString();
  res.redirect(303, address.href);
};

/**
 * Says which ways in this server has, besides a password
 *
 * @purpose Public endpoint, so that the app offers no button that leads nowhere
 */
const getOptions = (_req: Request, res: Response) => {
  res.set("Cache-Control", "private, max-age=300");
  res.status(200).json({ google: canSignInWithGoogle() });
};

/**
 * Sends somebody to Google to say who they are
 *
 * @purpose Public address behind the button in the app
 * @query next - Where in the app they were going
 */
const beginWithGoogle = async (req: Request, res: Response) => {
  const next = pageOfTheApp(req.query.next);
  const { session } = req;
  try {
    if (!canSignInWithGoogle()) throw new Error("Signing in with Google is not set up");
    // Redis is away, so nothing can be remembered until they are back.
    if (!session) throw new Error("There is no session to remember this in");
    const { errand, address } = googleErrand(next);
    session.google = errand;
    if (!session.user) session.cookie.maxAge = BACK_WITHIN_MS;
    await new Promise<void>((resolve, reject) => {
      session.save((err) => (err ? reject(err) : resolve()));
    });
    res.redirect(303, address);
  } catch (err) {
    logger.warn({ err }, "Nobody can go to Google to sign in");
    show(res, "/login", { google: "failed", next });
  }
};

/**
 * Signs in whoever comes back from Google
 *
 * @purpose Public address that Google sends people back to
 * @security Only for the browser that was sent there, only once, and for ten minutes
 * @query state, code - From Google. Or error, when they changed their mind
 */
const returnFromGoogle = async (req: Request, res: Response) => {
  const errand = req.session?.google;
  const next = errand?.next ?? "/";
  const refuse = (why: Refusal | "failed" | "cancelled" | "lost") =>
    show(res, "/login", { google: why, next });

  const { state, code, error } = req.query;
  if (!errand) return refuse("lost");
  // For another tab, or made up. What this browser is waiting for can still come.
  if (state !== errand.state) return refuse("failed");
  delete req.session.google;
  if (Date.now() - errand.startedAt > BACK_WITHIN_MS) return refuse("lost");
  if (error === "access_denied") return refuse("cancelled");
  if (typeof code !== "string") return refuse("failed");

  try {
    const who = await whoCameBack(code, errand);
    if (!who) return refuse("unverified");
    const found = await accountForGoogle(who);
    if ("refusal" in found) return refuse(found.refusal);

    await startSession(req, found.account);
    show(res, "/login/google", { next, ...(found.lostPassword && { password: "gone" }) });
  } catch (err) {
    logger.error({ err }, "Signing in with Google failed");
    refuse("failed");
  }
};

export { getOptions, beginWithGoogle, returnFromGoogle };
