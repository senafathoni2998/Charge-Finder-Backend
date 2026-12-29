import { createDecipheriv, createECDH, hkdfSync, randomBytes } from "node:crypto";
import { Types } from "mongoose";

import { config } from "../config";
import { deleteUser, updateUser } from "../controllers/admin-controllers";
import { passwordUpdate } from "../controllers/profile-controllers";
import { forgetDevice, getPushKey, saveDevice } from "../controllers/push-controllers";
import { cancelCharging } from "../controllers/station/charging/cancel-charging";
import { getWatch, unwatchStation, watchStation } from "../controllers/station/station-watches";
import { updateStation } from "../controllers/station/station-admin";
import PushSubscription from "../models/push-subscription";
import Station from "../models/station";
import StationWatch from "../models/station-watch";
import User from "../models/user";
import { broadcastChargingProgress } from "../realtime/charging-progress";
import { sweepWatches, tellWatchers } from "../services/push/station-watch";
import { publicKeyOf } from "../services/push/web-push";
import { DEMO_USER } from "../startup/data/demo-data";
import {
  call,
  connector,
  makeCharging,
  makeRealStation,
  makeStation,
  makeUser,
  makeVehicle,
  useTestDatabase,
} from "./helpers";

useTestDatabase();

const KEY = "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw";
const before = { appUrl: config.appUrl, key: config.push.privateKey };

/** A browser that can be sent messages, and can read them. */
const makeBrowser = (service = "https://fcm.googleapis.com/fcm/send") => {
  const pair = createECDH("prime256v1");
  const publicKey = pair.generateKeys();
  const auth = randomBytes(16);
  return {
    subscription: {
      endpoint: `${service}/${randomBytes(8).toString("hex")}`,
      keys: { p256dh: publicKey.toString("base64url"), auth: auth.toString("base64url") },
    },
    read: (body: Uint8Array) => {
      const bytes = Buffer.from(body);
      const [salt, theirs] = [bytes.subarray(0, 16), bytes.subarray(21, 86)];
      const derive = (secret: Buffer, from: Buffer, info: Buffer | string, length: number) =>
        Buffer.from(hkdfSync("sha256", secret, from, info, length));
      const info = Buffer.concat([Buffer.from("WebPush: info\0"), publicKey, theirs]);
      const secret = derive(pair.computeSecret(theirs), auth, info, 32);
      const key = derive(secret, salt, "Content-Encoding: aes128gcm\0", 16);
      const nonce = derive(secret, salt, "Content-Encoding: nonce\0", 12);
      const cipher = createDecipheriv("aes-128-gcm", key, nonce);
      cipher.setAuthTag(bytes.subarray(-16));
      const text = Buffer.concat([cipher.update(bytes.subarray(86, -16)), cipher.final()]);
      return JSON.parse(text.subarray(0, -1).toString());
    },
  };
};
type Browser = ReturnType<typeof makeBrowser>;

// Stands in for the services of the browser makers.
let sent: { endpoint: string; body: Uint8Array; ttl: string }[];
let answer: number;
let service: jest.SpyInstance;
beforeEach(() => {
  config.push.privateKey = KEY;
  config.appUrl = "https://app.example.test";
  sent = [];
  answer = 201;
  service = jest.spyOn(global, "fetch").mockImplementation(async (url, request) => {
    sent.push({
      endpoint: String(url),
      body: request!.body as Uint8Array,
      ttl: (request!.headers as Record<string, string>).TTL,
    });
    return new Response(null, { status: answer });
  });
});
afterEach(() => {
  service.mockRestore();
  config.push.privateKey = before.key;
  config.appUrl = before.appUrl;
});

const save = (
  user: { _id: Types.ObjectId; role?: string | null },
  browser: Browser,
  over: object = {},
) =>
  call(saveDevice, { user, body: { ...browser.subscription, language: "id", ...over } });
