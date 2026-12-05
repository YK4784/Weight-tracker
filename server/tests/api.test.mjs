import assert from "node:assert/strict";
import test from "node:test";
import { createHandler } from "../api.mjs";
import { KeysUnavailable } from "../auth.mjs";
import { readFile } from "node:fs/promises";
import { CONSENT_ERROR_CODE, ConsentRequired, DELETE_WORD, MAX_IMPORT_ENTRIES, MAX_MERGE_ENTRIES, MAX_MERGE_PAST_GOALS, MAX_MERGE_WAISTS, OPS_WITHOUT_CONSENT, latestDate, needsConsent, parseOp } from "../ops.mjs";
import { schema } from "../schema.mjs";
import { createStore } from "../store.mjs";
import { SetupError, describeError, logError, requestId } from "../log.mjs";
import { CONSENT_VERSION } from "../../baseline/dist/model.mjs";

const NOW = new Date("2026-11-22T23:30:00Z");

function setup({ store } = {}) {
  const calls = [];
  const handle = createHandler({
    verifyUser: async request => request.headers.get("authorization") === "Bearer good" ? "user_1" : null,
    getStore: () => store ?? { run: async (userId, change) => { calls.push([userId, change]); return { log: { started: true, height: null, entries: [] } }; } },
    now: () => NOW
  });
  const send = (method, body, token = "good") => handle(new Request("https://baseline.test/api/log", {
    method,
    headers: { ...(token && { Authorization: "Bearer " + token }), "Content-Type": "application/json" },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body)
  }));
  return { calls, send };
}

test("requests without a valid session token are refused before touching the database", async () => {
  const { calls, send } = setup();
  assert.equal((await send("GET", undefined, null)).status, 401);
  assert.equal((await send("POST", { op: "start" }, "forged")).status, 401);
  assert.equal(calls.length, 0);
});

test("GET reads the signed-in user's log and POST applies a cleaned change", async () => {
  const { calls, send } = setup();
  const read = await send("GET");
  assert.equal(read.status, 200);
  assert.equal(read.headers.get("cache-control"), "no-store");
  assert.deepEqual(await read.json(), { log: { started: true, height: null, entries: [] } });
  assert.equal((await send("POST", { op: "save-weight", date: "2026-11-22", weight: 80.044, extra: "ignored" })).status, 200);
  assert.deepEqual(calls, [["user_1", null], ["user_1", { op: "save-weight", date: "2026-11-22", weight: 80.04 }]]);
});

test("bad methods, bodies and changes are rejected", async () => {
  const { calls, send } = setup();
  assert.equal((await send("DELETE")).status, 405);
  assert.equal((await send("POST", "{not json")).status, 400);
  assert.equal((await send("POST", { op: "drop-table" })).status, 400);
  assert.equal((await send("POST", { op: "save-weight", date: "2026-11-22", weight: "80" })).status, 400);
  assert.equal(calls.length, 0);
});

test("database failures become a 500 without leaking details", async () => {
  const original = console.error;
  console.error = () => {};
  try {
    const { send } = setup({ store: { run: async () => { throw new Error("password authentication failed for user neondb_owner"); } } });
    const response = await send("GET");
    assert.equal(response.status, 500);
    assert.doesNotMatch(await response.text(), /password|neondb/);
  } finally {
    console.error = original;
  }
});

// A store whose every run throws a database error with the SQLSTATE `code`,
// and a message carrying the values being saved, as a Postgres error does.
const failingStore = code => ({
  run: async () => {
    const error = new Error("date/time field value out of range: \"0000-06-01\" Failing row contains (user_1, 80.5, secret note)");
    error.name = "DatabaseError";
    if (code !== undefined) error.code = code;
    throw error;
  }
});

// Runs `run` with console.error captured, and returns what it logged.
async function capturingErrors(run) {
  const original = console.error;
  const lines = [];
  console.error = (...args) => lines.push(args.join(" "));
  try { await run(); } finally { console.error = original; }
  return lines;
}

test("when the session token can't be checked, the answer is 503 or 500, not 401, and the store isn't reached", async () => {
  const cases = [
    [new KeysUnavailable(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })), 503, "KeysUnavailable ECONNREFUSED"],
    [new TypeError("Cannot read properties of undefined (reading 'Bearer secret')"), 500, "TypeError"]
  ];
  for (const [error, status, logged] of cases) {
    let reached = false;
    const handle = createHandler({
      verifyUser: async () => { throw error; },
      getStore: () => { reached = true; return { run: async () => ({}) }; },
      now: () => NOW
    });
    let response;
    const lines = await capturingErrors(async () => {
      response = await handle(new Request("https://baseline.test/api/log", { method: "POST", headers: { Authorization: "Bearer secret.token.value" }, body: JSON.stringify({ op: "start" }) }));
    });
    assert.equal(response.status, status, logged);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("retry-after"), status === 503 ? "30" : null);
    assert.deepEqual(await response.json(), { error: status === 503 ? "Sign-in couldn't be checked just now. Try again." : "Your log couldn't be reached. Try again." });
    assert.equal(reached, false);
    assert.equal(lines.length, 1);
    assert.match(lines[0], new RegExp("^\\[[0-9a-f]{8}\\] POST /api/log sign-in check failed: " + logged + "$"));
    assert.doesNotMatch(lines[0], /secret|Bearer/);
  }
});


test("a change the database turns down for its data answers 422, and the log names only the kind of error and its code", async () => {
  for (const code of ["22008", "22003", "22P02", "23502", "23514"]) {
    const { send } = setup({ store: failingStore(code) });
    let response;
    const lines = await capturingErrors(async () => { response = await send("POST", { op: "save-weight", date: "2026-11-22", weight: 80.5 }); });
    assert.equal(response.status, 422, code);
    assert.deepEqual(await response.json(), { error: "That change isn't valid." });
    assert.equal(lines.length, 1, code);
    assert.match(lines[0], new RegExp("^\\[[0-9a-f]{8}\\] POST /api/log save-weight failed: DatabaseError " + code + "$"), code);
  }
});

test("a failure that may pass on a retry still answers 500", async () => {
  for (const code of ["40P01", "40001", "08006", "23505", "57P01", "ECONNRESET", undefined]) {
    const { send } = setup({ store: failingStore(code) });
    let response;
    const lines = await capturingErrors(async () => { response = await send("POST", { op: "save-weight", date: "2026-11-22", weight: 80.5 }); });
    assert.equal(response.status, 500, String(code));
    assert.doesNotMatch(lines.join("\n"), /0000|80\.5|secret|Failing/, String(code));
  }
});

test("a weigh-in in year 0000, which Postgres can't store, answers 400 before the database", async () => {
  const { calls, send } = setup();
  for (const date of ["0000-06-01", "0000-01-01", "0000-12-31"]) {
    assert.equal((await send("POST", { op: "save-weight", date, weight: 80 })).status, 400, date);
  }
  assert.equal(calls.length, 0);
  assert.equal((await send("POST", { op: "save-weight", date: "0001-01-01", weight: 80 })).status, 200);
});

test("weights and heights must be in range, and weights are kept to 0.01 kg and heights to 0.1 cm", () => {
  assert.deepEqual(parseOp({ op: "save-weight", date: "2026-11-01", weight: 0.1 }, NOW), { op: "save-weight", date: "2026-11-01", weight: 0.1 });
  assert.deepEqual(parseOp({ op: "update-weight", date: "2026-11-01", weight: 2000 }, NOW), { op: "update-weight", date: "2026-11-01", weight: 2000 });
  assert.equal(parseOp({ op: "save-weight", date: "2026-11-01", weight: 150 * 0.45359237 }, NOW).weight, 68.04, "150.0 lb");
  for (const weight of [0, 0.09, -1, 2000.1, NaN, Infinity, null, "80"]) {
    assert.equal(parseOp({ op: "save-weight", date: "2026-11-01", weight }, NOW), null, String(weight));
  }
  assert.deepEqual(parseOp({ op: "set-height", height: 178.26 }, NOW), { op: "set-height", height: 178.3 });
  assert.equal(parseOp({ op: "set-height", height: 400.1 }, NOW), null);
  assert.equal(parseOp({ op: "set-height" }, NOW), null);
});

test("dates must be real calendar dates no later than tomorrow in UTC", () => {
  assert.equal(latestDate(NOW), "2026-11-23");
  assert.ok(parseOp({ op: "save-weight", date: "2026-11-23", weight: 80 }, NOW), "a UTC+14 user's today");
  assert.equal(parseOp({ op: "save-weight", date: "2026-11-24", weight: 80 }, NOW), null);
  for (const date of ["2026-02-30", "2026-1-01", "", undefined, "2026-11-01T00:00"]) {
    assert.equal(parseOp({ op: "save-weight", date, weight: 80 }, NOW), null, String(date));
  }
  assert.deepEqual(parseOp({ op: "delete-weight", date: "2026-11-01" }, NOW), { op: "delete-weight", date: "2026-11-01" });
  assert.equal(parseOp({ op: "delete-weight", date: "nope" }, NOW), null);
});

test("imports are normalized like the app's own log", () => {
  const change = parseOp({ op: "import", log: { started: false, height: 180, entries: [
    { date: "2026-11-02", weight: 80.04 }, { date: "2026-11-01", weight: 81 }, { date: "2026-11-02", weight: 79.964 },
    { date: "2026-11-30", weight: 80 }, { date: "bad", weight: 80 }, { date: "2026-11-03", weight: -5 }
  ] } }, NOW);
  assert.deepEqual(change, { op: "import", height: 180, entries: [{ date: "2026-11-01", weight: 81, note: null }, { date: "2026-11-02", weight: 79.96, note: null }] });
  assert.deepEqual(parseOp({ op: "import", log: { started: true } }, NOW), { op: "import", height: null, entries: [] });
  assert.equal(parseOp({ op: "import" }, NOW), null);
  assert.equal(parseOp({ op: "import", log: { entries: "lots" } }, NOW), null);
  assert.equal(parseOp({ op: "import", log: { entries: new Array(MAX_IMPORT_ENTRIES + 1).fill({ date: "2026-11-01", weight: 80 }) } }, NOW), null);
});

test("a weigh-in's note is kept when left out, removed when empty and cleaned when given", () => {
  const weighIn = { date: "2026-11-01", weight: 80 };
  for (const op of ["save-weight", "update-weight"]) {
    assert.equal("note" in parseOp({ op, ...weighIn }, NOW), false, op + " without a note");
    assert.equal(parseOp({ op, ...weighIn, note: null }, NOW).note, null);
    assert.equal(parseOp({ op, ...weighIn, note: " \n " }, NOW).note, null);
    assert.equal(parseOp({ op, ...weighIn, note: "  after\n\ntravel " }, NOW).note, "after travel");
    assert.equal(parseOp({ op, ...weighIn, note: "🙂".repeat(100) }, NOW).note, "🙂".repeat(100), "100 characters, each emoji counted once");
    assert.equal(parseOp({ op, ...weighIn, note: "a".repeat(101) }, NOW), null, "too long");
    assert.equal(parseOp({ op, ...weighIn, note: "a".repeat(100) + "   " }, NOW).note.length, 100, "trimmed before counting");
    for (const note of [5, true, {}, ["a"]]) assert.equal(parseOp({ op, ...weighIn, note }, NOW), null, JSON.stringify(note));
  }
});

test("imports carry notes", () => {
  const change = parseOp({ op: "import", log: { entries: [{ date: "2026-11-01", weight: 81, note: " after travel " }] } }, NOW);
  assert.deepEqual(change.entries, [{ date: "2026-11-01", weight: 81, note: "after travel" }]);
});

