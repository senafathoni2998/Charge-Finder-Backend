import { Types } from "mongoose";

import { getStationIssues } from "../controllers/admin-controllers";
import { updateStation } from "../controllers/station-controllers";
import Reservation from "../models/reservation";
import Station, { toGeoPoint } from "../models/station";
import StationCheckIn from "../models/station-check-in";
import { ensureStationsSeeded } from "../startup/ensure-stations";
import { checkInDay } from "../services/station-check-in-service";
import type { CheckInOutcome } from "../services/station-trust";
import {
  call,
  connector,
  makeCharging,
  makeStation,
  makeTicket,
  makeUser,
  useTestDatabase,
} from "./helpers";

useTestDatabase();

const HOUR = 3_600_000;
const HERE = { lat: -6.2, lng: 106.8 };
const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();

/** A station with nothing wrong, and then what is given. */
const put = (over: Record<string, unknown> = {}) => {
  const { lat, lng } = { ...HERE, ...over } as typeof HERE;
  return makeStation({ location: toGeoPoint(lat, lng), ...over });
};
const issues = async () => (await call(getStationIssues, {})).body;
/** What is wrong with the only station. */
const wrong = async () => {
  const { stations } = await issues();
  return stations[0]?.issues ?? [];
};
const report = (station: { _id: unknown }, outcome: CheckInOutcome, hours = 1, note?: string) => {
  const createdAt = new Date(Date.now() - hours * HOUR);
  return StationCheckIn.create({
    station: station._id as Types.ObjectId,
    user: new Types.ObjectId(),
    day: checkInDay(createdAt),
    outcome,
    note,
    createdAt,
  });
};
/** What an admin does in the form. */
const save = (station: { _id: unknown }, change: Record<string, unknown>) =>
  call(updateStation, {
    body: { stationId: String(station._id), lastUpdatedISO: ago(0), ...change },
  });
const reserve = (station: { _id: unknown }, from: number, over = {}) =>
  Reservation.create({
    user: new Types.ObjectId(),
    station: station._id as Types.ObjectId,
    connectorType: "CCS2",
    startTime: new Date(Date.now() + from * HOUR),
    endTime: new Date(Date.now() + (from + 1) * HOUR),
    ...over,
  });

it("has nothing to say about a station that is fine", async () => {
  await put();
  expect(await issues()).toEqual({ checked: 1, found: 0, stations: [] });
});

it("has nothing to say about the stations this project comes with", async () => {
  await ensureStationsSeeded();
  const { checked, stations } = await issues();
  expect(checked).toBeGreaterThan(5);
  expect(stations).toEqual([]);
});

describe("what drivers found", () => {
  it("counts when more of them could not charge than could", async () => {
    const station = await put();
    await report(station, "BROKEN", 30, "The cable is cut");
    await report(station, "INACCESSIBLE", 2);
    await report(station, "WORKING", 3);
    expect(await wrong()).toEqual([
      {
        kind: "reportedBroken",
        bad: 2,
        people: 3,
        latest: expect.any(Date),
        notes: ["The cable is cut"],
      },
    ]);
  });

  it.each([
    ["as many could", ["BROKEN", "OCCUPIED"], 1, {}],
    ["it was over a week ago", ["BROKEN"], 24 * 7 + 1, {}],
    ["the station is closed already", ["BROKEN"], 1, { status: "OFFLINE" }],
  ] as const)("does not when %s", async (_, outcomes, hours, over) => {
    const station = await put(over);
    for (const outcome of outcomes) await report(station, outcome, hours);
    expect(await wrong()).toEqual([]);
  });

  it("does not once an admin has put the station back online", async () => {
    const station = await put();
    await report(station, "BROKEN");
    await save(station, { status: "AVAILABLE", pricing: { perKwh: 3000 } });
    expect(await wrong()).toHaveLength(1);

    await save(station, { status: "OFFLINE" });
    await save(station, { status: "AVAILABLE" });
    expect(await wrong()).toEqual([]);

    await report(station, "BROKEN", 0);
    expect(await wrong()).toEqual([expect.objectContaining({ bad: 1, people: 1 })]);
  });

  it("gives the three latest notes, and says who wrote them to nobody", async () => {
    const station = await put();
    const people = [];
    for (let i = 1; i <= 4; i += 1) people.push(await report(station, "BROKEN", i, `Note ${i}`));
    const [found] = await wrong();
    expect(found.notes).toEqual(["Note 1", "Note 2", "Note 3"]);
    const answer = JSON.stringify(await issues());
    for (const { user } of people) expect(answer).not.toContain(String(user));
  });
});

