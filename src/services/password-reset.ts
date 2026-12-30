import { isObjectIdOrHexString } from "mongoose";

import { config } from "../config";
import User from "../models/user";
import type { Language } from "../utils/language";
import { canSendEmail, sendEmail } from "./email";

const jwt = require("jsonwebtoken");

// Without a password it is the first one that they choose.
type Account = { id: string; email: string; password?: string | null };

// Without the name of the account. Anybody can sign up with the address of somebody else,
// and what they fill in as a name would arrive there with ours under it.
const EMAILS: Record<Language, (link: string) => [subject: string, text: string]> = {
  id: (link) => [
    "Buat kata sandi baru untuk ChargeFinder",
    `Ada yang meminta kata sandi baru untuk akun ChargeFinder dengan email ini.

Buka tautan ini untuk membuatnya:
${link}

Tautannya berlaku 1 jam dan hanya bisa dipakai sekali.

Bukan Anda yang meminta? Abaikan email ini. Kata sandi Anda tidak berubah.
`,
  ],
  en: (link) => [
    "Choose a new password for ChargeFinder",
    `Somebody asked for a new password for the ChargeFinder account with this address.

Open this link to choose one:
${link}

It works for 1 hour, and only once.

Was it not you? Then ignore this email. Your password stays as it is.
`,
  ],
};

/**
 * What the link of an account is signed with.
 *
 * Nothing has to be stored that way. The password is part of it, so every link stops
 * working when it changes, by using one of them or in any other way. So is the address:
 * a link only proves that somebody can read what is sent there.
 */
const keyFor = ({ email, password }: Account) =>
  `${config.jwtSecret} ${email} ${password}`;

export const canSendResetLinks = () => Boolean(config.appUrl && canSendEmail());

export const sendResetLink = (account: Account, language: Language) => {
  const link = new URL("/reset-password", config.appUrl);
  // Behind the #. A browser does not send that part to any server.
  link.hash = jwt.sign({}, keyFor(account), { subject: account.id, expiresIn: "1h" });
  return sendEmail(account.email, ...EMAILS[language](link.href));
};

/** The account that a link is for, or null when the link does not work (any more). */
export const findByResetToken = async (token: string) => {
  let id: unknown;
  try {
    // Says whose it would be. Only the signature proves it, and checking that takes the
    // account.
    id = jwt.decode(token)?.sub;
  } catch {
    // Not a token at all.
  }
  const account = isObjectIdOrHexString(id) ? await User.findById(id) : null;
  if (!account) return null;
  try {
    jwt.verify(token, keyFor(account), { algorithms: ["HS256"] });
    return account;
  } catch {
    return null;
  }
};
