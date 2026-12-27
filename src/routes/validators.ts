import { check } from "express-validator";

/**
 * A database id in a request: 24 hexadecimal characters, as text.
 *
 * "Not empty" also let `{ "$ne": null }` through, which the database reads as "any
 * station", so a ticket was sold for a station nobody had picked. isMongoId alone
 * is not enough either: the library looks inside a list, so `[id]` and `[]` pass.
 */
export const idField = (name: string) => check(name).isString().isMongoId();

/**
 * An email address, written the way it is stored: one spelling per mailbox.
 *
 * It has to be text for the same reason. The database reads `["a@b.id"]` as "one of
 * these", so a sign-in with a list went through without counting as a guess.
 */
export const emailField = () =>
  check("email").isString().normalizeEmail().isEmail();
