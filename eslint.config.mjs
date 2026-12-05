// ESLint's recommended rules over every script in the repo: npm run lint, and
// the Lint job in CI. There is no build step, so this is what catches an
// undefined name or an unused import before a browser suite happens to reach
// the line. Each file gets the globals of the place it runs.
import js from "@eslint/js";
import globals from "globals";

export default [
  {
    ignores: ["node_modules/", "playwright-report/", "test-results/", "baseline/dist/fonts/", "baseline/dist/icons/"],
  },
  js.configs.recommended,
  {
    files: ["**/*.mjs", "**/*.js"],
    languageOptions: { ecmaVersion: "latest", sourceType: "module" },
    rules: {
      // `const { id, ...rest } = x` leaves id unused on purpose, and a
      // parameter that must be there for its position starts with _.
      "no-unused-vars": ["error", { ignoreRestSiblings: true, argsIgnorePattern: "^_" }],
    },
  },
  // The app's modules run in the page. The two workers get only their own
  // globals, since flat config merges the globals of every block that matches.
  {
    files: ["baseline/dist/**"],
    ignores: ["baseline/dist/import-worker.mjs", "baseline/dist/sw.js"],
    languageOptions: { globals: globals.browser },
  },
  // The importer runs in a module worker.
  {
    files: ["baseline/dist/import-worker.mjs"],
    languageOptions: { globals: globals.worker },
  },
  // The service worker is a classic script.
  {
    files: ["baseline/dist/sw.js"],
    languageOptions: { sourceType: "script", globals: globals.serviceworker },
  },
  // Classic scripts the page loads ahead of its modules, and the fake Clerk the
  // browser tests add to the page.
  {
    files: ["baseline/dist/start.js", "baseline/dist/theme.js", "baseline/tests/browser/fake-clerk.js"],
    languageOptions: { sourceType: "script", globals: globals.browser },
  },
  // Node: the server, the API's functions, the local server, the Playwright
  // configs and the Node tests.
  {
    files: ["server/**", "api/**", "baseline/serve.mjs", "playwright*.config.mjs", "baseline/tests/*.mjs"],
    languageOptions: { globals: globals.node },
  },
  // The browser tests run in Node, and the code they pass to page.evaluate runs
  // in the page.
  {
    files: ["baseline/tests/browser/**/*.mjs"],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
  },
  // Playwright reads a fixture's dependencies from its first parameter, so a
  // fixture that needs none still takes `{}`.
  {
    files: ["baseline/tests/browser/fixtures.mjs"],
    rules: { "no-empty-pattern": ["error", { allowObjectPatternsAsParameters: true }] },
  },
];
