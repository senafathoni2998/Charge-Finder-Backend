import type { Request } from "express";

import { config } from "../config";
import { addressOf, createRateLimitMiddleware } from "./rateLimit";

export const emailOf = (req: Request) =>
  (req.body as { email?: unknown } | undefined)?.email;

const withAddress = (email: string, req: Request) => `${email} ${addressOf(req)}`;

// Whoever knows the password is not guessing. The other answers never got to compare one.
const wrongPassword = (status: number) => status === 401;

// A few guesses at one account. Counted by address as well, or a stranger who keeps
// guessing keeps the owner out too.
export const loginRateLimit = createRateLimitMiddleware({
  windowMs: config.rateLimit.signupWindowMs,
  max: config.rateLimit.signupMax,
  keyPrefix: "login",
  together: true,
  failClosed: true,
  identityFrom: (req) => {
    const email = emailOf(req);
    return typeof email === "string" ? withAddress(email, req) : undefined;
  },
  countOnly: wrongPassword,
});

// The same account from everywhere together, because there are people with many
// addresses. Somebody who has 20 of them can keep the owner out with this one, for as long
// as the window lasts. Without it they could keep guessing.
export const loginAccountRateLimit = createRateLimitMiddleware({
  windowMs: config.rateLimit.signupWindowMs,
  max: 20 * config.rateLimit.signupMax,
  keyPrefix: "login-account",
  together: true,
  failClosed: true,
  identityFrom: emailOf,
  countOnly: wrongPassword,
});

// One address for all accounts together, or somebody with a list of accounts gets a few
// guesses at each of them. Everybody on the same mobile network can share one address, so
// this allows more, and whoever gets in is not counted.
export const loginAddressRateLimit = createRateLimitMiddleware({
  windowMs: config.rateLimit.signupWindowMs,
  max: 20 * config.rateLimit.signupMax,
  keyPrefix: "login-address",
  failClosed: true,
  identityFrom: addressOf,
  countOnly: wrongPassword,
});

/**
 * Lets an account start over, for when it has a new password. The guesses were at the old
 * one, and would keep its owner out until the window has passed.
 *
 * Another address that guessed too often still has to wait, because nothing knows which
 * those were. So does an address that guessed too often at all accounts together, or
 * somebody could start over with an account of their own.
 */
export const forgetWrongPasswords = async (email: string, req: Request) => {
  await loginRateLimit.forget(withAddress(email, req));
  await loginAccountRateLimit.forget(email);
};
