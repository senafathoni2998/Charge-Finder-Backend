import { once } from "events";
import http from "http";
import type { AddressInfo } from "net";
import express, { type Request, type Response } from "express";
import { validationResult } from "express-validator";

import { createFakeLimiterClient } from "../../middleware/__tests__/fakeLimiterClient";

// The real routes with their real limits. Only Redis, and what comes after the
// limits, is replaced.
const mockRedis = createFakeLimiterClient();
jest.mock("../../session/redis", () => ({ limiterClient: mockRedis }));

const PASSWORD = "rahasia";
const mockAnswer = async (req: Request, res: Response) => {
  if (req.get("x-hangs-up")) await new Promise((resolve) => res.once("close", resolve));
  if (!validationResult(req).isEmpty()) return res.sendStatus(422);
  const { password } = req.body;
  return res.sendStatus(password && password !== PASSWORD ? 401 : 200);
};
jest.mock("../../controllers/auth-controllers", () => ({
  createAdmin: jest.fn(),
  forgotPassword: (req: Request, res: Response) => mockAnswer(req, res),
  getSession: jest.fn(),
  login: (req: Request, res: Response) => mockAnswer(req, res),
  logout: jest.fn(),
  resetPassword: (req: Request, res: Response) => mockAnswer(req, res),
  signup: (req: Request, res: Response) => mockAnswer(req, res),
}));

jest.mock("../../controllers/profile-controllers", () => ({
  deleteOwnAccount: (req: Request, res: Response) => mockAnswer(req, res),
  emailUpdate: (req: Request, res: Response) => mockAnswer(req, res),
  getOwnData: (_req: Request, res: Response) => res.sendStatus(200),
  getChargingHistory: jest.fn(),
  getProfile: jest.fn(),
  passwordUpdate: (req: Request, res: Response) => mockAnswer(req, res),
  profileUpdate: jest.fn(),
}));

const mockPass = (_req: Request, _res: Response, next: () => void) => next();
jest.mock("../../middleware/authMiddleware", () => ({
  adminMiddleware: jest.fn(),
  authMiddleware: jest.fn(),
}));
jest.mock("../../middleware/fileUpload", () => ({
  fileUpload: {
    single: () => (req: Request, res: Response, next: () => void) =>
      mockPass(req, res, next),
  },
}));

import { config } from "../../config";
import { forgetWrongPasswords } from "../../middleware/loginRateLimit";

const LIMIT = config.rateLimit.signupMax;
const HOME = "198.51.100.1";
const CAFE = "198.51.100.2";
const CLOUDFLARE = "172.68.10.20";

let server: http.Server;

beforeAll(async () => {
  const app = express();
  app.set("trust proxy", 1);
  app.use(express.json());
  app.use((req, _res, next) => {
    const id = req.get("x-signed-in-as");
    const passwordStamp = Number(req.get("x-password-stamp") ?? 0);
    // Without Redis a request has no session at all.
    if (!req.get("x-without-session")) {
      (req as { session?: unknown }).session = id ? { user: { id }, passwordStamp } : {};
    }
    next();
  });
  app.use(require("../auth-routes"));
  app.use((req, _res, next) => {
    req.user = req.session.user;
    next();
  });
  // Where app.ts has it. An address that the limiter does not know counts differently.
  app.use("/api/profile", require("../profile-routes"));
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
});

afterAll(async () => {
  // A request that never got an answer would keep the whole run waiting.
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => mockRedis.counts.clear());

type Sender = {
  from: string;
  /** For whom Cloudflare calls. */
  visitor?: string;
  signedInAs?: string;
  passwordStamp?: number;
};

const send = async (
  method: string,
  path: string,
  body: object | undefined,
  { from, visitor, signedInAs, passwordStamp }: Sender,
) => {
  const { port } = server.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": from,
      ...(visitor ? { "cf-connecting-ip": visitor } : {}),
      ...(signedInAs ? { "x-signed-in-as": signedInAs } : {}),
      ...(passwordStamp ? { "x-password-stamp": String(passwordStamp) } : {}),
    },
    body: JSON.stringify(body),
  });
  return response.status;
};

const post = (path: string, body: object, sender: Sender) =>
  send("POST", path, body, sender);

const signUp = (options: { from: string; signedInAs?: string }) =>
  post(
    "/signup",
    { name: "Budi", email: "budi@example.com", password: PASSWORD },
    options,
  );

const signIn = (email: unknown, from: string) =>
  post("/login", { email, password: PASSWORD }, { from });