const devicesOf = (user: { _id: Types.ObjectId }) => PushSubscription.find({ user: user._id }).lean();
/** What a browser got, in the order it came. */
const inboxOf = ({ subscription, read }: Browser) =>
  sent.filter(({ endpoint }) => endpoint === subscription.endpoint).map(({ body }) => read(body));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** The news is sent without anybody waiting for it, so this looks until it is so. */
const until = async (isSo: () => unknown) => {
  const from = Date.now();
  while (!(await isSo()) && Date.now() - from < 10_000) await sleep(20);
};
/** Until this many messages are sent, and a moment longer: there may be one too many. */
const settle = async (messages = 0) => {
  await until(() => sent.length >= messages);
  await sleep(150);
};

describe("a device", () => {
  it("is told which key our messages are signed with", async () => {
    const user = await makeUser();
    expect((await call(getPushKey, { user })).body).toEqual({ key: publicKeyOf(KEY) });
    config.push.privateKey = undefined;
    expect((await call(getPushKey, { user })).body).toEqual({ key: null });
  });

  it("is remembered once, with its latest language", async () => {
    const user = await makeUser();
    const phone = makeBrowser();
    expect((await save(user, phone)).status).toBe(201);
    expect((await save(user, phone, { language: "en" })).status).toBe(201);
    expect(await devicesOf(user)).toEqual([
      expect.objectContaining({ ...phone.subscription, language: "en" }),
    ]);
  });

  // Two people share a computer. The first one signed out, or the session just ended.
  it("belongs to whoever signed in on it last", async () => {
    const [first, second] = [await makeUser(), await makeUser()];
    const shared = makeBrowser();
    await save(first, shared);
    await save(second, shared);
    expect(await devicesOf(first)).toHaveLength(0);
    expect(await devicesOf(second)).toHaveLength(1);
  });

  it("can be forgotten, but not by somebody else", async () => {
    const [user, other] = [await makeUser(), await makeUser()];
    const phone = makeBrowser();
    await save(user, phone);
    const { endpoint } = phone.subscription;
    await call(forgetDevice, { user: other, body: { endpoint } });
    expect(await devicesOf(user)).toHaveLength(1);
    expect((await call(forgetDevice, { user, body: { endpoint } })).status).toBe(200);
    expect(await devicesOf(user)).toHaveLength(0);
  });

  it("makes room for a new one when there are ten", async () => {
    const user = await makeUser();
    const browsers = Array.from({ length: 12 }, () => makeBrowser());
    for (const browser of browsers) await save(user, browser);
    const kept = (await devicesOf(user)).map(({ endpoint }) => endpoint);
    expect(kept.sort()).toEqual(
      browsers.slice(2).map(({ subscription }) => subscription.endpoint).sort(),
    );
  });

  it.each([
    ["an address in our own network", { endpoint: "http://127.0.0.1:6379/" }],
    ["an address of anybody", { endpoint: "https://evil.example.test/x" }],
    ["a key that is no key", { keys: { p256dh: "AAAA", auth: "BTBZMqHH6r4Tts7J_aSIgg" } }],
    ["no keys", { keys: undefined }],
    ["no address", { endpoint: { $ne: "" } }],
  ])("is refused with %s", async (_what, over) => {
    const user = await makeUser();
    expect((await save(user, makeBrowser(), over)).status).toBe(422);
    expect(await devicesOf(user)).toHaveLength(0);
  });

  it("is not wanted while there is no key", async () => {
    config.push.privateKey = undefined;
    expect((await save(await makeUser(), makeBrowser())).status).toBe(503);
  });

  // Everybody can sign in on it. Weeks later a visitor would still hear of the cars of
  // others.
  it("is not remembered for the example account", async () => {
    const user = await makeUser({ email: DEMO_USER.email });
    const station = await makeStation();
    const params = { stationId: station.id };
    expect((await call(getPushKey, { user })).body).toEqual({ key: null });
    expect((await save(user, makeBrowser())).status).toBe(503);
    expect(await devicesOf(user)).toHaveLength(0);
    expect((await call(getWatch, { user, params })).body).toEqual({ available: false, until: null });
    expect((await call(watchStation, { user, params })).status).toBe(503);
  });

  // On a computer of somebody else, where they never signed out. After this long without
  // them it asks for their password again, and it told about their car for years.
  it.each([
    ["user", 30],
    ["admin", 1],
  ])("of a %s is only remembered for %i days after the app was open", async (role, days) => {
    const user = await makeUser({ role });
    const phone = makeBrowser();
    const daysLeft = async () => {
      const [until] = await PushSubscription.distinct("expiresAt", { user: user._id });
      return (Number(until) - Date.now()) / (24 * 60 * 60 * 1000);
    };
    await save(user, phone);
    expect(await daysLeft()).toBeCloseTo(days, 2);
    await PushSubscription.updateMany({}, { $set: { expiresAt: new Date(Date.now() + 1000) } });
    await save(user, phone);
    expect(await daysLeft()).toBeCloseTo(days, 2);
  });

  // Somebody else has it now, or that is what the change is about.
  it.each([
    ["the password changes", async (id: string) => {
      const user = (await User.findById(id))!;
      return call(passwordUpdate, {
        session: { user: { id }, cookie: {}, regenerate: (d: () => void) => d(), save: (d: () => void) => d() },
        user,
        body: { userId: id, currentPassword: "secret1", newPassword: "secret2" },
      });
    }],
    ["an admin suspends the account", async (id: string) =>
      call(updateUser, { user: await makeUser(), params: { userId: id }, body: { status: "suspended" } })],
    ["the account is deleted", async (id: string) =>
      call(deleteUser, { user: await makeUser(), params: { userId: id } })],
  ])("is forgotten when %s", async (_why, end) => {
    const bcrypt = require("bcryptjs");
    const user = await makeUser({ password: await bcrypt.hash("secret1", 4) });
    const station = await makeStation();
    await save(user, makeBrowser());
    await StationWatch.create({ user: user._id, station: station._id, expiresAt: new Date(Date.now() + 1e6) });

    expect((await end(user.id)).status).toBe(200);
    expect(await devicesOf(user)).toHaveLength(0);
    expect(await StationWatch.countDocuments({ user: user._id })).toBe(0);
  });
});