describe("a closed station", () => {
  it("where people have a reservation", async () => {
    const station = await put({ status: "OFFLINE" });
    await reserve(station, 30);
    const first = await reserve(station, -0.5);
    await reserve(station, -5);
    await reserve(station, 2, { status: "CANCELLED" });
    expect(await wrong()).toEqual([
      { kind: "closedReserved", reservations: 2, first: first.startTime },
    ]);
  });

  it("where cars are charging", async () => {
    const station = await put();
    await makeCharging(station._id);
    await makeCharging(station._id);
    // Bought, and not in use yet.
    await makeTicket((await makeUser())._id, station._id);
    expect(await wrong()).toEqual([]);
    await Station.updateOne({ _id: station._id }, { status: "OFFLINE" });
    expect(await wrong()).toEqual([{ kind: "closedInUse", cars: 2 }]);
  });
});

describe("a place", () => {
  it("that nobody finds, until somebody saves the station again", async () => {
    const station = await put({ location: undefined });
    expect(await wrong()).toEqual([{ kind: "notOnMap" }]);
    await save(station, {});
    expect(await wrong()).toEqual([]);
  });

  it.each([
    [HERE.lat + 0.01, HERE.lng],
    [HERE.lat, HERE.lng - 0.01],
  ])("that the search has at %d, %d", async (lat, lng) => {
    await put({ location: toGeoPoint(lat, lng) });
    expect(await wrong()).toEqual([{ kind: "notOnMap" }]);
  });

  it.each([
    ["in the sea off Africa", { lat: 0, lng: 0 }],
    ["in Tokyo", { lat: 35.68, lng: 139.77 }],
    ["with latitude and longitude the wrong way around", { lat: 106.8, lng: -6.2 }],
  ])("%s", async (_, place) => {
    // The database itself refuses a point with a latitude of 106.
    await put({ ...place, location: place.lat > 90 ? undefined : toGeoPoint(place.lat, place.lng) });
    expect(await wrong()).toEqual([{ kind: "abroad", ...place }]);
  });

  it.each([
    ["Sabang", { lat: 5.9, lng: 95.2 }],
    ["Merauke", { lat: -8.5, lng: 140.4 }],
  ])("%s is in Indonesia", async (_, place) => {
    await put(place);
    expect(await wrong()).toEqual([]);
  });
});

describe("prices", () => {
  it.each([
    [{ perKwh: 3.9 }, [{ kind: "price", field: "perKwh", amount: 3.9 }]],
    [{ perKwh: 2500, fastPerKwh: 0 }, [{ kind: "price", field: "fastPerKwh", amount: 0 }]],
    [
      { perKwh: 2500, ultraFastPerKwh: 39_000 },
      [{ kind: "price", field: "ultraFastPerKwh", amount: 39_000 }],
    ],
    [{ perKwh: 500, fastPerKwh: 10_000 }, []],
    [
      { perKwh: 2500, fastServiceFee: 25_001, ultraFastServiceFee: 57_001 },
      [
        { kind: "serviceFee", field: "fastServiceFee", amount: 25_001, most: 25_000 },
        { kind: "serviceFee", field: "ultraFastServiceFee", amount: 57_001, most: 57_000 },
      ],
    ],
    [{ perKwh: 2500, fastServiceFee: 25_000, ultraFastServiceFee: 57_000 }, []],
  ])("%j", async (pricing, expected) => {
    await put({ pricing: { currency: "IDR", ...pricing } });
    expect(await wrong()).toEqual(expected);
  });
});

