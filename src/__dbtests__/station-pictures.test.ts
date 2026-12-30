import fs from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { Types } from "mongoose";

// The real one is a kind of module that jest cannot read.
jest.mock("uuid", () => ({ v4: () => jest.requireActual("node:crypto").randomUUID() }));

// What the server keeps for a while, so that a page is not read from the database each time.
const mockKept = new Map<string, string>();
jest.mock("../session/redis", () => ({
  ...jest.requireActual("../session/redis"),
  cacheClient: {
    isReady: true,
    get: async (key: string) => mockKept.get(key) ?? null,
    set: async (key: string, value: string) => mockKept.set(key, value),
    del: async (key: string) => mockKept.delete(key),
  },
}));

import Station from "../models/station";
import { forgetRealStations, realStations } from "../services/real-stations";
import { removeRealStations } from "../services/real-stations-import";
import { afterNextRead, makeRealStation, makeStation, useTestDatabase } from "./helpers";

useTestDatabase();

type Make = (over?: Record<string, unknown>) => Promise<{ id?: string }>;

let role: string | null;
let server: Server;
let folder: string;
const home = process.cwd();

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: String(new Types.ObjectId()), role } as never;
    next();
  });
  app.get("/api/stations/:stationId", require("../controllers/station-controllers").getStationById);
  app.use("/api/stations", require("../routes/station-routes"));
  app.use(require("../middleware/error-handler").errorHandler);
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "cf-pictures-"));
  process.chdir(folder);
});

