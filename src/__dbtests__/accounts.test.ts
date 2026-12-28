import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import express from "express";

import { createUser, updateUser } from "../controllers/admin-controllers";
import { createAdmin, signup } from "../controllers/auth-controllers";
import { profileUpdate } from "../controllers/profile-controllers";
import { errorHandler } from "../middleware/error-handler";
import User from "../models/user";
import { ensureAdminUser } from "../startup/ensure-admin";
import { afterNextRead, call, makeUser, useTestDatabase } from "./helpers";

useTestDatabase();
afterEach(() => jest.restoreAllMocks());

const ACCOUNT = { name: "Budi", email: "budi@example.test", password: "rahasia1" };

// Both look whether the address is free, and only then either of them saves.
describe("two people taking one address at the same moment", () => {
  const takenMeanwhile = () =>
    afterNextRead(User, "findOne", () => makeUser({ email: ACCOUNT.email }));

  it.each([
    ["signing up", signup, "User exists already, please login instead."],
    ["adding an admin", createAdmin, "User exists already."],
    ["adding somebody as admin", createUser, "User exists already."],
  ] as const)("says so when %s", async (_what, handler, message) => {
    takenMeanwhile();
    expect(await call(handler, { body: ACCOUNT })).toEqual({ status: 422, body: { message } });
    expect(await User.countDocuments({ email: ACCOUNT.email })).toBe(1);
  });

  it("says so when changing somebody's address", async () => {
    const user = await makeUser();
    takenMeanwhile();
    expect(
      await call(updateUser, { params: { userId: user.id }, body: { email: ACCOUNT.email } }),
    ).toEqual({ status: 422, body: { message: "Email is already in use." } });
  });
});

const FOLDER = path.join("uploads", "images", "test");
const picture = (name: string) => {
  mkdirSync(FOLDER, { recursive: true });
  const file = path.join(FOLDER, name);
  writeFileSync(file, "picture");
  return { path: file, destination: FOLDER, filename: name };
};

// The account was there, and could sign in a moment later. Its picture was deleted along
// with the request that failed.
it("keeps the picture of an account that was made but could not be signed in", async () => {
  const file = picture("new.png");
  const app = express();
  app.use((req, _res, next) => {
    Object.assign(req, { file, body: ACCOUNT });
    next();
  });
  // There is no session here to sign in with.
  app.use(signup, errorHandler);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  const { status } = await fetch(`http://127.0.0.1:${port}/`);
  server.closeAllConnections();
  server.close();

  expect(status).toBe(500);
  expect(await User.findOne({ email: ACCOUNT.email }).lean()).toMatchObject({
    image: "uploads/images/test/new.png",
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(existsSync(file.path)).toBe(true);
});

describe("changing one's picture", () => {
  it("deletes the one before it", async () => {
    const before = picture("before.png");
    const user = await makeUser({ image: "uploads/images/test/before.png" });
    const file = picture("after.png");

    expect((await call(profileUpdate, { user, file })).status).toBe(200);
    expect(await User.findById(user._id).lean()).toMatchObject({
      image: "uploads/images/test/after.png",
    });
    expect([existsSync(before.path), existsSync(file.path)]).toEqual([false, true]);
  });

  // It was saved, and answered 500 all the same.
  it("works when the one before it is gone already", async () => {
    const user = await makeUser({ image: "uploads/images/test/gone.png" });
    expect((await call(profileUpdate, { user, file: picture("a.png") })).status).toBe(200);
    expect(
      (await call(updateUser, { params: { userId: user.id }, file: picture("b.png") })).status,
    ).toBe(200);
  });
});

describe("the region", () => {
  it("can be emptied by oneself", async () => {
    const user = await makeUser({ region: "Jakarta" });
    expect((await call(profileUpdate, { user, body: { name: "Budi", region: "" } })).status).toBe(200);
    expect(await User.findById(user._id).lean()).toMatchObject({ name: "Budi", region: "" });
  });

  it("stays when it is left out", async () => {
    const user = await makeUser({ region: "Jakarta" });
    await call(profileUpdate, { user, body: { name: "Budi" } });
    expect(await User.findById(user._id).lean()).toMatchObject({ region: "Jakarta" });
  });
});

describe("the first admin", () => {
  const start = async (email: string) => {
    process.env.ADMIN_EMAIL = email;
    process.env.ADMIN_PASSWORD = "rahasia1";
    await ensureAdminUser();
    delete process.env.ADMIN_EMAIL;
    delete process.env.ADMIN_PASSWORD;
    return (await User.find({ role: "admin" }).lean()).map((user) => user.email);
  };

  // Signing in looks for one spelling of an address, so an admin under another one
  // could never sign in.
  it("is stored the way signing in looks for it", async () => {
    expect(await start("Budi.Admin@Gmail.com")).toEqual(["budiadmin@gmail.com"]);
  });

  it("is the account that was there already, however the address was written", async () => {
    await makeUser({ email: "budi@example.test" });
    expect(await start(" Budi@Example.test ")).toEqual(["budi@example.test"]);
  });

  it("is not made from something that is no address", async () => {
    expect(await start("admin")).toEqual([]);
  });
});
