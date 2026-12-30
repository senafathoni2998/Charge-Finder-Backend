import { randomUUID } from "node:crypto";
import os from "node:os";
import mongoose, { Types } from "mongoose";

import ChargingTicket from "../models/charging-ticket";
import HttpError from "../models/http-error";
import Station, { toGeoPoint } from "../models/station";
import User from "../models/user";
import Vehicle from "../models/vehicle";
import { closeChargingProgressSockets } from "../realtime/charging-progress";

/** Gives a test file a database of its own, which is gone again afterwards. */
export const useTestDatabase = () => {
  beforeAll(async () => {
    await mongoose.connect(process.env.TEST_MONGO_URI as string, {
      dbName: `cf_test_${randomUUID()}`,
      // The driver would load this with import(), which jest refuses, and then never
      // connects.
      runtimeAdapters: { os },
      serverSelectionTimeoutMS: 10_000,
    });
    // Without its unique indexes the database would let everything through.
    await Promise.all(Object.values(mongoose.models).map((model) => model.init()));
  });

  afterEach(async () => {
    // Stops the timers of charges that a test left running.
    closeChargingProgressSockets(1001);
    await Promise.all(
      Object.values(mongoose.models).map((model) => model.deleteMany({})),
    );
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
};

export const makeUser = (over: Record<string, unknown> = {}) =>
  User.create({
    name: "Driver",
    email: `${randomUUID()}@example.test`,
    password: "not-a-real-hash",
    region: "Jakarta",
    ...over,
  });

export const connector = (
  type: string,
  availablePorts: number,
  ports = 4,
  powerKW = 50,
) => ({ type, powerKW, ports, availablePorts });

export const makeStation = (over: Record<string, unknown> = {}) =>
  Station.create({
    name: `Station ${randomUUID()}`,
    lat: -6.2,
    lng: 106.8,
    address: "Jl. Uji 1",
    connectors: [connector("CCS2", 4), connector("Type2", 4), connector("CHAdeMO", 4)],
    status: "AVAILABLE",
    lastUpdatedISO: new Date().toISOString(),
    pricing: { currency: "IDR", perKwh: 2500 },
    ...over,
  });

let nextSourceId = 1;

/** A station that is really there, the way the import leaves it. */
export const makeRealStation = (over: Record<string, unknown> = {}) => {
  const { lat, lng } = { lat: -6.2, lng: 106.8, ...over };
  return Station.create({
    name: `SPKLU ${randomUUID()}`,
    lat,
    lng,
    location: toGeoPoint(lat, lng),
    address: "Jl. Nyata 1",
    connectors: [{ type: "CCS2", powerKW: 120, ports: 2 }],
    status: "UNKNOWN",
    lastUpdatedISO: "2026-11-12T00:00:00.000Z",
    pricing: { currency: "IDR" },
    operator: "PLN",
    source: { id: nextSourceId++, verifiedAt: new Date("2026-11-12") },
    ...over,
  });
};

export const makeVehicle = (
  owner: Types.ObjectId,
  over: Record<string, unknown> = {},
) =>
  Vehicle.create({
    name: "Car",
    connector_type: ["CCS2", "Type2"],
    min_power: 7,
    active: true,
    batteryPercent: 20,
    batteryCapacity: 60,
    owner,
    ...over,
  });

/** An unused ticket for 20 kWh on CCS2. */
export const makeTicket = async (
  user: Types.ObjectId,
  station: Types.ObjectId,
  over: Record<string, unknown> = {},
) => {
  const ticket = await ChargingTicket.create({
    user,
    station,
    connectorType: "CCS2",
    ticketKwh: 20,
    ...over,
  });
  await User.updateOne({ _id: user }, { $push: { tickets: ticket._id } });
  return ticket;
};

/** Somebody with a car that has been charging for a minute, on a port of their own. */
export const makeCharging = async (
  station: Types.ObjectId,
  over: Record<string, unknown> = {},
) => {
  const user = await makeUser();
  const vehicle = await makeVehicle(user._id, { chargingStatus: "CHARGING" });
  await Station.updateOne(
    { _id: station, "connectors.type": "CCS2" },
    { $inc: { "connectors.$.availablePorts": -1 } },
  );
  const ticket = await makeTicket(user._id, station, {
    vehicle: vehicle._id,
    chargingStatus: "IN_PROGRESS",
    portReserved: true,
    startedAt: new Date(Date.now() - 60_000),
    chargingDurationMs: 300_000,
    startingBatteryPercent: 20,
    targetBatteryPercent: 53,
    ...over,
  });
  return { user, vehicle, ticket };
};

/** Free ports per connector row, e.g. ["CCS2 3/4", "Type2 4/4"]. */
export const portsOf = async (stationId: unknown) => {
  const station = await Station.findById(stationId).lean();
  return station?.connectors.map(
    (row) => `${row.type} ${row.availablePorts}/${row.ports}`,
  );
};

/**
 * Lets something happen right after the next read of this kind, so that it always lands
 * in the middle of what is being tested. Needs jest.restoreAllMocks() afterwards.
 */
export const afterNextRead = (
  model: { find: unknown; findOne: unknown; findById: unknown },
  method: "find" | "findOne" | "findById",
  event: () => Promise<unknown>,
) => {
  const read = (model[method] as (...args: unknown[]) => { exec: () => Promise<unknown> })
    .bind(model);
  jest.spyOn(model as never, method as never).mockImplementationOnce(((...args: unknown[]) => {
    const query = read(...args);
    const exec = query.exec.bind(query);
    query.exec = async () => {
      const found = await exec();
      await event();
      return found;
    };
    return query;
  }) as never);
};

type Handler = (req: never, res: never, next: never) => unknown;

/** Calls a controller as this user, and answers what they would get back. */
export const call = async (
  handler: Handler,
  {
    user,
    body = {},
    params = {},
    query = {},
    file,
    session,
  }: {
    user?: { _id: Types.ObjectId; role?: string | null };
    body?: Record<string, unknown>;
    params?: Record<string, unknown>;
    query?: Record<string, unknown>;
    file?: { destination: string; filename: string };
    /** Instead of the one that `user` would have. */
    session?: object;
  },
) => {
  let answer: { status: number; body: any; to?: string } | null = null;
  const res = {
    set: () => res,
    vary: () => res,
    clearCookie: () => res,
    redirect: (status: number, to: string) => {
      answer = { status, body: null, to };
    },
    json: (json: unknown) => {
      answer = { status: 200, body: json };
    },
    status: (status: number) => ({
      json: (json: unknown) => {
        answer = { status, body: json };
      },
    }),
  };
  const next = (err: unknown) => {
    if (!(err instanceof HttpError)) throw err;
    answer = { status: err.code, body: { message: err.message } };
  };
  const who = user && { id: String(user._id), role: user.role };
  const req = { user: who, session: session ?? { user: who }, body, params, query, file };
  await handler(req as never, res as never, next as never);
  if (!answer) throw new Error("The controller did not answer.");
  return answer as { status: number; body: any; to?: string };
};