/** Somebody with a phone, at a station with one port that is taken. */
let places = 0;
const waiting = async (language = "id") => {
  const station = await makeStation({
    name: "Rest Area KM 57",
    address: `Jl. Tol ${places++}`,
    connectors: [connector("CCS2", 1, 1), connector("CHAdeMO", 1, 1)],
  });
  const { user: driver } = await makeCharging(station._id);
  const user = await makeUser();
  await makeVehicle(user._id, { active: true, connector_type: ["CCS2"] });
  const phone = makeBrowser();
  await save(user, phone, { language });
  const watch = await call(watchStation, { user, params: { stationId: station.id } });
  return { station, driver, user, phone, watch };
};
const leave = (driver: { _id: Types.ObjectId }, station: { id: string }) =>
  call(cancelCharging, { user: driver, body: { stationId: station.id } });

describe("waiting for a free port", () => {
  it("ends with one message, as soon as somebody leaves", async () => {
    const { station, driver, phone, watch } = await waiting();
    expect(watch.status).toBe(201);
    expect(Date.parse(watch.body.until) - Date.now()).toBeGreaterThan(2.9 * 3_600_000);
    await tellWatchers(station.id);
    expect(inboxOf(phone)).toEqual([]);

    expect((await leave(driver, station)).status).toBe(200);
    await settle(1);
    expect(inboxOf(phone)).toEqual([
      {
        title: "Ada port kosong",
        body: "CCS2 di Rest Area KM 57 sekarang kosong. Portnya tidak dipesankan, jadi bisa keduluan orang lain.",
        tag: `port-free-${station.id}`,
        url: `/station/${station.id}`,
      },
    ]);
    // Later than this it says nothing about now.
    expect(sent[0].ttl).toBe("600");

    await tellWatchers(station.id);
    expect(inboxOf(phone)).toHaveLength(1);
  });

  it("speaks the language of the page", async () => {
    const { station, driver, phone } = await waiting("en");
    await leave(driver, station);
    await settle(1);
    expect(inboxOf(phone)[0]).toMatchObject({
      title: "A port is free",
      body: "CCS2 at Rest Area KM 57 is free now. It is not reserved for you, so somebody else can take it first.",
    });
  });

  it("tells everybody who waits, on every device", async () => {
    const { station, driver, user, phone } = await waiting();
    const [laptop, other] = [makeBrowser(), makeBrowser("https://web.push.apple.com")];
    await save(user, laptop);
    const neighbour = await makeUser();
    await makeVehicle(neighbour._id, { active: true, connector_type: ["CCS2"] });
    await save(neighbour, other);
    await call(watchStation, { user: neighbour, params: { stationId: station.id } });

    await leave(driver, station);
    await settle(3);
    expect([phone, laptop, other].map((browser) => inboxOf(browser).length)).toEqual([1, 1, 1]);
  });

  it("goes on when only another plug is free", async () => {
    const { station, user, phone } = await waiting();
    // Only CHAdeMO is free, which does not fit the car.
    expect((await Station.findById(station._id).lean())?.connectors.map((c) => c.availablePorts)).toEqual([0, 1]);
    await tellWatchers(station.id);
    expect(inboxOf(phone)).toEqual([]);
    expect(await StationWatch.countDocuments({ user: user._id })).toBe(1);
  });

  // The page lets them choose, without changing which car they use elsewhere.
  it("goes by the car that they came with", async () => {
    const { station, user, phone } = await waiting();
    const other = await makeVehicle(user._id, { active: false, connector_type: ["CHAdeMO"] });
    const stranger = await makeVehicle((await makeUser())._id, { connector_type: ["CHAdeMO"] });
    const watchFor = (vehicleId: string) =>
      call(watchStation, { user, params: { stationId: station.id }, body: { vehicleId } });
    expect((await watchFor(stranger.id)).status).toBe(404);
    expect((await watchFor(other.id)).status).toBe(201);
    await tellWatchers(station.id);
    expect(inboxOf(phone)[0].body).toMatch(/^CHAdeMO di Rest Area/);
  });

  // It was taken again in the same moment, or the station closed.
  it.each([
    ["the port is gone again", { "connectors.0.availablePorts": 0 }],
    ["the station is offline", { status: "OFFLINE", "connectors.0.availablePorts": 1 }],
  ])("says nothing when %s", async (_why, change) => {
    const { station, phone } = await waiting();
    await Station.updateOne({ _id: station._id }, { $set: change });
    await tellWatchers(station.id);
    expect(inboxOf(phone)).toEqual([]);
    expect(await StationWatch.countDocuments()).toBe(1);
  });

  it("can be asked about, and given up", async () => {
    const { station, user, phone, driver } = await waiting();
    const ask = async () => (await call(getWatch, { user, params: { stationId: station.id } })).body;
    expect(await ask()).toEqual({ available: true, until: expect.any(Date) });
    expect((await call(unwatchStation, { user, params: { stationId: station.id } })).status).toBe(200);
    expect(await ask()).toEqual({ available: true, until: null });
    await leave(driver, station);
    await settle();
    expect(inboxOf(phone)).toEqual([]);

    config.push.privateKey = undefined;
    expect(await ask()).toEqual({ available: false, until: null });
  });

  it("stops after three hours", async () => {
    const { station, driver, phone } = await waiting();
    await StationWatch.updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    await leave(driver, station);
    await settle();
    expect(inboxOf(phone)).toEqual([]);
  });

  it("is only possible at a sample", async () => {
    const user = await makeUser();
    const real = await makeRealStation();
    expect((await call(watchStation, { user, params: { stationId: real.id } })).status).toBe(409);
    const nowhere = String(new Types.ObjectId());
    expect((await call(watchStation, { user, params: { stationId: nowhere } })).status).toBe(404);
  });

  it("also ends when an admin makes room, or nobody said that there is", async () => {
    const { station, phone, user } = await waiting();
    const changed = await call(updateStation, {
      user,
      body: { stationId: station.id, connectors: [{ ...connector("CCS2", 1, 2), original: 0 }] },
    });
    expect(changed.status).toBe(200);
    await settle(1);
    expect(inboxOf(phone)).toHaveLength(1);

    const second = await waiting();
    await Station.updateOne({ _id: second.station._id }, { $set: { "connectors.0.availablePorts": 1 } });
    await sweepWatches();
    expect(inboxOf(second.phone)).toHaveLength(1);
  });
});

