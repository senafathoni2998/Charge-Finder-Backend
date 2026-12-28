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
  set: async (key: string, value: string) => {
    if (mockRefuse.writing) throw new Error("MISCONF Redis cannot persist");
    mockStored.set(key, value);
  },
  expire: async () => {
    if (mockRefuse.writing) throw new Error("MISCONF Redis cannot persist");
  },
};
jest.mock("../redis", () => ({ __esModule: true, default: mockRedis }));

import sessionMiddleware from "../session";

// More than a connection takes at once, so that there is something left to cut off.
const MAP = "x".repeat(20_000_000);
let server: http.Server;
let cookie: string;

const ask = async (path: string) => {
  const { port } = server.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    headers: { cookie: cookie ?? "" },
  });
  return { response, body: await response.json() };
};

beforeAll(async () => {
  const app = express();
  app.use(sessionMiddleware);
  app.get("/sign-in", (req, res) => {
    req.session.user = { id: "1", username: "Budi", role: "user" };
    res.json({});
  });
  app.get("/map", (req, res) => {
    res.json({ signedIn: Boolean(req.session?.user), map: MAP });
  });
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));

  const { response } = await ask("/sign-in");
  cookie = response.headers.getSetCookie()[0].split(";")[0];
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
  // It ended a day after signing in, also for somebody who was in the middle of something.
  it("starts over with everything they do", async () => {
    const { response } = await ask("/map");
    expect(response.headers.getSetCookie()).toEqual([
      expect.stringMatching(/^sid=.+; Expires=/),
    ]);
  });

  // A cookie would keep every cache on the way from holding on to the map.
  it("gives a guest nothing to hold on to", async () => {
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/map`);
    await response.arrayBuffer();
    expect(response.headers.getSetCookie()).toEqual([]);
  });
});
