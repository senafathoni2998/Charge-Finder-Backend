import bcrypt from "bcryptjs";

// What a password is compared with when there is no such account. It is the hash of nothing
// that anybody knows, and takes as long as the real ones, which cost 12 as well.
const NOBODYS_HASH = `$2b$12$${".".repeat(53)}`;

let lastTurn: Promise<unknown> = Promise.resolve();

/**
 * Whether this is the password with that hash. Leave the hash out when there is no account:
 * the answer is no, but it takes as long. Saying so at once would tell who has one.
 *
 * One at a time. The library works in blocks of 0.1 seconds on the thread that answers
 * everybody, and did one for each person signing in before it looked at anybody else. With
 * 60 of them at once the whole app stood still for 20 seconds.
 */
export const isPassword = (password: string, hash = NOBODYS_HASH): Promise<boolean> => {
  const turn = lastTurn.then(() => bcrypt.compare(password, hash));
  lastTurn = turn.catch(() => {});
  return turn;
};