describe("free ports", () => {
  it.each([
    ["more than there are", connector("CCS2", 5, 4), 4],
    ["fewer than none", connector("CCS2", -1, 4), 0],
  ])("%s", async (_, row, possible) => {
    await put({ connectors: [row] });
    expect(await wrong()).toEqual([
      { kind: "freePorts", connectorType: "CCS2", recorded: row.availablePorts, possible },
    ]);
  });

  it("more than the running sessions leave", async () => {
    const station = await put({ connectors: [connector("CCS2", 2, 2)] });
    await makeCharging(station._id);
    expect(await wrong()).toEqual([]);
    await Station.updateOne({ _id: station._id }, { "connectors.0.availablePorts": 2 });
    expect(await wrong()).toEqual([
      { kind: "freePorts", connectorType: "CCS2", recorded: 2, possible: 1 },
    ]);
  });
});

describe("a station that looks full", () => {
  const full = { connectors: [connector("CCS2", 0), connector("Type2", 0)] };

  it.each([
    ["without a free port", full],
    ["marked as busy", { status: "BUSY" }],
  ])("for over a day, %s", async (_, over) => {
    const since = ago(25);
    await put({ ...over, lastUpdatedISO: since });
    expect(await wrong()).toEqual([{ kind: "looksFull", since }]);
  });

  it.each([
    ["since this morning", { ...full, lastUpdatedISO: ago(5) }],
    ["but is closed", { ...full, status: "OFFLINE", lastUpdatedISO: ago(50) }],
    ["on one of its connectors", {
      connectors: [connector("CCS2", 0), connector("Type2", 1)],
      lastUpdatedISO: ago(50),
    }],
  ])("is fine %s", async (_, over) => {
    await put(over);
    expect(await wrong()).toEqual([]);
  });

  it("is fine while somebody charges there", async () => {
    const station = await put({ connectors: [connector("CCS2", 1, 1)] });
    await makeCharging(station._id);
    await Station.updateOne({ _id: station._id }, { lastUpdatedISO: ago(50) });
    expect(await wrong()).toEqual([]);
  });
});

it("a power that no charger has", async () => {
  await put({ connectors: [connector("CCS2", 1, 4, 5000), connector("Type2", 1, 4, 2)] });
  expect(await wrong()).toEqual([{ kind: "power", connectorType: "CCS2", powerKW: 5000 }]);
});

it("the same station twice", async () => {
  await put({ name: "SPKLU Sudirman", address: "Jl. Sudirman 1" });
  const second = await put({
    name: " spklu  sudirman",
    address: "Jl. Jend. Sudirman No. 1",
    lat: -6.203,
  });
  await put({ name: "SPKLU Sudirman", address: "Bandung", lat: -6.9, lng: 107.6 });
  expect((await issues()).stations).toEqual([
    {
      id: String(second._id),
      name: " spklu  sudirman",
      address: "Jl. Jend. Sudirman No. 1",
      issues: [
        { kind: "twin", address: "Jl. Sudirman 1", distanceKm: expect.closeTo(0.33, 1) },
      ],
    },
  ]);
});

it("puts what harms drivers most on top", async () => {
  await put({ name: "Odd power", connectors: [connector("CCS2", 1, 4, 5000)] });
  await put({ name: "Odd price", pricing: { currency: "IDR", perKwh: 4 } });
  const broken = await put({ name: "Broken, and odd power", connectors: [connector("CCS2", 1, 4, 5000)] });
  await report(broken, "BROKEN");
  await put({ name: "Another odd price", pricing: { currency: "IDR", perKwh: 5 } });

  const { stations } = await issues();
  expect(stations.map(({ name }: { name: string }) => name)).toEqual([
    "Broken, and odd power",
    "Another odd price",
    "Odd price",
    "Odd power",
  ]);
  expect(stations[0].issues.map(({ kind }: { kind: string }) => kind)).toEqual([
    "reportedBroken",
    "power",
  ]);
});

it("lists the hundred worst, and says how many there are", async () => {
  await Station.insertMany(
    Array.from({ length: 103 }, (_, i) => ({
      ...HERE,
      name: `Station ${i}`,
      address: "Jl. Uji",
      location: toGeoPoint(HERE.lat, HERE.lng),
      connectors: [connector("CCS2", 1)],
      status: "AVAILABLE",
      lastUpdatedISO: ago(0),
      pricing: { currency: "IDR", perKwh: 4 },
    })),
  );
  const { checked, found, stations } = await issues();
  expect({ checked, found, listed: stations.length }).toEqual({ checked: 103, found: 103, listed: 100 });
});
