// The WebSocket upgrade handler is attached to the raw http.Server, so NO Express
// middleware runs for it — not the CORS allowlist, not the rate limiter. Browsers
// do not apply CORS to a WS handshake either, so without an explicit Origin check
// any site can open an authenticated socket in a logged-in victim's browser and
// read their live location and vehicle telemetry (CWE-1385).

jest.mock("../../models/charging-ticket", () => ({
  __esModule: true,
  default: { findOne: jest.fn(), updateOne: jest.fn() },
}));

jest.mock("../../services/charging-ticket-service", () => ({
  appendChargingBatteryPercentage: jest.fn((s) => s),
  buildChargingTicketPayload: jest.fn().mockResolvedValue(null),
  calculateChargingProgressPercent: jest.fn().mockReturnValue(0),
  finalizeChargingTicket: jest.fn().mockResolvedValue(true),
  resolveChargingDurationMsForTicket: jest.fn().mockResolvedValue(1000),
  resolveChargingDurationMsFromSnapshot: jest.fn().mockReturnValue(1000),
  updateVehicleBatteryPercentage: jest.fn().mockResolvedValue({}),
}));

jest.mock("../../utils/origins", () => ({
  __esModule: true,
  isAllowedOrigin: jest.fn(),
}));

jest.mock("../../services/account-session", () => ({
  __esModule: true,
  checkAccount: jest.fn(),
}));

jest.mock("../../logger", () => ({ logger: { warn: jest.fn() } }));

import { EventEmitter } from "events";
import { WebSocket, WebSocketServer } from "ws";

import {
  broadcastChargingProgress,
  buildChargingProgressKey,
  ensureChargingProgressTimer,
  initChargingProgressWebSocketServer,
} from "../charging-progress";
import { logger } from "../../logger";
import ChargingTicket from "../../models/charging-ticket";
import { checkAccount } from "../../services/account-session";
import {
  buildChargingTicketPayload,
  calculateChargingProgressPercent,
  finalizeChargingTicket,
} from "../../services/charging-ticket-service";
import { isAllowedOrigin } from "../../utils/origins";

const checkAccountMock = checkAccount as jest.MockedFunction<typeof checkAccount>;

const isAllowedOriginMock = isAllowedOrigin as jest.MockedFunction<
  typeof isAllowedOrigin
>;

type UpgradeHandler = (
  request: unknown,
  socket: unknown,
  head: unknown,
) => void;

const buildHarness = () => {
  let upgrade: UpgradeHandler | undefined;
  const server = {
    on: (event: string, handler: UpgradeHandler) => {
      if (event === "upgrade") upgrade = handler;
    },
  };
  const sessionMiddleware = jest.fn((_req, _res, next: (e?: unknown) => void) =>
    next(),
  );

  initChargingProgressWebSocketServer(server as never, sessionMiddleware as never);

  return { upgrade: upgrade as UpgradeHandler, sessionMiddleware };
};

const buildSocket = () =>
  Object.assign(new EventEmitter(), { write: jest.fn(), destroy: jest.fn() });

const settle = () => new Promise((resolve) => setImmediate(resolve));

const buildRequest = (origin?: string) => ({
  url: "/ws/charging-progress?stationId=station-1",
  headers: origin === undefined ? {} : { origin },
});

describe("charging progress WebSocket upgrade — origin check", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("rejects an origin that is not allowlisted, before touching the session", () => {
    isAllowedOriginMock.mockReturnValue(false);
    const { upgrade, sessionMiddleware } = buildHarness();
    const socket = buildSocket();

    upgrade(buildRequest("https://evil.test"), socket, Buffer.alloc(0));

    expect(socket.write).toHaveBeenCalledWith(
      expect.stringContaining("403 Forbidden"),
    );
    expect(socket.destroy).toHaveBeenCalled();
    // Rejecting before the session store is read keeps an unauthorized origin
    // from costing a Redis round-trip.
    expect(sessionMiddleware).not.toHaveBeenCalled();
  });

  it("rejects a handshake with no Origin header at all", () => {
    isAllowedOriginMock.mockReturnValue(false);
    const { upgrade, sessionMiddleware } = buildHarness();
    const socket = buildSocket();

    upgrade(buildRequest(undefined), socket, Buffer.alloc(0));

    expect(isAllowedOriginMock).toHaveBeenCalledWith(undefined);
    expect(socket.destroy).toHaveBeenCalled();
    expect(sessionMiddleware).not.toHaveBeenCalled();
  });

  it("lets an allowlisted origin through to session resolution", async () => {
    isAllowedOriginMock.mockReturnValue(true);
    checkAccountMock.mockResolvedValue({
      ok: false,
      status: 401,
      message: "Unauthorized",
    });
    const { upgrade, sessionMiddleware } = buildHarness();
    const socket = buildSocket();

    upgrade(buildRequest("https://chargefinder.vercel.app"), socket, Buffer.alloc(0));
    await settle();

    expect(sessionMiddleware).toHaveBeenCalled();
    // The fake request carries no session, so it is turned away at the *auth*
    // gate rather than the origin gate — 401, not 403. That distinction is the
    // proof it got past the allowlist.
    expect(socket.write).toHaveBeenCalledWith(
      expect.stringContaining("401 Unauthorized"),
    );
    expect(socket.write).not.toHaveBeenCalledWith(
      expect.stringContaining("403 Forbidden"),
    );
  });

  it("still rejects a non-matching path without consulting the allowlist", () => {
    const { upgrade } = buildHarness();
    const socket = buildSocket();

    upgrade({ url: "/ws/other", headers: { origin: "https://evil.test" } }, socket, Buffer.alloc(0));

    expect(socket.destroy).toHaveBeenCalled();
    expect(isAllowedOriginMock).not.toHaveBeenCalled();
  });
});