const guess = (email: unknown, from: string) =>
  post("/login", { email, password: "tebakan" }, { from });

/** Sends a password, and is gone before the answer comes. */
const signInAndHangUp = async (email: string, password: string, from: string) => {
  const { port } = server.address() as AddressInfo;
  const request = http.request({
    port,
    host: "127.0.0.1",
    method: "POST",
    path: "/login",
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": from,
      "x-hangs-up": "yes",
    },
  });
  request.on("error", () => {});
  request.end(JSON.stringify({ email, password }));
  const [, res] = await once(server, "request");
  // Long enough to be counted.
  await new Promise((resolve) => setTimeout(resolve, 30));
  request.destroy();
  await once(res, "close");
  await new Promise((resolve) => setTimeout(resolve, 30));
};

// Redis can come back between the moment that a request looks for its session and now.
// Signing up made the account then, and answered that it had failed.
describe("without a session to sign in with", () => {
  it.each(["/signup", "/login", "/reset-password"])("%s is refused before anything happens", async (path) => {
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-without-session": "yes" },
      body: JSON.stringify({ name: "Budi", email: "budi@example.com", password: PASSWORD }),
    });

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      message: "Service temporarily unavailable, please try again.",
    });
    expect(mockRedis.counts.size).toBe(0);
  });
});

describe("signing up", () => {
  // Signing up also signs you in. Counting by session gave every new account a count
  // of its own, so one person could make a crowd, and four people make a score.
  it("is counted by address, also when every request comes from a new account", async () => {
    for (let i = 0; i < LIMIT; i += 1) {
      expect(await signUp({ from: HOME, signedInAs: `account-${i}` })).toBe(200);
    }

    expect(await signUp({ from: HOME, signedInAs: "account-last" })).toBe(429);
    expect(await signUp({ from: HOME })).toBe(429);
    expect(await signUp({ from: CAFE })).toBe(200);
  });
});

