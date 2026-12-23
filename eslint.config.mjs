// ESLint configuration for the JavaScript in this repository.
//
// Only `scripts/` ships JavaScript. The Node.js globals are declared per
// directory so the scripts are linted as the Node programs they are, while a
// future browser-side module would not inherit them by accident.
import js from "@eslint/js";
import importPlugin from "eslint-plugin-import";
import globals from "globals";

export default [
  {
    ignores: ["node_modules/**", "target/**"],
  },
  js.configs.recommended,
  {
    files: ["scripts/**/*.mjs"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: {
        ...globals.node,
      },
    },
    plugins: {
      import: importPlugin,
    },
    rules: {
      "capitalized-comments": "error",
      "import/order": "error",
      "no-case-declarations": "error",
      "no-console": "error",
      "no-magic-numbers": ["error", { ignore: [-1, 0, 1] }],
      "no-plusplus": "error",
      "no-ternary": "error",
      // The soak report schema uses `t` (seconds since start) and `n` (sample
      // count). They are wire-format keys read back by --check-report, so
      // renaming them would break existing reports.
      "id-length": ["error", { exceptions: ["n", "t"] }],
      "one-var": ["error", "never"],
      "sort-keys": "error",
      "max-lines-per-function": "error",
      complexity: "error",
    },
  },
];
