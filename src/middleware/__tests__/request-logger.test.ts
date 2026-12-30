import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";

const mockLines: string[] = [];
jest.mock("../../logger", () => ({
  logger: jest.requireActual("pino")(
    { level: "info" },
    { write: (line: string) => mockLines.push(line) },
  ),
}));

import { requestLogger } from "../request-logger";

let server: Server;
beforeAll((done) => {
  const app = express();
  app.use(requestLogger);
  app.use((_req, res) => {
    res.json({});
  });
  server = app.listen(0, "127.0.0.1", () => done());
});
afterAll((done) => {
  server.close(done);
});
beforeEach(() => {
  mockLines.length = 0;
});

const ask = async (path: string, headers: Record<string, string> = {}) => {
  const { port } = server.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { headers });
  const [line] = mockLines.map((text) => JSON.parse(text));
  return { id: response.headers.get("x-request-id"), logged: line.req };
};

// Together with the address of the person, a log of these is a log of where they were.
it("does not write down where somebody is", async () => {
  const { logged } = await ask("/api/stations?lat=-6.2088&lng=106.8456&radiusKm=25");
  expect(logged.url).toBe("/api/stations?lat=*&lng=*&radiusKm=25");
});

// With these somebody else could finish signing in.
it("does not write down what Google sends back with somebody", async () => {
  const { logged } = await ask("/api/auth/google/callback?state=abc&code=4%2Fxyz&scope=email");
  expect(logged.url).toBe("/api/auth/google/callback?state=*&code=*&scope=email");
});

// Whoever signs in from the map comes back to that place, and the address says where it is.
it("does not write down where somebody was going when they signed in", async () => {
  const { logged } = await ask("/api/auth/google?next=%2F%3Fmap%3D15%2F-6.2088%2F106.8456");
  expect(logged.url).toBe("/api/auth/google?next=*");
});

it("keeps the id that a proxy has given a request", async () => {
  const { id, logged } = await ask("/api/stations", { "X-Request-Id": "9f1c-22:a_b.c" });
  expect(id).toBe("9f1c-22:a_b.c");
  expect(logged.id).toBe(id);
});

// It ends up in every log line of the request, whoever sent it.
it.each(["a".repeat(5_000), "with spaces", "caf\u00e9"])(
  "gives a request another id than %.12s",
  async (given) => {
    const { id, logged } = await ask("/api/stations", { "X-Request-Id": given });
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(logged.id).toBe(id);
  },
);
