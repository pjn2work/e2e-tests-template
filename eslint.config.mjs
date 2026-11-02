import typescriptEslint from "@typescript-eslint/eslint-plugin";
import typescriptParser from "@typescript-eslint/parser";
import playwright from "eslint-plugin-playwright";
import js from "@eslint/js";

import globals from "globals";

export default [
  {
    ignores: [
      "**/playwright/**",
      "**/playwright-report/**",
      "**/test-results/**",
      "**/.idea/**",
      "**/.claude/**",
      "**/node_modules/**"
    ]
  },
  js.configs.recommended,
  {
    files: ["**/*.js"],
    languageOptions: {
      globals: {
        ...globals.node,
      },
      parserOptions: {
        ecmaVersion: "latest",
        sourceType: "module",
      },
    },
    rules: {
      // Specs and POMs should use log() from src/utils/logging.ts. CLI scripts, the logger
      // itself and the console reporter are exempt below.
      "no-console": "warn",
    },
  },
  {
    files: ["**/*.ts"],
    languageOptions: {
      globals: {
        ...globals.node,
      },
      parser: typescriptParser,
      parserOptions: {
        ecmaVersion: "latest",
        sourceType: "module",
      },
    },
    plugins: {
      "@typescript-eslint": typescriptEslint,
    },
    rules: {
      ...typescriptEslint.configs.recommended.rules,
      "no-console": "warn",
    },
  },
  {
    // Playwright rules apply to tests and page objects, where the actions live.
    files: ["src/tests/**/*.ts", "src/pom/**/*.ts"],
    plugins: {
      playwright: playwright,
    },
    rules: {
      ...playwright.configs['flat/recommended'].rules,

      "playwright/no-focused-test": "error",

      // Assertions live in POM methods named stepXxx (see CLAUDE.md). A call to one counts.
      // `test.step()` itself does not — the step body still needs a real check.
      "playwright/expect-expect": ["warn", { assertFunctionPatterns: ["^step[A-Z]"] }],

      // test.skip(condition, reason) is how login.spec.ts stays out of the way when SKIP_AUTH=true.
      // An unconditional test.skip() / test.fixme() is still reported.
      "playwright/no-skipped-test": ["warn", { allowConditional: { skip: true } }],
    },
  },
  {
    // These files log on purpose: CLI output, the logger implementation, CI-visible setup messages
    // (log() is suppressed in CI unless VERBOSE=true).
    files: [
      "src/scripts/**",
      "src/utils/logging.ts",
      "src/utils/custom-reporter.js",
      "src/utils/auth.ts",
      "src/pom/constants.ts",
      "src/tests/auth.setup.ts",
    ],
    rules: {
      "no-console": "off",
    },
  },
  {
    // The setup project branches on SKIP_AUTH and session validity. That is its job, not a flaky test.
    files: ["src/tests/auth.setup.ts"],
    rules: {
      "playwright/no-conditional-in-test": "off",
    },
  },
  {
    // Playwright fixtures with no dependencies are written `async ({}, use)`.
    files: ["src/fixtures/**/*.ts"],
    rules: {
      "no-empty-pattern": "off",
    },
  },
];
