import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { AuthSetupError } from "../dist/auth.mjs";
import { prettyDate } from "../dist/model.mjs";
import { Refused, Unreachable, changeName, enqueue, lacksConsent, newId, resetQueue, sendLog, setClerkLoader, turnedDown } from "../dist/request.mjs";

const USER = "user_1";

// Each sendLog test sets the browser's connection, Clerk and fetch it sees,
// and puts the real ones back afterwards. `calls` counts what sendLog reached.
function stubs(t, { online = true, loader, user = { id: USER }, getToken = async () => "token-1", respond } = {}) {
  const calls = { loader: 0, getToken: 0, fetch: [], json: 0 };
  const navigatorWas = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const fetchWas = globalThis.fetch;
  Object.defineProperty(globalThis, "navigator", { value: { onLine: online }, configurable: true, writable: true });
  globalThis.fetch = async (url, init) => {
    calls.fetch.push({ url, init });
    if (!respond) throw new Error("fetch wasn't expected.");
    return respond(url, init);
  };
  setClerkLoader(async () => {
    calls.loader++;
    if (loader) return loader();
    return { user, session: { getToken: async () => { calls.getToken++; return getToken(); } } };
  });
  t.after(() => {
    if (navigatorWas) Object.defineProperty(globalThis, "navigator", navigatorWas);
    else delete globalThis.navigator;
    globalThis.fetch = fetchWas;
  });
  return calls;
}

// A response as far as sendLog reads it.
const reply = ({ status = 200, redirected = false, body = { log: {} }, calls } = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  redirected,
  json: async () => { if (calls) calls.json++; return body; }
});

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
// Lets every promise callback that's ready run.
const settle = () => new Promise(resolve => setImmediate(resolve));