test("units must be one of the known weight and height units", () => {
  assert.deepEqual(parseOp({ op: "set-units", units: { weight: "st", height: "ft", extra: 1 } }, NOW), { op: "set-units", units: { weight: "st", height: "ft" } });
  for (const weight of ["kg", "lb", "st"]) assert.equal(parseOp({ op: "set-units", units: { weight, height: "cm" } }, NOW).units.weight, weight);
  for (const units of [{ weight: "stone", height: "cm" }, { weight: "lb", height: "in" }, { weight: "lb" }, { height: "cm" }, "lb", null, undefined]) {
    assert.equal(parseOp({ op: "set-units", units }, NOW), null, JSON.stringify(units));
  }
});

test("preferences accept only known keys with the right types", () => {
  assert.deepEqual(parseOp({ op: "set-preferences", preferences: { showBmi: false } }, NOW), { op: "set-preferences", preferences: { showBmi: false } });
  assert.deepEqual(parseOp({ op: "set-preferences", preferences: { showBmi: true, showBodyFat: false }, extra: 1 }, NOW),
    { op: "set-preferences", preferences: { showBmi: true, showBodyFat: false } });
  // An unknown key turns down the whole change, rather than saving the rest.
  for (const preferences of [{ showBmi: false, showWeight: false }, { hideNumbers: true }, { constructor: true }, JSON.parse('{"__proto__": {"showBmi": false}}')]) {
    assert.equal(parseOp({ op: "set-preferences", preferences }, NOW), null, JSON.stringify(preferences));
  }
  // So does a value of the wrong type.
  for (const value of ["false", 0, 1, null, [], {}]) {
    assert.equal(parseOp({ op: "set-preferences", preferences: { showBmi: value } }, NOW), null, JSON.stringify(value));
  }
  // And a change with nothing in it.
  for (const preferences of [undefined, null, {}, [], [["showBmi", false]], "showBmi", true]) {
    assert.equal(parseOp({ op: "set-preferences", preferences }, NOW), null, JSON.stringify(preferences));
  }
});

test("the API passes cleaned preferences to the store as the signed-in user", async () => {
  const { calls, send } = setup();
  assert.equal((await send("POST", { op: "set-preferences", preferences: { showBodyFat: false }, userId: "user_2" })).status, 200);
  assert.equal((await send("POST", { op: "set-preferences", preferences: { showBodyFat: "no" } })).status, 400);
  assert.equal((await send("POST", { op: "set-preferences", preferences: { showBmi: false, theme: "dark" } })).status, 400);
  assert.equal((await send("POST", { op: "set-preferences", preferences: { showBmi: false } }, null)).status, 401);
  assert.deepEqual(calls, [["user_1", { op: "set-preferences", preferences: { showBodyFat: false } }]]);
});

test("the preferences column is added to existing databases with an empty object", () => {
  const statement = schema.find(text => /preferences/.test(text));
  assert.match(statement, /ALTER TABLE profiles\s+ADD COLUMN IF NOT EXISTS preferences jsonb NOT NULL DEFAULT '\{\}'::jsonb/);
});

const GOAL = { weight: 60, startDate: "2026-09-13", startWeight: 66, rate: 0.5, milestones: 10 };

test("goals are checked and rounded like weights, with the rate to 0.001 kg a week", () => {
  assert.deepEqual(parseOp({ op: "set-goal", goal: { weight: 60.044, startDate: "2026-11-23", startWeight: 66.056, rate: 0.4536, milestones: 20, extra: 1 } }, NOW),
    { op: "set-goal", goal: { weight: 60.04, startDate: "2026-11-23", startWeight: 66.06, rate: 0.454, milestones: 20, stay: null, stayRange: null } });
  assert.equal(parseOp({ op: "set-goal", goal: { ...GOAL, rate: 0.001 } }, NOW).goal.rate, 0.001);
  assert.deepEqual(parseOp({ op: "set-goal", goal: { ...GOAL, rate: null } }, NOW).goal.rate, null);
  assert.deepEqual(parseOp({ op: "set-goal", goal: { ...GOAL, rate: undefined } }, NOW).goal.rate, null);
  assert.deepEqual(parseOp({ op: "set-goal", goal: { ...GOAL, milestones: 1, rate: 0.99 } }, NOW).goal, { ...GOAL, milestones: 1, rate: 0.99, stay: null, stayRange: null });
  assert.deepEqual(parseOp({ op: "clear-goal", goal: GOAL }, NOW), { op: "clear-goal" });
});

test("goals with a bad field are rejected", () => {
  const bad = [
    { weight: 0 }, { weight: "60" }, { startWeight: 2000.1 }, { startWeight: null },
    { startDate: "2026-11-24" }, { startDate: "2026-02-30" }, { startDate: undefined },
    { rate: 0 }, { rate: 0.0009 }, { rate: 5 }, { rate: 5.01 }, { rate: "0.5" }, { rate: -0.5 },
    { milestones: 0 }, { milestones: 21 }, { milestones: 2.5 }, { milestones: "10" }, { milestones: undefined }
  ];
  for (const change of bad) assert.equal(parseOp({ op: "set-goal", goal: { ...GOAL, ...change } }, NOW), null, JSON.stringify(change));
  assert.equal(parseOp({ op: "set-goal" }, NOW), null);
  assert.equal(parseOp({ op: "set-goal", goal: "60" }, NOW), null);
});

test("a goal keeps what happens once it's reached, with a range only for staying around it", () => {
  const stayOf = extra => parseOp({ op: "set-goal", goal: { ...GOAL, ...extra } }, NOW)?.goal;
  assert.deepEqual(stayOf({ stay: "at" }), { ...GOAL, stay: "at", stayRange: null });
  assert.deepEqual(stayOf({ stay: "beyond" }), { ...GOAL, stay: "beyond", stayRange: null });
  assert.deepEqual(stayOf({ stay: "around", stayRange: 0.907 }), { ...GOAL, stay: "around", stayRange: 0.91 });
  assert.equal(stayOf({ stay: "around", stayRange: 0.2 }).stayRange, 0.2);
  assert.equal(stayOf({ stay: "around", stayRange: 5 }).stayRange, 5);
  assert.equal(stayOf({ stay: "around" }).stayRange, null, "the app fills the default range");
  assert.equal(stayOf({ stay: "around", stayRange: null }).stayRange, null);
  // A goal sent without the choice, as an app from before it sends one, stores none.
  assert.deepEqual(stayOf({}), { ...GOAL, stay: null, stayRange: null });
  assert.deepEqual(stayOf({ stay: null }), { ...GOAL, stay: null, stayRange: null });
  // A gain goal can stay above its weight.
  assert.equal(stayOf({ weight: 70, startWeight: 66, stay: "beyond" }).stay, "beyond");
});

test("an unknown choice, a range out of bounds or without \"around\", and \"beyond\" with no direction are rejected", () => {
  const bad = [
    { stay: "below" }, { stay: "" }, { stay: 1 }, { stay: "AT" },
    { stay: "around", stayRange: 0.19 }, { stay: "around", stayRange: 0.194 }, { stay: "around", stayRange: 5.01 }, { stay: "around", stayRange: 0 },
    { stay: "around", stayRange: -1 }, { stay: "around", stayRange: "1" }, { stay: "around", stayRange: NaN },
    { stay: "at", stayRange: 1 }, { stay: "beyond", stayRange: 1 }, { stayRange: 1 },
    { stay: "beyond", weight: 66 }, { stay: "beyond", weight: 66.004, startWeight: 66 }
  ];
  for (const change of bad) assert.equal(parseOp({ op: "set-goal", goal: { ...GOAL, ...change } }, NOW), null, JSON.stringify(change));
  assert.equal(parseOp({ op: "set-goal", goal: { ...GOAL, weight: 66, stay: "at" } }, NOW).goal.stay, "at", "a goal to stay at its start can stay at it");
});

test("the API answers a bad after-goal choice with a 400 and saves a good one", async () => {
  const { calls, send } = setup();
  assert.equal((await send("POST", { op: "set-goal", goal: { ...GOAL, stay: "at", stayRange: 1 } })).status, 400);
  assert.equal((await send("POST", { op: "set-goal", goal: { ...GOAL, weight: 66, stay: "beyond" } })).status, 400);
  assert.equal(calls.length, 0);
  assert.equal((await send("POST", { op: "set-goal", goal: { ...GOAL, stay: "around", stayRange: 1.5 } })).status, 200);
  assert.deepEqual(calls, [["user_1", { op: "set-goal", goal: { ...GOAL, stay: "around", stayRange: 1.5 } }]]);
});

test("the store writes the after-goal choice, reads it back into the goal, and clears it with the goal", async () => {
  const profile = { ...READS[0][0], goal_weight: 60, goal_start_date: "2026-09-13", goal_start_weight: 66, goal_rate: 0.5, goal_milestones: 10 };
  let row = profile;
  const { store, transactions } = fakeStore(queries => [...queries.slice(0, -5).map(() => []), [row], [], [], [], []]);
  await store.run("user_1", parseOp({ op: "set-goal", goal: { ...GOAL, stay: "around", stayRange: 1.5 } }, NOW));
  const write = transactions.at(-1).find(query => /goal_stay/.test(query.text));
  assert.match(write.text, /goal_stay, goal_stay_range_kg\)/);
  assert.match(write.text, /goal_stay = excluded\.goal_stay,\s+goal_stay_range_kg = excluded\.goal_stay_range_kg/);
  assert.deepEqual(write.params.slice(-2), ["around", 1.5]);
  row = { ...profile, goal_stay: "around", goal_stay_range: 1.5 };
  assert.deepEqual((await store.run("user_1")).log.goal, { ...GOAL, stay: "around", stayRange: 1.5 });
  // A goal saved before the choice has null columns, and reads back without one.
  row = { ...profile, goal_stay: null, goal_stay_range: null };
  assert.deepEqual((await store.run("user_1")).log.goal, { ...GOAL, stay: null, stayRange: null });
  row = profile;
  assert.deepEqual((await store.run("user_1")).log.goal, { ...GOAL, stay: null, stayRange: null });
  await store.run("user_1", parseOp({ op: "clear-goal" }, NOW));
  assert.match(transactions.at(-1).find(query => /goal_kg = NULL/.test(query.text)).text, /goal_stay = NULL, goal_stay_range_kg = NULL/);
  const read = transactions.at(-1).at(-5).text;
  assert.match(read, /goal_stay, goal_stay_range_kg::float8 AS goal_stay_range/);
});

test("the after-goal columns are added to existing databases, nullable and bounded", () => {
  const statement = schema.find(text => /goal_stay/.test(text));
  assert.match(statement, /ALTER TABLE profiles\s+ADD COLUMN IF NOT EXISTS goal_stay text CHECK \(goal_stay IN \('at', 'around', 'beyond'\)\),\s+ADD COLUMN IF NOT EXISTS goal_stay_range_kg numeric\(4, 2\) CHECK \(goal_stay_range_kg > 0 AND goal_stay_range_kg <= 10\)/);
  assert.doesNotMatch(statement, /NOT NULL|DEFAULT/);
});

test("a goal's target rate is no faster than 1.5 kg a week or 1.5% of the start weight", () => {
  const rateFor = (startWeight, rate) => parseOp({ op: "set-goal", goal: { ...GOAL, weight: startWeight - 10, startWeight, rate } }, NOW)?.goal.rate ?? null;
  assert.equal(rateFor(60, 0.9), 0.9, "the cap for 60 kg");
  assert.equal(rateFor(60, 0.901), 0.901, "0.001 kg of slack");
  assert.equal(rateFor(60, 0.902), null);
  assert.equal(rateFor(60, 1), null);
  assert.equal(rateFor(100, 1.5), 1.5);
  assert.equal(rateFor(100, 1.502), null);
  assert.equal(rateFor(150, 1.5), 1.5, "never more than 1.5 kg");
  assert.equal(rateFor(150, 1.51), null);
  assert.equal(rateFor(150, 3), null, "a rate saved before the cap can't be saved again");
});

