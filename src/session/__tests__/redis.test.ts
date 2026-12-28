import net from "net";
import type { AddressInfo } from "net";

jest.mock("../../logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const listenOnAnyPort = async (server: net.Server) => {
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  return `redis://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

/** An address where nothing listens, which is what a stopped Redis looks like. */
const addressOfNothing = async () => {
  const server = net.createServer();
  const address = await listenOnAnyPort(server);
  await new Promise((resolve) => server.close(resolve));
  return address;
};

/** Says OK to everything, until it freezes. What was asked by then is answered later. */
const startFakeRedis = async () => {
  const connections = new Set<net.Socket>();
  let frozen = false;
  let waiting: (() => void)[] = [];

  const server = net.createServer((connection) => {
    connections.add(connection);
    connection.on("error", () => {});
    connection.on("data", (data) => {
      const commands = data.toString().match(/\*\d+\r\n/g) ?? [];
      const answer = () => {
        if (connection.writable) connection.write("+OK\r\n".repeat(commands.length));
      };
      if (frozen) waiting.push(answer);
      else answer();
    });
  });

  return {
    address: await listenOnAnyPort(server),
    freeze: () => {
      frozen = true;
    },
    thaw: () => {
      frozen = false;
      waiting.forEach((answer) => answer());
      waiting = [];
    },
    stop: () => {
      connections.forEach((connection) => connection.destroy());
      server.close();
    },
  };
};

const within = <T>(ms: number, work: Promise<T>) => {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("still waiting")), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
};

const until = async (condition: () => boolean) => {
  while (!condition()) await new Promise((resolve) => setTimeout(resolve, 20));
};

const loadRedis = (address: string): typeof import("../redis") => {
  process.env.REDIS_URL = address;
  jest.resetModules();
  return require("../redis");
};

// The client keeps trying to reach Redis, and calls itself open while it does. Commands
// used to wait for it to succeed, so one stopped Redis left every request hanging.
describe("while Redis is away", () => {
  let redis: typeof import("../redis");

  beforeAll(async () => {
    redis = loadRedis(await addressOfNothing());
    redis.connectRedis().catch(() => {});
  });

  it("this server is not ready", () => {
    expect(redis.sessionClient.isOpen).toBe(true);
    expect(redis.redisReady()).toBe(false);
  });

  it("no command waits for it to come back", async () => {
    for (const client of [redis.sessionClient, redis.cacheClient, redis.limiterClient]) {
      await expect(within(500, client.get("key"))).rejects.toThrow("The client is offline");
    }
  });

  it("shutting down does not wait for it either", async () => {
    await within(500, redis.disconnectRedis());

    expect(redis.sessionClient.isOpen).toBe(false);
  });
});

// It keeps its connections and answers nothing. Nothing broke, so every command waited,
// and /ready said that all was well.
describe("while Redis is frozen", () => {
  const HALF_A_MINUTE = 30_000;
  let fake: Awaited<ReturnType<typeof startFakeRedis>>;
  let redis: typeof import("../redis");

  beforeEach(async () => {
    fake = await startFakeRedis();
    redis = loadRedis(fake.address);
    await redis.connectRedis();
  });

  afterEach(async () => {
    fake.thaw();
    await redis.disconnectRedis();
    fake.stop();
  });

  it(
    "it counts as one that is away, until it answers again",
    async () => {
      expect(redis.redisReady()).toBe(true);
      fake.freeze();

      const clients = [redis.sessionClient, redis.cacheClient, redis.limiterClient];
      await Promise.all(
        clients.map((client) =>
          expect(within(5000, client.get("key"))).rejects.toThrow("Disconnects client"),
        ),
      );
      expect(redis.redisReady()).toBe(false);

      fake.thaw();
      await within(2000, until(redis.redisReady));
    },
    HALF_A_MINUTE,
  );

  it("shutting down does not wait for it", async () => {
    fake.freeze();
    const asked = redis.sessionClient.get("key").catch(() => {});

    await within(2000, redis.disconnectRedis());

    await asked;
    expect(redis.sessionClient.isOpen).toBe(false);
  });

  it(
    "one that is only quiet keeps its connections",
    async () => {
      const lost = jest.fn();
      redis.sessionClient.on("end", lost);

      await new Promise((resolve) => setTimeout(resolve, 3500));

      expect(lost).not.toHaveBeenCalled();
      expect(redis.redisReady()).toBe(true);
    },
    HALF_A_MINUTE,
  );
});
