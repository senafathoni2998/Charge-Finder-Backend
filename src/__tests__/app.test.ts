import fs from "fs";
import http from "http";
import type { AddressInfo } from "net";
import os from "os";
import path from "path";
import type { NextFunction, Request, Response } from "express";
import mongoose from "mongoose";

// app.ts connects, seeds and listens as soon as it is loaded. Everything that would
// leave this process is replaced, the .env file first of all: that one names a real
// database. What is left, and tested here, is how the pieces are put together.
jest.mock("dotenv", () => ({ __esModule: true, default: { config: jest.fn() } }));
jest.mock("../utils/mongo-uri", () => ({ buildMongoUri: () => "mongodb://nowhere.test" }));
jest.mock("../session/redis", () => ({
  connectRedis: async () => {},
  disconnectRedis: jest.fn(),
  redisReady: () => true,
  limiterClient: { isReady: false },
}));
jest.mock("../session/session", () => ({
  __esModule: true,
  default: (req: Request, _res: Response, next: NextFunction) => {
    const id = req.get("x-signed-in-as");
    (req as { session?: unknown }).session = id ? { user: { id } } : {};
    next();
  },
}));
jest.mock("../services/account-session", () => ({
  checkAccount: async (session?: { user?: { id: string } }) =>
    session?.user
      ? { ok: true, user: { ...session.user, role: "admin" } }
      : { ok: false, status: 401, message: "Unauthorized" },
}));
jest.mock("../middleware/fileUpload", () => ({
  fileUpload: {
    single: () => (_req: Request, _res: Response, next: NextFunction) => next(),
    fields: () => (_req: Request, _res: Response, next: NextFunction) => next(),
  },
}));
// The only upload there is, and not in the folder of the project.
const mockUploads = path.join(os.tmpdir(), `cf-app-test-${process.pid}`);
jest.mock("../utils/image-paths", () => ({
  ...jest.requireActual("../utils/image-paths"),
  IMAGE_UPLOAD_ROOT: mockUploads,
}));
jest.mock("../startup/ensure-admin", () => ({ ensureAdminUser: jest.fn() }));
jest.mock("../startup/ensure-stations", () => ({ ensureStationsSeeded: jest.fn() }));
jest.mock("../startup/ensure-demo-data", () => ({ ensureDemoData: jest.fn() }));
jest.mock("../startup/charging-sweep", () => ({
  sweepCharging: jest.fn(),
}));
jest.mock("../services/station-check-in-service", () => ({
  refreshStaleTrust: jest.fn(),
}));
// Midtrans never answers. Everybody can look at the map all the same.
jest.mock("../services/payment/payments", () => ({
  sweepPayments: jest.fn(() => new Promise(() => {})),
}));
jest.mock("../services/push/station-watch", () => ({ sweepWatches: jest.fn() }));
jest.mock("../services/vehicle-battery-service", () => ({
  ensureVehicleBatteryDefaults: jest.fn(),
}));
jest.mock("../observability/database-ready", () => ({ databaseReady: jest.fn() }));

// The handlers only say that they were reached, and by whom.
const mockReached = (req: Request, res: Response) =>
  res.json({ reached: true, user: req.user?.id ?? null, from: req.ip });
const mockHandlers = () =>
  new Proxy({}, { get: () => (req: Request, res: Response) => mockReached(req, res) });
jest.mock("../controllers/admin-controllers", () => mockHandlers());
jest.mock("../controllers/auth-controllers", () => mockHandlers());
jest.mock("../controllers/directions-controllers", () => mockHandlers());
jest.mock("../controllers/profile-controllers", () => mockHandlers());
jest.mock("../controllers/reservation-controllers", () => mockHandlers());
jest.mock("../controllers/station-controllers", () => mockHandlers());
jest.mock("../controllers/trip-controllers", () => mockHandlers());
jest.mock("../controllers/vehicle-controllers", () => mockHandlers());

import { sweepCharging } from "../startup/charging-sweep";
import { sweepPayments } from "../services/payment/payments";
import { sweepWatches } from "../services/push/station-watch";
import { refreshStaleTrust } from "../services/station-check-in-service";
import { databaseReady } from "../observability/database-ready";

const APP = "http://localhost:5173";
const everyFiveMinutes = jest.fn();
const servers: http.Server[] = [];
let sweptAtStart: number;

beforeAll(async () => {
  const createServer = http.createServer;
  const started = new Promise<void>((resolve) => {
    jest.spyOn(http, "createServer").mockImplementation(((app: http.RequestListener) => {
      const server = createServer(app);
      servers.push(server);
      const listen = server.listen.bind(server);
      // Any free port, instead of the one the real server uses.
      server.listen = ((_port: number, ready: () => void) =>
        listen(0, "127.0.0.1", () => {
          ready();
          resolve();
        })) as never;
      return server;
    }) as never);
  });
  jest.spyOn(mongoose, "connect").mockResolvedValue(mongoose);
  jest.spyOn(process, "on").mockReturnThis();
  const timer = jest.spyOn(global, "setInterval").mockImplementation(((
    round: () => void,
    ms: number,
  ) => {
    if (ms === 5 * 60 * 1000) everyFiveMinutes.mockImplementation(round);
    return { unref: jest.fn() };
  }) as never);

  process.env.TRUST_PROXY_HOPS = "2";
  require("../app");
  await started;
  sweptAtStart = (sweepPayments as jest.Mock).mock.calls.length;
  timer.mockRestore();
});

afterAll(async () => {
  // All of them: starting the app again, further down, makes another one each time. One that
  // still listens, or a request without an answer, keeps the whole run waiting for ever.
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  jest.restoreAllMocks();
});

