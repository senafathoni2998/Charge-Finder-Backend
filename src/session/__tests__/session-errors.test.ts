import http from "http";
import type { AddressInfo } from "net";
import express from "express";

jest.mock("../../logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

// The real session library, on a Redis that is connected and still refuses: it reads its
// log after a start ("LOADING"), or its disk is full ("MISCONF").
const mockStored = new Map<string, string>();
const mockRefuse = { reading: false, writing: false };
const mockRedis = {
  isReady: true,
  get: async (key: string) => {
    if (mockRefuse.reading) throw new Error("LOADING Redis is loading");
    return mockStored.get(key) ?? null;
  },
  set: async (key: string, value: string, options?: { condition?: string }) => {
    if (mockRefuse.writing) throw new Error("MISCONF Redis cannot persist");
    // As Redis does it: only when there is something to replace.
    if (options?.condition === "XX" && !mockStored.has(key)) return null;
    mockStored.set(key, value);
    return "OK";
  },
  del: async ([key]: string[]) => Number(mockStored.delete(key)),
  expire: async () => {
    if (mockRefuse.writing) throw new Error("MISCONF Redis cannot persist");
  },
};
jest.mock("../redis", () => ({ __esModule: true, default: mockRedis }));

// What the database says about the account.
const mockAccount = { role: "user" };
jest.mock("../../models/user", () => ({
  __esModule: true,
  default: { findById: () => ({ select: () => ({ lean: async () => mockAccount }) }) },
}));

import { checkAccount } from "../../services/account-session";
import sessionMiddleware from "../session";

// More than a connection takes at once, so that there is something left to cut off.
const MAP = "x".repeat(20_000_000);
let server: http.Server;
let cookie = "";
/** An answer that takes as long as a test wants. */
const slow = { asked: () => {}, answer: Promise.resolve() };

const ask = async (path: string) => {
  const { port } = server.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    headers: { cookie },
  });
  return { response, body: await response.json() };
};

const signIn = async () => {
  cookie = "";
  const { response } = await ask("/sign-in");
  cookie = response.headers.getSetCookie()[0].split(";")[0];
};

beforeAll(async () => {
  const app = express();
  app.use(sessionMiddleware);
  app.get("/sign-in", (req, res) => {
    req.session.user = { id: "1", username: "Budi", role: "user" };
    res.json({});
  });
  app.get("/sign-out", (req, res) => {
    req.session.destroy(() => res.json({}));
  });
  app.get("/page", async (req, res) => {
    res.json(await checkAccount(req.session));
  });
  app.get("/slow", async (req, res) => {
    const check = await checkAccount(req.session);
    slow.asked();
    await slow.answer;
    res.json(check);
  });
  app.get("/map", (req, res) => {
    res.json({ signedIn: Boolean(req.session?.user), map: MAP });
  });
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));

  await signIn();
  expect((await ask("/map")).body.signedIn).toBe(true);
});

afterAll(() => new Promise((resolve) => server.close(resolve)));

afterEach(() => {
  mockRefuse.reading = false;
  mockRefuse.writing = false;
});

describe("the map, for somebody who is signed in", () => {
  it("is the map of a guest while sessions cannot be read", async () => {
    mockRefuse.reading = true;

    const { response, body } = await ask("/map");

    expect(response.status).toBe(200);
    expect(body.signedIn).toBe(false);
    expect(body.map).toHaveLength(MAP.length);
  });

  // The session is stored again after every answer. When that failed, the answer that was
  // already on its way was cut off.
  it("arrives completely while sessions cannot be stored", async () => {
    mockRefuse.writing = true;

    const { response, body } = await ask("/map");

    expect(response.status).toBe(200);
    expect(body.signedIn).toBe(true);
    expect(body.map).toHaveLength(MAP.length);
  });
});

describe("how long somebody stays signed in", () => {
  const HOUR = 60 * 60 * 1000;
  const from = Date.now();
  let clock: jest.SpyInstance;
  const after = (hours: number) => clock.mockReturnValue(from + hours * HOUR);
  /** For how many days the cookie is good that this answer brings, or null without one. */
  const daysLeft = async () => {
    const [set] = (await ask("/page")).response.headers.getSetCookie();
    const until = /^sid=.+; Expires=([^;]+)/.exec(set ?? "")?.[1];
    return until ? Math.round((Date.parse(until) - Date.now()) / (24 * HOUR)) : null;
  };
  beforeEach(() => {
    clock = jest.spyOn(Date, "now");
  });
  afterEach(() => clock.mockRestore());

  // It ended a day after signing in, also for somebody who was in the middle of something.
  // Not with every answer: a slow one could bring back a session that has ended since.
  it("starts over once an hour while they use the app", async () => {
    after(1);
    expect(await daysLeft()).toBe(30);
    expect(await daysLeft()).toBeNull();
    after(1.9);
    expect(await daysLeft()).toBeNull();
    after(2.1);
    expect(await daysLeft()).toBe(30);
  });

  // Whoever finds the phone of an admin gets everybody's accounts with it.
  it("is a day for an admin, also for one who became that after signing in", async () => {
    after(2.2);
    expect(await daysLeft()).toBeNull();
    mockAccount.role = "admin";
    expect(await daysLeft()).toBe(1);
    expect(await daysLeft()).toBeNull();
    after(2.3);
    mockAccount.role = "user";
    expect(await daysLeft()).toBe(30);
  });

  // A cookie would keep every cache on the way from holding on to the map.
  it("gives a guest nothing to hold on to", async () => {
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/map`);
    await response.arrayBuffer();
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  // A trip takes seconds to plan. Somebody who signs out meanwhile, on a computer that
  // others use too, was signed in again once the plan was there.
  it("is over when they sign out, also with an answer still on its way", async () => {
    await signIn();
    const isAsked = new Promise<void>((resolve) => (slow.asked = resolve));
    let answer = () => {};
    slow.answer = new Promise((resolve) => (answer = resolve));

    const late = ask("/slow");
    await isAsked;
    await ask("/sign-out");
    answer();

    expect((await late).body.ok).toBe(true);
    expect((await ask("/page")).body).toMatchObject({ ok: false, status: 401 });
  });
});
