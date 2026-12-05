import { test as base, expect } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { createHandler } from "../../../server/api.mjs";
import { ConsentRequired, goalsOverlap, needsConsent } from "../../../server/ops.mjs";
import { outboxKeyFor } from "../../dist/account.mjs";
import { CONSENT_VERSION, IMPORTS_LISTED, applyOp, hasConsent, normalizeState } from "../../dist/model.mjs";

// The time the page and the API both take as now: noon in New York on a Monday.
export const NOW = new Date("2026-12-14T17:00:00Z");
export const TODAY = "2026-12-14";
// NOW as the server records a time, to the second.
const NOW_SECOND = NOW.toISOString().replace(/\.\d+Z$/, "Z");
export const USER_ID = "user_smoke";
const TOKEN = "smoke-token";

// Logs kept in memory in place of Postgres, with the same `run` as
// createStore in server/store.mjs: it applies a change with model.mjs's
// applyOp, turns down one that saves data before the account has agreed to
// the health data policy, and returns { log }.
//
// applyOp doesn't know merge-import, merge-waists, merge-past-goals,
// undo-import, delete-data or delete-account, which only the SQL in
// server/store.mjs (writes and run) applies, so they're done here as it does
// them. It also throws for a replace-goal that the SQL skips quietly, so that
// one is caught here. normalizeState keeps no batch ids, so the store keeps,
// per user, the import each imported weigh-in, waist measurement and past
// goal still belongs to (weigh_ins.import_batch,
// waist_measurements.import_batch and past_goals.import_batch) and the
// imports (import_batches).
//
// A plain read, like the SQL's SELECTs, adds no rows, so `holds` tells an
// account with no rows at all from one with an empty profile.
export function memoryStore() {
  const logs = new Map();
  const batchOf = new Map(); // userId → Map(date → batch id)
  const waistBatchOf = new Map(); // userId → Map(date → batch id), for waists
  const pastGoalBatchOf = new Map(); // userId → Map(past goal id → batch id)
  const batches = new Map(); // userId → [{ id, source, createdAt }]
  return {
    seed(userId, log) { logs.set(userId, normalizeState(log)); },
    // Whether the store has any row for the user.
    holds(userId) {
      return logs.has(userId) || Boolean(batchOf.get(userId)?.size) || Boolean(waistBatchOf.get(userId)?.size) || Boolean(pastGoalBatchOf.get(userId)?.size)
        || Boolean(batches.get(userId)?.length);
    },
    async run(userId, change = null) {
      let state = logs.get(userId) ?? normalizeState({});
      if (needsConsent(change) && !hasConsent(state)) throw new ConsentRequired();
      const imported = batchOf.get(userId) ?? new Map();
      const importedWaists = waistBatchOf.get(userId) ?? new Map();
      const importedPastGoals = pastGoalBatchOf.get(userId) ?? new Map();
      let imports = batches.get(userId) ?? [];
      const result = {};
      if (change?.op === "update-weight") result.found = state.entries.some(entry => entry.date === change.date);
      if (change?.op === "consent") {
        // The server records when the agreement arrives.
        if (!hasConsent(state)) state = normalizeState({ ...state, consent: { version: change.version, at: NOW_SECOND } });
      } else if (change?.op === "merge-import") {
        // Adds weigh-ins only on dates the log doesn't have, each under the
        // batch, which the batch's first request makes. Starts the log.
        if (!imports.some(item => item.id === change.batch)) imports = [...imports, { id: change.batch, source: change.source, createdAt: NOW_SECOND }];
        const have = new Set(state.entries.map(entry => entry.date));
        const added = change.entries.filter(entry => !have.has(entry.date));
        state = normalizeState({ ...state, started: true, entries: [...state.entries, ...added] });
        for (const entry of added) imported.set(entry.date, change.batch);
        result.added = added.length;
      } else if (change?.op === "merge-waists") {
        // Adds waists only on dates the log has none, under the batch, which
        // this request makes if the weigh-ins didn't. The formula goes in only
        // where there's none, and only once a waist did.
        if (!imports.some(item => item.id === change.batch)) imports = [...imports, { id: change.batch, source: change.source, createdAt: NOW_SECOND }];
        const have = new Set(state.waists.map(item => item.date));
        const added = change.waists.filter(item => !have.has(item.date));
        const sex = state.sex ?? (added.length ? change.sex : null);
        state = normalizeState({ ...state, started: true, sex, waists: [...state.waists, ...added] });
        for (const item of added) importedWaists.set(item.date, change.batch);
        result.addedWaists = added.length;
      } else if (change?.op === "merge-past-goals") {
        // Adds past goals the log doesn't have, under the batch, which this
        // request makes if nothing before it did, and only where the goals
        // still run in order: each ends no later than the goal starts, and
        // overlaps no past goal beyond a shared handover day.
        if (!imports.some(item => item.id === change.batch)) imports = [...imports, { id: change.batch, source: change.source, createdAt: NOW_SECOND }];
        const added = [];
        for (const item of change.pastGoals) {
          const placed = [...state.pastGoals, ...added];
          if (placed.some(other => other.id === item.id || goalsOverlap(other, item)) || state.goal && state.goal.startDate < item.endDate) continue;
          added.push(item);
        }
        state = normalizeState({ ...state, started: true, pastGoals: [...state.pastGoals, ...added] });
        for (const item of added) importedPastGoals.set(item.id, change.batch);
        result.addedPastGoals = added.length;
      } else if (change?.op === "undo-import") {
        // Removes the import, and its weigh-ins, waists and past goals that
        // are still in it. The formula stays.
        imports = imports.filter(item => item.id !== change.batch);
        const inBatch = map => new Set([...map].filter(([, batch]) => batch === change.batch).map(([key]) => key));
        const gone = inBatch(imported);
        const goneWaists = inBatch(importedWaists);
        const gonePastGoals = inBatch(importedPastGoals);
        state = normalizeState({
          ...state, entries: state.entries.filter(entry => !gone.has(entry.date)), waists: state.waists.filter(item => !goneWaists.has(item.date)),
          pastGoals: state.pastGoals.filter(item => !gonePastGoals.has(item.id))
        });
        for (const date of gone) imported.delete(date);
        for (const date of goneWaists) importedWaists.delete(date);
        for (const id of gonePastGoals) importedPastGoals.delete(id);
        result.removed = gone.size;
        result.removedWaists = goneWaists.size;
        result.removedPastGoals = gonePastGoals.size;
      } else if (change?.op === "replace-goal" || change?.op === "restore-goal") {
        // As the SQL does: starting a new goal without a goal to keep that
        // started by `endedOn`, or restoring a past goal that's gone, changes
        // nothing. The same replace-goal sent again changes nothing at all.
        const id = change.op === "replace-goal" ? change.archiveId : change.id;
        const had = state.pastGoals.some(item => item.id === id);
        try { state = applyOp(state, change); } catch { /* Nothing to keep, so nothing changes. */ }
        if (change.op === "replace-goal") result.replaced = !had && state.pastGoals.some(item => item.id === id);
        else result.restored = had;
        // A restored past goal's row is gone, and its import with it.
        if (change.op === "restore-goal") importedPastGoals.delete(id);
      } else if (change?.op === "delete-data") {
        // Every row goes, and a bare profile that stays started takes its place.
        state = normalizeState({ started: true });
        imported.clear();
        importedWaists.clear();
        importedPastGoals.clear();
        imports = [];
      } else if (change?.op === "delete-account") {
        // Every row goes (deleteRows), and unlike delete-data, no profile is
        // put back: the reads that follow find nothing.
        state = normalizeState({});
        imported.clear();
        importedWaists.clear();
        importedPastGoals.clear();
        imports = [];
      } else if (change) {
        state = applyOp(state, change);
        // Saving a weigh-in again takes it out of its import, and deleting it
        // removes it, so undoing the import leaves either alone.
        if (["save-weight", "update-weight", "delete-weight"].includes(change.op)) imported.delete(change.date);
        if (["save-waist", "delete-waist"].includes(change.op)) importedWaists.delete(change.date);
      }
      if (change?.op === "delete-account") {
        logs.delete(userId);
        batchOf.delete(userId);
        waistBatchOf.delete(userId);
        pastGoalBatchOf.delete(userId);
        batches.delete(userId);
      } else if (change) {
        logs.set(userId, state);
        batchOf.set(userId, imported);
        waistBatchOf.set(userId, importedWaists);
        pastGoalBatchOf.set(userId, importedPastGoals);
        batches.set(userId, imports);
      }
      const { version, ...log } = state;
      // The imports with weigh-ins, waists or past goals left to undo, newest first, as run's last read.
      const tally = map => {
        const counts = new Map();
        for (const batch of map.values()) counts.set(batch, (counts.get(batch) ?? 0) + 1);
        return counts;
      };
      const counts = tally(imported);
      const waistCounts = tally(importedWaists);
      const pastGoalCounts = tally(importedPastGoals);
      log.imports = imports.filter(item => counts.has(item.id) || waistCounts.has(item.id) || pastGoalCounts.has(item.id))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
        .slice(0, IMPORTS_LISTED)
        .map(item => ({ ...item, count: counts.get(item.id) ?? 0, waists: waistCounts.get(item.id) ?? 0, pastGoals: pastGoalCounts.get(item.id) ?? 0 }));
      return { log, ...result };
    }
  };
}

