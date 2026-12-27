import http from "http";
import type { AddressInfo } from "net";
import express, { type Request, type Response } from "express";
import { validationResult } from "express-validator";

// The real routes with their real limits. Only Redis, and what comes after the
// limits, is replaced.
const mockCounts = new Map<string, number>();
jest.mock("../../session/redis", () => ({
  limiterClient: {
    isOpen: true,
    incr: async (key: string) => {
      const count = (mockCounts.get(key) ?? 0) + 1;
      mockCounts.set(key, count);
      return count;
    },
    pExpire: async () => true,
    pTTL: async () => 1000,
  },
}));

const mockAnswer = (req: Request, res: Response) =>
  res.sendStatus(validationResult(req).isEmpty() ? 200 : 422);
jest.mock("../../controllers/auth-controllers", () => ({
  createAdmin: jest.fn(),
  getSession: jest.fn(),
  login: (req: Request, res: Response) => mockAnswer(req, res),
  logout: jest.fn(),
  signup: (req: Request, res: Response) => mockAnswer(req, res),
}));

jest.mock("../../controllers/profile-controllers", () => ({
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

const LIMIT = config.rateLimit.signupMax;
const HOME = "198.51.100.1";
const CAFE = "198.51.100.2";

let server: http.Server;

beforeAll(async () => {
  const app = express();
  app.set("trust proxy", 1);
  app.use(express.json());
  app.use((req, _res, next) => {
    const id = req.get("x-signed-in-as");
    const passwordStamp = Number(req.get("x-password-stamp") ?? 0);
    (req as { session?: unknown }).session = id ? { user: { id }, passwordStamp } : {};
    next();
  });
  app.use(require("../auth-routes"));
  app.use((req, _res, next) => {
    req.user = req.session.user;
    next();
  });
  app.use("/profile", require("../profile-routes"));
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
});

afterAll(async () => {
  // A request that never got an answer would keep the whole run waiting.
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => mockCounts.clear());

type Sender = { from: string; signedInAs?: string; passwordStamp?: number };

const send = async (
  method: string,
  path: string,
  body: object,
  { from, signedInAs, passwordStamp }: Sender,
) => {
  const { port } = server.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": from,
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
    { name: "Budi", email: "budi@example.com", password: "rahasia" },
    options,
  );

const signIn = (email: unknown, from: string) =>
  post("/login", { email, password: "tebakan" }, { from });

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
  it("is counted by account, however its address is written", async () => {
    const spellings = [
      `${DRIVER}@gmail.com`,
      `${DRIVER.replace(/\./g, "")}@gmail.com`,
      `${DRIVER.toUpperCase()}@Gmail.com`,
      `${DRIVER}+promo@gmail.com`,
      `${DRIVER.replace("uji", "u.j.i")}+1@googlemail.com`,
    ];
    for (let i = 0; i < LIMIT; i += 1) {
      const from = `198.51.100.${10 + i}`;
      expect(await signIn(spellings[i % spellings.length], from)).toBe(200);
    }

    expect(await signIn(`${DRIVER}+2@gmail.com`, CAFE)).toBe(429);
    expect(await signIn(`${DRIVER}.lain@gmail.com`, CAFE)).toBe(200);
  });

  it("does not take a list of addresses", async () => {
    expect(await signIn([`${DRIVER}@gmail.com`], HOME)).toBe(422);
  });
});

describe("changing a password", () => {
  const change = (signedInAs: string, passwordStamp: number) =>
    send(
      "PATCH",
      "/profile/update-password",
      { userId: signedInAs, currentPassword: "rahasia", newPassword: "rahasia2" },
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
});
