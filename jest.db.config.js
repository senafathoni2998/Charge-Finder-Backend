const base = require("./jest.config.js");

// Transactions and unique indexes only exist in a real database, so a mocked one
// cannot show whether they work. These tests need MongoDB with a replica set.
if (!process.env.TEST_MONGO_URI) {
  throw new Error(
    "Set TEST_MONGO_URI to a MongoDB replica set, e.g. mongodb://127.0.0.1:27017/?replicaSet=rs0",
  );
}

/** @type {import("jest").Config} */
module.exports = {
  ...base,
  testMatch: ["**/__dbtests__/**/*.test.ts"],
  testTimeout: 20_000,
};
