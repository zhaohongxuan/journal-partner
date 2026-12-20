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
    files: ["**/*.ts", "**/*.tsx"],
    languageOptions: {
      parser: tsparser,
      parserOptions: { project: "./tsconfig.json", ecmaFeatures: { jsx: true } },
    },
  },
  {
    // The terminal client is a Node program, not an Obsidian plugin bundle.
    files: ["src/cli/**/*.ts", "src/cli/**/*.tsx"],
    rules: {
      "no-undef": "off",
      "obsidianmd/no-nodejs-modules": "off",
      "obsidianmd/hardcoded-config-path": "off",
      // Node timers; there is no Obsidian popout window in a terminal.
      "obsidianmd/prefer-window-timers": "off",
    },
  },
  {
    files: ["scripts/**/*.mjs"],
    languageOptions: { globals: { process: "readonly" } },
    rules: { "obsidianmd/no-nodejs-modules": "off" },
  },
]);
