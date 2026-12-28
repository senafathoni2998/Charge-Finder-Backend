import dotenv from "dotenv";
dotenv.config();

import mongoose from "mongoose";
import { cleanDeletedAccounts } from "../services/deleted-accounts";
import { buildMongoUri } from "../utils/mongo-uri";

/**
 * One-off: deletes what earlier versions left behind of deleted accounts. Make a backup of
 * the database first; there is no way back.
 *
 * Only counts:  npm run clean:deleted-accounts
 * Deletes:      npm run clean:deleted-accounts -- --delete
 */
const run = async () => {
  const really = process.argv.includes("--delete");
  await mongoose.connect(buildMongoUri());

  try {
    console.log(`Database "${mongoose.connection.name}"`);
    const found = await cleanDeletedAccounts({ really });
    console.table(found);
    console.log(
      really
        ? "Deleted."
        : "Nothing was changed. Add --delete to delete these.",
    );
  } finally {
    await mongoose.disconnect();
  }
};

run().catch((err) => {
  console.error("Cleaning up after deleted accounts failed:", err);
  process.exitCode = 1;
});
