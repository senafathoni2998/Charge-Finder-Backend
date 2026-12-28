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

/** The same for an address from somewhere else. Null when it is none. */
export const storedEmail = async (email: string): Promise<string | null> => {
  const body = { email };
  const result = await emailField().run({ body });
  return result.isEmpty() ? body.email : null;
};

/** A number, also as text, but not in a list: the library looks inside that too. */
export const numberField = (name: string, min: number, max?: number) =>
  check(name).not().isArray().isFloat({ min, max }).toFloat();

export const connectorTypeField = (name: string) =>
  check(name).isString().isIn(["CCS2", "Type2", "CHAdeMO"]);