describe("a browser that is not there any more", () => {
  it("hears nothing when nobody has opened the app there for too long", async () => {
    const { station, driver, phone } = await waiting();
    await PushSubscription.updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    await leave(driver, station);
    await settle();
    expect(inboxOf(phone)).toEqual([]);
  });

  it("is forgotten", async () => {
    const { station, driver, user } = await waiting();
    const updatedAt = new Date(Date.now() - 2 * 60_000);
    await PushSubscription.updateMany({}, { $set: { updatedAt } }, { timestamps: false });
    answer = 410;
    await leave(driver, station);
    await until(async () => !(await devicesOf(user)).length);
    expect(await devicesOf(user)).toHaveLength(0);
  });

  // Google said so of a browser that had just signed up, and took messages for it seconds
  // later. We had forgotten it by then, and it heard nothing until the app was opened again.
  it("is kept when it has only just said that it is there", async () => {
    const { station, driver, user } = await waiting();
    answer = 410;
    await leave(driver, station);
    await settle(1);
    expect(sent).toHaveLength(1);
    expect(await devicesOf(user)).toHaveLength(1);
  });

  it("is kept when its service only has a bad day", async () => {
    const { station, driver, user } = await waiting();
    answer = 500;
    expect((await leave(driver, station)).status).toBe(200);
    await settle(1);
    expect(await devicesOf(user)).toHaveLength(1);
  });

  // Nobody can stop charging because Google does not answer.
  it("never holds anybody up", async () => {
    const { station, driver } = await waiting();
    service.mockImplementation(() => new Promise(() => {}));
    const from = Date.now();
    expect((await leave(driver, station)).status).toBe(200);
    expect(Date.now() - from).toBeLessThan(1500);
  });
});

