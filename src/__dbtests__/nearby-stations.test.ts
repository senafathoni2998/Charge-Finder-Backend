// Redis as far as the cache uses it. What one request leaves behind is what the next one
// gets, and that is what most of this is about.
const mockCache = new Map<string, string>();
jest.mock("../session/redis", () => ({
  cacheClient: {
    isReady: true,
    get: async (key: string) => mockCache.get(key) ?? null,
    set: async (key: string, value: string) => mockCache.set(key, value),
  },
}));

import { config } from "../config";
import { getStations } from "../controllers/station/station-read";
import Station, { toGeoPoint } from "../models/station";
import { MAX_DEMO_STATIONS } from "../services/demo-stations";
import { pointAt } from "../utils/geo";
import { connector, makeStation, useTestDatabase } from "./helpers";

useTestDatabase();

afterEach(() => {
  mockCache.clear();
  config.enableDemoData = false;
});

const JAKARTA = { lat: -6.2, lng: 106.82 };
const BALI = { lat: -8.65, lng: 115.22 };
const KM_PER_DEGREE = 111.195;

/** The same place, this many kilometres further north. */
const north = ({ lat, lng }: typeof JAKARTA, km: number) => ({
  lat: lat + km / KM_PER_DEGREE,
  lng,
});

const stationAt = (name: string, place: typeof JAKARTA) =>
  makeStation({ name, ...place, location: toGeoPoint(place.lat, place.lng) });

type Row = { name: string; distanceKm: number; status: string; address: string };

const near = async (
  { lat, lng }: typeof JAKARTA,
  query: { radiusKm?: number; limit?: number; connectorTypes?: string } = {},
) => {
  let rows: Row[] | undefined;
  const res = {
    vary: () => res,
    set: () => res,
    json: ({ stations }: { stations: Row[] }) => {
      rows = stations;
    },
  };
  const next = (err: Error) => {
    throw err;
  };
  const asText = Object.fromEntries(
    Object.entries({ lat, lng, ...query }).map(([key, value]) => [key, String(value)]),
  );
  await getStations({ query: asText } as never, res as never, next as never);
  return rows!;
};

const namesNear = async (...args: Parameters<typeof near>) =>
  (await near(...args)).map(({ name }) => name);

describe("stations nearby, just after somebody else asked", () => {
  // Both of these round to the same entry. It used to hold the answer to the first one.
  it("are all there for somebody who looks further", async () => {
    await stationAt("2 km", north(JAKARTA, 2));
    await stationAt("5 km", north(JAKARTA, 5));
    await stationAt("9 km", north(JAKARTA, 9));

    expect(await namesNear(JAKARTA, { radiusKm: 5.2 })).toEqual(["2 km", "5 km"]);
    expect(await namesNear(JAKARTA, { radiusKm: 10 })).toEqual(["2 km", "5 km", "9 km"]);
  });

  it("are no further away than was asked for", async () => {
    await stationAt("5 km", north(JAKARTA, 5));
    await stationAt("9 km", north(JAKARTA, 9));
    await namesNear(JAKARTA, { radiusKm: 10 });

    expect(await namesNear(JAKARTA, { radiusKm: 6 })).toEqual(["5 km"]);
  });

  it("are as many as were asked for, the nearest first", async () => {
    for (const km of [3, 1, 2]) await stationAt(`${km} km`, north(JAKARTA, km));

    expect(await namesNear(JAKARTA, { limit: 1 })).toEqual(["1 km"]);
    expect(await namesNear(JAKARTA, { limit: 2 })).toEqual(["1 km", "2 km"]);
    expect(await namesNear(JAKARTA)).toEqual(["1 km", "2 km", "3 km"]);
  });

  // Everybody within the same kilometre shares an entry, from one end of it to the other.
  it("are measured from where this person is", async () => {
    const south = north(JAKARTA, -0.5);
    const up = north(JAKARTA, 0.5);
    await stationAt("south", north(JAKARTA, -2));
    await stationAt("north", north(JAKARTA, 2));

    const fromSouth = await near(south, { radiusKm: 5 });
    const fromNorth = await near(up, { radiusKm: 5 });

    expect(fromSouth.map(({ name }) => name)).toEqual(["south", "north"]);
    expect(fromNorth.map(({ name }) => name)).toEqual(["north", "south"]);
    expect(fromSouth[0].distanceKm).toBeCloseTo(1.5, 1);
    expect(fromNorth[0].distanceKm).toBeCloseTo(1.5, 1);
  });

  it("include one at the very edge, from any corner that shares the entry", async () => {
    // As far from the middle of the entry as anybody in it can be.
    const corner = { lat: JAKARTA.lat + 0.0049, lng: JAKARTA.lng + 0.0049 };
    await stationAt("edge", pointAt(corner, 4.99, 45));
    await near(JAKARTA, { radiusKm: 5 });

    expect(await namesNear(corner, { radiusKm: 5 })).toEqual(["edge"]);
  });

  // The database takes the earth to be larger, which adds up over a long way.
  it("include one at the very edge of the largest circle", async () => {
    const corner = { lat: JAKARTA.lat + 0.0049, lng: JAKARTA.lng + 0.0049 };
    await stationAt("far", pointAt(corner, 499.99, 45));

    expect(await namesNear(corner, { radiusKm: 500 })).toEqual(["far"]);
  });

  it("are not looked for when somebody wants less than one", async () => {
    await expect(near(JAKARTA, { limit: 0.5 })).rejects.toMatchObject({ code: 422 });
  });

  it("are asked for only once", async () => {
    await stationAt("2 km", north(JAKARTA, 2));
    const query = jest.spyOn(Station, "aggregate");
    await near(JAKARTA, { radiusKm: 5 });
    await near(north(JAKARTA, 0.3), { radiusKm: 4 });

    expect(query).toHaveBeenCalledTimes(1);
    query.mockRestore();
  });
});