test("a target rate typed in pounds next to the cap counts as the cap", () => {
  const rateFor = (startWeight, pounds) => parseOp({ op: "set-goal", goal: { ...GOAL, weight: startWeight - 10, startWeight, rate: pounds * 0.45359237 } }, NOW)?.goal.rate ?? null;
  assert.equal(rateFor(100, 3.31), 1.501, "3.31 lb is the nearest 0.01 lb to 1.5 kg");
  assert.equal(rateFor(100, 3.32), null);
  assert.equal(rateFor(80, 2.64), 1.197);
  assert.equal(rateFor(80, 2.65), null, "2.65 lb is 1.202 kg, past the cap of 1.2 kg");
  // The cap uses the start weight as stored. 66.0349 kg would allow 0.991 kg a
  // week, but it is stored as 66.03 kg, which allows 0.990 kg.
  assert.equal(parseOp({ op: "set-goal", goal: { ...GOAL, startWeight: 66.0349, rate: 0.991 } }, NOW).goal.rate, 0.991, "0.990 kg and its slack");
  assert.equal(parseOp({ op: "set-goal", goal: { ...GOAL, startWeight: 66.0349, rate: 0.992 } }, NOW), null);
});

test("the API answers a goal past the cap with a 400 and saves one at the cap", async () => {
  const { calls, send } = setup();
  assert.equal((await send("POST", { op: "set-goal", goal: { ...GOAL, rate: 1.2 } })).status, 400);
  assert.equal(calls.length, 0);
  assert.equal((await send("POST", { op: "set-goal", goal: { ...GOAL, rate: 0.99 } })).status, 200);
  assert.deepEqual(calls, [["user_1", { op: "set-goal", goal: { ...GOAL, rate: 0.99, stay: null, stayRange: null } }]]);
});

const SUBSCRIPTION = {
  endpoint: "https://fcm.googleapis.com/fcm/send/abc123",
  expirationTime: null,
  keys: { p256dh: Buffer.from([4, ...new Array(64).fill(7)]).toString("base64url"), auth: Buffer.alloc(16, 9).toString("base64url") }
};

test("a reminder is a whole hour in a real time zone, and can bring this device's subscription", () => {
  assert.deepEqual(parseOp({ op: "set-reminder", hour: 8, timeZone: "Europe/London", extra: 1 }, NOW), { op: "set-reminder", hour: 8, timeZone: "Europe/London" });
  assert.deepEqual(parseOp({ op: "set-reminder", hour: 0, timeZone: "UTC", subscription: SUBSCRIPTION }, NOW), {
    op: "set-reminder", hour: 0, timeZone: "UTC",
    subscription: { endpoint: SUBSCRIPTION.endpoint, p256dh: SUBSCRIPTION.keys.p256dh, auth: SUBSCRIPTION.keys.auth }
  });
  for (const change of [{ hour: 24 }, { hour: -1 }, { hour: 8.5 }, { hour: "8" }, { hour: undefined }, { timeZone: "Mars/Olympus" }, { timeZone: "" }, { timeZone: 0 }]) {
    assert.equal(parseOp({ op: "set-reminder", hour: 8, timeZone: "Europe/London", ...change }, NOW), null, JSON.stringify(change));
  }
  for (const subscription of [{ ...SUBSCRIPTION, endpoint: "https://example.com/collect" }, { ...SUBSCRIPTION, keys: {} }, null, "sub"]) {
    assert.equal(parseOp({ op: "set-reminder", hour: 8, timeZone: "UTC", subscription }, NOW), null, JSON.stringify(subscription)?.slice(0, 60));
  }
  assert.deepEqual(parseOp({ op: "clear-reminder", hour: 8 }, NOW), { op: "clear-reminder" });
});

test("a waist is a date, a waist in cm kept to 0.01 cm, and the sex whose formula applies", () => {
  assert.deepEqual(parseOp({ op: "save-waist", date: "2026-11-22", waist: 34.1 * 2.54, sex: "female", extra: 1 }, NOW), { op: "save-waist", date: "2026-11-22", waist: 86.61, sex: "female" });
  assert.equal(parseOp({ op: "save-waist", date: "2026-11-23", waist: 10, sex: "male" }, NOW).waist, 10, "a UTC+14 user's today, and the smallest waist");
  assert.equal(parseOp({ op: "save-waist", date: "2026-11-01", waist: 400, sex: "male" }, NOW).waist, 400);
  const bad = [{ waist: 9.99 }, { waist: 400.01 }, { waist: "86" }, { waist: null }, { waist: NaN }, { sex: "other" }, { sex: undefined },
    { date: "2026-11-24" }, { date: "2026-02-30" }, { date: undefined }];
  for (const change of bad) {
    assert.equal(parseOp({ op: "save-waist", date: "2026-11-01", waist: 86, sex: "male", ...change }, NOW), null, JSON.stringify(change));
  }
  assert.deepEqual(parseOp({ op: "delete-waist", date: "2026-11-01", waist: 86 }, NOW), { op: "delete-waist", date: "2026-11-01" });
  assert.equal(parseOp({ op: "delete-waist", date: "nope" }, NOW), null);
});

test("deleting data or the account needs the confirm word, and nothing else", () => {
  assert.equal(DELETE_WORD, "delete");
  for (const op of ["delete-data", "delete-account"]) {
    assert.deepEqual(parseOp({ op, confirm: "delete" }, NOW), { op }, op);
    assert.deepEqual(parseOp({ op, confirm: "delete", userId: "user_2", extra: 1 }, NOW), { op }, "extra fields are dropped");
    for (const confirm of [undefined, null, "", "Delete", "DELETE", " delete", "delete ", "yes", true, 1, ["delete"], { delete: true }]) {
      assert.equal(parseOp({ op, confirm }, NOW), null, op + " " + JSON.stringify(confirm));
    }
    assert.equal(parseOp({ op }, NOW), null, op + " without confirm");
  }
});

test("the API passes a confirmed deletion to the store as the signed-in user, and refuses an unconfirmed one", async () => {
  const { calls, send } = setup();
  assert.equal((await send("POST", { op: "delete-data" })).status, 400);
  assert.equal((await send("POST", { op: "delete-account", confirm: "yes" })).status, 400);
  assert.equal((await send("POST", { op: "delete-data", confirm: "delete" }, null)).status, 401);
  assert.equal(calls.length, 0);
  const reply = await send("POST", { op: "delete-data", confirm: "delete", userId: "user_2" });
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get("cache-control"), "no-store");
  assert.equal((await send("POST", { op: "delete-account", confirm: "delete" })).status, 200);
  assert.deepEqual(calls, [["user_1", { op: "delete-data" }], ["user_1", { op: "delete-account" }]]);
});

