// Nothing handled SIGTERM before this: `grep "process.on" src/` outside tests
// returned nothing. Every deploy therefore killed the process mid-transaction,
// mid-WebSocket and mid-progress-tick — which is exactly how a charging session
// ends up stranded IN_PROGRESS with its connector port still reserved.

jest.mock("../../logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { once } from "events";
import http from "http";
import net, { type AddressInfo } from "net";

import { createShutdownHandler } from "../shutdown";

const buildServer = (close: (cb: (err?: Error) => void) => void) => ({
  on: jest.fn(),
  close: jest.fn(close),
  closeIdleConnections: jest.fn(),
  closeAllConnections: jest.fn(),
});

const buildDeps = (over: Record<string, unknown> = {}) => ({
  server: buildServer((cb) => cb()),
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
      server: buildServer((cb) => {
        order.push("close");
        cb();
      }),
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

  // The listener only counts as closed once every connection has ended, and a charging
  // screen stays connected until somebody closes it. Waiting for the one before doing the
  // other took the whole grace period, on every deploy.
  it("closes the sockets while it waits for the connections to end", async () => {
    let lastConnectionEnded: () => void = () => {};
    const deps = buildDeps({
      server: buildServer((cb) => {
        lastConnectionEnded = cb;
      }),
      closeSockets: jest.fn(() => lastConnectionEnded()),
    });

    void createShutdownHandler(deps as never)("SIGTERM");
    await jest.advanceTimersByTimeAsync(0);

    expect(deps.exit).toHaveBeenCalledWith(0);
  });

  // A browser keeps its connection for the next request, so this one only becomes idle
  // after the listener has closed, when nobody looks for idle connections any more.
  it("hangs up as soon as the last answer is out", async () => {
    jest.useRealTimers();
    let answer: () => void = () => {};
    const server = http.createServer((_req, res) => {
      answer = () => res.end("done");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const deps = buildDeps({ server });
    const shutdown = createShutdownHandler(deps as never);
    const agent = new http.Agent({ keepAlive: true });
    const answered = new Promise<string>((resolve, reject) => {
      const { port } = server.address() as AddressInfo;
      http
        .get({ port, host: "127.0.0.1", agent }, (res) =>
          res.on("data", (text) => resolve(String(text))),
        )
        .on("error", reject);
    });
    await new Promise((resolve) => server.once("request", resolve));

    const done = shutdown("SIGTERM");
    // Longer than it takes to look for idle connections a few times.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(deps.exit).not.toHaveBeenCalled();
    answer();
    expect(await answered).toBe("done");
    const since = Date.now();
    await done;

    expect(Date.now() - since).toBeLessThan(1000);
    expect(deps.exit).toHaveBeenCalledWith(0);
    agent.destroy();
  });

  // Browsers open one in advance. Nothing was ever asked on it, and Node calls only those
  // idle that have been used.
  it("hangs up on a connection that was never used", async () => {
    jest.useRealTimers();
    const server = http.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const deps = buildDeps({ server });
    const shutdown = createShutdownHandler(deps as never);
    const { port } = server.address() as AddressInfo;
    const unused = net.connect(port, "127.0.0.1");
    await once(server, "connection");

    const done = shutdown("SIGTERM").then(() => "done");
    const late = new Promise((resolve) => setTimeout(resolve, 1000, "still open"));

    expect(await Promise.race([done, late])).toBe("done");
    unused.destroy();
  });

  it("force-exits if draining outlives the grace period", async () => {
    // A single hung keep-alive connection must not hold a deploy open forever.
    const deps = buildDeps({
      server: buildServer(() => {}),
    });

    void createShutdownHandler(deps as never)("SIGTERM");
    await Promise.resolve();
    jest.advanceTimersByTime(20_000);

    expect(deps.exit).toHaveBeenCalledWith(1);
  });
});
