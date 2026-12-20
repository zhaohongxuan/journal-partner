// ESLint flat config — uses the official Obsidian plugin guidelines.
// Docs: https://github.com/obsidianmd/eslint-plugin
import tsparser from "@typescript-eslint/parser";
import { defineConfig } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";

export default defineConfig([
  ...obsidianmd.configs.recommended,
  {
    ignores: ["dist/**", "node_modules/**", "main.js", "styles.css", "test/**"],
  },
  {
    files: ["**/*.ts"],
    languageOptions: {
      parser: tsparser,
      parserOptions: { project: "./tsconfig.json" },
    },
  },
  {
    // The terminal client is a Node program, not an Obsidian plugin bundle.
    files: ["src/cli/**/*.ts"],
    rules: {
      "no-undef": "off",
      "obsidianmd/no-nodejs-modules": "off",
      "obsidianmd/hardcoded-config-path": "off",
    },
  },
]);
