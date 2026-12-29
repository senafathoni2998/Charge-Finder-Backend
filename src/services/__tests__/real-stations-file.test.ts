import fs from "fs";
import { CONNECTOR_TYPES } from "../../models/station";
import { inIndonesia } from "../../utils/geo";
import { REAL_STATIONS_FILE } from "../../utils/real-stations-file";
import type { RealStation } from "../open-charge-map";

// The file is made by `npm run stations:collect`. These stop one that went wrong, before
// it takes thousands of stations off the map.
const { source, license, stations }: {
  source: string;
  license: string;
  stations: RealStation[];
} = JSON.parse(fs.readFileSync(REAL_STATIONS_FILE, "utf8"));

const unique = (values: unknown[]) => new Set(values).size;

describe("data/spklu.json", () => {
  it("has the stations of a whole country", () => {
    expect(stations.length).toBeGreaterThan(2000);
    expect(stations.filter(({ closed }) => closed).length).toBeLessThan(
      stations.length / 10,
    );
  });

  it("says whose work it is", () => {
    expect(source).toBe("Open Charge Map");
    expect(license).toContain("CC BY 4.0");
  });

  it("has every station once, by its number and by its name and address", () => {
    expect(unique(stations.map(({ id }) => id))).toBe(stations.length);
    expect(
      unique(stations.map(({ name, address }) => `${name}|${address}`.toLowerCase())),
    ).toBe(stations.length);
  });

  it("only has stations that somebody here can drive to and use", () => {
    const wrong = stations.filter(
      ({ name, address, lat, lng, verified, connectors, perKwh = 500 }) =>
        !name ||
        !address ||
        !inIndonesia(lat, lng) ||
        !/^20\d\d-\d\d-\d\d$/.test(verified) ||
        !connectors.length ||
        connectors.some(
          ({ type, powerKW, ports }) =>
            !CONNECTOR_TYPES.includes(type) || !(powerKW > 0) || !(ports > 0),
        ) ||
        perKwh < 500 ||
        perKwh > 10_000,
    );
    expect(wrong).toEqual([]);
  });
});
