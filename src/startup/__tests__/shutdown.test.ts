// Nothing handled SIGTERM before this: `grep "process.on" src/` outside tests
// returned nothing. Every deploy therefore killed the process mid-transaction,
// mid-WebSocket and mid-progress-tick — which is exactly how a charging session
// ends up stranded IN_PROGRESS with its connector port still reserved.

jest.mock("../../logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { createShutdownHandler } from "../shutdown";

const buildDeps = (over: Record<string, unknown> = {}) => ({
  server: {
    close: jest.fn((cb?: (err?: Error) => void) => cb?.()),
  },
  closeSockets: jest.fn(),
  disconnectMongo: jest.fn().mockResolvedValue(undefined),
  disconnectRedis: jest.fn().mockResolvedValue(undefined),
  exit: jest.fn(),
  onDraining: jest.fn(),
  ...over,
});

describe("createShutdownHandler", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("stops accepting connections, closes sockets, then disconnects the stores", async () => {
    const deps = buildDeps();

    await createShutdownHandler(deps as never)("SIGTERM");

    expect(deps.onDraining).toHaveBeenCalled();
    expect(deps.server.close).toHaveBeenCalled();
    // 1012 Service Restart tells the client this is a deploy, not an error — which
    // is what lets the frontend reconnect quietly instead of showing a failure.
    expect(deps.closeSockets).toHaveBeenCalledWith(1012);
    expect(deps.disconnectMongo).toHaveBeenCalled();
    expect(deps.disconnectRedis).toHaveBeenCalled();
    expect(deps.exit).toHaveBeenCalledWith(0);
  });

  it("marks the process draining before closing, so readiness fails first", async () => {
    const order: string[] = [];
    const deps = buildDeps({
      onDraining: jest.fn(() => order.push("draining")),
      server: {
        close: jest.fn((cb?: () => void) => {
          order.push("close");
          cb?.();
        }),
      },
    });

    await createShutdownHandler(deps as never)("SIGTERM");

    // Draining must be observable before the listener closes, or the load
    // balancer keeps routing requests into a process that is going away.
    expect(order).toEqual(["draining", "close"]);
  });

  it("is idempotent under a repeated signal", async () => {
    const deps = buildDeps();
    const shutdown = createShutdownHandler(deps as never);

    await Promise.all([shutdown("SIGTERM"), shutdown("SIGINT")]);

    expect(deps.server.close).toHaveBeenCalledTimes(1);
    expect(deps.exit).toHaveBeenCalledTimes(1);
  });

  it("still exits when a store refuses to disconnect", async () => {
    const deps = buildDeps({
      disconnectRedis: jest.fn().mockRejectedValue(new Error("redis stuck")),
    });

    await createShutdownHandler(deps as never)("SIGTERM");

    expect(deps.exit).toHaveBeenCalledWith(0);
  });

  it("force-exits if draining outlives the grace period", async () => {
    // A single hung keep-alive connection must not hold a deploy open forever.
    const deps = buildDeps({
      server: { close: jest.fn(() => {}) },
    });

    void createShutdownHandler(deps as never)("SIGTERM");
    await Promise.resolve();
    jest.advanceTimersByTime(20_000);

    expect(deps.exit).toHaveBeenCalledWith(1);
  });
});