describe("signing in", () => {
  // Gmail names have at most 30 letters, so this one belongs to nobody.
  const DRIVER = "pengemudi.contoh.untuk.uji.batas.masuk";

  // Gmail ignores dots and whatever follows a plus, and the login itself takes them
  // out. Counting what was typed gave every spelling five guesses of its own.
  it("allows a few wrong passwords, however the address is written", async () => {
    const spellings = [
      `${DRIVER}@gmail.com`,
      `${DRIVER.replace(/\./g, "")}@gmail.com`,
      `${DRIVER.toUpperCase()}@Gmail.com`,
      `${DRIVER}+promo@gmail.com`,
      `${DRIVER.replace("uji", "u.j.i")}+1@googlemail.com`,
    ];
    for (let i = 0; i < LIMIT; i += 1) {
      expect(await guess(spellings[i % spellings.length], CAFE)).toBe(401);
    }

    expect(await guess(`${DRIVER}+2@gmail.com`, CAFE)).toBe(429);
    expect(await guess(`${DRIVER}.lain@gmail.com`, CAFE)).toBe(401);
  });

  // The sixth time within an hour used to be refused, right password or not.
  it("does not count the times that somebody gets in", async () => {
    for (let i = 0; i < 3 * LIMIT; i += 1) {
      expect(await signIn(`${DRIVER}@gmail.com`, HOME)).toBe(200);
    }
  });

  // Nobody guesses with a password that is too short to be one.
  it("does not count what was never compared", async () => {
    for (let i = 0; i <= LIMIT; i += 1) {
      expect(await post("/login", { email: `${DRIVER}@gmail.com`, password: "lima5" }, { from: HOME })).toBe(422);
    }
    expect(await signIn(`${DRIVER}@gmail.com`, HOME)).toBe(200);
  });

  it("lets nobody guess while it cannot count", async () => {
    mockRedis.isReady = false;
    const answer = await guess(`${DRIVER}@gmail.com`, HOME);
    mockRedis.isReady = true;
    expect(answer).toBe(503);
  });

  // The count for the whole account ends at 20 times as many.
  it("does not count them for the whole account either", async () => {
    for (let i = 0; i <= 20 * LIMIT; i += 1) {
      const address = `192.0.2.${1 + (i % 200)}`;
      expect(await signIn(`${DRIVER}@gmail.com`, address)).toBe(200);
    }
  });

  // A phone that loses its signal. Nobody was there to receive the answer, so the right
  // password stayed counted as a wrong one, and five of those locked its owner out.
  it("does not count them when the connection breaks before the answer", async () => {
    for (let i = 0; i < LIMIT; i += 1) {
      await signInAndHangUp(`${DRIVER}@gmail.com`, PASSWORD, HOME);
    }

    expect(await signIn(`${DRIVER}@gmail.com`, HOME)).toBe(200);
  });

  it("does count a wrong password when the connection breaks", async () => {
    for (let i = 0; i < LIMIT; i += 1) {
      await signInAndHangUp(`${DRIVER}@gmail.com`, "tebakan", HOME);
    }

    expect(await signIn(`${DRIVER}@gmail.com`, HOME)).toBe(429);
  });

  // Counting by account alone handed the account to whoever wanted its owner out: five
  // wrong passwords, from anywhere, and nobody got in for an hour.
  it("does not keep the owner out because a stranger is guessing", async () => {
    for (let i = 0; i <= LIMIT; i += 1) await guess(`${DRIVER}@gmail.com`, CAFE);

    expect(await signIn(`${DRIVER}@gmail.com`, CAFE)).toBe(429);
    expect(await signIn(`${DRIVER}@gmail.com`, HOME)).toBe(200);
  });

  // Somebody with many addresses gets further, but not endlessly.
  it("allows 20 times as many wrong passwords from everywhere together", async () => {
    const answers = [];
    for (let i = 0; i < 20 * LIMIT; i += 1) {
      const address = `192.0.2.${1 + Math.floor(i / LIMIT)}`;
      answers.push(await guess(`${DRIVER}@gmail.com`, address));
    }
    expect(new Set(answers)).toEqual(new Set([401]));

    expect(await guess(`${DRIVER}@gmail.com`, "192.0.2.200")).toBe(429);
    expect(await guess(`${DRIVER}.lain@gmail.com`, "192.0.2.200")).toBe(401);
  });

  // Every account has guesses of its own, so a list of accounts went on for ever.
  it("allows one address as many for all accounts together", async () => {
    for (let i = 0; i < 20 * LIMIT; i += 1) {
      const body = { email: `orang${i}@example.com`, password: "tebakan" };
      // Nor does it help to be signed in while guessing.
      expect(await post("/login", body, { from: CAFE, signedInAs: `account-${i}` })).toBe(401);
    }

    expect(await guess("lain@example.com", CAFE)).toBe(429);
    // Or a list of accounts fills Redis with a count for each of them.
    expect([...mockRedis.counts.keys()].join()).not.toContain("lain@example.com");
    expect(await signIn("lain@example.com", HOME)).toBe(200);

    // Or somebody could start over with an account of their own.
    await forgetWrongPasswords("orang0@example.com", { ip: CAFE } as Request);
    expect(await signIn("orang0@example.com", CAFE)).toBe(429);
  });

  // Every visitor came from an address of Cloudflare, and one who kept guessing kept all
  // the others out who came through the same one.
  it("counts a visitor, not Cloudflare that calls for them", async () => {
    const guessFrom = (visitor: string, email: string) =>
      post("/login", { email, password: "tebakan" }, { from: CLOUDFLARE, visitor });

    for (let i = 0; i < 20 * LIMIT; i += 1) {
      expect(await guessFrom(CAFE, `orang${i}@example.com`)).toBe(401);
    }

    expect(await guessFrom(CAFE, "lain@example.com")).toBe(429);
    expect(await guessFrom(HOME, "lain@example.com")).toBe(401);
  });

  // A whole town can share one address on a mobile network.
  it("does not count the people who get in at that address", async () => {
    for (let i = 0; i <= 20 * LIMIT; i += 1) {
      expect(await signIn(`orang${i}@example.com`, HOME)).toBe(200);
    }
  });

  it("does not take a list of addresses", async () => {
    expect(await signIn([`${DRIVER}@gmail.com`], HOME)).toBe(422);
  });

  // It failed while comparing, so only for somebody who has an account.
  it("does not take a list of passwords", async () => {
    const body = { email: `${DRIVER}@gmail.com`, password: [PASSWORD] };
    expect(await post("/login", body, { from: HOME })).toBe(422);
  });
});

