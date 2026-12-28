import Station, { REAL_STATIONS } from "../models/station";
import type { RealStation } from "../services/open-charge-map";
import { importRealStations, removeRealStations } from "../services/real-stations-import";
import { readRealStations } from "../utils/real-stations-file";
import { makeStation, useTestDatabase } from "./helpers";

useTestDatabase();

const row = (over: Partial<RealStation> = {}): RealStation => ({
  id: 298368,
  verified: "2026-05-28",
  name: "Rest Area KM 66 B",
  address: "Pasuruan, Jawa Timur",
  lat: -7.743934,
  lng: 112.71674,
  operator: "PLN",
  connectors: [{ type: "CCS2", powerKW: 60, ports: 3 }],
  perKwh: 2467,
  ...over,
});

const write = (...stations: RealStation[]) => importRealStations(stations, { write: true });
const only = async () => {
  const stations = await Station.find({ source: { $exists: true } }).lean();
  expect(stations).toHaveLength(1);
  return stations[0];
};

describe("the import", () => {
  it("puts a station on the map, without a word about free ports", async () => {
    expect(await write(row())).toEqual({ added: 1, changed: 0, same: 0, gone: 0 });

    expect(await only()).toMatchObject({
      name: "Rest Area KM 66 B",
      address: "Pasuruan, Jawa Timur",
      lat: -7.743934,
      lng: 112.71674,
      location: { type: "Point", coordinates: [112.71674, -7.743934] },
      operator: "PLN",
      connectors: [{ type: "CCS2", powerKW: 60, ports: 3 }],
      pricing: { currency: "IDR", perKwh: 2467 },
      status: "UNKNOWN",
      lastUpdatedISO: "2026-05-28T00:00:00.000Z",
      source: { id: 298368, verifiedAt: new Date("2026-05-28") },
    });
    expect((await only()).connectors[0]).not.toHaveProperty("availablePorts");
  });

  it("leaves out what nobody knows", async () => {
    const { operator: _operator, perKwh: _perKwh, ...unknown } = row();
    await write(unknown);

    const station = await only();
    expect(station).not.toHaveProperty("operator");
    expect(station.pricing).toEqual({ currency: "IDR" });
  });

  it("only counts when it is not told to write", async () => {
    await write(row());
    const before = await only();

    expect(
      await importRealStations([row({ name: "New name" }), row({ id: 2, name: "B" })], {
        write: false,
      }),
    ).toEqual({ added: 1, changed: 1, same: 0, gone: 0 });
    expect(await only()).toEqual(before);
  });

  it("changes nothing the second time", async () => {
    await write(row());
    const before = await only();

    expect(await write(row())).toEqual({ added: 0, changed: 0, same: 1, gone: 0 });
    expect(await only()).toEqual(before);
  });

  it("does the rest when an earlier one was cut off", async () => {
    await write(row());
    expect(await write(row(), row({ id: 2, name: "B" }))).toEqual({
      added: 1,
      changed: 0,
      same: 1,
      gone: 0,
    });
  });

  it("takes over what changed, and keeps what drivers said", async () => {
    await write(row());
    const { _id } = await only();
    const ours = { trustScore: 80, trustSampleCount: 5, reportedBroken: true };
    await Station.updateOne({ _id }, ours);

    const { operator: _operator, ...without } = row({
      name: "Rest Area KM 66 A",
      lat: -7.75,
      connectors: [{ type: "Type2", powerKW: 22, ports: 1 }],
      perKwh: 2500,
      verified: "2026-12-01",
    });
    expect(await write(without)).toMatchObject({ changed: 1 });

    const station = await only();
    expect(station).toMatchObject({
      _id,
      ...ours,
      name: "Rest Area KM 66 A",
      location: { coordinates: [112.71674, -7.75] },
      connectors: [{ type: "Type2", powerKW: 22, ports: 1 }],
      pricing: { perKwh: 2500 },
      source: { verifiedAt: new Date("2026-12-01") },
    });
    expect(station).not.toHaveProperty("operator");
  });

  it("leaves the samples alone", async () => {
    const sample = await makeStation();
    await write(row());
    await write(row({ id: 2, name: "B" }));
    expect((await Station.findById(sample._id).lean())!).toEqual(sample.toObject());
  });
});

describe("a station that is closed", () => {
  it("is offline for as long as Open Charge Map says so", async () => {
    await write(row({ closed: true }));
    expect(await only()).toMatchObject({ status: "OFFLINE", source: { closed: true } });

    await write(row());
    const station = await only();
    expect(station.status).toBe("UNKNOWN");
    expect(station.source).not.toHaveProperty("closed");
  });

  it("stays closed when an admin did it", async () => {
    await write(row());
    await Station.updateOne({}, { closedByAdmin: true, status: "OFFLINE" });

    expect(await write(row({ perKwh: 2500 }))).toMatchObject({ changed: 1 });
    expect(await only()).toMatchObject({ status: "OFFLINE", closedByAdmin: true });
  });

  it("is not opened when an admin closes it during the import", async () => {
    await write(row());
    const bulkWrite = Station.bulkWrite.bind(Station) as (...args: unknown[]) => unknown;
    jest.spyOn(Station, "bulkWrite").mockImplementationOnce((async (...args: unknown[]) => {
      await Station.updateOne({}, { closedByAdmin: true, status: "OFFLINE" });
      return bulkWrite(...args);
    }) as never);

    await write(row({ perKwh: 2500 }));
    expect(await only()).toMatchObject({ status: "OFFLINE", closedByAdmin: true });
  });
});

