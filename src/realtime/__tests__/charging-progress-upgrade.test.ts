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
  finalizeChargingTicket: jest.fn().mockResolvedValue({}),
  resolveChargingDurationMsForTicket: jest.fn().mockResolvedValue(1000),
  resolveChargingDurationMsFromSnapshot: jest.fn().mockReturnValue(1000),
  updateVehicleBatteryPercentage: jest.fn().mockResolvedValue({}),
}));

jest.mock("../../services/charging-history-service", () => ({
  recordChargingHistory: jest.fn().mockResolvedValue({}),
}));

jest.mock("../../utils/origins", () => ({
  __esModule: true,
  isAllowedOrigin: jest.fn(),
}));

import { initChargingProgressWebSocketServer } from "../charging-progress";
import { isAllowedOrigin } from "../../utils/origins";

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

const buildSocket = () => ({ write: jest.fn(), destroy: jest.fn() });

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

  it("lets an allowlisted origin through to session resolution", () => {
    isAllowedOriginMock.mockReturnValue(true);
    const { upgrade, sessionMiddleware } = buildHarness();
    const socket = buildSocket();

    upgrade(buildRequest("https://chargefinder.vercel.app"), socket, Buffer.alloc(0));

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
