const js = require("@eslint/js");
const tsPlugin = require("@typescript-eslint/eslint-plugin");
const tsParser = require("@typescript-eslint/parser");
const { defineConfig, globalIgnores } = require("eslint/config");

module.exports = defineConfig([
  globalIgnores(["dist", "uploads", "coverage"]),
  {
    files: ["src/**/*.ts"],
    extends: [js.configs.recommended, tsPlugin.configs["flat/recommended"]],
    languageOptions: {
      parser: tsParser,
      parserOptions: { projectService: true, tsconfigRootDir: __dirname },
    },
    rules: {
      // A promise that nobody watches ends the whole server when it fails.
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/await-thenable": "error",
      // Also a caught error: pass it on as the cause, or the log cannot say why.
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          destructuredArrayIgnorePattern: "^_",
          ignoreRestSiblings: true,
        },
      ],
      // The routers are CommonJS modules, and what comes out of Mongoose is often any.
      "@typescript-eslint/no-require-imports": "off",
      "@typescript-eslint/no-explicit-any": "off",
    },
  },
  {
    files: ["src/**/__tests__/**", "src/**/__dbtests__/**"],
    // A mock may answer with a promise where the types expect none.
    rules: { "@typescript-eslint/no-misused-promises": "off" },
  },
]);
