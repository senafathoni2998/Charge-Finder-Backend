import { config } from "../config";
import User from "../models/user";
import { storedEmail } from "../routes/validators";
import { DEMO_USER } from "../startup/data/demo-data";
import { isDuplicateKeyError } from "../utils/duplicate-key";
import type { GoogleAccount } from "./google";
import { forgetDevices } from "./push/push";

/** Why somebody whom Google knows cannot come in. The page has a sentence for each. */
export type Refusal = "unverified" | "known" | "closed" | "suspended";

type Found =
  | { account: InstanceType<typeof User>; lostPassword?: true }
  | { refusal: Refusal };

const letIn = (account: InstanceType<typeof User>): Found =>
  account.status === "suspended" ? { refusal: "suspended" } : { account };

/**
 * Finds the account of somebody who came back from Google, or makes one.
 *
 * Nobody checks an address when somebody signs up with a password. So whoever made the
 * account that has this address may not be its owner, and could be waiting inside. The
 * owner gets it, and what opened it before does not open it any more, unless the address
 * was proven already. The same happens with a link for a new password.
 */
export const accountForGoogle = async (who: GoogleAccount): Promise<Found> => {
  const linked = await User.findOne({ googleId: who.id });
  if (linked) return letIn(linked);

  const email = await storedEmail(who.email);
  // We leave out what does not matter at some mail services. Unless Google runs the
  // mailbox itself, that makes it an address that it has not seen any proof of.
  const isTheSame = who.isTheirs || email === who.email.toLowerCase();
  if (!email || !isTheSame) return { refusal: "unverified" };

  const known = await User.findOne({ email }).select("+googleId +emailProvenAt");
  if (known) {
    // Everybody shares the example account, and its address is at a domain of others.
    if (!who.isTheirs || known.email === DEMO_USER.email) return { refusal: "known" };
    if (known.status === "suspended") return { refusal: "suspended" };

    const isProven = Boolean(known.emailProvenAt) && !known.googleId;
    const now = new Date();
    const account = await User.findOneAndUpdate(
      // Not when it got another address since we looked.
      { _id: known._id, email },
      isProven
        ? { $set: { googleId: who.id } }
        : {
            $set: { googleId: who.id, emailProvenAt: now, passwordChangedAt: now },
            $unset: { password: 1 },
          },
      { returnDocument: "after" },
    );
    if (!account) throw new Error("The account changed while somebody signed in to it");
    if (isProven) return letIn(account);
    await forgetDevices(account.id);
    return { account, ...(known.password && { lostPassword: true as const }) };
  }

  if (config.disableSignup) return { refusal: "closed" };
  try {
    const account = await User.create({
      name: who.name || email.split("@")[0],
      email,
      googleId: who.id,
      region: "",
      role: "user",
      // Elsewhere it may have got another owner since they showed it to Google.
      ...(who.isTheirs && { emailProvenAt: new Date() }),
    });
    return { account };
  } catch (err) {
    // Pressed twice: the other one has made it by now.
    const other = isDuplicateKeyError(err) && (await User.findOne({ googleId: who.id }));
    if (other) return letIn(other);
    throw err;
  }
};