describe("asking for a new password", () => {
  const ask = (email: unknown, from: string) =>
    post("/forgot-password", { email }, { from });

  // Or somebody could fill the mailbox of another person.
  it("sends a mailbox only a few, whoever asks and however it is written", async () => {
    for (let i = 0; i < LIMIT; i += 1) {
      const spelling = i % 2 ? "Rina@Example.com" : "rina@example.com";
      expect(await ask(spelling, `192.0.2.${i}`)).toBe(200);
    }
    expect(await ask("rina@example.com", HOME)).toBe(429);
    expect(await ask("budi@example.com", HOME)).toBe(200);
  });

  // Every email counts for what the service sends in a day.
  it("does not let one address ask for everybody", async () => {
    for (let i = 0; i < 4 * LIMIT; i += 1) {
      expect(await ask(`orang${i}@example.com`, HOME)).toBe(200);
    }
    expect(await ask("lain@example.com", HOME)).toBe(429);
    expect(await ask("lain@example.com", CAFE)).toBe(200);
  });

  it("does not use up what a mailbox gets when the address asked for too many", async () => {
    for (let i = 0; i < 4 * LIMIT; i += 1) await ask(`orang${i}@example.com`, CAFE);
    for (let i = 0; i < LIMIT; i += 1) {
      expect(await ask("rina@example.com", CAFE)).toBe(429);
    }
    expect(await ask("rina@example.com", HOME)).toBe(200);
  });

  it("sends nothing while it cannot count", async () => {
    mockRedis.isReady = false;
    const answer = await ask("rina@example.com", HOME);
    mockRedis.isReady = true;
    expect(answer).toBe(503);
  });

  it.each([[["rina@example.com"]], ["bukan email"], [undefined]])("does not take %j", async (email) => {
    expect(await ask(email, HOME)).toBe(422);
  });
});

describe("setting a new password with a link", () => {
  it.each([
    [{ token: "a.b.c", password: PASSWORD }, 200],
    [{ token: "a.b.c", password: "lima5" }, 422],
    [{ token: "a.b.c", password: [PASSWORD] }, 422],
    [{ token: "a.b.c" }, 422],
    [{ token: ["a.b.c"], password: PASSWORD }, 422],
    [{ token: "", password: PASSWORD }, 422],
    [{ password: PASSWORD }, 422],
  ])("%j answers %i", async (body, status) => {
    expect(await post("/reset-password", body, { from: HOME })).toBe(status);
  });
});

describe("changing a password", () => {
  const change = (signedInAs: string, passwordStamp: number) =>
    send(
      "PATCH",
      "/api/profile/update-password",
      { userId: signedInAs, currentPassword: PASSWORD, newPassword: "rahasia2" },
      { from: HOME, signedInAs, passwordStamp },
    );

  // Requests are counted per password, so every change starts a new count for the
  // whole account. Without a count of its own, changing it over and over would be a
  // way around every other limit.
  it("is counted by account, not by password", async () => {
    for (let i = 1; i <= LIMIT; i += 1) {
      expect(await change("account-1", i)).toBe(200);
    }

    expect(await change("account-1", LIMIT + 1)).toBe(429);
    expect(await change("account-2", 1)).toBe(200);
  });

  // Both ask for the password, so together they would be twice as many guesses.
  it("shares its count with changing the address", async () => {
    const changeEmail = (body: object) =>
      send("PATCH", "/api/profile/update-email", body, { from: HOME, signedInAs: "account-3" });
    const right = { email: "new@example.test", currentPassword: PASSWORD };
    expect(await changeEmail(right)).toBe(200);
    expect(await changeEmail({ ...right, email: "no address" })).toBe(422);
    expect(await changeEmail({ email: right.email })).toBe(422);
    expect(await changeEmail({ ...right, currentPassword: { $ne: "" } })).toBe(422);
    for (let i = 5; i <= LIMIT; i += 1) await changeEmail(right);
    expect(await change("account-3", 1)).toBe(429);
  });

  it("shares its count with deleting the account", async () => {
    const leave = (body: object) =>
      send("POST", "/api/profile/delete-account", body, { from: HOME, signedInAs: "account-4" });
    const right = { currentPassword: PASSWORD };
    expect(await leave(right)).toBe(200);
    expect(await leave({ email: "rina@example.com" })).toBe(200);
    expect(await leave({ email: { $ne: "" } })).toBe(422);
    expect(await leave({ currentPassword: { $ne: "" } })).toBe(422);
    for (let i = 5; i <= LIMIT; i += 1) await leave(right);
    expect(await change("account-4", 1)).toBe(429);
  });
});

// It reads everything there is about somebody.
describe("taking a copy of your data", () => {
  it("is for a few times, counted by account", async () => {
    const copy = (signedInAs: string) =>
      send("GET", "/api/profile/export", undefined, { from: HOME, signedInAs });
    for (let i = 1; i <= LIMIT; i += 1) expect(await copy("account-5")).toBe(200);
    expect(await copy("account-5")).toBe(429);
    expect(await copy("account-6")).toBe(200);
  });
});