const ask = async (method: string, path: string, headers: Record<string, string>) => {
  const { port } = servers[0].address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers });
  return { status: response.status, body: await response.json() };
};

// The check on its own has its own tests. This is about whether anything gets past it.
describe("a change asked for by another website", () => {
  it.each([
    ["POST", "/api/auth/login"],
    ["POST", "/api/auth/signup"],
    ["POST", "/api/auth/admin/signup"],
    ["POST", "/api/auth/logout"],
    ["POST", "/api/admin/users"],
    ["PATCH", "/api/profile/update-password"],
    ["DELETE", "/api/vehicles/delete-vehicle"],
    ["POST", "/api/stations/start-charging"],
    ["POST", "/api/reservations"],
    ["POST", "/api/trips"],
  ])("is refused on %s %s, whoever is signed in", async (method, path) => {
    const { status, body } = await ask(method, path, {
      origin: "https://evil.test",
      "x-signed-in-as": "u1",
    });

    expect({ status, body }).toEqual({
      status: 403,
      body: { message: "Origin not allowed" },
    });
  });

  it("does not stand in the way of the app itself", async () => {
    expect(
      await ask("POST", "/api/auth/logout", { origin: APP, "x-signed-in-as": "u1" }),
    ).toMatchObject({ status: 200, body: { reached: true } });
  });
});

describe("the public station pages", () => {
  it.each(["/api/stations", "/api/stations/507f1f77bcf86cd799439011"])(
    "%s knows who is signed in, and serves everybody else as a guest",
    async (path) => {
      expect((await ask("GET", path, { "x-signed-in-as": "u1" })).body.user).toBe("u1");
      expect(await ask("GET", path, {})).toMatchObject({
        status: 200,
        body: { user: null },
      });
    },
  );

  it.each(["availability", "reviews", "check-ins"])(
    "/api/stations/:stationId/%s needs no account",
    async (part) => {
      expect(
        await ask("GET", `/api/stations/507f1f77bcf86cd799439011/${part}`, {}),
      ).toMatchObject({ status: 200, body: { reached: true } });
    },
  );

  it("and the way to them need no account", async () => {
    expect(await ask("POST", "/api/directions", { Origin: APP })).toMatchObject({
      status: 200,
      body: { reached: true },
    });
  });
});

// Whoever watches the site from outside looks at this.
describe("/ready", () => {
  // Being connected says nothing about whether the database still lets itself be read.
  beforeAll(() => Object.defineProperty(mongoose.connection, "readyState", { value: 1 }));

  it.each([
    ["can be read", true, 200, "ready"],
    ["refuses to be read", false, 503, "not-ready"],
  ])("when the database %s", async (_what, mongo, status, word) => {
    (databaseReady as jest.Mock).mockResolvedValue(mongo);

    expect(await ask("GET", "/ready", {})).toEqual({
      status,
      body: { status: word, draining: false, mongo, redis: true },
    });
  });
});

// Every proxy adds the address it was called from. Believing one too few makes all
// visitors look like the last proxy, so that they share one allowance. Believing one too
// many believes whatever the visitor wrote.
describe("uploaded photos", () => {
  beforeAll(() => {
    fs.mkdirSync(mockUploads, { recursive: true });
    fs.writeFileSync(path.join(mockUploads, "a.jpeg"), "a photo");
  });
  afterAll(() => fs.rmSync(mockUploads, { recursive: true }));

  // Cloudflare is in front of the server. It would go on showing one that was deleted.
  it("may be kept by the browser of whoever saw them, and by nobody in between", async () => {
    const { port } = servers[0].address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/uploads/images/a.jpeg`);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, max-age=2592000, immutable");
  });
});

describe("behind as many proxies as it was told about", () => {
  it("knows where a visitor comes from", async () => {
    const forwarded = "203.0.113.99, 198.51.100.7, 10.0.0.2";

    expect(await ask("GET", "/api/stations", { "x-forwarded-for": forwarded })).toMatchObject({
      body: { from: "198.51.100.7" },
    });
  });
});

describe("every five minutes", () => {
  it("looks for whatever nobody told it about", () => {
    const rounds = [sweepCharging, sweepPayments, sweepWatches, refreshStaleTrust] as jest.Mock[];
    // Money that is still due is looked for at the start as well.
    expect(sweptAtStart).toBe(1);
    rounds.forEach((round) => round.mockClear());

    everyFiveMinutes();

    rounds.forEach((round) => expect(round).toHaveBeenCalledTimes(1));
  });
});

// It stayed up without answering anybody, so nothing started it again. Docker does that
// for a process that has ended. This kept the site down for two days once.
describe("starting without a part that it needs", () => {
  const startAgain = async (breakIt: () => void) => {
    const exit = jest.spyOn(process, "exit").mockImplementation((() => {}) as never);
    jest.isolateModules(() => {
      const isolated = require("mongoose");
      jest.spyOn(isolated.default ?? isolated, "connect").mockResolvedValue(isolated);
      breakIt();
      require("../app");
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const codes = exit.mock.calls.map(([code]) => code);
    exit.mockRestore();
    return codes;
  };

  it("ends when it cannot reach the database", async () => {
    expect(
      await startAgain(() => {
        const isolated = require("mongoose");
        (isolated.default ?? isolated).connect.mockRejectedValueOnce(new Error("bad auth"));
      }),
    ).toEqual([1]);
  });

  it("ends when what comes after that fails", async () => {
    expect(
      await startAgain(() => {
        require("../startup/charging-sweep").sweepCharging.mockRejectedValueOnce(
          new Error("no such collection"),
        );
      }),
    ).toEqual([1]);
  });
});
