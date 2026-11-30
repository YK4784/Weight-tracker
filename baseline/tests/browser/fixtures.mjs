import { test as base, expect } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { createHandler } from "../../../server/api.mjs";
import { ConsentRequired, needsConsent } from "../../../server/ops.mjs";
import { CONSENT_VERSION, applyOp, hasConsent, normalizeState } from "../../dist/model.mjs";

// The time the page and the API both take as now: noon in New York on a Monday.
export const NOW = new Date("2026-12-14T17:00:00Z");
export const TODAY = "2026-12-14";
export const USER_ID = "user_smoke";
const TOKEN = "smoke-token";

// Logs kept in memory in place of Postgres, with the same `run` as
// createStore in server/store.mjs: it applies a change with model.mjs's
// applyOp, turns down one that saves data before the account has agreed to
// the health data policy, and returns { log }.
export function memoryStore() {
  const logs = new Map();
  return {
    seed(userId, log) { logs.set(userId, normalizeState(log)); },
    async run(userId, change = null) {
      let state = logs.get(userId) ?? normalizeState({});
      if (needsConsent(change) && !hasConsent(state)) throw new ConsentRequired();
      const result = {};
      if (change?.op === "update-weight") result.found = state.entries.some(entry => entry.date === change.date);
      if (change?.op === "consent") {
        // The server records when the agreement arrives, to the second.
        if (!hasConsent(state)) state = normalizeState({ ...state, consent: { version: change.version, at: NOW.toISOString().replace(/\.\d+Z$/, "Z") } });
      } else if (change) {
        state = applyOp(state, change);
      }
      logs.set(userId, state);
      const { version, ...log } = state;
      return { log, ...result };
    }
  };
}

export const test = base.extend({
  // The in-memory store behind /api/log, empty at the start of each test.
  store: async ({}, use) => use(memoryStore()),

  // The changes the page sent to /api/log, in order.
  sent: async ({}, use) => use([]),

  // What went wrong on the page: uncaught errors, console errors, CSP
  // violations and reports sent to /api/csp-report.
  problems: async ({}, use) => use({ errors: [], consoleErrors: [], violations: [], reports: [] }),

  page: async ({ page, store, sent, problems }, use) => {
    const context = page.context();
    await page.clock.setFixedTime(NOW);
    await context.addInitScript({ path: fileURLToPath(new URL("./fake-clerk.js", import.meta.url)) });
    await context.addInitScript(() => {
      window.__cspViolations = [];
      document.addEventListener("securitypolicyviolation", event => {
        window.__cspViolations.push(event.violatedDirective + " " + event.blockedURI);
      });
    });
    // No network: only the test server answers, so nothing reaches Clerk or anywhere else.
    await context.route(url => url.hostname !== "127.0.0.1", route => route.abort());
    // The real API handler, over the in-memory store.
    const handle = createHandler({
      verifyUser: async request => request.headers.get("authorization") === "Bearer " + TOKEN ? USER_ID : null,
      getStore: () => store,
      now: () => NOW
    });
    await context.route("**/api/log", async route => {
      const request = route.request();
      const body = request.postDataBuffer();
      if (request.method() === "POST") sent.push(JSON.parse(body.toString()).op);
      const response = await handle(new Request(request.url(), { method: request.method(), headers: await request.allHeaders(), body: body ?? undefined }));
      await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) });
    });
    await context.route("**/api/csp-report", route => {
      problems.reports.push(route.request().postData());
      return route.fulfill({ status: 204 });
    });
    page.on("pageerror", error => problems.errors.push(error.message));
    page.on("console", message => { if (message.type() === "error") problems.consoleErrors.push(message.text()); });
    await use(page);
  }
});

// The CSP violations the page has seen since it last loaded.
export const violations = page => page.evaluate(() => window.__cspViolations);

// A log that has agreed to the policy and has a weigh-in on each of the
// `days` days before today, in kg, drifting down by 0.05 kg a day.
export function seededLog(days = 30) {
  const entries = [];
  for (let i = days; i >= 1; i--) {
    const date = new Date(Date.parse(TODAY) - i * 86_400_000).toISOString().slice(0, 10);
    entries.push({ date, weight: Math.round((80 + i * 0.05 + (i % 3 === 0 ? 0.3 : 0)) * 100) / 100 });
  }
  return {
    started: true,
    consent: { version: CONSENT_VERSION, at: "2026-11-24T09:00:00Z" },
    units: { weight: "kg", height: "cm" },
    entries
  };
}

// The number at the start of an element's text, such as 79.8 from "79.8kg".
export const numberIn = async locator => parseFloat((await locator.textContent()).replace(/[^\d.-]+/g, " ").trim());

export { expect };
