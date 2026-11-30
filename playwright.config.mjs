import { defineConfig, devices } from "@playwright/test";

// The browser smoke tests (npm run test:browser). They drive the real page,
// served with vercel.json's headers and the Content Security Policy enforced,
// with a fake Clerk and the real /api/log handler over an in-memory store
// (see baseline/tests/browser/fixtures.mjs).
const PORT = Number(process.env.BROWSER_TEST_PORT || 4391);
const SHELL_SPEC = "shell.spec.mjs";
// The accessibility scan sets its own widths, so only the desktop project runs it.
const A11Y_SPEC = "a11y.spec.mjs";

export default defineConfig({
  testDir: "baseline/tests/browser",
  testMatch: "*.spec.mjs",
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: "http://127.0.0.1:" + PORT,
    headless: true,
    locale: "en-US",
    timezoneId: "America/New_York",
    serviceWorkers: "block",
    trace: "retain-on-failure"
  },
  // The service worker is blocked everywhere but in offline-shell, which runs
  // only shell.spec.mjs, so the other specs never see a cached page.
  projects: [
    { name: "desktop", testIgnore: SHELL_SPEC, use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 } } },
    { name: "phone", testIgnore: [SHELL_SPEC, A11Y_SPEC], use: { ...devices["Desktop Chrome"], viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
    { name: "offline-shell", testMatch: SHELL_SPEC, use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 }, serviceWorkers: "allow" } }
  ],
  webServer: {
    command: "node baseline/serve.mjs --enforce-csp --port " + PORT,
    url: "http://127.0.0.1:" + PORT + "/",
    reuseExistingServer: !process.env.CI,
    stdout: "ignore"
  }
});