// The app used to leave out what does not fit the car after getting the nearest 300. In a
// city full of other plugs that left nothing.
describe("stations nearby with a plug that fits", () => {
  const withPlug = (type: string, km: number, name = `${type} ${km} km`) => {
    const place = north(JAKARTA, km);
    return {
      name,
      address: "Jl. Uji 1",
      ...place,
      location: toGeoPoint(place.lat, place.lng),
      connectors: [connector(type, 2)],
      status: "AVAILABLE",
      lastUpdatedISO: new Date().toISOString(),
      pricing: { currency: "IDR", perKwh: 2500 },
    };
  };

  it("are found behind any number of others", async () => {
    await Station.insertMany([
      ...Array.from({ length: 300 }, (_, i) => withPlug("CCS2", 1 + i / 1000, `CCS2 ${i}`)),
      withPlug("CHAdeMO", 3),
    ]);

    const everything = await namesNear(JAKARTA, { radiusKm: 10 });
    expect(everything).toHaveLength(300);
    expect(everything).not.toContain("CHAdeMO 3 km");
    expect(await namesNear(JAKARTA, { radiusKm: 10, connectorTypes: "CHAdeMO" })).toEqual([
      "CHAdeMO 3 km",
    ]);
  });

  it("are other ones for another plug", async () => {
    await Station.insertMany([
      withPlug("CCS2", 1),
      withPlug("CHAdeMO", 2),
      withPlug("Type2", 3),
    ]);
    const query = jest.spyOn(Station, "aggregate");
    const fitting = (connectorTypes: string) => namesNear(JAKARTA, { connectorTypes });

    expect(await fitting("CCS2")).toEqual(["CCS2 1 km"]);
    expect(await fitting("CHAdeMO")).toEqual(["CHAdeMO 2 km"]);
    expect(await fitting("Type2,CCS2")).toEqual(["CCS2 1 km", "Type2 3 km"]);
    expect(query).toHaveBeenCalledTimes(3);
    // The same question in another order.
    expect(await fitting("CCS2,Type2,CCS2")).toEqual(["CCS2 1 km", "Type2 3 km"]);
    expect(query).toHaveBeenCalledTimes(3);
    query.mockRestore();
  });

  it.each(["Tesla", "CCS2,Tesla", ",", "ccs2"])("are not looked for with %j", async (plugs) => {
    await expect(near(JAKARTA, { connectorTypes: plugs })).rejects.toMatchObject({ code: 422 });
  });

  it("are all of them when none is asked for", async () => {
    await Station.insertMany([withPlug("CCS2", 1), withPlug("CHAdeMO", 2)]);
    expect(await namesNear(JAKARTA, { connectorTypes: "" })).toHaveLength(2);
  });
});

describe("demo stations", () => {
  const STATUSES = ["AVAILABLE", "BUSY", "OFFLINE"];
  const statusesNear = async (...args: Parameters<typeof near>) =>
    (await near(...args)).map(({ status }) => status).sort();

  beforeEach(() => {
    config.enableDemoData = true;
  });

  // Every place got the same names and addresses, which the database refuses to have
  // twice. Whoever came second, from another city, got an error instead of a map.
  it("appear in one city after another", async () => {
    expect(await statusesNear(JAKARTA)).toEqual(STATUSES);
    expect(await statusesNear(BALI, { radiusKm: 25 })).toEqual(STATUSES);
    expect(await Station.countDocuments()).toBe(6);
  });

  it("are close enough to be seen by the person they are for", async () => {
    expect(await statusesNear(JAKARTA, { radiusKm: 3 })).toEqual(STATUSES);
  });

  it("appear once for two people who arrive together", async () => {
    const both = await Promise.all([statusesNear(JAKARTA), statusesNear(JAKARTA)]);

    expect(both).toEqual([STATUSES, STATUSES]);
    expect(await Station.countDocuments()).toBe(3);
  });

  // Anybody can look at any place, and each new one adds three.
  it("stop appearing when there are many already", async () => {
    await Station.insertMany(
      Array.from({ length: MAX_DEMO_STATIONS }, (_, i) => ({
        name: "EV Power Station (Demo · BUSY)",
        address: `Demo location 2 (${i}, 0)`,
        ...BALI,
        location: toGeoPoint(BALI.lat, BALI.lng),
        status: "BUSY",
        lastUpdatedISO: new Date().toISOString(),
        pricing: { currency: "IDR", perKwh: 2700 },
      })),
    );

    expect(await namesNear(JAKARTA, { radiusKm: 5 })).toEqual([]);
    expect(await Station.countDocuments()).toBe(MAX_DEMO_STATIONS);
  });

  it("do not appear next to a real one, or without being asked for", async () => {
    await stationAt("asli", north(JAKARTA, 1));
    expect(await namesNear(JAKARTA)).toEqual(["asli"]);

    config.enableDemoData = false;
    expect(await namesNear(BALI, { radiusKm: 5 })).toEqual([]);
    expect(await Station.countDocuments()).toBe(1);
  });

  // The map is not empty. There is just nothing for this car.
  it("do not appear because of a plug that nobody has", async () => {
    await makeStation({
      ...JAKARTA,
      location: toGeoPoint(JAKARTA.lat, JAKARTA.lng),
      connectors: [connector("CCS2", 2)],
    });
    expect(await namesNear(JAKARTA, { connectorTypes: "CHAdeMO" })).toEqual([]);
    expect(await Station.countDocuments()).toBe(1);
  });
});