test("request.mjs reads only model.mjs and auth.mjs, never the page or the log on screen", async () => {
  const source = await readFile(new URL("../dist/request.mjs", import.meta.url), "utf8");
  const code = source.replace(/^\s*\/\/.*$/gm, "");
  assert.deepEqual([...code.matchAll(/^import\b[^;]*?\bfrom\s+"([^"]+)"/gm)].map(match => match[1]), ["./model.mjs", "./auth.mjs"]);
  // The page's globals and app.mjs's log, as names of their own: Clerk's
  // `instance.session` and the words in error messages are fine.
  assert.doesNotMatch(code.replace(/"(?:[^"\\]|\\.)*"/g, '""'), /(?<![.\w])(document|window|localStorage|sessionStorage|location|state|saved|account|session|outbox)\b|\$\(/);
});

test("sendLog without a Clerk loader throws a plain Error that says so, and sends nothing", async t => {
  const calls = stubs(t);
  setClerkLoader(null);
  const error = await sendLog(null, USER).then(() => null, error => error);
  assert.ok(error instanceof Error);
  assert.ok(!(error instanceof Unreachable) && !(error instanceof Refused));
  assert.match(error.message, /setClerkLoader/);
  assert.equal(calls.fetch.length, 0);
});

test("sendLog while offline throws Unreachable without loading Clerk or fetching", async t => {
  const calls = stubs(t, { online: false, respond: () => reply() });
  await assert.rejects(sendLog({ op: "set-units" }, USER), Unreachable);
  assert.equal(calls.loader, 0);
  assert.equal(calls.fetch.length, 0);
});

test("sendLog passes an AuthSetupError from loading Clerk through as itself", async t => {
  const setup = new AuthSetupError("No publishable key.");
  const calls = stubs(t, { loader: () => { throw setup; }, respond: () => reply() });
  await assert.rejects(sendLog(null, USER), error => error === setup);
  assert.equal(calls.fetch.length, 0);
});

test("sendLog turns any other failure to load Clerk into Unreachable, with the failure as its cause", async t => {
  const failure = new Error("The script didn't load.");
  const calls = stubs(t, { loader: () => { throw failure; }, respond: () => reply() });
  await assert.rejects(sendLog(null, USER), error => error instanceof Unreachable && error.cause === failure);
  assert.equal(calls.fetch.length, 0);
});

for (const [name, userId, user] of [
  ["another user is signed in", USER, { id: "user_2" }],
  ["nobody is signed in", USER, null],
  ["no userId is given", undefined, { id: USER }],
  ["the userId is empty", "", { id: "" }]
]) {
  test("sendLog throws a plain Error and sends nothing when " + name, async t => {
    const calls = stubs(t, { user, respond: () => reply() });
    const error = await sendLog({ op: "set-units" }, userId).then(() => null, error => error);
    assert.ok(error instanceof Error);
    assert.ok(!(error instanceof Unreachable) && !(error instanceof Refused), error.name);
    assert.match(error.message, /isn't the one signed in/);
    assert.equal(calls.getToken, 0);
    assert.equal(calls.fetch.length, 0);
  });
}

test("sendLog gives Unreachable when Clerk can't give a token, by throwing or by giving none", async t => {
  await t.test("getToken throws", async t => {
    const failure = new Error("Token refresh failed.");
    const calls = stubs(t, { getToken: async () => { throw failure; }, respond: () => reply() });
    await assert.rejects(sendLog(null, USER), error => error instanceof Unreachable && error.cause === failure);
    assert.equal(calls.fetch.length, 0);
  });
  await t.test("getToken resolves to null", async t => {
    const calls = stubs(t, { getToken: async () => null, respond: () => reply() });
    await assert.rejects(sendLog(null, USER), Unreachable);
    assert.equal(calls.fetch.length, 0);
  });
  await t.test("there is no session", async t => {
    const calls = stubs(t, { loader: () => ({ user: { id: USER }, session: null }), respond: () => reply() });
    await assert.rejects(sendLog(null, USER), Unreachable);
    assert.equal(calls.fetch.length, 0);
  });
});

test("a read is a GET of /api/log with the token, no body, no Content-Type and no caching", async t => {
  const calls = stubs(t, { respond: () => reply({ body: { log: { weights: [] } } }) });
  assert.deepEqual(await sendLog(null, USER), { log: { weights: [] } });
  assert.equal(calls.fetch.length, 1);
  const [{ url, init }] = calls.fetch;
  assert.equal(url, "/api/log");
  assert.equal(init.method, "GET");
  assert.equal(init.body, undefined);
  assert.deepEqual(init.headers, { Authorization: "Bearer token-1" });
  assert.equal(init.cache, "no-store");
  assert.ok(init.signal instanceof AbortSignal);
});

test("a change is a POST of its JSON to /api/log, with the token and a JSON Content-Type", async t => {
  const change = { op: "save-weight", date: "2026-11-23", weight: 81.4 };
  const calls = stubs(t, { respond: () => reply({ body: { log: { ok: true } } }) });
  assert.deepEqual(await sendLog(change, USER), { log: { ok: true } });
  const [{ url, init }] = calls.fetch;
  assert.equal(url, "/api/log");
  assert.equal(init.method, "POST");
  assert.equal(init.body, JSON.stringify(change));
  assert.deepEqual(init.headers, { Authorization: "Bearer token-1", "Content-Type": "application/json" });
  assert.equal(init.cache, "no-store");
  assert.ok(init.signal instanceof AbortSignal);
});

test("sendLog gives Unreachable for a redirect, even an ok one, without reading its body", async t => {
  for (const status of [200, 404]) {
    await t.test("status " + status, async t => {
      const calls = { json: 0 };
      stubs(t, { respond: () => reply({ status, redirected: true, calls }) });
      await assert.rejects(sendLog({ op: "set-units" }, USER), error => error instanceof Unreachable && /redirected/.test(error.cause.message));
      assert.equal(calls.json, 0);
    });
  }
});

test("sendLog gives Unreachable when fetch rejects, from the network or the timeout", async t => {
  for (const failure of [new TypeError("Failed to fetch"), new DOMException("The operation timed out.", "TimeoutError")]) {
    await t.test(failure.name, async t => {
      stubs(t, { respond: () => { throw failure; } });
      await assert.rejects(sendLog(null, USER), error => error instanceof Unreachable && error.cause === failure);
    });
  }
});

test("sendLog gives Unreachable when an ok response's body isn't JSON", async t => {
  const failure = new SyntaxError("Unexpected token <");
  stubs(t, { respond: () => ({ ok: true, status: 200, redirected: false, json: async () => { throw failure; } }) });
  await assert.rejects(sendLog(null, USER), error => error instanceof Unreachable && error.cause === failure);
});

test("sendLog gives Refused with the status for each 4xx and 5xx", async t => {
  for (const status of [400, 401, 403, 404, 409, 413, 422, 429, 500, 502, 503]) {
    await t.test(String(status), async t => {
      const calls = { json: 0 };
      stubs(t, { respond: () => reply({ status, calls }) });
      await assert.rejects(sendLog({ op: "set-units" }, USER), error => error instanceof Refused && error.status === status);
      assert.equal(calls.json, 0);
    });
  }
});

test("enqueue runs tasks one at a time, in the order they were queued", { timeout: 2000 }, async () => {
  resetQueue();
  const log = [];
  const first = deferred();
  const second = deferred();
  const a = enqueue(() => { log.push("start a"); return first.promise; });
  const b = enqueue(() => { log.push("start b"); return second.promise; });
  const c = enqueue(async () => { log.push("start c"); return "c"; });
  await settle();
  assert.deepEqual(log, ["start a"]);
  first.resolve("a");
  assert.equal(await a, "a");
  await settle();
  assert.deepEqual(log, ["start a", "start b"]);
  second.resolve("b");
  assert.deepEqual(await Promise.all([b, c]), ["b", "c"]);
  assert.deepEqual(log, ["start a", "start b", "start c"]);
});

test("a task that fails rejects only its own promise, and the next still runs", { timeout: 2000 }, async () => {
  resetQueue();
  const failure = new Refused(500);
  const a = enqueue(async () => { throw failure; });
  const b = enqueue(async () => "b");
  await assert.rejects(a, error => error === failure);
  assert.equal(await b, "b");
});

test("after resetQueue, a new task doesn't wait on one still pending from before", { timeout: 2000 }, async () => {
  resetQueue();
  const stuck = deferred();
  const old = enqueue(() => stuck.promise);
  const blocked = [];
  const waiting = enqueue(async () => { blocked.push("ran"); });
  resetQueue();
  const started = [];
  const fresh = enqueue(async () => { started.push("fresh"); return "fresh"; });
  await settle();
  assert.deepEqual(started, ["fresh"], "the new task started while the old one was pending");
  assert.equal(await fresh, "fresh");
  assert.deepEqual(blocked, []);
  stuck.resolve("old");
  assert.equal(await old, "old");
  await waiting;
  assert.deepEqual(blocked, ["ran"]);
});

test("lacksConsent and turnedDown read each error as they do today", () => {
  // [error, lacksConsent, turnedDown]
  const table = [
    [new Refused(400), false, true],
    [new Refused(401), false, false],
    [new Refused(403), true, false],
    [new Refused(404), false, true],
    [new Refused(408), false, false],
    [new Refused(409), false, true],
    [new Refused(413), false, true],
    [new Refused(422), false, true],
    [new Refused(429), false, false],
    [new Refused(500), false, false],
    [new Refused(503), false, false],
    [new Unreachable(new Error("offline")), false, false],
    [new Error("The log's account isn't the one signed in."), false, false]
  ];
  for (const [error, consent, down] of table) {
    const name = error.name + (error.status ? " " + error.status : "");
    assert.equal(lacksConsent(error), consent, "lacksConsent: " + name);
    assert.equal(turnedDown(error), down, "turnedDown: " + name);
  }
  // Something that only looks like a refusal isn't one.
  assert.equal(lacksConsent({ status: 403 }), false);
  assert.equal(turnedDown({ status: 400 }), false);
});

test("Unreachable and Refused say what happened and keep the cause or status", () => {
  const cause = new Error("offline");
  const unreachable = new Unreachable(cause);
  assert.equal(unreachable.name, "Unreachable");
  assert.equal(unreachable.message, "Couldn’t reach Baseline.");
  assert.equal(unreachable.cause, cause);
  const refused = new Refused(422);
  assert.equal(refused.name, "Refused");
  assert.equal(refused.status, 422);
  assert.equal(refused.message, "The log request failed with status 422.");
});

test("changeName names each change, with its date when the date is valid", () => {
  const date = "2026-11-23";
  const day = " for " + prettyDate(date);
  const dated = {
    "save-weight": "the weigh-in",
    "update-weight": "the weigh-in",
    "delete-weight": "the deletion of the weigh-in",
    "save-waist": "the waist measurement",
    "delete-waist": "the deletion of the waist measurement"
  };
  for (const [op, name] of Object.entries(dated)) {
    assert.equal(changeName({ op, date }), name + day, op);
    assert.equal(changeName({ op }), name, op + " without a date");
    assert.equal(changeName({ op, date: "2026-02-30" }), name, op + " with an invalid date");
  }
  const undated = {
    "set-goal": "your goal",
    "clear-goal": "the removal of your goal",
    "set-height": "your height",
    "set-units": "your choice of units",
    "set-preferences": "your choice of what the overview shows",
    "consent": "your agreement to the health data policy"
  };
  for (const [op, name] of Object.entries(undated)) {
    assert.equal(changeName({ op }), name, op);
    assert.equal(changeName({ op, date }), name, op + " with a date");
  }
  assert.equal(changeName({ op: "merge-import", date }), "a change");
  assert.equal(changeName({ op: "no-such-op" }), "a change");
  assert.equal(changeName({}), "a change");
});

test("newId gives a different id each time", () => {
  const ids = new Set(Array.from({ length: 100 }, newId));
  assert.equal(ids.size, 100);
  for (const id of ids) assert.match(id, /^[\w-]+$/);
});