export const test = base.extend({
  // The in-memory store behind /api/log, empty at the start of each test.
  store: async ({}, use) => use(memoryStore()),

  // The changes the page sent to /api/log, in order: `sent` has each one's
  // op, and `changes` the whole of each, as sent.
  sent: async ({}, use) => use([]),
  changes: async ({}, use) => use([]),

  // What went wrong on the page: uncaught errors, console errors, CSP
  // violations and reports sent to /api/csp-report.
  problems: async ({}, use) => use({ errors: [], consoleErrors: [], violations: [], reports: [] }),

  page: async ({ page, store, sent, changes, problems }, use) => {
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
      // The fake Clerk's other accounts send TOKEN with their ID (see __fakeClerkSwitchTo).
      verifyUser: async request => {
        const header = request.headers.get("authorization") ?? "";
        if (header === "Bearer " + TOKEN) return USER_ID;
        return header.startsWith("Bearer " + TOKEN + ":user_") ? header.slice(("Bearer " + TOKEN + ":").length) : null;
      },
      getStore: () => store,
      now: () => NOW
    });
    await context.route("**/api/log", async route => {
      const request = route.request();
      const body = request.postDataBuffer();
      if (request.method() === "POST") {
        const change = JSON.parse(body.toString());
        sent.push(change.op);
        changes.push(change);
      }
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
  },

  // Takes the browser offline and back. context.setOffline(true) alone makes
  // navigator.onLine false, but routed requests are still answered, and with
  // service workers blocked a reload fails. So while offline, /api/log fails
  // as with no connection, and the page's own files come from the copy kept
  // on the last load online, as sw.js would serve them.
  network: async ({ page }, use) => {
    const context = page.context();
    let offline = false;
    const copies = new Map(); // The page's files as last served online, by URL.
    await context.route(url => url.hostname === "127.0.0.1" && !url.pathname.startsWith("/api/"), async route => {
      const request = route.request();
      if (request.method() !== "GET") return route.fallback();
      if (offline) {
        const copy = copies.get(request.url());
        return copy ? route.fulfill(copy) : route.abort("internetdisconnected");
      }
      const response = await route.fetch();
      const copy = { status: response.status(), headers: response.headers(), body: await response.body() };
      if (response.ok()) copies.set(request.url(), copy);
      return route.fulfill(copy);
    });
    // Added after the page's route to the API, so it runs first.
    await context.route("**/api/log", route => offline ? route.abort("internetdisconnected") : route.fallback());
    await use({
      async offline() {
        offline = true;
        await context.setOffline(true);
      },
      // The page's `online` event fires once the browser is back, and by then
      // requests get through.
      async online() {
        offline = false;
        await context.setOffline(false);
      }
    });
  }
});

// The changes waiting on this device for the server, as account.mjs keeps
// them in localStorage: [{ id, change }], oldest first.
export const outbox = page => page.evaluate(key => JSON.parse(localStorage.getItem(key))?.changes ?? [], outboxKeyFor(USER_ID));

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
