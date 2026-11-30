import { defineConfig, devices } from "@playwright/test";

// The browser smoke tests (npm run test:browser). They drive the real page,
// served with vercel.json's headers and the Content Security Policy enforced,
// with a fake Clerk and the real /api/log handler over an in-memory store
// (see baseline/tests/browser/fixtures.mjs).
const PORT = Number(process.env.BROWSER_TEST_PORT || 4391);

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
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 } } },
    { name: "phone", use: { ...devices["Desktop Chrome"], viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } }
  ],
  webServer: {
    command: "node baseline/serve.mjs --enforce-csp --port " + PORT,
    url: "http://127.0.0.1:" + PORT + "/",
    reuseExistingServer: !process.env.CI,
    stdout: "ignore"
  }
});
