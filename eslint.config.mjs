/**
 * @file ESLint configuration for the JavaScript in this repository.
 *
 * Only scripts/ ships JavaScript. Node.js globals are declared per
 * directory so the scripts are linted as the Node programs they are, while a
 * future browser-side module would not inherit them by accident.
 */
import globals from "globals";
import importPlugin from "eslint-plugin-import";
import js from "@eslint/js";

const config = [
  {
    ignores: ["node_modules/**", "target/**"],
  },
  js.configs.recommended,
  {
    files: ["scripts/**/*.mjs"],
    languageOptions: {
      ecmaVersion: "latest",
      globals: {
        ...globals.node,
      },
      sourceType: "module",
    },
    plugins: {
      import: importPlugin,
    },
    rules: {
      "capitalized-comments": "error",
      complexity: "error",
      "id-length": ["error", { exceptions: ["n", "t"] }],
      "import/order": "error",
      "max-lines-per-function": "error",
      "no-case-declarations": "error",
      "no-console": "error",
      "no-magic-numbers": ["error", { ignore: [-1, 0, 1] }],
      "no-plusplus": "error",
      "no-ternary": "error",
      "one-var": ["error", "never"],
      "sort-keys": "error",
    },
  },
];

export default config;