afterAll(async () => {
  process.chdir(home);
  fs.rmSync(folder, { recursive: true });
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

afterEach(() => jest.restoreAllMocks());

beforeEach(() => {
  role = "admin";
  forgetRealStations();
  mockKept.clear();
  fs.rmSync(path.join(folder, "uploads"), { recursive: true, force: true });
});

const send = async (method: string, address: string, body?: FormData | object) => {
  const { port } = server.address() as AddressInfo;
  const isForm = body instanceof FormData;
  const response = await fetch(`http://127.0.0.1:${port}/api/stations${address}`, {
    method,
    ...(!isForm && body && { headers: { "content-type": "application/json" } }),
    body: isForm ? body : body && JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
};

const image = (type = "image/jpeg") => new Blob(["not really a picture"], { type });

const photo = (over: Record<string, Blob | string | null> = {}) => {
  const form = new FormData();
  const fields = { picture: image(), thumb: image(), ...over };
  for (const [name, value] of Object.entries(fields)) {
    if (typeof value === "string") form.set(name, value);
    else if (value) form.set(name, value, "photo.jpg");
  }
  return form;
};

const add = (id: unknown, over?: Parameters<typeof photo>[0]) =>
  send("POST", `/${id}/pictures`, photo(over));

/** Files there are, whatever they belong to. */
const files = () =>
  fs
    .readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(folder, path.join(entry.parentPath, entry.name)));

/** What a request leaves behind goes a moment after its answer. */
const filesLeft = async (count: number) => {
  for (let i = 0; i < 40 && files().length !== count; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return files();
};

const labels = async (id: unknown) =>
  (await Station.findById(id).lean())?.pictures?.map(({ label }) => label ?? null);

describe.each<[string, Make]>([
  ["a sample", makeStation],
  ["a real station", makeRealStation],
])("the photos of %s", (_, make) => {
  it("have a size for the page and one for the list", async () => {
    const station = await make();
    const { status, body } = await add(station.id, { label: "  Basement B1  " });
    expect(status).toBe(201);
    expect(body.pictures).toEqual([
      {
        id: expect.stringMatching(/^[0-9a-f]{24}$/),
        path: expect.stringMatching(/^uploads\/images\/\d{4}\/\d\d\/[-0-9a-f]{36}\.jpeg$/),
        thumb: expect.stringMatching(/^uploads\/images\/\d{4}\/\d\d\/[-0-9a-f]{36}\.jpeg$/),
        label: "Basement B1",
      },
    ]);
    const [{ path: large, thumb }] = body.pictures;
    expect(files().sort()).toEqual([large, thumb].sort());

    const page = await send("GET", `/${station.id}`);
    expect(page.body.station.pictures).toMatchObject(body.pictures);
  });

  it("are on the page right away, also when somebody has just looked at it", async () => {
    const station = await make();
    const shown = async () => (await send("GET", `/${station.id}`)).body.station.pictures.length;
    expect(await shown()).toBe(0);
    const [{ id }] = (await add(station.id)).body.pictures;
    expect(await shown()).toBe(1);
    await send("DELETE", `/${station.id}/pictures/${id}`);
    expect(await shown()).toBe(0);
  });

  it("do not undo what somebody else did at that very moment", async () => {
    const station = await make();
    const theirs = { path: "uploads/images/a.jpeg", thumb: "uploads/images/b.jpeg", label: "theirs" };
    afterNextRead(Station, "findById", () =>
      Station.updateOne({ _id: station.id }, { $push: { pictures: theirs } }),
    );
    expect((await add(station.id, { label: "mine" })).status).toBe(201);
    expect(await labels(station.id)).toEqual(["theirs", "mine"]);
  });

  it("stay in the order they came in, until one is made the first", async () => {
    const station = await make();
    for (const label of ["one", "two", "three"]) await add(station.id, { label });
    expect(await labels(station.id)).toEqual(["one", "two", "three"]);

    const { pictures } = (await send("GET", `/${station.id}`)).body.station;
    const answer = await send("PATCH", `/${station.id}/pictures/${pictures[2].id}`, { first: true });
    expect(answer.status).toBe(200);
    expect(answer.body.pictures.map(({ label }: { label: string }) => label)).toEqual([
      "three",
      "one",
      "two",
    ]);
    expect(await labels(station.id)).toEqual(["three", "one", "two"]);
    expect(files()).toHaveLength(6);
  });

  it("can get another caption, or none", async () => {
    const station = await make();
    const [{ id }] = (await add(station.id, { label: "Gate" })).body.pictures;
    const change = (body: object) => send("PATCH", `/${station.id}/pictures/${id}`, body);
    expect((await change({ label: "Gate 2" })).body.pictures).toMatchObject([{ id, label: "Gate 2" }]);
    expect((await change({ label: "" })).body.pictures).toEqual([
      { id, path: expect.any(String), thumb: expect.any(String) },
    ]);
    expect(await labels(station.id)).toEqual([null]);
  });

  it("are taken away with both of their files", async () => {
    const station = await make();
    await add(station.id, { label: "stays" });
    const { pictures } = (await add(station.id, { label: "goes" })).body;
    const answer = await send("DELETE", `/${station.id}/pictures/${pictures[1].id}`);
    expect(answer).toEqual({ status: 200, body: { pictures: [pictures[0]] } });
    expect((await filesLeft(2)).sort()).toEqual([pictures[0].path, pictures[0].thumb].sort());

    // Two clicks, or somebody else was faster.
    expect(await send("DELETE", `/${station.id}/pictures/${pictures[1].id}`)).toEqual({
      status: 404,
      body: { message: "This photo is not there any more." },
    });
  });

  it("are five at most", async () => {
    const station = await make();
    for (let i = 0; i < 4; i += 1) await add(station.id);
    // Two at the same moment, for the last place.
    const answers = await Promise.all([add(station.id), add(station.id)]);
    expect(answers.map(({ status }) => status).sort()).toEqual([201, 409]);
    expect(answers.find(({ status }) => status === 409)!.body).toEqual({
      message: "This station has five photos already. Take one away first.",
    });
    expect(await labels(station.id)).toHaveLength(5);
    expect(await filesLeft(10)).toHaveLength(10);
  });
});

it.each<[string, number, Parameters<typeof photo>[0]]>([
  ["no picture", 422, { picture: null }],
  ["no smaller copy of it", 422, { thumb: null }],
  ["neither", 422, { picture: null, thumb: null }],
  ["a caption that is too long", 422, { label: "a".repeat(61) }],
  ["something that is no picture", 415, { thumb: image("text/html") }],
])("refuses %s, and keeps no file of it", async (_, status, over) => {
  const station = await makeStation();
  expect((await add(station.id, over)).status).toBe(status);
  expect(await labels(station.id)).toEqual([]);
  expect(await filesLeft(0)).toEqual([]);
});

it("keeps no file for a station that is not there", async () => {
  expect(await add(new Types.ObjectId())).toEqual({
    status: 404,
    body: { message: "Station not found." },
  });
  expect((await add("no-station")).status).toBe(422);
  expect(await filesLeft(0)).toEqual([]);
});

it("is only for admins", async () => {
  const station = await makeStation();
  const [{ id }] = (await add(station.id)).body.pictures;
  role = null;
  expect((await add(station.id)).status).toBe(403);
  expect((await send("PATCH", `/${station.id}/pictures/${id}`, { first: true })).status).toBe(403);
  expect((await send("DELETE", `/${station.id}/pictures/${id}`)).status).toBe(403);
  expect(files()).toHaveLength(2);
});

describe("a list of stations", () => {
  const list = async (kind: string) =>
    (await send("GET", `/?lat=-6.2&lng=106.8&radiusKm=5&kind=${kind}`)).body.stations;

  it.each<[string, Make]>([
    ["sample", makeStation],
    ["real", makeRealStation],
  ])("has the first photo of each %s, right after it changed", async (kind, make) => {
    const at = { location: { type: "Point", coordinates: [106.8, -6.2] } };
    const station = await make(at);
    await make(at);
    await add(station.id, { label: "one" });
    await add(station.id, { label: "two" });
    const pictures = (await list(kind)).map((one: { pictures?: { label?: string }[] }) =>
      (one.pictures ?? []).map(({ label }) => label),
    );
    expect(pictures.sort()).toEqual([[], ["one"]]);
  });

  it("knows about a new photo of a real station at once", async () => {
    const station = await makeRealStation();
    expect((await realStations())[0].pictures ?? []).toEqual([]);
    await add(station.id);
    expect((await realStations())[0].pictures).toHaveLength(1);
  });
});

it("takes the photo of a new station along", async () => {
  const form = photo({ label: "ignored" });
  const fields = {
    name: "New",
    lat: "-6.2",
    lng: "106.8",
    address: "Jl. Baru 1",
    connectors: JSON.stringify([{ type: "CCS2", powerKW: 50, ports: 2, availablePorts: 2 }]),
    status: "AVAILABLE",
    lastUpdatedISO: "2026-12-30T00:00:00.000Z",
    pricing: JSON.stringify({ currency: "IDR", perKwh: 2500 }),
  };
  Object.entries(fields).forEach(([name, value]) => form.set(name, value));
  const { status, body } = await send("POST", "/add-station", form);
  expect(status).toBe(201);
  expect(body.station.pictures).toMatchObject([
    { path: expect.stringMatching(/^uploads\//), thumb: expect.stringMatching(/^uploads\//) },
  ]);
  expect(files()).toHaveLength(2);

  form.set("name", "");
  expect((await send("POST", "/add-station", form)).status).toBe(422);
  expect(await filesLeft(2)).toHaveLength(2);
});

it("deletes the files together with the station", async () => {
  const station = await makeStation();
  await add(station.id);
  await add(station.id);
  expect((await send("DELETE", "/delete-station", { stationId: station.id })).status).toBe(200);
  expect(await filesLeft(0)).toEqual([]);
});

it("deletes the files of real stations that are taken away, and no others", async () => {
  const [real, sample] = [await makeRealStation(), await makeStation()];
  await add(real.id);
  await add(sample.id);
  await removeRealStations({ write: false });
  expect(files()).toHaveLength(4);
  await removeRealStations({ write: true });
  expect(files()).toHaveLength(2);
  expect(await labels(sample.id)).toEqual([null]);
});

// They came with colours instead of photos, and those are still in the database.
it("works at a station from before there were photos", async () => {
  const station = await makeStation();
  await Station.collection.updateOne(
    { _id: station._id },
    { $set: { photos: [{ label: "Entrance", gradient: "red" }] }, $unset: { pictures: 1 } },
  );
  const edited = await send("PATCH", "/update-station", { stationId: station.id, name: "Other" });
  expect(edited.status).toBe(200);
  expect(edited.body.station).toMatchObject({ name: "Other", pictures: [] });
  expect((await add(station.id)).status).toBe(201);
});
