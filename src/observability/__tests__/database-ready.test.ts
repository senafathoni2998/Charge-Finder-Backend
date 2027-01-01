import mongoose from "mongoose";

import { logger } from "../../logger";
import Station from "../../models/station";
import { databaseReady } from "../database-ready";

jest.mock("../../logger", () => ({ logger: { error: jest.fn() } }));

let connected: boolean;
// Mongoose does not let jest spy on this one.
Object.defineProperty(mongoose.connection, "readyState", { get: () => (connected ? 1 : 0) });
const read = jest.spyOn(Station.collection, "findOne");

// What MongoDB says once the login of the server is deleted. The connections stay.
const refused = Object.assign(new Error("Command find requires authentication"), { code: 13 });

const answers = () => Promise.resolve(null);
const refuses = () => Promise.reject(refused);
const isSilent = () => new Promise<null>(() => {});

beforeEach(() => {
  jest.useFakeTimers();
  connected = true;
});

// Forgets the last answer.
afterEach(async () => {
  await jest.runAllTimersAsync();
  jest.useRealTimers();
});

it("is ready when it can be read, whether or not there is anything in it", async () => {
  read.mockImplementation(answers);

  expect(await databaseReady()).toBe(true);
  expect(read).toHaveBeenCalledTimes(1);
});

it("is not ready when it refuses to be read, however well connected", async () => {
  read.mockImplementation(refuses);

  expect(await databaseReady()).toBe(false);
  expect(logger.error).toHaveBeenCalledWith({ err: refused }, expect.any(String));
});

it("is not ready when it has not answered after two seconds", async () => {
  read.mockImplementation(isSilent);
  const told = jest.fn();
  void databaseReady().then(told);

  await jest.advanceTimersByTimeAsync(1900);
  expect(told).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(100);
  expect(told).toHaveBeenCalledWith(false);
});

// It would wait for the connection to come back.
it("is not read while there is no connection", async () => {
  connected = false;

  expect(await databaseReady()).toBe(false);
  expect(read).not.toHaveBeenCalled();
});

// Also while it is in trouble, because that is when everybody looks.
it.each([
  ["answers", answers, 0],
  ["refuses", refuses, 0],
  ["is silent", isSilent, 2000],
])("is read once at a time, and once a second, while it %s", async (_what, reply, takes) => {
  read.mockImplementation(reply);
  const askAllTheTime = async (ms: number) => {
    for (let passed = 0; passed < ms; passed += 100) {
      void databaseReady();
      await jest.advanceTimersByTimeAsync(100);
    }
  };

  await askAllTheTime(takes + 900);
  expect(read).toHaveBeenCalledTimes(1);

  // A monitor looks again within seconds. One bad moment may not count twice.
  await askAllTheTime(200);
  expect(read).toHaveBeenCalledTimes(2);
});
