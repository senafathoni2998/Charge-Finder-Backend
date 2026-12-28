import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import bcrypt from "bcryptjs";
import express from "express";
import session from "express-session";

import { createFakeLimiterClient } from "../middleware/__tests__/fakeLimiterClient";

// Everything between a request and the database. Only Redis and the mailbox are not real.
const mockRedis = createFakeLimiterClient();
jest.mock("../session/redis", () => ({
  ...jest.requireActual("../session/redis"),
  limiterClient: mockRedis,
}));

// It loads a package that jest cannot read. Nobody sends a photo here.
jest.mock("../middleware/fileUpload", () => ({
  fileUpload: { single: () => (_req: unknown, _res: unknown, next: () => void) => next() },
}));

const mockMails: string[] = [];
jest.mock("../services/email", () => ({
  canSendEmail: () => true,
  sendEmail: async (_to: string, _subject: string, text: string) => {
    mockMails.push(text);
  },
}));

import { config } from "../config";
import { logger } from "../logger";
import { sendResetLink } from "../services/password-reset";
import { makeUser, useTestDatabase } from "./helpers";

useTestDatabase();

const LIMIT = config.rateLimit.signupMax;
const EMAIL = "rina@example.test";
const OLD = "rahasia-lama1";
const NEW = "rahasia-baru2";
const HOME = "198.51.100.1";

let server: Server;

beforeAll(async () => {
  const app = express();
  app.set("trust proxy", 1);
  app.use(express.json());
  app.use(session({ secret: "test", resave: false, saveUninitialized: false }));
  app.use("/api/auth", require("../routes/auth-routes"));
  app.use(require("../middleware/error-handler").errorHandler);
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

let account: Awaited<ReturnType<typeof makeUser>>;

beforeEach(async () => {
  mockRedis.counts.clear();
  mockRedis.isReady = true;
  jest.replaceProperty(config, "appUrl", "https://app.test");
  account = await makeUser({ email: EMAIL, password: await bcrypt.hash(OLD, 4) });
});

afterEach(() => jest.restoreAllMocks());

const post = async (path: string, body: object, from: string) => {
  const { port } = server.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${port}/api/auth${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": from },
    body: JSON.stringify(body),
  });
  return response.status;
};

const signIn = (password: string, from = HOME) =>
  post("/login", { email: EMAIL, password }, from);

const guessTooOften = async (from: string) => {
  for (let i = 0; i < LIMIT; i += 1) {
    expect(await signIn("tebakan", from)).toBe(401);
  }
};

const newToken = async () => {
  await sendResetLink(account, "id");
  return /#(\S+)/.exec(mockMails[mockMails.length - 1])![1];
};

const reset = (token: string) =>
  post("/reset-password", { token, password: NEW }, HOME);

// "Wrong" came after 280 ms for an account, and after 5 ms without one.
it("does not let the time that it takes tell who has an account", async () => {
  const compare = jest.spyOn(bcrypt, "compare");
  const known = { email: "budi@example.test", password: OLD };
  expect(await post("/signup", { ...known, name: "Budi" }, HOME)).toBe(201);

  for (const email of [known.email, "siapa@example.test"]) {
    expect(await post("/login", { email, password: "tebakan" }, HOME)).toBe(401);
  }

  const [hash, nobodys] = compare.mock.calls.map((call) => call[1]);
  // It starts with what it costs. One that is too short is refused at once.
  expect(nobodys.slice(0, 7)).toBe(hash.slice(0, 7));
  expect(nobodys).toHaveLength(hash.length);
});

// Too many wrong passwords is what brings most people to the link in the first place.
describe("a new password after too many wrong ones", () => {
  // It signed them in on the device with the link. Every other one was kept out for the
  // rest of the hour, by guesses at a password that was gone.
  it("lets its owner in at once", async () => {
    await guessTooOften(HOME);
    expect(await signIn(OLD)).toBe(429);

    expect(await reset(await newToken())).toBe(200);

    expect(await signIn(NEW)).toBe(200);
  });

  it("does so too when they came from everywhere", async () => {
    for (let i = 1; i <= 20; i += 1) await guessTooOften(`192.0.2.${i}`);
    expect(await signIn(OLD)).toBe(429);

    expect(await reset(await newToken())).toBe(200);

    expect(await signIn(NEW)).toBe(200);
  });

  // Or whoever is guessing could go on.
  it("has to be set for that, with a link that works", async () => {
    await guessTooOften(HOME);
    const [head, body] = (await newToken()).split(".");

    expect(await reset(`${head}.${body}.x`)).toBe(422);

    expect(await signIn(OLD)).toBe(429);
  });

  it("leaves the other accounts at the same address as they are", async () => {
    await makeUser({ email: "budi@example.test", password: await bcrypt.hash(OLD, 4) });
    const budi = (password: string) =>
      post("/login", { email: "budi@example.test", password }, HOME);
    for (let i = 0; i < LIMIT; i += 1) await budi("tebakan");

    expect(await reset(await newToken())).toBe(200);

    expect(await budi(OLD)).toBe(429);
  });

  it("is set all the same when Redis is gone by then", async () => {
    const token = await newToken();
    const warn = jest.spyOn(logger, "warn");
    jest.spyOn(mockRedis, "del").mockRejectedValue(new Error("gone"));

    expect(await reset(token)).toBe(200);

    expect(warn).toHaveBeenCalled();
    expect(await signIn(NEW)).toBe(200);
  });
});
