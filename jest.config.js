/** @type {import("jest").Config} */
module.exports = {
  testEnvironment: "node",
  testMatch: ["**/__tests__/**/*.test.ts"],
  clearMocks: true,
  transform: {
    // tsconfig uses `module: "node20"` (TypeScript 6 deprecated `moduleResolution: node`).
    // ts-jest still compiles tests as CommonJS with full type-checking, but prints an
    // informational TS151002 for every file when the module kind is node16/18/20/next;
    // that notice is silenced here, not a real diagnostic.
    "^.+\\.tsx?$": ["ts-jest", { diagnostics: { ignoreCodes: [151002] } }],
  },
};