describe("charging progress WebSocket upgrade — who is asking", () => {
  let handleUpgrade: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    isAllowedOriginMock.mockReturnValue(true);
    handleUpgrade = jest
      .spyOn(WebSocketServer.prototype, "handleUpgrade")
      .mockImplementation(() => {});
  });

  afterEach(() => handleUpgrade.mockRestore());

  const session = { user: { id: "u1", username: "Budi", role: "user" as const } };
  const signedIn = () => ({ ...buildRequest("https://app.test"), session });

  // No Express middleware runs here, so a session from before a password change
  // could follow someone's charge until its cookie expired.
  it.each([
    [401, "401 Unauthorized"],
    [403, "403 Forbidden"],
    [503, "503 Service Unavailable"],
  ] as const)("refuses an account that is not accepted (%s)", async (status, line) => {
    checkAccountMock.mockResolvedValue({ ok: false, status, message: "" });
    const { upgrade } = buildHarness();
    const socket = buildSocket();

    upgrade(signedIn(), socket, Buffer.alloc(0));
    await settle();

    expect(checkAccountMock).toHaveBeenCalledWith(session);
    expect(socket.write).toHaveBeenCalledWith(expect.stringContaining(line));
    expect(socket.destroy).toHaveBeenCalled();
    expect(handleUpgrade).not.toHaveBeenCalled();
  });

  it("opens the socket for an accepted account, and hands it to ws clean", async () => {
    checkAccountMock.mockResolvedValue({ ok: true, user: session.user });
    const { upgrade } = buildHarness();
    const socket = buildSocket();

    upgrade(signedIn(), socket, Buffer.alloc(0));
    await settle();

    expect(handleUpgrade).toHaveBeenCalledTimes(1);
    expect(socket.write).not.toHaveBeenCalled();
    expect(socket.listenerCount("error")).toBe(0);
  });

  // Node throws an 'error' event that nobody listens to, and that ends the process:
  // one phone losing its signal mid-handshake took the whole server down.
  it("survives a connection that drops while the session is looked up", async () => {
    let answer = (_check: Awaited<ReturnType<typeof checkAccount>>) => {};
    checkAccountMock.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const { upgrade } = buildHarness();
    const socket = buildSocket();

    upgrade(signedIn(), socket, Buffer.alloc(0));

    expect(() => socket.emit("error", new Error("read ECONNRESET"))).not.toThrow();
    expect(socket.destroy).toHaveBeenCalled();

    // The account turns out to be fine. ws looks at the socket itself and drops one
    // that is already closed, so handing it over is all that is left to do.
    answer({ ok: true, user: session.user });
    await settle();
    expect(handleUpgrade).toHaveBeenCalledTimes(1);
    expect(socket.write).not.toHaveBeenCalled();
  });

  it("drops the connection when the handshake itself goes wrong", async () => {
    checkAccountMock.mockResolvedValue({ ok: true, user: session.user });
    handleUpgrade.mockImplementation(() => {
      throw new Error("handleUpgrade was called twice");
    });
    const { upgrade } = buildHarness();
    const socket = buildSocket();

    upgrade(signedIn(), socket, Buffer.alloc(0));
    await settle();

    expect(socket.destroy).toHaveBeenCalled();
  });
});

