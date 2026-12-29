import fs from "fs";
import path from "path";
import { collectStations, type OcmPoint } from "../services/open-charge-map";
import { REAL_STATIONS_FILE } from "../utils/real-stations-file";

/**
 * Makes data/spklu.json, the stations that are really there. They come from the export of
 * Open Charge Map, the folder `data` of https://github.com/openchargemap/ocm-export:
 *
 * npm run stations:collect -- <that folder> <the date of the export, such as 2026-12-27>
 */
const run = () => {
  const [folder, exported = ""] = process.argv.slice(2);
  if (!folder || !/^20\d\d-\d\d-\d\d$/.test(exported)) {
    throw new Error("Name the folder and the date of the export.");
  }

  const read = (file: string) =>
    JSON.parse(fs.readFileSync(path.join(folder, file), "utf8"));
  const operators = new Map<number, string>(
    read("referencedata.json").Operators.map(
      ({ ID, Title }: { ID: number; Title: string }) => [ID, Title],
    ),
  );
  const points: OcmPoint[] = fs
    .readdirSync(path.join(folder, "ID"))
    .filter((file) => file.endsWith(".json"))
    .map((file) => read(path.join("ID", file)));

  const { stations, skipped, merged } = collectStations(points, operators);
  const about = {
    source: "Open Charge Map",
    url: "https://openchargemap.org",
    license: "CC BY 4.0, https://creativecommons.org/licenses/by/4.0/",
    changes: "Only what this app shows. Addresses and prices are tidied up.",
    exported,
  };
  // One line for each station, so that an update shows which of them changed.
  fs.writeFileSync(
    REAL_STATIONS_FILE,
    `${JSON.stringify(about).slice(0, -1)},"stations":[\n${stations
      .map((station) => JSON.stringify(station))
      .join(",\n")}\n]}\n`,
  );

  console.table({
    read: points.length,
    taken: stations.length,
    "taken, closed": stations.filter(({ closed }) => closed).length,
    "taken, with a price": stations.filter(({ perKwh }) => perKwh).length,
    "taken, with an operator": stations.filter(({ operator }) => operator).length,
    "same name and address": merged,
    ...Object.fromEntries(
      Object.entries(skipped).map(([reason, count]) => [`skipped, ${reason}`, count]),
    ),
  });
};

run();