test("deleting an account reaches every table", async () => {
  const store = await readFile(new URL("../store.mjs", import.meta.url), "utf8");
  const tables = schema.flatMap(text => [.../CREATE TABLE IF NOT EXISTS (\w+)/g.exec(text)?.slice(1) ?? []]);
  assert.deepEqual(tables.sort(), ["import_batches", "past_goals", "profiles", "push_subscriptions", "waist_measurements", "weigh_ins"]);
  const deleteRows = /const deleteRows = userId => \[([^\]]*)\]/.exec(store)[1];
  for (const table of tables) assert.match(deleteRows, new RegExp("DELETE FROM " + table + " WHERE user_id = \\$\\{userId\\}`"), table);
  // The profile first, so a change under way, which holds it, finishes before the rest go.
  assert.match(deleteRows, /^\s*sql`DELETE FROM profiles WHERE/);
});

test("agreeing to the health data policy accepts only the current version", () => {
  assert.deepEqual(parseOp({ op: "consent", version: CONSENT_VERSION, at: "2020-01-01", userId: "user_2" }, NOW), { op: "consent", version: CONSENT_VERSION });
  for (const version of [undefined, null, "", "2025-01-01", CONSENT_VERSION + " ", 20261123, [CONSENT_VERSION]]) {
    assert.equal(parseOp({ op: "consent", version }, NOW), null, JSON.stringify(version));
  }
});

// Every op parseOp accepts, in a valid form.
const VALID_OPS = {
  "save-weight": { date: "2026-11-22", weight: 80 },
  "update-weight": { date: "2026-11-22", weight: 80 },
  "delete-weight": { date: "2026-11-22" },
  "set-height": { height: 178 },
  "save-waist": { date: "2026-11-22", waist: 86, sex: "male" },
  "delete-waist": { date: "2026-11-22" },
  "set-goal": { goal: { weight: 60, startDate: "2026-09-13", startWeight: 66, rate: 0.5, milestones: 10 } },
  "set-units": { units: { weight: "lb", height: "ft" } },
  "set-preferences": { preferences: { showBmi: false } },
  "set-reminder": { hour: 8, timeZone: "UTC" },
  "clear-reminder": {},
  "clear-goal": {},
  "replace-goal": { archiveId: "0b6f3c1e-2a4d-4c3b-9e1f-7a8b9c0d1e2f", endedOn: "2026-11-20", goal: { weight: 58, startDate: "2026-11-20", startWeight: 60, rate: null, milestones: 4 } },
  "restore-goal": { id: "0b6f3c1e-2a4d-4c3b-9e1f-7a8b9c0d1e2f" },
  "start": {},
  "consent": { version: CONSENT_VERSION },
  "delete-data": { confirm: "delete" },
  "delete-account": { confirm: "delete" },
  "import": { log: { entries: [] } },
  "merge-import": { batch: "0b6f3c1e-2a4d-4c3b-9e1f-7a8b9c0d1e2f", source: "csv", entries: [{ date: "2026-11-22", weight: 80 }] },
  "merge-waists": { batch: "0b6f3c1e-2a4d-4c3b-9e1f-7a8b9c0d1e2f", source: "baseline", waists: [{ date: "2026-11-22", waist: 86 }], sex: "female" },
  "merge-past-goals": { batch: "0b6f3c1e-2a4d-4c3b-9e1f-7a8b9c0d1e2f", source: "baseline", pastGoals: [{ id: "goal-a", weight: 58, startDate: "2026-09-01", startWeight: 60, rate: null, milestones: 4, endDate: "2026-11-01" }] },
  "undo-import": { batch: "0b6f3c1e-2a4d-4c3b-9e1f-7a8b9c0d1e2f" }
};

test("every change that saves data needs the agreement, and only removing data or agreeing doesn't", () => {
  const ops = Object.keys(VALID_OPS);
  for (const op of ops) assert.ok(parseOp({ op, ...VALID_OPS[op] }, NOW), op + " is valid");
  assert.deepEqual(ops.filter(op => !needsConsent({ op })).sort(), [...OPS_WITHOUT_CONSENT].sort());
  assert.deepEqual(ops.filter(op => needsConsent({ op })).sort(),
    ["import", "merge-import", "merge-past-goals", "merge-waists", "replace-goal", "restore-goal", "save-waist", "save-weight", "set-goal", "set-height", "set-preferences", "set-reminder", "set-units", "start", "undo-import", "update-weight"]);
  // Reading the log, and any op added later, follow the safe default.
  assert.equal(needsConsent(null), false);
  assert.equal(needsConsent({ op: "something-new" }), true);
});

test("the API answers a change refused for want of agreement with a 403 and the reason", async () => {
  const runs = [];
  const { send } = setup({ store: { run: async (userId, change) => { runs.push(change.op); throw new ConsentRequired(); } } });
  const response = await send("POST", { op: "save-weight", date: "2026-11-22", weight: 80 });
  assert.equal(response.status, 403);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { error: "Agree to the health data policy first." });
  assert.deepEqual(runs, ["save-weight"]);
});

// A store over a fake Neon driver: it records each transaction's queries and
// answers them with `answer`, which can throw as Postgres would.
function fakeStore(answer) {
  const transactions = [];
  const sql = (strings, ...params) => ({ text: strings.join("$"), params });
  sql.query = (text, params = []) => ({ text, params });
  sql.transaction = async queries => {
    // The schema runs first, once.
    if (queries.length === schema.length && queries[0].text === schema[0]) return [];
    transactions.push(queries);
    return answer(queries);
  };
  return { store: createStore("postgres://fake", { connect: () => sql }), transactions };
}

// The reads at the end of every transaction: a profile, weigh-ins, waists, devices and imports.
const READS = [[{ started: true, consent_version: CONSENT_VERSION, consented_at: "2026-11-23T09:41:00Z", weight_unit: "kg", height_unit: "cm", preferences: {} }], [], [], [], []];

// The first statement of every request: row-level security reads the user from it.
const SETTING = /^SELECT set_config\('app\.user_id', \$\d*, true\)$/;

test("the store sets the user for row-level security first, then checks the agreement, in the same transaction as the change", async () => {
  const { store, transactions } = fakeStore(queries => [...queries.slice(0, -5).map(() => [{ "?column?": 1 }]), ...READS]);
  await store.run("user_1", parseOp({ op: "save-weight", date: "2026-11-22", weight: 80 }, NOW));
  const [setting, guard, ...rest] = transactions[0];
  assert.match(setting.text, SETTING);
  assert.deepEqual(setting.params, ["user_1"]);
  assert.match(guard.text, /^SELECT require_consent_locked\(\$/);
  assert.deepEqual(guard.params, ["user_1", CONSENT_VERSION]);
  assert.equal(rest.length, 2 + 5, "the weigh-in's two writes, then the five reads");
  for (const op of ["delete-weight", "consent", "delete-data", "clear-goal"]) {
    await store.run("user_1", parseOp({ op, ...VALID_OPS[op] }, NOW));
    assert.match(transactions.at(-1)[0].text, SETTING, op);
    assert.doesNotMatch(transactions.at(-1)[1].text, /require_consent/, op);
  }
  await store.run("user_1");
  assert.equal(transactions.at(-1).length, 1 + 5, "a read is the setting and the reads");
});

test("every request's transaction starts by setting the signed-in user, whatever the change", async () => {
  const { store, transactions } = fakeStore(queries => [...queries.slice(0, -5).map(() => [{ imported: 0 }]), ...READS]);
  for (const op of [null, ...Object.keys(VALID_OPS)]) {
    await store.run("user_" + op, op && parseOp({ op, ...VALID_OPS[op] }, NOW));
    const [first, ...others] = transactions.at(-1);
    assert.match(first.text, SETTING, String(op));
    assert.deepEqual(first.params, ["user_" + op], String(op));
    assert.ok(!others.some(query => /set_config/.test(query.text)), "set only once");
  }
});

test("the store reads the change's own result after the setting and the guard", async () => {
  const { store } = fakeStore(queries => [[], [], ...queries.slice(2, -5).map(() => []), ...READS]);
  assert.equal((await store.run("user_1", parseOp({ op: "update-weight", date: "2026-11-22", weight: 80 }, NOW))).found, false);
  const found = fakeStore(queries => [[], [], [{ "?column?": 1 }], ...READS]).store;
  assert.equal((await found.run("user_1", parseOp({ op: "update-weight", date: "2026-11-22", weight: 80 }, NOW))).found, true);
  const imported = fakeStore(queries => [[], [], [{ imported: 1 }], ...READS]).store;
  assert.equal((await imported.run("user_1", parseOp({ op: "import", log: { entries: [] } }, NOW))).imported, true);
});

// Two fake connections, one per role, each recording what ran on it.
function twoRoles(appUrl) {
  const ran = [];
  const connect = url => {
    const role = new URL(url).username;
    const sql = (strings, ...params) => ({ text: strings.join("$"), params });
    sql.query = (text, params = []) => ({ text, params });
    sql.transaction = async queries => {
      const schemaRun = queries.length === schema.length && queries[0].text === schema[0];
      ran.push([role, schemaRun ? "schema" : queries.map(query => query.text.trim().split(/\s+/).slice(0, 2).join(" ")).join("; ")]);
      return schemaRun ? [] : queries.length > 5 || /set_config/.test(queries[0].text) ? [...queries.slice(0, -5).map(() => []), ...READS] : [[]];
    };
    return sql;
  };
  const store = createStore("postgres://owner:secret@ep-one-pooler.example.aws.neon.tech/neondb", { connect, appUrl });
  return { store, ran };
}

test("requests run as the app's role, and the schema and the reminder job as the owner", async () => {
  const { store, ran } = twoRoles("postgres://baseline_app:other@ep-one.example.aws.neon.tech/neondb");
  await store.run("user_1", parseOp({ op: "save-weight", date: "2026-11-22", weight: 80 }, NOW));
  await store.reminderAccounts();
  await store.claimReminders([{ userId: "user_1", day: "2026-11-22" }]);
  await store.releaseReminders([{ userId: "user_1", day: "2026-11-22", previous: null }]);
  await store.recordDeliveries({ delivered: [], refused: [{ endpoint: "https://fcm.googleapis.com/1", enrolledAt: "2026-11-01 00:00:00+00" }], forgetAfter: { refusals: 3, days: 7 } });
  await store.removeDevices(["https://fcm.googleapis.com/1"]);
  assert.deepEqual(ran.map(([role, what]) => [role, what.split(";")[0]]), [
    ["owner", "schema"], ["baseline_app", "SELECT set_config('app.user_id',"], ["owner", "SELECT user_id"], ["owner", "WITH due"],
    ["owner", "UPDATE profiles"], ["owner", "UPDATE push_subscriptions"], ["owner", "UPDATE profiles"]
  ]);
});

test("without DATABASE_URL_APP, requests run as the owner, as before", async () => {
  const { store, ran } = twoRoles(undefined);
  await store.run("user_1");
  assert.deepEqual(ran.map(([role]) => role), ["owner", "owner"]);
});

test("DATABASE_URL_APP must reach the same database as DATABASE_URL", () => {
  const connect = () => { throw new Error("not reached"); };
  const owner = "postgres://owner:secret@ep-one-pooler.example.aws.neon.tech/neondb";
  for (const appUrl of ["postgres://baseline_app:x@ep-two-pooler.example.aws.neon.tech/neondb", "postgres://baseline_app:x@ep-one-pooler.example.aws.neon.tech/other", "not a url"]) {
    assert.throws(() => createStore(owner, { connect, appUrl }), error => error.name === "SetupError" && error.code === "APP_DATABASE_MISMATCH", appUrl);
  }
  assert.throws(() => createStore("", { connect }), error => error.code === "NO_DATABASE_URL");
});

test("turning reminders on releases the device from another account before adding it", async () => {
  const { store, transactions } = fakeStore(queries => [...queries.slice(0, -5).map(() => []), ...READS]);
  const subscription = { endpoint: "https://fcm.googleapis.com/fcm/send/abc", keys: { p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString("base64url"), auth: Buffer.alloc(16, 2).toString("base64url") } };
  await store.run("user_1", parseOp({ op: "set-reminder", hour: 8, timeZone: "UTC", subscription }, NOW));
  const texts = transactions[0].map(query => query.text);
  const release = texts.findIndex(text => /^SELECT release_device\(\$\d*\)$/.test(text));
  assert.ok(release > 0, "it releases the device");
  assert.deepEqual(transactions[0][release].params, [subscription.endpoint]);
  assert.ok(release < texts.findIndex(text => /INSERT INTO push_subscriptions/.test(text)), "before adding it");
  await store.run("user_1", parseOp({ op: "set-reminder", hour: 8, timeZone: "UTC" }, NOW));
  assert.ok(!transactions[1].some(query => /release_device/.test(query.text)), "not without a device");
});

test("row-level security covers every table, and binds every role but the owner", () => {
  const tables = schema.flatMap(text => [.../CREATE TABLE IF NOT EXISTS (\w+)/g.exec(text)?.slice(1) ?? []]).sort();
  const rls = schema.find(text => /ENABLE ROW LEVEL SECURITY/.test(text));
  assert.match(rls, /^DO \$\$/, "in a block that can run again");
  const listed = /FOREACH tab IN ARRAY ARRAY\[([^\]]*)\]/.exec(rls)[1].split(",").map(name => name.trim().replace(/'/g, "")).sort();
  assert.deepEqual(listed, tables, "every table keyed by user_id");
  assert.match(rls, /IF NOT EXISTS \(SELECT 1 FROM pg_policies WHERE schemaname = current_schema\(\) AND tablename = tab AND policyname = 'own_rows'\)/);
  assert.match(rls, /USING \(user_id = current_setting\('app\.user_id', true\)\)\s+WITH CHECK \(user_id = current_setting\('app\.user_id', true\)\)/);
  assert.doesNotMatch(schema.join("\n"), /FORCE ROW LEVEL SECURITY/, "the owner's schema changes and reminder job pass");
  const release = schema.find(text => /release_device/.test(text));
  assert.match(release, /SECURITY DEFINER SET search_path = %I, pg_temp/);
  assert.match(release, /WHERE endpoint = device AND current_setting\('app\.user_id', true\) <> '' AND user_id <> current_setting\('app\.user_id', true\)/);
  assert.match(release, /EXCEPTION WHEN duplicate_function OR unique_violation THEN NULL/);
  // The DO blocks quote with $$, so nothing inside may contain it.
  for (const text of schema.filter(text => text.startsWith("DO $$"))) assert.equal(text.split("$$").length, 3, text.slice(0, 40));
});

test("on an up-to-date database the schema checks the catalog before each change, so a cold start locks no table", () => {
  // A bare ALTER TABLE or CREATE INDEX locks its table even when it has nothing to do.
  for (const text of schema) assert.match(text, /^DO \$\$/, text.slice(0, 60));
  // Each change waits its turn first, so two cold starts that both have
  // something to add can't deadlock, and one with nothing to add never waits.
  for (const text of schema) {
    const changes = text.match(/(CREATE TABLE|ALTER TABLE|CREATE INDEX|CREATE POLICY)\b/g) ?? [];
    const turns = text.match(/PERFORM pg_advisory_xact_lock\(4108201901\);\s+(BEGIN\s+)?(EXECUTE format\(\$?\w*\$?'?)?(CREATE TABLE|ALTER TABLE|CREATE INDEX|CREATE POLICY)\b/g) ?? [];
    assert.equal(turns.length, changes.length, text.slice(0, 60));
    assert.doesNotMatch(text, /^\s*SELECT pg_advisory/m, "only inside a branch that changes something");
  }
  const tables = schema.filter(text => /CREATE TABLE/.test(text));
  assert.equal(tables.length, 6);
  for (const text of tables) {
    const [, name] = /CREATE TABLE IF NOT EXISTS (\w+)/.exec(text);
    assert.match(text, new RegExp("IF NOT EXISTS \\(SELECT 1 FROM pg_class WHERE relname = '" + name + "'\\s+AND relnamespace = \\(SELECT oid FROM pg_namespace WHERE nspname = current_schema\\(\\)\\)\\) THEN"));
  }
  const alters = schema.filter(text => /ADD COLUMN/.test(text));
  assert.equal(alters.length, 12);
  for (const text of alters) {
    const [, table] = /ALTER TABLE (\w+)/.exec(text);
    const wanted = /ARRAY\[([^\]]*)\]/.exec(text)[1].split(", ").map(name => name.replace(/'/g, ""));
    const added = [...text.matchAll(/ADD COLUMN IF NOT EXISTS (\w+)/g)].map(match => match[1]);
    assert.deepEqual(wanted, added, "checks every column it adds");
    assert.match(text, new RegExp("attrelid = to_regclass\\('" + table + "'\\) AND attname = wanted\\.name AND NOT attisdropped"));
  }
  const indexes = schema.filter(text => /CREATE INDEX/.test(text));
  assert.equal(indexes.length, 3);
  for (const text of indexes) {
    const [, name, table] = /CREATE INDEX IF NOT EXISTS (\w+) ON (\w+)/.exec(text);
    // In the table's own schema, where the index goes.
    assert.match(text, new RegExp("IF NOT EXISTS \\(SELECT 1 FROM pg_class WHERE relname = '" + name + "'\\s+AND relnamespace = \\(SELECT relnamespace FROM pg_class WHERE oid = to_regclass\\('" + table + "'\\)\\)\\) THEN"));
    assert.match(text, /EXCEPTION WHEN duplicate_table OR unique_violation THEN NULL/);
  }
});

test("a database error's message and detail never reach the log, nor the user or the values", async () => {
  // As the Neon driver reports a CHECK violation.
  const error = Object.assign(new Error('new row for relation "weigh_ins" violates check constraint "weigh_ins_weight_kg_check"'), {
    name: "NeonDbError", code: "23514", severity: "ERROR", table: "weigh_ins", constraint: "weigh_ins_weight_kg_check",
    detail: "Failing row contains (user_1, 2026-11-22, 2001.00, 2026-11-22 09:41:00+00, after the holidays)."
  });
  const { send } = setup({ store: { run: async () => { throw error; } } });
  const lines = [];
  const saved = { error: console.error, log: console.log, warn: console.warn, info: console.info };
  for (const name of Object.keys(saved)) console[name] = (...args) => lines.push(args.map(String).join(" "));
  let response;
  try {
    response = await send("POST", { op: "save-weight", date: "2026-11-22", weight: 80, note: "after the holidays" });
  } finally {
    Object.assign(console, saved);
  }
  // A check violation is the data's fault, so it answers 422 (see badData in api.mjs).
  assert.equal(response.status, 422);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[[0-9a-f]{8}\] POST \/api\/log save-weight failed: NeonDbError 23514$/);
  // After the request's random id, which can itself contain "80".
  assert.doesNotMatch(lines[0].replace(/^\[[0-9a-f]{8}\] /, ""), /Failing|weigh_ins|user_1|2001|80|holidays|constraint/);
  assert.doesNotMatch(await response.text(), /Failing|user_1|holidays|23514/);
});

test("an error is logged only by its kind and code, whatever they hold", () => {
  assert.equal(describeError(Object.assign(new Error("x"), { code: "ECONNRESET" })), "Error ECONNRESET");
  assert.equal(describeError(new TypeError("Cannot read user_1's weight")), "TypeError");
  assert.equal(describeError(Object.assign(new Error("x"), { name: "Weight 80 kg", code: "note: after the holidays" })), "Error");
  assert.equal(describeError(Object.assign(new Error("x"), { code: 500 })), "Error 500");
  assert.equal(describeError(null), "Error");
  assert.equal(describeError("user_1 80"), "Error");
  assert.equal(describeError(new SetupError("DATABASE_URL is not set.", "NO_DATABASE_URL")), "SetupError NO_DATABASE_URL");
  const lines = [];
  const original = console.error;
  console.error = line => lines.push(line);
  try {
    assert.equal(logError("GET /api/log", new Error("user_1"), "0a1b2c3d"), "[0a1b2c3d] GET /api/log failed: Error");
  } finally {
    console.error = original;
  }
  assert.deepEqual(lines, ["[0a1b2c3d] GET /api/log failed: Error"]);
  assert.match(requestId(), /^[0-9a-f]{8}$/);
});

test("the store turns the guard's error into ConsentRequired, and passes other errors on", async () => {
  const refused = Object.assign(new Error("Agree to the health data policy first."), { code: CONSENT_ERROR_CODE });
  const { store } = fakeStore(() => { throw refused; });
  await assert.rejects(store.run("user_1", parseOp({ op: "save-weight", date: "2026-11-22", weight: 80 }, NOW)), ConsentRequired);
  const broken = Object.assign(new Error("connection reset"), { code: "08006" });
  await assert.rejects(fakeStore(() => { throw broken; }).store.run("user_1"), error => error === broken);
});

test("the log carries the agreement as the server recorded it", async () => {
  const { store } = fakeStore(() => READS);
  assert.deepEqual((await store.run("user_1")).log.consent, { version: CONSENT_VERSION, at: "2026-11-23T09:41:00Z" });
  const none = fakeStore(() => [[], [], [], [], []]).store;
  assert.equal((await none.run("user_2")).log.consent, null);
});

test("the agreement's columns and the guard are added to existing databases", () => {
  const columns = schema.find(text => /consent_version/.test(text));
  assert.match(columns, /ALTER TABLE profiles\s+ADD COLUMN IF NOT EXISTS consent_version text[^,]*,\s+ADD COLUMN IF NOT EXISTS consented_at timestamptz/);
  const guard = schema.find(text => /CREATE FUNCTION require_consent_locked\(/.test(text));
  assert.match(guard, /^DO \$\$/, "made once, in a block that can run again");
  assert.match(guard, /EXCEPTION WHEN duplicate_function OR unique_violation THEN NULL/);
  assert.match(guard, new RegExp("ERRCODE = '" + CONSENT_ERROR_CODE + "'"));
  // The lock the change's own update of the profile needs, so two changes for
  // one account queue on the row instead of deadlocking, and a deletion still waits.
  assert.match(guard, /FROM profiles WHERE user_id = account AND consent_version = version FOR NO KEY UPDATE;/);
  // The first check stays as it was, for a deployment still running the older code.
  const first = schema.find(text => /CREATE FUNCTION require_consent\(/.test(text));
  assert.match(first, /FOR SHARE/);
  assert.match(first, /EXCEPTION WHEN duplicate_function OR unique_violation THEN NULL/);
  assert.ok(schema.indexOf(first) < schema.indexOf(guard));
});

test("the server takes the change that undoes a deletion as the app sends it", async () => {
  const { inverseOf, normalizeState } = await import("../../baseline/dist/model.mjs");
  const before = normalizeState({
    started: true, sex: "male",
    goal: { weight: 70.5, startDate: "2026-09-01", startWeight: 84.37, rate: 0.47, milestones: 7 },
    entries: [{ date: "2026-11-22", weight: 84.91, note: "after travel" }, { date: "2026-11-23", weight: 85.12, note: null }],
    waists: [{ date: "2026-11-01", waist: 86.61 }]
  });
  for (const change of [{ op: "delete-weight", date: "2026-11-22" }, { op: "delete-weight", date: "2026-11-23" }, { op: "delete-waist", date: "2026-11-01" }, { op: "clear-goal" }]) {
    const inverse = inverseOf(change, before);
    assert.ok(inverse, change.op);
    assert.deepEqual(parseOp(JSON.parse(JSON.stringify(inverse)), NOW), inverse, change.op);
  }
  // Undoing the goal's removal brings its after-goal choice back too.
  for (const stay of [{ stay: "around", stayRange: 1.37 }, { stay: "beyond" }, { stay: "at" }]) {
    const inverse = inverseOf({ op: "clear-goal" }, normalizeState({ ...before, goal: { ...before.goal, ...stay } }));
    assert.deepEqual(parseOp(JSON.parse(JSON.stringify(inverse)), NOW), inverse, stay.stay);
    assert.equal(inverse.goal.stay, stay.stay);
    assert.equal(inverse.goal.stayRange, stay.stayRange ?? null);
  }
});

const BATCH = "0b6f3c1e-2a4d-4c3b-9e1f-7a8b9c0d1e2f";
const merge = (entries, extra = {}) => parseOp({ op: "merge-import", batch: BATCH, source: "apple-health", entries, ...extra }, NOW);

test("an import's weigh-ins are checked as a saved weigh-in is, and keep their notes and sources", () => {
  assert.deepEqual(merge([{ date: "2026-11-01", weight: 80.044, note: "  after\ntravel " }, { date: "2026-11-02", weight: 81 }]), {
    op: "merge-import", batch: BATCH, source: "apple-health",
    entries: [{ date: "2026-11-01", weight: 80.04, note: "after travel", source: "apple-health" }, { date: "2026-11-02", weight: 81, note: null, source: "apple-health" }]
  });
  // Baseline's own export brings each weigh-in's source, null for one typed in Baseline.
  assert.deepEqual(merge([{ date: "2026-11-01", weight: 80, source: null }, { date: "2026-11-02", weight: 81, source: "fitbit" }], { source: "baseline" }).entries.map(entry => entry.source), [null, "fitbit"]);
  for (const entry of [
    { date: "2026-11-01", weight: 0.09 }, { date: "2026-11-01", weight: 2000.01 }, { date: "2026-11-01", weight: "80" }, { date: "2026-11-01" },
    { date: "2026-02-30", weight: 80 }, { date: "2026-11-24", weight: 80 }, { weight: 80 }, null,
    { date: "2026-11-01", weight: 80, note: "x".repeat(101) }, { date: "2026-11-01", weight: 80, note: 5 },
    { date: "2026-11-01", weight: 80, source: "Withings" }, { date: "2026-11-01", weight: 80, source: "" }
  ]) assert.equal(merge([{ date: "2026-10-01", weight: 80 }, entry]), null, JSON.stringify(entry));
  // The latest date is tomorrow in UTC, as for save-weight.
  assert.ok(merge([{ date: "2026-11-23", weight: 80 }]));
  assert.ok(merge([{ date: "2026-11-01", weight: 80, note: "x".repeat(100) }]));
});

test("an import names its batch and source, has no date twice, and holds at most 5,000 weigh-ins", () => {
  const day = index => new Date(Date.UTC(2010, 0, 1 + index)).toISOString().slice(0, 10);
  const many = count => Array.from({ length: count }, (_, index) => ({ date: day(index), weight: 80 }));
  assert.equal(MAX_MERGE_ENTRIES, 5000);
  assert.equal(merge(many(5000)).entries.length, 5000);
  assert.equal(merge(many(5001)), null);
  assert.equal(merge([]), null);
  assert.equal(merge({ length: 1, 0: { date: "2026-11-01", weight: 80 } }), null);
  assert.equal(merge([{ date: "2026-11-01", weight: 80 }, { date: "2026-11-01", weight: 81 }]), null, "a date twice");
  for (const batch of [undefined, "", "not-a-uuid", BATCH.toUpperCase(), BATCH + "0", 5]) {
    assert.equal(merge([{ date: "2026-11-01", weight: 80 }], { batch }), null, String(batch));
    assert.equal(parseOp({ op: "undo-import", batch }, NOW), null, String(batch));
  }
  for (const source of [undefined, null, "", "Apple Health", "-csv", "a".repeat(33), 1]) assert.equal(merge([{ date: "2026-11-01", weight: 80 }], { source }), null, String(source));
  assert.deepEqual(parseOp({ op: "undo-import", batch: BATCH, entries: [] }, NOW), { op: "undo-import", batch: BATCH });
});

test("the API passes an import to the store as the signed-in user, and refuses one too large", async () => {
  const { calls, send } = setup();
  const day = index => new Date(Date.UTC(2010, 0, 1 + index)).toISOString().slice(0, 10);
  const entries = Array.from({ length: 5000 }, (_, index) => ({ date: day(index), weight: 80.25, note: index ? undefined : "first" }));
  assert.equal((await send("POST", { op: "merge-import", batch: BATCH, source: "csv", entries, userId: "user_2" })).status, 200);
  assert.equal(calls[0][0], "user_1");
  assert.equal(calls[0][1].entries.length, 5000);
  assert.equal((await send("POST", { op: "merge-import", batch: BATCH, source: "csv", entries: [...entries, { date: day(5000), weight: 80 }] })).status, 400);
  assert.equal((await send("POST", { op: "undo-import", batch: BATCH })).status, 200);
  assert.deepEqual(calls.slice(1), [["user_1", { op: "undo-import", batch: BATCH }]]);
});

test("an import adds weigh-ins only on dates the log doesn't have, to a batch of this account's", async () => {
  const { store, transactions } = fakeStore(queries => [...queries.slice(0, -6).map(() => []), [{ added: 2 }], ...READS]);
  const change = merge([{ date: "2026-11-01", weight: 80, note: "first" }, { date: "2026-11-02", weight: 81 }]);
  const result = await store.run("user_1", change);
  assert.equal(result.added, 2);
  const [setting, guard, profile, batch, insert] = transactions[0];
  assert.match(setting.text, SETTING);
  assert.match(guard.text, /^SELECT require_consent_locked\(/);
  assert.match(profile.text, /INSERT INTO profiles \(user_id, started\) VALUES \(\$, true\)\s+ON CONFLICT \(user_id\) DO UPDATE SET started = true/);
  assert.match(batch.text, /^INSERT INTO import_batches \(id, user_id, source\) VALUES \(\$, \$, \$\) ON CONFLICT \(id\) DO NOTHING$/);
  assert.deepEqual(batch.params, [BATCH, "user_1", "apple-health"]);
  // Never an update: a date already in the log keeps its weight and note.
  assert.match(insert.text, /ON CONFLICT \(user_id, date\) DO NOTHING/);
  assert.doesNotMatch(insert.text, /DO UPDATE/);
  assert.match(insert.text, /WHERE EXISTS \(SELECT 1 FROM import_batches WHERE id = \$ AND user_id = \$\)/);
  assert.deepEqual(insert.params, ["user_1", BATCH, ["2026-11-01", "2026-11-02"], [80, 81], ["first", null], ["apple-health", "apple-health"], BATCH, "user_1"]);
});

test("undoing an import removes its weigh-ins, its waist measurements, its past goals and its batch, and only this account's", async () => {
  const { store, transactions } = fakeStore(queries => [...queries.slice(0, -6).map(() => []), [{ removed: 412, removed_waists: 12, removed_past_goals: 2 }], ...READS]);
  const result = await store.run("user_1", parseOp({ op: "undo-import", batch: BATCH }, NOW));
  assert.equal(result.removed, 412);
  assert.equal(result.removedWaists, 12);
  assert.equal(result.removedPastGoals, 2);
  const [, , batch, rows] = transactions[0];
  assert.match(batch.text, /^DELETE FROM import_batches WHERE user_id = \$ AND id = \$$/);
  assert.deepEqual(batch.params, ["user_1", BATCH]);
  assert.match(rows.text, /DELETE FROM weigh_ins WHERE user_id = \$ AND import_batch = \$ RETURNING 1/);
  assert.match(rows.text, /DELETE FROM waist_measurements WHERE user_id = \$ AND import_batch = \$ RETURNING 1/);
  assert.match(rows.text, /DELETE FROM past_goals WHERE user_id = \$ AND import_batch = \$ RETURNING 1/);
  assert.deepEqual(rows.params, ["user_1", BATCH, "user_1", BATCH, "user_1", BATCH]);
  // It leaves the body fat formula, the height and the goal.
  assert.doesNotMatch(rows.text + batch.text, /profiles/);
  // An older reply without the waists' count reads as none.
  const older = fakeStore(queries => [...queries.slice(0, -6).map(() => []), [{ removed: 3 }], ...READS]).store;
  const undone = await older.run("user_1", parseOp({ op: "undo-import", batch: BATCH }, NOW));
  assert.deepEqual([undone.removedWaists, undone.removedPastGoals], [0, 0]);
});

const mergeWaists = (waists, extra = {}) => parseOp({ op: "merge-waists", batch: BATCH, source: "baseline", waists, ...extra }, NOW);

test("an import's waist measurements are checked as a saved waist is, with an optional body fat formula", () => {
  assert.deepEqual(mergeWaists([{ date: "2026-11-01", waist: 86.614 }, { date: "2026-11-02", waist: 86 }], { sex: "male" }), {
    op: "merge-waists", batch: BATCH, source: "baseline", waists: [{ date: "2026-11-01", waist: 86.61 }, { date: "2026-11-02", waist: 86 }], sex: "male"
  });
  assert.equal(mergeWaists([{ date: "2026-11-01", waist: 86 }]).sex, null);
  assert.equal(mergeWaists([{ date: "2026-11-01", waist: 86 }], { sex: null }).sex, null);
  // The latest date is tomorrow in UTC, as for save-waist, and the range is the same.
  assert.ok(mergeWaists([{ date: "2026-11-23", waist: 10 }, { date: "2026-11-22", waist: 400 }]));
  for (const item of [
    { date: "2026-11-24", waist: 86 }, { date: "2026-02-30", waist: 86 }, { date: "2026-11-01", waist: 9.99 }, { date: "2026-11-01", waist: 400.01 },
    { date: "2026-11-01", waist: "86" }, { date: "2026-11-01" }, { waist: 86 }, { date: "2026-11-01", waist: NaN }, null
  ]) assert.equal(mergeWaists([{ date: "2026-10-01", waist: 86 }, item]), null, JSON.stringify(item));
  for (const sex of ["Male", "other", "", 1, false]) assert.equal(mergeWaists([{ date: "2026-11-01", waist: 86 }], { sex }), null, String(sex));
});

test("an import's waists name its batch and source, have no date twice, and number at most 5,000", () => {
  const day = index => new Date(Date.UTC(2010, 0, 1 + index)).toISOString().slice(0, 10);
  const many = count => Array.from({ length: count }, (_, index) => ({ date: day(index), waist: 86 }));
  assert.equal(MAX_MERGE_WAISTS, 5000);
  assert.equal(mergeWaists(many(5000)).waists.length, 5000);
  assert.equal(mergeWaists(many(5001)), null);
  assert.equal(mergeWaists([]), null);
  assert.equal(mergeWaists(undefined), null);
  assert.equal(mergeWaists({ length: 1, 0: { date: "2026-11-01", waist: 86 } }), null);
  assert.equal(mergeWaists([{ date: "2026-11-01", waist: 86 }, { date: "2026-11-01", waist: 87 }]), null, "a date twice");
  for (const batch of [undefined, "", "not-a-uuid", BATCH.toUpperCase(), BATCH + "0", 5]) assert.equal(mergeWaists([{ date: "2026-11-01", waist: 86 }], { batch }), null, String(batch));
  for (const source of [undefined, null, "", "Baseline export", "-csv", 1]) assert.equal(mergeWaists([{ date: "2026-11-01", waist: 86 }], { source }), null, String(source));
});

test("the API turns down a malformed waist import with a 400, and one without consent with the consent error", async () => {
  const { calls, send } = setup();
  const good = { op: "merge-waists", batch: BATCH, source: "baseline", waists: [{ date: "2026-11-01", waist: 86.5 }], sex: "female", userId: "user_2" };
  assert.equal((await send("POST", good)).status, 200);
  assert.deepEqual(calls, [["user_1", { op: "merge-waists", batch: BATCH, source: "baseline", waists: [{ date: "2026-11-01", waist: 86.5 }], sex: "female" }]]);
  for (const bad of [
    { waists: [{ date: "2026-13-01", waist: 86 }] }, { waists: [{ date: "2026-11-01", waist: 401 }] },
    { waists: [{ date: "2026-11-01", waist: 86 }, { date: "2026-11-01", waist: 86 }] }, { batch: "nope" }, { sex: "x" },
    { waists: Array.from({ length: 5001 }, (_, index) => ({ date: new Date(Date.UTC(2010, 0, 1 + index)).toISOString().slice(0, 10), waist: 86 })) }
  ]) assert.equal((await send("POST", { ...good, ...bad })).status, 400, JSON.stringify(bad).slice(0, 80));
  assert.equal(calls.length, 1);
  const refused = setup({ store: { run: async () => { throw new ConsentRequired(); } } });
  const response = await refused.send("POST", good);
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "Agree to the health data policy first." });
});

test("an import adds waist measurements only on dates the log doesn't have, to a batch of this account's, and the formula only where there's none", async () => {
  const { store, transactions } = fakeStore(queries => [...queries.slice(0, -6).map(() => []), [{ added: 2 }], ...READS]);
  const result = await store.run("user_1", mergeWaists([{ date: "2026-11-01", waist: 86 }, { date: "2026-11-02", waist: 85.5 }], { sex: "female" }));
  assert.equal(result.addedWaists, 2);
  const [setting, guard, profile, batch, insert] = transactions[0];
  assert.equal(transactions[0].length, 5 + 5);
  assert.match(setting.text, SETTING);
  assert.match(guard.text, /^SELECT require_consent_locked\(/);
  assert.match(profile.text, /INSERT INTO profiles \(user_id, started\) VALUES \(\$, true\)\s+ON CONFLICT \(user_id\) DO UPDATE SET started = true/);
  assert.match(batch.text, /^INSERT INTO import_batches \(id, user_id, source\) VALUES \(\$, \$, \$\) ON CONFLICT \(id\) DO NOTHING$/);
  assert.deepEqual(batch.params, [BATCH, "user_1", "baseline"]);
  // Never an update: a date already in the log keeps its waist.
  assert.match(insert.text, /INSERT INTO waist_measurements \(user_id, date, waist_cm, import_batch\)/);
  assert.match(insert.text, /ON CONFLICT \(user_id, date\) DO NOTHING/);
  assert.doesNotMatch(insert.text, /DO UPDATE/);
  assert.match(insert.text, /WHERE EXISTS \(SELECT 1 FROM import_batches WHERE id = \$ AND user_id = \$\)/);
  // The formula goes in only where the profile has none, and only once a waist did.
  assert.match(insert.text, /UPDATE profiles SET sex = \$::text, updated_at = now\(\)\s+WHERE user_id = \$ AND sex IS NULL AND \$::text IS NOT NULL AND EXISTS \(SELECT 1 FROM added\)/);
  assert.deepEqual(insert.params, ["user_1", BATCH, ["2026-11-01", "2026-11-02"], [86, 85.5], BATCH, "user_1", "female", "user_1", "female"]);
  const none = fakeStore(queries => [...queries.slice(0, -6).map(() => []), [{ added: 0 }], ...READS]);
  assert.equal((await none.store.run("user_1", mergeWaists([{ date: "2026-11-01", waist: 86 }]))).addedWaists, 0);
  assert.deepEqual(none.transactions[0][4].params.slice(-3), [null, "user_1", null]);
});

test("saving a waist again takes it out of its import", async () => {
  const { store, transactions } = fakeStore(queries => [...queries.slice(0, -5).map(() => []), ...READS]);
  await store.run("user_1", parseOp({ op: "save-waist", date: "2026-11-22", waist: 86, sex: "male" }, NOW));
  const save = transactions[0].find(query => /INSERT INTO waist_measurements/.test(query.text)).text;
  assert.match(save, /ON CONFLICT \(user_id, date\) DO UPDATE SET waist_cm = excluded\.waist_cm, import_batch = NULL/);
});

test("saving a weigh-in again takes it out of its import, and a new weight drops its source", async () => {
  const { store, transactions } = fakeStore(queries => [...queries.slice(0, -5).map(() => [{ "?column?": 1 }]), ...READS]);
  await store.run("user_1", parseOp({ op: "save-weight", date: "2026-11-22", weight: 80 }, NOW));
  await store.run("user_1", parseOp({ op: "update-weight", date: "2026-11-22", weight: 80 }, NOW));
  const save = transactions[0].find(query => /INSERT INTO weigh_ins/.test(query.text)).text;
  const update = transactions[1].find(query => /UPDATE weigh_ins/.test(query.text)).text;
  assert.match(save, /source = CASE WHEN weigh_ins\.weight_kg = excluded\.weight_kg THEN weigh_ins\.source END, import_batch = NULL/);
  assert.match(update, /source = CASE WHEN weight_kg = \$ THEN source END, import_batch = NULL/);
});

test("the log carries each imported weigh-in's source and the recent imports with weigh-ins left", async () => {
  const reads = structuredClone(READS);
  reads[1] = [{ date: "2026-11-01", weight: 80, note: null, source: "apple-health" }, { date: "2026-11-02", weight: 81, note: "typed", source: null }];
  reads[4] = [{ id: BATCH, source: "apple-health", created_at: "2026-11-24T09:41:00Z", count: 1, waists: 0, past_goals: 0 }];
  const { store, transactions } = fakeStore(() => reads);
  const { log } = await store.run("user_1");
  assert.deepEqual(log.entries, [{ date: "2026-11-01", weight: 80, note: null, source: "apple-health" }, { date: "2026-11-02", weight: 81, note: "typed" }]);
  assert.deepEqual(log.imports, [{ id: BATCH, source: "apple-health", createdAt: "2026-11-24T09:41:00Z", count: 1, waists: 0, pastGoals: 0 }]);
  const imports = transactions[0].at(-1);
  // Each import counts its weigh-ins and its waists, and one with either left is listed.
  assert.match(imports.text, /SELECT count\(\*\)::int FROM weigh_ins w WHERE w\.user_id = b\.user_id AND w\.import_batch = b\.id\) AS count/);
  assert.match(imports.text, /SELECT count\(\*\)::int FROM waist_measurements m WHERE m\.user_id = b\.user_id AND m\.import_batch = b\.id\) AS waists/);
  assert.match(imports.text, /SELECT count\(\*\)::int FROM past_goals g WHERE g\.user_id = b\.user_id AND g\.import_batch = b\.id\) AS past_goals/);
  assert.match(imports.text, /WHERE count > 0 OR waists > 0 OR past_goals > 0/);
  assert.match(imports.text, /ORDER BY made DESC, id LIMIT \$$/);
  assert.deepEqual(imports.params, ["user_1", 10]);
});

test("the import columns and table are added to existing databases, safely run again", () => {
  const table = schema.find(text => /CREATE TABLE IF NOT EXISTS import_batches/.test(text));
  assert.match(table, /id text PRIMARY KEY/);
  assert.match(table, /user_id text NOT NULL/);
  assert.match(table, /created_at timestamptz NOT NULL DEFAULT now\(\)/);
  assert.ok(schema.some(text => text.includes("CREATE INDEX IF NOT EXISTS import_batches_user_id ON import_batches (user_id)")));
  const columns = schema.find(text => /ADD COLUMN IF NOT EXISTS import_batch/.test(text));
  assert.match(columns, /ALTER TABLE weigh_ins\s+ADD COLUMN IF NOT EXISTS import_batch text[^,]*,\s+ADD COLUMN IF NOT EXISTS source text/);
  const waists = schema.find(text => /ALTER TABLE waist_measurements\s+ADD COLUMN IF NOT EXISTS import_batch/.test(text));
  assert.match(waists, /ADD COLUMN IF NOT EXISTS import_batch text CHECK \(char_length\(import_batch\) BETWEEN 1 AND 64\)/);
  assert.ok(schema.indexOf(waists) > schema.findIndex(text => /CREATE TABLE IF NOT EXISTS waist_measurements/.test(text)));
  // The table exists before row-level security is turned on for it.
  assert.ok(schema.indexOf(table) < schema.findIndex(text => /ENABLE ROW LEVEL SECURITY/.test(text)));
});

const ARCHIVE = "5c1e9a7b-3d2f-4e6a-8b0c-1d2e3f4a5b6c";
const NEXT_GOAL = { weight: 58, startDate: "2026-11-20", startWeight: 60, rate: 0.3, milestones: 4, stay: "at", stayRange: null };

test("starting a new goal names the archive, ends the old goal no later than the new one starts, and checks the new goal as set-goal does", () => {
  const replace = extra => parseOp({ op: "replace-goal", archiveId: ARCHIVE, endedOn: "2026-11-20", goal: NEXT_GOAL, ...extra }, NOW);
  assert.deepEqual(replace({ userId: "user_2" }), { op: "replace-goal", archiveId: ARCHIVE, endedOn: "2026-11-20", goal: NEXT_GOAL });
  assert.deepEqual(replace({ endedOn: "2026-11-01" }).endedOn, "2026-11-01", "the new goal can start after the old one ends");
  // The app's own ids, from crypto.randomUUID or its fallback.
  assert.equal(replace({ archiveId: "mi4x0b2kq7xyz" }).archiveId, "mi4x0b2kq7xyz");
  for (const extra of [
    { endedOn: "2026-11-21" }, { endedOn: "2026-02-30" }, { endedOn: undefined }, { endedOn: 20261120 },
    { archiveId: undefined }, { archiveId: "" }, { archiveId: "x".repeat(65) }, { archiveId: "has space" }, { archiveId: 5 },
    { goal: undefined }, { goal: { ...NEXT_GOAL, rate: 1.2 } }, { goal: { ...NEXT_GOAL, startDate: "2026-11-24", } }, { goal: { ...NEXT_GOAL, milestones: 0 } },
    { goal: { ...NEXT_GOAL, weight: 60, stay: "beyond" } }
  ]) assert.equal(replace(extra), null, JSON.stringify(extra));
  assert.deepEqual(parseOp({ op: "restore-goal", id: ARCHIVE, goal: NEXT_GOAL }, NOW), { op: "restore-goal", id: ARCHIVE });
  for (const id of [undefined, null, "", "x".repeat(65), "a/b", 7]) assert.equal(parseOp({ op: "restore-goal", id }, NOW), null, String(id));
});

test("the API takes the change that undoes starting a new goal as the app sends it", async () => {
  const { inverseOf, normalizeState } = await import("../../baseline/dist/model.mjs");
  // A goal saved before the cap on the target rate can still be put back.
  const before = normalizeState({ started: true, goal: { weight: 70.5, startDate: "2026-09-01", startWeight: 84.37, rate: 2.5, milestones: 7 } });
  const change = parseOp({ op: "replace-goal", archiveId: ARCHIVE, endedOn: "2026-11-20", goal: NEXT_GOAL }, NOW);
  const inverse = inverseOf(change, before);
  assert.deepEqual(inverse, { op: "restore-goal", id: ARCHIVE });
  assert.deepEqual(parseOp(JSON.parse(JSON.stringify(inverse)), NOW), inverse);
  assert.equal(inverseOf(change, normalizeState({ started: true })), null, "without a goal there's nothing to keep");
  const { calls, send } = setup();
  assert.equal((await send("POST", { op: "replace-goal", archiveId: ARCHIVE, endedOn: "2026-11-21", goal: NEXT_GOAL })).status, 400);
  assert.equal((await send("POST", inverse)).status, 200);
  assert.deepEqual(calls, [["user_1", inverse]]);
});

test("starting a new goal archives the whole goal and sets the new one in one statement, and only when this request archived it", async () => {
  const { store, transactions } = fakeStore(queries => [...queries.slice(0, -6).map(() => []), [{ "?column?": 1 }], ...READS]);
  const result = await store.run("user_1", parseOp({ op: "replace-goal", archiveId: ARCHIVE, endedOn: "2026-11-20", goal: NEXT_GOAL }, NOW));
  assert.equal(result.replaced, true);
  const [setting, guard, replace, ...reads] = transactions[0];
  assert.match(setting.text, SETTING);
  assert.match(guard.text, /^SELECT require_consent_locked\(/);
  assert.equal(reads.length, 5);
  const text = replace.text.replace(/\s+/g, " ").trim();
  // Every goal column, copied from the profile, only while there is a goal that started by the end date.
  assert.match(text, /^WITH kept AS \( INSERT INTO past_goals \(id, user_id, goal_kg, start_date, start_kg, rate_kg_week, milestones, stay, stay_range_kg, end_date\) SELECT \$, user_id, goal_kg, goal_start_date, goal_start_kg, goal_rate_kg_week, goal_milestones, goal_stay, goal_stay_range_kg, \$::date FROM profiles WHERE user_id = \$ AND goal_kg IS NOT NULL AND goal_start_date <= \$::date ON CONFLICT \(id\) DO NOTHING RETURNING 1 \)/);
  // The new goal goes in only when this request kept the old one, so a retry
  // can't overwrite a later edit or bring back a removed goal.
  assert.match(text, /UPDATE profiles SET started = true, goal_kg = \$, goal_start_date = \$::date, goal_start_kg = \$, goal_rate_kg_week = \$, goal_milestones = \$, goal_stay = \$, goal_stay_range_kg = \$, updated_at = now\(\) WHERE user_id = \$ AND EXISTS \(SELECT 1 FROM kept\) RETURNING 1$/);
  assert.doesNotMatch(text, /FROM past_goals WHERE/);
  assert.deepEqual(replace.params, [ARCHIVE, "2026-11-20", "user_1", "2026-11-20", 58, "2026-11-20", 60, 0.3, 4, "at", null, "user_1"]);
  const { store: refusing } = fakeStore(queries => [...queries.slice(0, -5).map(() => []), ...READS]);
  assert.equal((await refusing.run("user_1", parseOp({ op: "replace-goal", archiveId: ARCHIVE, endedOn: "2026-11-20", goal: NEXT_GOAL }, NOW))).replaced, false);
});

test("restoring a past goal moves it back to the profile exactly as kept, and changes nothing once it's gone", async () => {
  const { store, transactions } = fakeStore(queries => [...queries.slice(0, -5).map(() => []), ...READS]);
  const result = await store.run("user_1", parseOp({ op: "restore-goal", id: ARCHIVE }, NOW));
  assert.equal(result.restored, false);
  const [, guard, restore] = transactions[0];
  assert.match(guard.text, /^SELECT require_consent_locked\(/);
  assert.match(restore.text, /WITH restored AS \(DELETE FROM past_goals WHERE user_id = \$ AND id = \$ RETURNING \*\)/);
  assert.match(restore.text, /SELECT \$, true, goal_kg, start_date, start_kg, rate_kg_week, milestones, stay, stay_range_kg FROM restored/);
  assert.match(restore.text, /goal_rate_kg_week = excluded\.goal_rate_kg_week/);
  assert.deepEqual(restore.params, ["user_1", ARCHIVE, "user_1"]);
});

test("the log reads its past goals, oldest first, and none for a profile without", async () => {
  const past = [{ id: ARCHIVE, weight: 70, startDate: "2026-06-01", startWeight: 80, rate: 2.2, milestones: 5, stay: "around", stayRange: 1.5, endDate: "2026-09-01" }];
  let row = { ...READS[0][0], past_goals: past };
  const { store, transactions } = fakeStore(() => [[row], [], [], [], []]);
  assert.deepEqual((await store.run("user_1")).log.pastGoals, past);
  row = READS[0][0];
  assert.deepEqual((await store.run("user_1")).log.pastGoals, []);
  const profile = transactions[0].at(-5).text;
  assert.match(profile, /FROM past_goals g WHERE g\.user_id = profiles\.user_id\) AS past_goals/);
  assert.match(profile, /ORDER BY g\.end_date, g\.archived_at, g\.id\), '\[\]'::json\)/);
  const { store: empty } = fakeStore(() => [[], [], [], [], []]);
  assert.deepEqual((await empty.run("user_1")).log.pastGoals, []);
});

test("the past goals table holds a goal as the profile does, ends no earlier than it starts, and exists before row-level security", () => {
  const table = schema.find(text => /CREATE TABLE IF NOT EXISTS past_goals/.test(text));
  assert.match(table, /id text PRIMARY KEY CHECK \(char_length\(id\) BETWEEN 1 AND 64\)/);
  assert.match(table, /user_id text NOT NULL/);
  assert.match(table, /goal_kg numeric\(6, 2\) NOT NULL CHECK \(goal_kg > 0 AND goal_kg <= 2000\)/);
  assert.match(table, /start_date date NOT NULL/);
  assert.match(table, /rate_kg_week numeric\(4, 3\) CHECK \(rate_kg_week > 0 AND rate_kg_week <= 5\)/, "the storage bound, so a goal from before the cap archives");
  assert.match(table, /milestones smallint CHECK \(milestones BETWEEN 1 AND 20\)/);
  assert.match(table, /stay text CHECK \(stay IN \('at', 'around', 'beyond'\)\)/);
  assert.match(table, /stay_range_kg numeric\(4, 2\) CHECK \(stay_range_kg > 0 AND stay_range_kg <= 10\)/);
  assert.match(table, /end_date date NOT NULL CHECK \(end_date >= start_date\)/);
  assert.match(table, /archived_at timestamptz NOT NULL DEFAULT now\(\)/);
  assert.ok(schema.some(text => text.includes("CREATE INDEX IF NOT EXISTS past_goals_user_id ON past_goals (user_id)")));
  const security = schema.find(text => /ENABLE ROW LEVEL SECURITY/.test(text));
  assert.match(security, /ARRAY\[[^\]]*'past_goals'[^\]]*\]/);
  assert.ok(schema.indexOf(table) < schema.indexOf(security));
});

test("the app's role is granted the past goals table in the setup steps", async () => {
  const deployment = await readFile(new URL("../../docs/deployment.md", import.meta.url), "utf8");
  assert.match(deployment, /GRANT SELECT, INSERT, UPDATE, DELETE ON [^;]*\bpast_goals\b[^;]* TO baseline_app;/);
});

const PAST = { id: "goal-a", weight: 84, startDate: "2026-06-01", startWeight: 88, rate: null, milestones: 10, stay: null, stayRange: null, endDate: "2026-09-01" };
const PAST_NEXT = { id: "goal-b", weight: 80, startDate: "2026-09-01", startWeight: 84, rate: .3, milestones: 4, stay: "around", stayRange: 1.5, endDate: "2026-11-01" };
const mergePast = (pastGoals, extra = {}) => parseOp({ op: "merge-past-goals", batch: BATCH, source: "baseline", pastGoals, ...extra }, NOW);

test("an import's past goals are checked as the server stores one, keep a rate from before the cap, and run in order", () => {
  assert.deepEqual(mergePast([PAST, PAST_NEXT], { userId: "user_2" }), { op: "merge-past-goals", batch: BATCH, source: "baseline", pastGoals: [PAST, PAST_NEXT] });
  // Rounded as a goal is, and without `stay`, as an export from before the choice has none.
  const { stay, stayRange, ...plain } = PAST;
  assert.deepEqual(mergePast([{ ...plain, weight: 84.004, rate: .4567 }]).pastGoals, [{ ...PAST, weight: 84, rate: .457 }]);
  // 2.5 kg a week from 84 kg is over today's cap for a new goal, but a past goal keeps it, up to the storage bound.
  const legacy = { ...PAST_NEXT, rate: 2.5 };
  assert.equal(parseOp({ op: "set-goal", goal: legacy }, NOW), null);
  assert.deepEqual(mergePast([legacy]).pastGoals, [legacy]);
  assert.equal(mergePast([{ ...legacy, rate: 5.01 }]), null);
  // It can end the day it starts, and no later than tomorrow in UTC.
  assert.ok(mergePast([{ ...PAST, endDate: PAST.startDate }]));
  assert.ok(mergePast([{ ...PAST, endDate: "2026-11-23" }]));
  for (const wrong of [
    { id: undefined }, { id: "" }, { id: "x".repeat(65) }, { id: "a/b" }, { id: 5 }, { endDate: undefined }, { endDate: "2026-02-30" }, { endDate: "2026-05-31" },
    { endDate: "2026-11-24" }, { startDate: "2026-11-24", endDate: "2026-11-24" }, { weight: 0 }, { startWeight: "88" }, { milestones: 0 }, { milestones: 21 },
    { rate: 0 }, { stay: "near" }, { stay: "at", stayRange: 1 }, { stay: "beyond", weight: 88 }
  ]) assert.equal(mergePast([PAST_NEXT, { ...PAST, ...wrong }]), null, JSON.stringify(wrong));
  // No id twice, and no two that overlap beyond a shared handover day.
  assert.equal(mergePast([PAST, { ...PAST_NEXT, id: PAST.id }]), null, "an id twice");
  assert.equal(mergePast([PAST, { ...PAST_NEXT, startDate: "2026-08-31" }]), null, "an overlap");
  assert.equal(mergePast([PAST, { ...PAST, id: "inside", startDate: "2026-07-01", endDate: "2026-07-01" }]), null, "one inside another");
  assert.ok(mergePast([PAST, { ...PAST, id: "single", startDate: "2026-09-01", endDate: "2026-09-01" }, PAST_NEXT]), "single days on the handover day");
});

test("an import's past goals name its batch and source, and number from 1 to 200", () => {
  const many = count => Array.from({ length: count }, (_, index) => {
    const day = new Date(Date.UTC(2000, 0, 1 + index)).toISOString().slice(0, 10);
    return { ...PAST, id: "goal-" + index, startDate: day, endDate: day };
  });
  assert.equal(MAX_MERGE_PAST_GOALS, 200);
  assert.equal(mergePast(many(200)).pastGoals.length, 200);
  assert.equal(mergePast(many(201)), null);
  assert.equal(mergePast([]), null);
  assert.equal(mergePast(undefined), null);
  assert.equal(mergePast({ length: 1, 0: PAST }), null);
  for (const batch of [undefined, "", "not-a-uuid", BATCH.toUpperCase(), 5]) assert.equal(mergePast([PAST], { batch }), null, String(batch));
  for (const source of [undefined, null, "", "Baseline export", 1]) assert.equal(mergePast([PAST], { source }), null, String(source));
});

test("the API turns down a malformed past goal import with a 400, and one without consent with the consent error", async () => {
  const { calls, send } = setup();
  const good = { op: "merge-past-goals", batch: BATCH, source: "baseline", pastGoals: [PAST, PAST_NEXT] };
  assert.equal((await send("POST", good)).status, 200);
  assert.deepEqual(calls, [["user_1", good]]);
  for (const bad of [{ pastGoals: [] }, { pastGoals: [{ ...PAST, id: "" }] }, { pastGoals: [PAST, PAST] }, { pastGoals: [PAST, { ...PAST_NEXT, startDate: "2026-08-01" }] }, { batch: "nope" }]) {
    assert.equal((await send("POST", { ...good, ...bad })).status, 400, JSON.stringify(bad).slice(0, 80));
  }
  assert.equal(calls.length, 1);
  const refused = setup({ store: { run: async () => { throw new ConsentRequired(); } } });
  const response = await refused.send("POST", good);
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "Agree to the health data policy first." });
});

test("an import adds past goals the account doesn't have, to a batch of this account's, only where its goals still run in order", async () => {
  const { store, transactions } = fakeStore(queries => [...queries.slice(0, -6).map(() => []), [{ added: 2 }], ...READS]);
  const result = await store.run("user_1", mergePast([PAST, { ...PAST_NEXT, rate: 2.5 }]));
  assert.equal(result.addedPastGoals, 2);
  const [setting, guard, profile, batch, insert] = transactions[0];
  assert.equal(transactions[0].length, 5 + 5);
  assert.match(setting.text, SETTING);
  assert.match(guard.text, /^SELECT require_consent_locked\(/);
  // The guard holds the profile's row, so a second import at once waits for this one.
  assert.match(profile.text, /INSERT INTO profiles \(user_id, started\) VALUES \(\$, true\)\s+ON CONFLICT \(user_id\) DO UPDATE SET started = true/);
  assert.match(batch.text, /^INSERT INTO import_batches \(id, user_id, source\) VALUES \(\$, \$, \$\) ON CONFLICT \(id\) DO NOTHING$/);
  assert.deepEqual(batch.params, [BATCH, "user_1", "baseline"]);
  const text = insert.text.replace(/\s+/g, " ");
  assert.match(text, /INSERT INTO past_goals \(id, user_id, goal_kg, start_date, start_kg, rate_kg_week, milestones, stay, stay_range_kg, end_date, import_batch\)/);
  // Never an update: a past goal the account has stays as it is.
  assert.match(text, /ON CONFLICT \(id\) DO NOTHING/);
  assert.doesNotMatch(text, /DO UPDATE/);
  assert.match(text, /WHERE EXISTS \(SELECT 1 FROM import_batches WHERE id = \$ AND user_id = \$\)/);
  // The order: it ends by the day the goal starts, and overlaps no past goal beyond a shared day.
  assert.match(text, /AND NOT EXISTS \(SELECT 1 FROM profiles p WHERE p\.user_id = \$ AND p\.goal_kg IS NOT NULL AND p\.goal_start_date < t\.end_date\)/);
  assert.match(text, /AND NOT EXISTS \(SELECT 1 FROM past_goals g WHERE g\.user_id = \$ AND g\.start_date < t\.end_date AND t\.start_date < g\.end_date\)/);
  assert.deepEqual(insert.params, [
    "user_1", BATCH, ["goal-a", "goal-b"], [84, 80], ["2026-06-01", "2026-09-01"], [88, 84], [null, 2.5], [10, 4], [null, "around"], [null, 1.5], ["2026-09-01", "2026-11-01"],
    BATCH, "user_1", "user_1", "user_1"
  ]);
  const none = fakeStore(queries => [...queries.slice(0, -6).map(() => []), [{ added: 0 }], ...READS]).store;
  assert.equal((await none.run("user_1", mergePast([PAST]))).addedPastGoals, 0);
});

test("the log lists an import that restored only past goals, so it can be undone", async () => {
  const reads = structuredClone(READS);
  reads[4] = [{ id: BATCH, source: "baseline", created_at: "2026-11-24T09:41:00Z", count: 0, waists: 0, past_goals: 2 }];
  const { store } = fakeStore(() => reads);
  assert.deepEqual((await store.run("user_1")).log.imports, [{ id: BATCH, source: "baseline", createdAt: "2026-11-24T09:41:00Z", count: 0, waists: 0, pastGoals: 2 }]);
});

test("the past goals' import column is added to existing databases, nullable and bounded", () => {
  const column = schema.find(text => /ALTER TABLE past_goals\s+ADD COLUMN IF NOT EXISTS import_batch/.test(text));
  assert.match(column, /ADD COLUMN IF NOT EXISTS import_batch text CHECK \(char_length\(import_batch\) BETWEEN 1 AND 64\)/);
  assert.doesNotMatch(column, /NOT NULL/);
  assert.ok(schema.indexOf(column) > schema.findIndex(text => /CREATE TABLE IF NOT EXISTS past_goals/.test(text)));
});
