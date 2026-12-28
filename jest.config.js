/** @type {import("jest").Config} */
module.exports = {
  testEnvironment: "node",
  testMatch: ["**/__tests__/**/*.test.ts"],
  clearMocks: true,
  // A worker takes about 900 MB, because it loads the TypeScript compiler. One for every
  // core, the default, used up the memory of a laptop with 16 cores and 22 GB.
  maxWorkers: 4,
  transform: {
    // tsconfig uses `module: "node20"` (TypeScript 6 deprecated `moduleResolution: node`).
    // ts-jest still compiles tests as CommonJS with full type-checking, but prints an
    // informational TS151002 for every file when the module kind is node16/18/20/next;
    // that notice is silenced here, not a real diagnostic.
    "^.+\\.tsx?$": ["ts-jest", { diagnostics: { ignoreCodes: [151002] } }],
  },
};
