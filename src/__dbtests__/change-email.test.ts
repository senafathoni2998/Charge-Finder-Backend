import bcrypt from "bcryptjs";

import { login } from "../controllers/auth-controllers";
import { emailUpdate } from "../controllers/profile-controllers";
import User from "../models/user";
import { DEMO_USER } from "../startup/data/demo-data";
import { call, makeUser, useTestDatabase } from "./helpers";

useTestDatabase();

const PASSWORD = "secret1";
let hash: string;
beforeAll(async () => {
  hash = await bcrypt.hash(PASSWORD, 4);
});

const makeAccount = (over: object = {}) => makeUser({ password: hash, ...over });
type Account = Awaited<ReturnType<typeof makeUser>>;

const change = (user: Account, email: string, currentPassword = PASSWORD) =>
  call(emailUpdate, { user, session: { user: { id: user.id } }, body: { email, currentPassword } });
const signIn = async (email: string) => {
  const session = {
    cookie: {},
    regenerate: (done: () => void) => done(),
    save: (done: () => void) => done(),
  };
  return (await call(login, { session, body: { email, password: PASSWORD } })).status;
};

describe("changing the address of an account", () => {
  it("lets somebody sign in with the new one, and not with the old", async () => {
    const user = await makeAccount();
    expect(await change(user, "new@example.test")).toEqual({
      status: 200,
      body: { message: "Email updated successfully!", email: "new@example.test" },
    });
    expect(await signIn("new@example.test")).toBe(200);
    expect(await signIn(user.email)).toBe(401);
  });

  // Whoever finds a phone that is still signed in could take the account over.
  it("needs the password", async () => {
    const user = await makeAccount();
    expect(await change(user, "new@example.test", "wrong")).toEqual({
      status: 401,
      body: { message: "Current password is incorrect." },
    });
    expect((await User.findById(user._id).lean())?.email).toBe(user.email);
  });

  it("does not take that of somebody else, also when both want it at once", async () => {
    const [user, other] = [await makeAccount(), await makeAccount()];
    expect(await change(user, other.email)).toEqual({
      status: 422,
      body: { message: "Email is already in use." },
    });
    const answers = await Promise.all([user, other].map((one) => change(one, "both@example.test")));
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 422]);
    expect(await User.countDocuments({ email: "both@example.test" })).toBe(1);
  });

  it("is fine with the one it has", async () => {
    const user = await makeAccount();
    expect((await change(user, user.email)).status).toBe(200);
  });

  // Everybody can sign in on it, and the next start of the server would make another one.
  it("is not for the example account", async () => {
    const user = await makeAccount({ email: DEMO_USER.email });
    expect(await change(user, "mine@example.test")).toEqual({
      status: 403,
      body: { message: "The example account keeps its address." },
    });
  });
});