describe("a charge", () => {
  const tell = async (payload: object, { language = "id", messages = 1 } = {}) => {
    const user = await makeUser();
    const phone = makeBrowser();
    await save(user, phone, { language });
    broadcastChargingProgress(`${user.id}:s1`, payload);
    await settle(messages);
    return inboxOf(phone);
  };
  const stationInfo = { name: "Rest Area KM 57" };

  it("says that it is done, also when the page is closed", async () => {
    expect(await tell({ type: "completed", ticket: null, completedTicket: { stationInfo } })).toEqual([
      {
        title: "Pengisian selesai",
        body: "Mobil Anda selesai mengisi daya di Rest Area KM 57.",
        // The page uses the same one, so that the two are not shown both.
        tag: "charge-complete-s1",
        url: "/station/s1",
      },
    ]);
  });

  it("says when the battery is at the level that was asked for", async () => {
    const payload = { type: "target-reached", notifyAtPercent: 80, ticket: { stationInfo } };
    expect(await tell(payload, { language: "en" })).toEqual([
      {
        title: "Battery at 80%",
        body: "Your car's battery reached 80% at Rest Area KM 57.",
        tag: "charge-target-s1",
        url: "/station/s1",
      },
    ]);
  });

  it.each(["started", "progress", "cancelled"])("says nothing about %s", async (type) => {
    expect(await tell({ type, ticket: { stationInfo } }, { messages: 0 })).toEqual([]);
  });

  it("says nothing without a key", async () => {
    const user = await makeUser();
    await save(user, makeBrowser());
    config.push.privateKey = undefined;
    broadcastChargingProgress(`${user.id}:s1`, { type: "completed", completedTicket: { stationInfo } });
    await settle();
    expect(sent).toEqual([]);
  });
});
