import dotenv from "dotenv";
dotenv.config();

import mongoose from "mongoose";
import Station from "../models/station";
import { importRealStations, removeRealStations } from "../services/real-stations-import";
import { buildMongoUri } from "../utils/mongo-uri";
import { readRealStations } from "../utils/real-stations-file";

/**
 * Puts the stations of data/spklu.json on the map, or brings them up to date. Run it once
 * after every release that has a new file. The samples stay as they are.
 *
 * Only counts:  npm run stations:import
 * Writes:       npm run stations:import -- --write
 *
 * On the server, where only the compiled files are:
 *
 * docker exec <container> node dist/scripts/import-real-stations.js --write
 *
 * With --remove it takes all of them away again. Do that before going back to a version from
 * before there were real stations, because that one would sell tickets there.
 */
const run = async () => {
  const write = process.argv.includes("--write");
  const remove = process.argv.includes("--remove");
  await mongoose.connect(buildMongoUri());

  try {
    console.log(`Database "${mongoose.connection.name}"`);
    // Without its indexes nothing stops the same station from getting in twice.
    if (write) await Station.createIndexes();
    console.table(
      remove
        ? await removeRealStations({ write })
        : await importRealStations(readRealStations(), { write }),
    );
    console.log(
      write
        ? "Written. The running server shows it within five minutes."
        : "Nothing was changed. Add --write to write these.",
    );
  } finally {
    await mongoose.disconnect();
  }
};

run().catch((err) => {
  console.error("Importing the stations failed:", err);
  process.exitCode = 1;
});