// Nobody waits for what a new socket is told first, so an error that got out of it was
// an unhandled rejection, and that ends the whole process. One driver opening a station
// page was enough, whenever the database could read but not write.
describe("charging progress WebSocket, what a new socket is told first", () => {
  const session = { user: { id: "u1", username: "Budi", role: "user" as const } };
  const findOne = ChargingTicket.findOne as jest.Mock;
  const buildPayload = buildChargingTicketPayload as jest.Mock;
  let handleUpgrade: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    isAllowedOriginMock.mockReturnValue(true);
    checkAccountMock.mockResolvedValue({ ok: true, user: session.user });
    handleUpgrade = jest.spyOn(WebSocketServer.prototype, "handleUpgrade");
  });

  afterEach(() => {
    handleUpgrade.mockRestore();
    buildPayload.mockReset().mockResolvedValue(null);
  });

  const connect = async () => {
    const ws = Object.assign(new EventEmitter(), {
      readyState: WebSocket.OPEN,
      send: jest.fn(),
      close: jest.fn(),
    });
    handleUpgrade.mockImplementation((_req, _socket, _head, done) => done(ws));
    const { upgrade } = buildHarness();
    upgrade(
      { ...buildRequest("https://app.test"), session },
      buildSocket(),
      Buffer.alloc(0),
    );
    await settle();
    return { ws, sent: () => ws.send.mock.calls.map(([text]) => JSON.parse(text)) };
  };

  const ticketIs = (answer: Promise<unknown>) => {
    answer.catch(() => {});
    findOne.mockReturnValue({ sort: () => answer });
  };

  it("is the current ticket", async () => {
    ticketIs(Promise.resolve({ id: "t1", chargingStatus: "NOT_STARTED" }));
    buildPayload.mockResolvedValue({ id: "t1" });

    expect((await connect()).sent()).toEqual([
      { type: "initial", ticket: { id: "t1" } },
    ]);
  });

  it("is that there is no ticket", async () => {
    ticketIs(Promise.resolve(null));

    expect((await connect()).sent()).toEqual([{ type: "initial", ticket: null }]);
  });

  // The Stop button, or another device, may have been a moment earlier.
  describe.each([
    ["by this", true, ["completed"]],
    ["by somebody else", false, []],
  ])("when the charge was ended %s", (_who, ended, told) => {
    const running = {
      id: "t1",
      user: "u1",
      station: "station-1",
      chargingStatus: "IN_PROGRESS",
      startedAt: new Date(0),
    };

    beforeEach(() => {
      (calculateChargingProgressPercent as jest.Mock).mockReturnValue(100);
      (finalizeChargingTicket as jest.Mock).mockResolvedValue(ended);
      buildPayload.mockResolvedValue({ id: "t1" });
    });

    afterEach(() => {
      (calculateChargingProgressPercent as jest.Mock).mockReturnValue(0);
    });

    it("a new socket hears about it at most once", async () => {
      ticketIs(Promise.resolve(running));

      const types = (await connect()).sent().map(({ type }) => type);

      expect(types).toEqual([...told, "initial"]);
      expect(finalizeChargingTicket).toHaveBeenCalledWith(
        "t1",
        "u1",
        expect.objectContaining({
          ticketSnapshot: expect.objectContaining({ id: "t1", progressPercent: 100 }),
          outcome: "COMPLETED",
          endedAt: expect.any(Date),
        }),
      );
    });

    it("the timer says so at most once", async () => {
      ticketIs(Promise.resolve(null));
      const { ws, sent } = await connect();
      ws.send.mockClear();

      ensureChargingProgressTimer(running);
      await settle();

      expect(sent().map(({ type }) => type)).toEqual(told);
    });
  });

  // "No ticket" would be a guess, and the page would take a running charge for ended.
  it.each([
    [
      "the ticket cannot be looked up",
      () => ticketIs(Promise.reject(new Error("mongo down"))),
    ],
    [
      "the car cannot be saved",
      () => {
        ticketIs(Promise.resolve({ id: "t1", chargingStatus: "NOT_STARTED" }));
        buildPayload.mockRejectedValue(new Error("over quota"));
      },
    ],
  ])("is nothing when %s, and later progress still arrives", async (_when, arrange) => {
    arrange();

    const { ws, sent } = await connect();

    expect(sent()).toEqual([]);
    expect(ws.close).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error), stationId: "station-1" }),
      expect.any(String),
    );

    broadcastChargingProgress(buildChargingProgressKey("u1", "station-1"), {
      type: "progress",
    });
    expect(sent()).toEqual([{ type: "progress" }]);
  });
});