// The database does not take two stations with one name and address.
describe("a name and address that somebody else has", () => {
  const first = row();
  const second = row({ id: 2, address: "Pasuruan, Jawa Timur (-7.8, 112.8)" });
  const third = row({ id: 3, name: "C" });
  const addressOf = async (id: number) =>
    (await Station.findOne({ "source.id": id }).lean())?.address;

  // This failed at every import after that, and no new station got in any more.
  it("can go to another station when the first is gone", async () => {
    await write(first, second);
    const later = [row({ id: 2 }), third];
    expect(await write(...later)).toEqual({ added: 1, changed: 1, same: 0, gone: 1 });
    expect(await addressOf(2)).toBe("Pasuruan, Jawa Timur");
    expect(await write(...later)).toEqual({ added: 0, changed: 0, same: 2, gone: 0 });

    // And back again.
    expect(await write(first, second, third)).toMatchObject({ added: 0, changed: 2 });
    expect(await addressOf(first.id)).toBe("Pasuruan, Jawa Timur");
  });

  it("can be exchanged between two", async () => {
    await write(first, second);
    await write(row({ address: second.address }), row({ id: 2 }), third);
    expect(await addressOf(first.id)).toBe(second.address);
    expect(await addressOf(2)).toBe(first.address);
    expect(await Station.countDocuments(REAL_STATIONS)).toBe(3);
  });

  it("comes right at the next import when this one is cut off", async () => {
    await write(first, second);
    const swapped = [row({ address: second.address }), row({ id: 2 }), third];
    const bulkWrite = Station.bulkWrite.bind(Station);
    jest
      .spyOn(Station, "bulkWrite")
      .mockImplementationOnce(bulkWrite as never)
      .mockRejectedValueOnce(new Error("Cut off"));
    await expect(write(...swapped)).rejects.toThrow("Cut off");

    await write(...swapped);
    expect(await addressOf(first.id)).toBe(second.address);
    expect(await addressOf(2)).toBe(first.address);
    expect(await write(...swapped)).toEqual({ added: 0, changed: 0, same: 3, gone: 0 });
  });

  it("stays with a sample", async () => {
    await makeStation({ name: first.name, address: first.address });
    await write(first, third);
    expect(await addressOf(first.id)).toBe("Pasuruan, Jawa Timur (-7.743934, 112.71674)");
    expect(await write(first, third)).toMatchObject({ added: 0, changed: 0, same: 2 });
  });
});

// A server from before there were real stations would sell tickets at them.
describe("going back to an older server", () => {
  it("first takes all real stations away, and only those", async () => {
    const sample = await makeStation();
    await write(row(), row({ id: 2, name: "B" }));

    expect(await removeRealStations({ write: false })).toEqual({ removed: 2 });
    expect(await Station.countDocuments()).toBe(3);

    expect(await removeRealStations({ write: true })).toEqual({ removed: 2 });
    expect(await Station.distinct("_id")).toEqual([sample._id]);
  });
});

describe("a station that is no longer in the data", () => {
  it("leaves the map, and comes back when it is there again", async () => {
    const other = row({ id: 2, name: "B" });
    await write(row(), other);
    expect(await write(other)).toEqual({ added: 0, changed: 0, same: 1, gone: 1 });

    expect(await Station.distinct("name", REAL_STATIONS)).toEqual(["B"]);
    expect(await Station.findOne({ "source.id": 298368 }).lean()).toMatchObject({
      status: "OFFLINE",
      source: { gone: true },
    });
    // It was counted the first time.
    expect(await write(other)).toMatchObject({ gone: 0 });

    expect(await write(row(), other)).toMatchObject({ added: 0, changed: 1 });
    expect(await Station.countDocuments(REAL_STATIONS)).toBe(2);
  });

  // People at Open Charge Map delete a station and make it again. The database does not
  // take a second one with this name and address, and the reports belong to the place.
  it("is the same one when it has a new number", async () => {
    await write(row());
    const { _id } = await only();
    expect(await write(row({ id: 999 }))).toEqual({
      added: 0,
      changed: 1,
      same: 0,
      gone: 0,
    });
    expect(await only()).toMatchObject({ _id, source: { id: 999 } });
  });

  it("does not hand its place to another one that took its old name", async () => {
    await write(row());
    const { _id } = await only();
    await write(row({ name: "Rest Area KM 66 B (lama)" }), row({ id: 999 }));

    const [old, taken] = await Station.find().sort({ "source.id": -1 }).lean();
    expect(old).toMatchObject({ _id, name: "Rest Area KM 66 B (lama)" });
    expect(taken).toMatchObject({ name: "Rest Area KM 66 B", source: { id: 999 } });
  });
});

it("takes the whole file, and nothing is left to do after that", async () => {
  const stations = readRealStations();
  expect(await write(...stations)).toMatchObject({ added: stations.length });
  expect(await write(...stations)).toMatchObject({ added: 0, changed: 0, gone: 0 });
}, 60_000);
