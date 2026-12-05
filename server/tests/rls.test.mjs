import assert from "node:assert/strict";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test, { after, before } from "node:test";
import { parseEnv } from "node:util";
import { neon, neonConfig } from "@neondatabase/serverless";
import { CONSENT_VERSION, dateOf, dayOf } from "../../baseline/dist/model.mjs";
import { parseOp } from "../ops.mjs";
import { sendReminders } from "../reminders.mjs";
import { schema } from "../schema.mjs";
import { createStore } from "../store.mjs";

// Proves the row-level security in schema.mjs against a real Neon database.
// It runs only when TEST_DATABASE_URL is set to the owner's connection string
// for a Neon branch, best a schema-only one (see docs/deployment.md, "Check
// row-level security on a branch"), or for the local Postgres in docker-compose.rls.yml,
// and is skipped otherwise. Never point it at the production database: it
// creates a role, and adds and deletes rows. With RLS_TESTS_REQUIRED=1, as in
// CI, a missing TEST_DATABASE_URL fails the file instead of skipping it.
//
// It makes its own login role, baseline_rls_test, with the same grants as
// baseline_app in docs/deployment.md, and drops it afterwards. To test a role you made
// yourself instead, set TEST_DATABASE_URL_APP to its connection string.
const OWNER_URL = process.env.TEST_DATABASE_URL;
const GIVEN_APP_URL = process.env.TEST_DATABASE_URL_APP;
if (!OWNER_URL && process.env.RLS_TESTS_REQUIRED === "1") {
  throw new Error("RLS_TESTS_REQUIRED=1 is set but TEST_DATABASE_URL isn't, so the row-level security tests can't run. Set TEST_DATABASE_URL (see docs/deployment.md, \"Check row-level security on a branch\").");
}
const skip = !OWNER_URL && "set TEST_DATABASE_URL to a Neon branch's connection string to run it (see docs/deployment.md)";

// The host db.localtest.me means the local Postgres behind local-neon-http-proxy
// (docker-compose.rls.yml, and the rls job in CI). The driver then sends its
// queries to the proxy on 127.0.0.1, since db.localtest.me resolves to ::1 on
// some machines. Any other host keeps Neon's own endpoint.
const LOCAL_HOST = "db.localtest.me";
const LOCAL_PROXY = "http://127.0.0.1:" + (process.env.NEON_LOCAL_PROXY_PORT || "4444") + "/sql";
if (OWNER_URL && new URL(OWNER_URL).hostname === LOCAL_HOST) {
  neonConfig.fetchEndpoint = host => host === LOCAL_HOST ? LOCAL_PROXY : `https://${host}/sql`;
}

const TABLES = ["profiles", "weigh_ins", "waist_measurements", "push_subscriptions", "import_batches", "past_goals"];
const ROLE = "baseline_rls_test";
const NOW = new Date();
const today = NOW.toISOString().slice(0, 10);
const daysAgo = days => dateOf(dayOf(today) - days);
const tag = randomBytes(4).toString("hex");
const A = "rls_test_a_" + tag;
const B = "rls_test_b_" + tag;
const C = "rls_test_c_" + tag;
const D = "rls_test_d_" + tag;
const E = "rls_test_e_" + tag;
const F = "rls_test_f_" + tag;
const G = "rls_test_g_" + tag;
const H = "rls_test_h_" + tag;
const I = "rls_test_i_" + tag;
const J = "rls_test_j_" + tag;
const K = "rls_test_k_" + tag;
const L = "rls_test_l_" + tag;
const M = "rls_test_m_" + tag;

// The endpoint's host without "-pooler": a Neon branch has hosts of its own.
const endpointOf = url => {
  try { return new URL(url).hostname.replace(/-pooler(?=\.)/, ""); } catch { return null; }
};

// The databases the app itself uses, from the environment and .env.local. The
// values are compared, never printed.
function appDatabases() {
  const env = { ...process.env };
  try { Object.assign(env, parseEnv(readFileSync(new URL("../../.env.local", import.meta.url), "utf8"))); } catch { /* No local env file. */ }
  return ["DATABASE_URL", "DATABASE_URL_UNPOOLED", "DATABASE_URL_APP", "POSTGRES_URL", "POSTGRES_URL_NON_POOLING"]
    .map(name => env[name]).filter(Boolean).map(endpointOf);
}

// A browser's push subscription, as the app sends it.
function subscription(name) {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return { endpoint: "https://fcm.googleapis.com/fcm/send/" + name, keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } };
}

let owner;
let app;
let store;
let createdRole = false;
const change = body => {
  const parsed = parseOp(body, NOW);
  assert.ok(parsed, body.op + " is valid");
  return parsed;
};
// Runs `queries` as the app's role, signed in as `userId` (or nobody).
const asUser = (userId, ...queries) => app.transaction([
  ...userId === null ? [] : [app`SELECT set_config('app.user_id', ${userId}, true)`],
  ...queries
]).then(results => results.slice(userId === null ? 0 : 1));
const quote = name => '"' + name.replaceAll('"', '""') + '"';
// What went wrong in a Promise.allSettled, for an assertion's message: each
// failure's name, SQLSTATE and message, such as a deadlock's 40P01.
const failures = results => JSON.stringify(results.filter(result => result.status === "rejected")
  .map(({ reason }) => [reason?.name, reason?.code, reason?.message]));

before(async () => {
  if (skip) return;
  if (appDatabases().includes(endpointOf(OWNER_URL))) {
    throw new Error("TEST_DATABASE_URL points at the database the app uses. Use a Neon branch.");
  }
  owner = neon(OWNER_URL);
  let appUrl = GIVEN_APP_URL;
  if (!appUrl) {
    // The tables must exist before the role gets its grants.
    await createStore(OWNER_URL, { appUrl: OWNER_URL }).reminderAccounts();
    const password = randomBytes(24).toString("base64url");
    const [[{ schema }], [existing]] = await owner.transaction([
      owner`SELECT current_schema() AS schema`,
      owner`SELECT 1 FROM pg_roles WHERE rolname = ${ROLE}`
    ]);
    await owner.transaction([
      owner.query((existing ? "ALTER" : "CREATE") + " ROLE " + ROLE + " LOGIN PASSWORD '" + password + "'"),
      owner.query("GRANT USAGE ON SCHEMA " + quote(schema) + " TO " + ROLE),
      owner.query("GRANT SELECT, INSERT, UPDATE, DELETE ON " + TABLES.join(", ") + " TO " + ROLE)
    ]);
    createdRole = true;
    const url = new URL(OWNER_URL);
    url.username = ROLE;
    url.password = password;
    appUrl = url.href;
  }
  app = neon(appUrl);
  store = createStore(OWNER_URL, { appUrl });
});

after(async () => {
  if (skip || !owner) return;
  await owner.transaction([
    ...TABLES.map(table => owner.query("DELETE FROM " + table + " WHERE user_id = ANY($1)", [[A, B, C, D, E, F, G, H, I, J, K, L, M]]))
  ]);
  if (createdRole) {
    const [[{ schema }]] = await owner.transaction([owner`SELECT current_schema() AS schema`]);
    await owner.transaction([
      owner.query("REVOKE ALL ON " + TABLES.join(", ") + " FROM " + ROLE),
      owner.query("REVOKE ALL ON SCHEMA " + quote(schema) + " FROM " + ROLE),
      owner.query("DROP ROLE " + ROLE)
    ]);
  }
});

test("the app's role owns no table and can't bypass row-level security", { skip }, async () => {
  const [[role], owned] = await app.transaction([
    app`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`,
    app`SELECT tablename FROM pg_tables WHERE tablename = ANY(${TABLES}) AND tableowner = current_user`
  ]);
  assert.deepEqual(role, { rolsuper: false, rolbypassrls: false });
  assert.deepEqual(owned, []);
});

test("every table has row-level security on, with the own_rows policy", { skip }, async () => {
  const [secured, policies] = await owner.transaction([
    owner`SELECT relname FROM pg_class WHERE oid = ANY(SELECT to_regclass(name) FROM unnest(${TABLES}::text[]) AS name) AND relrowsecurity`,
    owner`SELECT tablename FROM pg_policies WHERE schemaname = current_schema() AND policyname = 'own_rows'`
  ]);
  assert.deepEqual(secured.map(row => row.relname).sort(), [...TABLES].sort());
  assert.deepEqual(policies.map(row => row.tablename).sort(), [...TABLES].sort());
});

// The locks that block neither reads nor writes: what SELECT, SELECT FOR
// UPDATE and INSERT, UPDATE or DELETE take.
const WEAK_LOCKS = ["AccessShareLock", "RowShareLock", "RowExclusiveLock"];
const applySchema = () => schema.map(text => owner.query(text));
// The tables' shape: their columns, indexes, constraints and policies, and the
// schema's functions, in the current schema. Column order is left out, since a
// column added later goes last.
const shape = () => owner`
  SELECT 'column' AS kind, table_name || '.' || column_name AS name,
         concat_ws(' ', data_type, numeric_precision, numeric_scale, is_nullable, column_default) AS definition
    FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ANY(${TABLES})
  UNION ALL
  SELECT 'index', indexname, indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename = ANY(${TABLES})
  UNION ALL
  SELECT 'constraint', conrelid::regclass::text || '.' || conname, pg_get_constraintdef(oid)
    FROM pg_constraint WHERE conrelid = ANY(SELECT to_regclass(name) FROM unnest(${TABLES}::text[]) AS name)
  UNION ALL
  SELECT 'policy', tablename || '.' || policyname, concat_ws(' ', cmd, qual, with_check)
    FROM pg_policies WHERE schemaname = current_schema() AND tablename = ANY(${TABLES})
  UNION ALL
  SELECT 'row security', relname, relrowsecurity::text
    FROM pg_class WHERE oid = ANY(SELECT to_regclass(name) FROM unnest(${TABLES}::text[]) AS name)
  UNION ALL
  SELECT 'function', proname, pg_get_functiondef(oid) FROM pg_proc WHERE pronamespace = current_schema()::regnamespace
  ORDER BY 1, 2`;

test("on an up-to-date database, a cold start's schema takes no lock that blocks the app's reads or writes", { skip }, async () => {
  await owner.transaction(applySchema());
  // As the last statement of the same transaction, so every lock it took is still held.
  const [held, advisory] = (await owner.transaction([
    ...applySchema(),
    owner`SELECT c.relname, l.mode FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
          WHERE l.pid = pg_backend_pid() AND l.locktype = 'relation' AND c.relnamespace = current_schema()::regnamespace
          ORDER BY 1, 2`,
    owner`SELECT objid FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'advisory'`
  ])).slice(-2);
  assert.deepEqual(held.filter(lock => !WEAK_LOCKS.includes(lock.mode)), [], "no table or index of the app's is locked against writes");
  assert.deepEqual(advisory, [], "nor does it wait for another cold start");
  for (const table of TABLES) assert.ok(!held.some(lock => lock.relname === table && !WEAK_LOCKS.includes(lock.mode)), table);
});

test("applying the schema again changes nothing", { skip }, async () => {
  await owner.transaction(applySchema());
  const [before] = await owner.transaction([shape()]);
  await owner.transaction(applySchema());
  const [after] = await owner.transaction([shape()]);
  assert.ok(before.some(row => row.kind === "index" && row.name === "past_goals_user_id"));
  assert.deepEqual(after, before);
});

test("a database made before later columns and indexes gets them, and ends the same as a new one", { skip }, async () => {
  // A schema of its own, so the app's tables keep every column throughout.
  // Behind it on the search path, a schema with a table named like one of the
  // indexes, which mustn't pass for the index.
  const scratch = "rls_schema_test_" + tag;
  const decoy = "rls_schema_decoy_" + tag;
  const inScratch = queries => owner.transaction([owner`SELECT set_config('search_path', ${scratch + ", " + decoy}, true)`, ...queries])
    .then(results => results.slice(1));
  await owner.query("CREATE SCHEMA " + scratch);
  await owner.query("CREATE SCHEMA " + decoy);
  await owner.query("CREATE TABLE " + decoy + ".import_batches_user_id (id int)");
  try {
    await inScratch(applySchema());
    const [fresh] = await inScratch([shape()]);
    assert.ok(fresh.some(row => row.name === "past_goals.import_batch"));
    assert.ok(fresh.some(row => row.kind === "index" && row.name === "import_batches_user_id"), "made, despite the decoy");
    await inScratch(applySchema());
    assert.deepEqual((await inScratch([shape()]))[0], fresh, "applying it again changes nothing");
    // As a database made before these existed: one column of a pair, a
    // column on its own, a later table's column and an index.
    await inScratch([
      owner.query("ALTER TABLE profiles DROP COLUMN goal_stay_range_kg, DROP COLUMN preferences"),
      owner.query("ALTER TABLE past_goals DROP COLUMN import_batch"),
      owner.query("DROP INDEX " + scratch + ".import_batches_user_id")
    ]);
    const [older] = await inScratch([shape()]);
    assert.ok(!older.some(row => ["profiles.goal_stay_range_kg", "profiles.preferences", "past_goals.import_batch", "import_batches_user_id"].includes(row.name)));
    await inScratch(applySchema());
    assert.deepEqual((await inScratch([shape()]))[0], fresh);
    // Several cold starts at once, after a deploy that adds a column and an
    // index to one table: they take turns, so none deadlocks or fails.
    await inScratch([
      owner.query("ALTER TABLE past_goals DROP COLUMN import_batch"),
      owner.query("DROP INDEX " + scratch + ".past_goals_user_id")
    ]);
    const starts = await Promise.allSettled(Array.from({ length: 6 }, () => inScratch(applySchema())));
    assert.deepEqual(failures(starts), "[]");
    assert.deepEqual((await inScratch([shape()]))[0], fresh);
  } finally {
    await owner.query("DROP SCHEMA " + scratch + " CASCADE");
    await owner.query("DROP SCHEMA " + decoy + " CASCADE");
  }
});

test("app.user_id lasts for every statement of one HTTP transaction, and ends with it", { skip }, async () => {
  const [first, , last] = await asUser(A,
    app`SELECT current_setting('app.user_id', true) AS id`,
    app`SELECT count(*) FROM profiles`,
    app`SELECT current_setting('app.user_id', true) AS id`
  );
  assert.equal(first[0].id, A);
  assert.equal(last[0].id, A);
  const [[next]] = await asUser(null, app`SELECT current_setting('app.user_id', true) AS id`);
  assert.ok(next.id === null || next.id === "", "the next transaction starts without it");
});

test("the store saves each kind of change as the app's role, and reads only that user's log", { skip }, async () => {
  for (const user of [A, B]) {
    await store.run(user, change({ op: "consent", version: CONSENT_VERSION }));
    await store.run(user, change({ op: "save-weight", date: daysAgo(3), weight: 80, note: "first" }));
    await store.run(user, change({ op: "save-weight", date: daysAgo(2), weight: 79.5 }));
    await store.run(user, change({ op: "save-waist", date: daysAgo(2), waist: 86, sex: "female" }));
    await store.run(user, change({ op: "set-height", height: 170 }));
  }
  assert.equal((await store.run(A, change({ op: "update-weight", date: daysAgo(2), weight: 79.4, note: "edited" }))).found, true);
  assert.equal((await store.run(A, change({ op: "update-weight", date: daysAgo(9), weight: 79 }))).found, false);
  await store.run(A, change({ op: "delete-weight", date: daysAgo(3) }));
  await store.run(A, change({ op: "save-waist", date: daysAgo(1), waist: 85, sex: "female" }));
  await store.run(A, change({ op: "delete-waist", date: daysAgo(1) }));
  await store.run(A, change({ op: "set-goal", goal: { weight: 75, startDate: daysAgo(3), startWeight: 80, rate: 0.5, milestones: 10, stay: "around", stayRange: 0.907 } }));
  await store.run(A, change({ op: "set-units", units: { weight: "lb", height: "ft" } }));
  await store.run(A, change({ op: "set-preferences", preferences: { showBmi: false } }));
  const { log } = await store.run(A);
  assert.deepEqual(log.entries, [{ date: daysAgo(2), weight: 79.4, note: "edited" }]);
  assert.deepEqual(log.waists, [{ date: daysAgo(2), waist: 86 }]);
  assert.equal(log.height, 170);
  assert.equal(log.goal.weight, 75);
  assert.equal(log.goal.stay, "around");
  assert.equal(log.goal.stayRange, 0.91);
  assert.deepEqual(log.units, { weight: "lb", height: "ft" });
  assert.equal(log.preferences.showBmi, false);
  assert.ok(log.consent);
  await store.run(A, change({ op: "clear-goal" }));
  assert.equal((await store.run(A)).log.goal, null);
  // A goal saved without the choice, as before it existed, reads back with none.
  await store.run(A, change({ op: "set-goal", goal: { weight: 75, startDate: daysAgo(3), startWeight: 80, rate: null, milestones: 10 } }));
  assert.deepEqual((await store.run(A)).log.goal, { weight: 75, startDate: daysAgo(3), startWeight: 80, rate: null, milestones: 10, stay: null, stayRange: null });
  await store.run(A, change({ op: "set-goal", goal: { weight: 75, startDate: daysAgo(3), startWeight: 80, rate: null, milestones: 10, stay: "beyond" } }));
  assert.equal((await store.run(A)).log.goal.stay, "beyond");
  await store.run(A, change({ op: "clear-goal" }));
  const other = (await store.run(B)).log;
  assert.equal(other.entries.length, 2, "B's log is as B saved it");
  assert.deepEqual(other.units, { weight: "kg", height: "cm" });
});

test("an import adds only new dates, into a batch of this account's, and undoing one removes only its weigh-ins", { skip }, async () => {
  const batch = randomUUID();
  const entries = [{ date: daysAgo(2), weight: 70 }, { date: daysAgo(6), weight: 81, note: "imported" }, { date: daysAgo(7), weight: 81.2 }];
  const added = await store.run(A, change({ op: "merge-import", batch, source: "csv", entries }));
  assert.equal(added.added, 2);
  assert.deepEqual(added.log.entries, [
    { date: daysAgo(7), weight: 81.2, note: null, source: "csv" },
    { date: daysAgo(6), weight: 81, note: "imported", source: "csv" },
    { date: daysAgo(2), weight: 79.4, note: "edited" }
  ], "a date already in the log keeps its weight and note");
  assert.deepEqual(added.log.imports.map(item => [item.id, item.source, item.count]), [[batch, "csv", 2]]);
  // B can't add to A's batch, or undo it.
  const borrowed = await store.run(B, change({ op: "merge-import", batch, source: "csv", entries: [{ date: daysAgo(8), weight: 90 }] }));
  assert.equal(borrowed.added, 0);
  assert.deepEqual(borrowed.log.imports, []);
  assert.equal((await store.run(B, change({ op: "undo-import", batch }))).removed, 0);
  // Saving one again takes it out of the batch, so undoing leaves it.
  await store.run(A, change({ op: "save-weight", date: daysAgo(7), weight: 81.2 }));
  assert.deepEqual((await store.run(A)).log.imports.map(item => item.count), [1]);
  const undone = await store.run(A, change({ op: "undo-import", batch }));
  assert.equal(undone.removed, 1);
  assert.deepEqual(undone.log.entries.map(entry => [entry.date, entry.source ?? null]), [[daysAgo(7), "csv"], [daysAgo(2), null]]);
  assert.deepEqual(undone.log.imports, []);
  // A second import stays, for the reads below.
  await store.run(A, change({ op: "merge-import", batch: randomUUID(), source: "apple-health", entries: [{ date: daysAgo(10), weight: 82 }] }));
});

test("an import's waists go in only on new dates, into a batch of this account's, set the formula only where there's none, and undo with it", { skip }, async () => {
  await store.run(D, change({ op: "consent", version: CONSENT_VERSION }));
  await store.run(D, change({ op: "save-weight", date: daysAgo(4), weight: 80 }));
  const batch = randomUUID();
  // A file whose weigh-ins are all in the log: only its waists go in, and the batch starts with them.
  const weighIns = await store.run(D, change({ op: "merge-import", batch, source: "baseline", entries: [{ date: daysAgo(4), weight: 80 }] }));
  assert.equal(weighIns.added, 0);
  assert.deepEqual(weighIns.log.imports, []);
  const waists = [{ date: daysAgo(6), waist: 88.5 }, { date: daysAgo(5), waist: 88 }, { date: daysAgo(4), waist: 87.25 }];
  const added = await store.run(D, change({ op: "merge-waists", batch, source: "baseline", waists, sex: "male" }));
  assert.equal(added.addedWaists, 3);
  assert.deepEqual(added.log.waists, waists);
  assert.equal(added.log.sex, "male");
  assert.deepEqual(added.log.imports.map(item => [item.id, item.count, item.waists]), [[batch, 0, 3]], "an import of only waists is listed");
  // Never a waist or a formula the log has.
  const again = await store.run(D, change({ op: "merge-waists", batch, source: "baseline", waists: [{ date: daysAgo(4), waist: 99 }, { date: daysAgo(3), waist: 86 }], sex: "female" }));
  assert.equal(again.addedWaists, 1);
  assert.deepEqual(again.log.waists.map(item => item.waist), [88.5, 88, 87.25, 86]);
  assert.equal(again.log.sex, "male");
  // B can't add waists to D's batch, or undo it, and gets no formula from trying.
  const borrowed = await store.run(B, change({ op: "merge-waists", batch, source: "baseline", waists: [{ date: daysAgo(9), waist: 70 }], sex: "male" }));
  assert.equal(borrowed.addedWaists, 0);
  assert.deepEqual(borrowed.log.imports, []);
  assert.equal(borrowed.log.sex, "female", "B's own formula stays");
  assert.ok(!borrowed.log.waists.some(item => item.date === daysAgo(9)));
  const refused = await store.run(B, change({ op: "undo-import", batch }));
  assert.deepEqual([refused.removed, refused.removedWaists], [0, 0]);
  // Saving one again takes it out of the batch, so undoing leaves it; so is a waist saved before.
  await store.run(D, change({ op: "save-waist", date: daysAgo(5), waist: 88, sex: "male" }));
  assert.deepEqual((await store.run(D)).log.imports.map(item => item.waists), [3]);
  const undone = await store.run(D, change({ op: "undo-import", batch }));
  assert.deepEqual([undone.removed, undone.removedWaists], [0, 3]);
  assert.deepEqual(undone.log.waists, [{ date: daysAgo(5), waist: 88 }]);
  assert.equal(undone.log.sex, "male", "undo keeps the formula");
  assert.deepEqual(undone.log.imports, []);
  // Without a waist going in, the formula isn't set.
  // A file without a formula sets none.
  await store.run(E, change({ op: "consent", version: CONSENT_VERSION }));
  const none = await store.run(E, change({ op: "merge-waists", batch: randomUUID(), source: "baseline", waists: [{ date: daysAgo(4), waist: 80 }] }));
  assert.equal(none.addedWaists, 1);
  assert.equal(none.log.sex, null);
});

test("an import's past goals go in once, in order with the account's goals, into a batch of this account's, and undo with it", { skip }, async () => {
  await store.run(F, change({ op: "consent", version: CONSENT_VERSION }));
  // F's own history: a past goal from 60 to 30 days ago, and the goal since.
  await store.run(F, change({ op: "set-goal", goal: { weight: 85, startDate: daysAgo(60), startWeight: 90, rate: null, milestones: 5 } }));
  const own = randomUUID();
  await store.run(F, change({ op: "replace-goal", archiveId: own, endedOn: daysAgo(30), goal: { weight: 80, startDate: daysAgo(30), startWeight: 86, rate: null, milestones: 5 } }));
  const batch = randomUUID();
  // From before the cap: 2.5 kg a week from 98 kg, which a new goal can't have.
  const earlier = { id: randomUUID(), weight: 92, startDate: daysAgo(120), startWeight: 98, rate: 2.5, milestones: 5, stay: null, stayRange: null, endDate: daysAgo(90) };
  // Ends the day F's own past goal starts: a shared handover day.
  const handover = { id: randomUUID(), weight: 90, startDate: daysAgo(90), startWeight: 92, rate: .5, milestones: 4, stay: "around", stayRange: 1.5, endDate: daysAgo(60) };
  const merge = pastGoals => change({ op: "merge-past-goals", batch, source: "baseline", pastGoals });
  const added = await store.run(F, merge([earlier, handover]));
  assert.equal(added.addedPastGoals, 2);
  assert.deepEqual(added.log.pastGoals.map(item => item.id), [earlier.id, handover.id, own], "oldest first");
  assert.deepEqual(added.log.pastGoals[0], earlier, "kept exactly, its rate included");
  assert.deepEqual(added.log.imports.map(item => [item.id, item.count, item.waists, item.pastGoals]), [[batch, 0, 0, 2]], "an import of only past goals is listed");
  // Sent again, it adds nothing.
  assert.equal((await store.run(F, merge([earlier, handover]))).addedPastGoals, 0);
  // The store keeps the order even when a client sends one that breaks it:
  // overlapping F's own past goal, or ending after F's goal starts.
  const overlapping = { ...handover, id: randomUUID(), startDate: daysAgo(65), endDate: daysAgo(55) };
  const late = { ...handover, id: randomUUID(), startDate: daysAgo(29), endDate: daysAgo(25) };
  for (const item of [overlapping, late]) assert.equal((await store.run(F, merge([item]))).addedPastGoals, 0, item.endDate);
  // B can't add to F's batch, can't take F's ids, sees none of F's past goals, and can't undo F's import.
  await store.run(B, change({ op: "clear-goal" }));
  const borrowed = await store.run(B, merge([{ ...earlier, id: randomUUID() }]));
  assert.equal(borrowed.addedPastGoals, 0);
  assert.deepEqual(borrowed.log.imports, []);
  const taken = await store.run(B, change({ op: "merge-past-goals", batch: randomUUID(), source: "baseline", pastGoals: [earlier] }));
  assert.equal(taken.addedPastGoals, 0);
  assert.ok(!taken.log.pastGoals.some(item => item.id === earlier.id));
  assert.deepEqual((await store.run(B, change({ op: "undo-import", batch }))).removedPastGoals, 0);
  const [rows] = await asUser(B, app`SELECT id FROM past_goals WHERE import_batch = ${batch}`);
  assert.deepEqual(rows, [], "B can't read F's imported rows");
  // Undo removes only the batch's past goals.
  const undone = await store.run(F, change({ op: "undo-import", batch }));
  assert.deepEqual([undone.removed, undone.removedWaists, undone.removedPastGoals], [0, 0, 2]);
  assert.deepEqual(undone.log.pastGoals.map(item => item.id), [own]);
  assert.deepEqual(undone.log.imports, []);
  // Two imports at once whose past goals overlap: both succeed, and only one's goes in.
  await store.run(G, change({ op: "consent", version: CONSENT_VERSION }));
  const racing = await Promise.allSettled([0, 1].map(index => store.run(G, change({
    op: "merge-past-goals", batch: randomUUID(), source: "baseline", pastGoals: [{ ...earlier, id: randomUUID(), startDate: daysAgo(20 + index), endDate: daysAgo(10 + index) }]
  }))));
  assert.deepEqual(racing.map(result => result.status), ["fulfilled", "fulfilled"], failures(racing));
  assert.deepEqual(racing.map(result => result.value.addedPastGoals).sort(), [0, 1]);
  assert.equal((await store.run(G)).log.pastGoals.length, 1);
  // Deleting the data deletes imported past goals too.
  await store.run(F, merge([earlier]));
  const emptied = await store.run(F, change({ op: "delete-data", confirm: "delete" }));
  assert.deepEqual([emptied.log.pastGoals, emptied.log.imports], [[], []]);
});

test("several changes at once for one account all succeed and are all saved", { skip }, async () => {
  // Two tabs, or a phone and a laptop sending their outboxes together. Each
  // locks the account's profile row, so they take turns instead of deadlocking.
  await store.run(H, change({ op: "consent", version: CONSENT_VERSION }));
  // The store calls require_consent_locked. The first check stays in the
  // database for a deployment still running the older code.
  const [functions] = await owner.transaction([owner`SELECT proname FROM pg_proc WHERE proname IN ('require_consent', 'require_consent_locked') ORDER BY proname`]);
  assert.deepEqual(functions.map(row => row.proname), ["require_consent", "require_consent_locked"]);
  const units = ["lb", "st", "kg", "lb"];
  for (const [round, weight] of units.entries()) {
    const dates = [0, 1, 2, 3].map(index => daysAgo(round * 4 + index));
    const weightOn = index => (800 + round * 10 + index) / 10;
    const goal = { weight: 70 + round, startDate: daysAgo(40), startWeight: 85, rate: null, milestones: 5 };
    const changes = [
      ...dates.map((date, index) => ({ op: "save-weight", date, weight: weightOn(index) })),
      { op: "set-units", units: { weight, height: round % 2 ? "ft" : "cm" } },
      { op: "set-preferences", preferences: { showBmi: round % 2 === 0 } },
      { op: "set-goal", goal },
      { op: "set-height", height: 170 + round }
    ];
    const results = await Promise.allSettled(changes.map(body => store.run(H, change(body))));
    assert.deepEqual(results.map(result => result.status), changes.map(() => "fulfilled"), "round " + round + ": " + failures(results));
    const { log } = await store.run(H);
    for (const [index, date] of dates.entries()) {
      assert.deepEqual(log.entries.find(entry => entry.date === date), { date, weight: weightOn(index), note: null }, "round " + round + ", " + date);
    }
    assert.deepEqual(log.units, { weight, height: round % 2 ? "ft" : "cm" });
    assert.equal(log.preferences.showBmi, round % 2 === 0);
    assert.equal(log.goal.weight, goal.weight);
    assert.equal(log.height, 170 + round);
  }
  assert.equal((await store.run(H)).log.entries.length, units.length * 4);
});

test("deleting the data while changes are under way leaves none of them behind", { skip }, async () => {
  await store.run(I, change({ op: "consent", version: CONSENT_VERSION }));
  const saves = [0, 1, 2, 3, 4, 5].map(index => ({ op: "save-weight", date: daysAgo(index), weight: (800 + index) / 10 }));
  const deletion = { op: "delete-data", confirm: "delete" };
  const results = await Promise.allSettled([...saves.slice(0, 3), deletion, ...saves.slice(3)].map(body => store.run(I, change(body))));
  // A change either commits before the deletion, which then deletes it, or
  // comes after it and is turned down for want of the agreement.
  for (const result of results) {
    if (result.status === "rejected") assert.equal(result.reason?.name, "ConsentRequired", failures([result]));
  }
  assert.equal(results[3].status, "fulfilled", failures([results[3]]));
  const [weighIns] = await owner.transaction([owner`SELECT 1 FROM weigh_ins WHERE user_id = ${I}`]);
  assert.deepEqual(weighIns, [], "no weigh-in outlives the deletion");
  assert.equal((await store.run(I)).log.consent, null);
});

test("starting a new goal keeps the old one once, undoing restores it exactly, and neither reaches another account", { skip }, async () => {
  // A goal saved before the cap on the target rate, which only the owner can write now.
  const legacy = { weight: 70, startDate: daysAgo(40), startWeight: 80, rate: 2.2, milestones: 5, stay: "around", stayRange: 1.5 };
  await owner.transaction([owner`UPDATE profiles SET goal_kg = 70, goal_start_date = ${daysAgo(40)}::date, goal_start_kg = 80, goal_rate_kg_week = 2.2,
                                   goal_milestones = 5, goal_stay = 'around', goal_stay_range_kg = 1.5 WHERE user_id = ${A}`]);
  const next = { weight: 68, startDate: daysAgo(1), startWeight: 79.4, rate: null, milestones: 10, stay: "at" };
  const archiveId = randomUUID();
  const replace = { op: "replace-goal", archiveId, endedOn: daysAgo(1), goal: next };
  const first = await store.run(A, change(replace));
  assert.equal(first.replaced, true);
  assert.deepEqual(first.log.goal, { ...next, stayRange: null });
  assert.deepEqual(first.log.pastGoals, [{ id: archiveId, ...legacy, endDate: daysAgo(1) }]);
  const again = await store.run(A, change(replace));
  assert.equal(again.replaced, false);
  assert.deepEqual([again.log.pastGoals, again.log.goal], [first.log.pastGoals, first.log.goal], "sent again, it adds no second row");
  // Sent again after an edit, or after the goal was removed, it changes nothing.
  await store.run(A, change({ op: "set-goal", goal: { ...next, weight: 67 } }));
  const late = await store.run(A, change(replace));
  assert.deepEqual([late.replaced, late.log.goal.weight, late.log.pastGoals.length], [false, 67, 1]);
  await store.run(A, change({ op: "clear-goal" }));
  const removed = await store.run(A, change(replace));
  assert.deepEqual([removed.replaced, removed.log.goal, removed.log.pastGoals.length], [false, null, 1]);
  // B sees none of it, can't restore it, and can't set a goal through A's archive.
  await store.run(B, change({ op: "set-goal", goal: { weight: 75, startDate: daysAgo(3), startWeight: 80, rate: null, milestones: 4 } }));
  const borrowed = await store.run(B, change({ op: "restore-goal", id: archiveId }));
  assert.equal(borrowed.restored, false);
  assert.deepEqual(borrowed.log.pastGoals, []);
  assert.equal(borrowed.log.goal.weight, 75);
  const reused = await store.run(B, change(replace));
  assert.equal(reused.replaced, false);
  assert.equal(reused.log.goal.weight, 75);
  assert.deepEqual(reused.log.pastGoals, []);
  // Without a goal that started by the end date, nothing changes.
  const early = await store.run(B, change({ ...replace, archiveId: randomUUID(), endedOn: daysAgo(5), goal: { ...next, startDate: daysAgo(5) } }));
  assert.deepEqual([early.replaced, early.log.goal.weight, early.log.pastGoals], [false, 75, []]);
  await store.run(B, change({ op: "clear-goal" }));
  const none = await store.run(B, change({ ...replace, archiveId: randomUUID() }));
  assert.deepEqual([none.replaced, none.log.goal, none.log.pastGoals], [false, null, []]);
  // Undo brings back the exact goal, its old rate included, and leaves no history.
  const restored = await store.run(A, change({ op: "restore-goal", id: archiveId }));
  assert.equal(restored.restored, true);
  assert.deepEqual(restored.log.goal, legacy);
  assert.deepEqual(restored.log.pastGoals, []);
  const gone = await store.run(A, change({ op: "restore-goal", id: archiveId }));
  assert.deepEqual([gone.restored, gone.log.goal, gone.log.pastGoals], [false, legacy, []]);
  // Editing or removing a goal keeps no history.
  await store.run(A, change({ op: "set-goal", goal: next }));
  assert.deepEqual((await store.run(A, change({ op: "clear-goal" }))).log.pastGoals, []);
  // One kept, for the reads below.
  await store.run(A, change({ op: "set-goal", goal: next }));
  const kept = await store.run(A, change({ op: "replace-goal", archiveId: randomUUID(), endedOn: today, goal: { ...next, startDate: today } }));
  assert.equal(kept.log.pastGoals.length, 1);
});

test("a query without a WHERE clause returns only the signed-in user's rows", { skip }, async () => {
  const rows = await asUser(A, ...TABLES.map(table => app.query("SELECT user_id FROM " + table)));
  for (const [index, table] of TABLES.entries()) {
    if (table === "push_subscriptions") continue; // A has no device yet.
    assert.ok(rows[index].length > 0, table + " has A's rows");
    assert.deepEqual([...new Set(rows[index].map(row => row.user_id))], [A], table);
  }
  const anonymous = await asUser(null, ...TABLES.map(table => app.query("SELECT user_id FROM " + table)));
  assert.deepEqual(anonymous, TABLES.map(() => []), "without app.user_id, no rows at all");
});

test("writes without a WHERE clause reach only the signed-in user's rows", { skip }, async () => {
  const [updated] = await asUser(A, app`UPDATE weigh_ins SET note = 'changed' RETURNING user_id`);
  assert.deepEqual([...new Set(updated.map(row => row.user_id))], [A]);
  await asUser(A, app`DELETE FROM waist_measurements`);
  const [notes, waists] = await owner.transaction([
    owner`SELECT note FROM weigh_ins WHERE user_id = ${B} ORDER BY date`,
    owner`SELECT user_id FROM waist_measurements WHERE user_id = ANY(${[A, B]})`
  ]);
  assert.deepEqual(notes.map(row => row.note), ["first", null], "B's notes are untouched");
  assert.deepEqual(waists.map(row => row.user_id), [B], "only A's waists went");
  await assert.rejects(asUser(A, app`INSERT INTO weigh_ins (user_id, date, weight_kg) VALUES (${B}, ${today}::date, 70)`),
    error => error.code === "42501", "A can't add a row for B");
  await assert.rejects(asUser(null, app`INSERT INTO profiles (user_id) VALUES (${C})`),
    error => error.code === "42501", "nobody can add a row without app.user_id");
});

test("a device moves to the account that turns reminders on with it last", { skip }, async () => {
  const device = subscription("rls-test-" + tag);
  const hour = NOW.getUTCHours();
  const first = await store.run(A, change({ op: "set-reminder", hour, timeZone: "UTC", subscription: device }));
  assert.deepEqual(first.log.reminder.devices, [device.endpoint]);
  const moved = await store.run(B, change({ op: "set-reminder", hour, timeZone: "UTC", subscription: device }));
  assert.deepEqual(moved.log.reminder.devices, [device.endpoint]);
  assert.equal((await store.run(A)).log.reminder, null, "A no longer has the device");
  const [rows] = await owner.transaction([owner`SELECT user_id FROM push_subscriptions WHERE endpoint = ${device.endpoint}`]);
  assert.deepEqual(rows, [{ user_id: B }]);
  // release_device does nothing without a signed-in user.
  await asUser(null, app`SELECT release_device(${device.endpoint})`);
  const [still] = await owner.transaction([owner`SELECT user_id FROM push_subscriptions WHERE endpoint = ${device.endpoint}`]);
  assert.deepEqual(still, [{ user_id: B }]);
});

test("reminders still send: the owner reads across accounts", { skip }, async () => {
  const device = subscription("rls-test-remind-" + tag);
  await store.run(A, change({ op: "set-reminder", hour: NOW.getUTCHours(), timeZone: "UTC", subscription: device }));
  const sent = [];
  const summary = await sendReminders({ store, now: NOW, send: async target => { sent.push(target.endpoint); return 201; } });
  assert.ok(sent.includes(device.endpoint), "A's device got its reminder");
  assert.ok(summary.sent >= 1);
  const [[profile]] = await owner.transaction([owner`SELECT to_char(reminded_on, 'YYYY-MM-DD') AS day FROM profiles WHERE user_id = ${A}`]);
  assert.equal(profile.day, today);
});

// Turns reminders on for `userId` at the current UTC hour with a new device,
// so a run at NOW finds it due, and returns the device's subscription.
const remindWith = (userId, device) => store.run(userId, change({ op: "set-reminder", hour: NOW.getUTCHours(), timeZone: "UTC", subscription: device }));
async function remindable(userId, name) {
  const device = subscription(name + "-" + tag);
  await store.run(userId, change({ op: "consent", version: CONSENT_VERSION }));
  await remindWith(userId, device);
  return device;
}
const remindedOn = async userId => (await owner.transaction([owner`SELECT to_char(reminded_on, 'YYYY-MM-DD') AS day FROM profiles WHERE user_id = ${userId}`]))[0][0]?.day ?? null;
const deviceRow = async endpoint => (await owner.transaction([owner`
  SELECT user_id, failed_count, (extract(epoch FROM failed_since) * 1000)::float8 AS failed_since FROM push_subscriptions WHERE endpoint = ${endpoint}`]))[0][0] ?? null;
// One run at `now`, in which the push service answers `status` (or throws
// it) for `endpoint` and takes every other device's reminder.
const runWith = (endpoint, status, now = NOW) => {
  const original = console.error;
  console.error = () => {};
  return sendReminders({ store, now, send: async target => {
    if (target.endpoint !== endpoint) return 201;
    if (status instanceof Error) throw status;
    return status;
  } }).finally(() => { console.error = original; });
};

test("a run no push service accepted the reminder in leaves reminded_on as it was, and the next run in the window sends", { skip }, async () => {
  const { endpoint } = await remindable(J, "rls-test-retry");
  await owner.transaction([owner`UPDATE profiles SET reminded_on = ${daysAgo(1)}::date WHERE user_id = ${J}`]);
  for (const status of [503, 429, Object.assign(new Error("timed out"), { name: "TimeoutError" })]) {
    const summary = await runWith(endpoint, status);
    assert.ok(summary.retry >= 1, String(status));
    assert.equal(await remindedOn(J), daysAgo(1), "back to its earlier value after " + status);
    assert.equal((await deviceRow(endpoint)).failed_count, 0, String(status) + " doesn't count toward forgetting the device");
  }
  await runWith(endpoint, 201);
  assert.equal(await remindedOn(J), today, "the next run sent it");
  const sent = [];
  await sendReminders({ store, now: NOW, send: async target => { sent.push(target.endpoint); return 201; } });
  assert.ok(!sent.includes(endpoint), "and no later run that day sends again");
});

test("a release never undoes a later claim, and overlapping runs can't both claim an account", { skip }, async () => {
  await remindable(K, "rls-test-release");
  await owner.transaction([owner`UPDATE profiles SET reminded_on = ${daysAgo(-1)}::date WHERE user_id = ${K}`]);
  await store.releaseReminders([{ userId: K, day: today, previous: daysAgo(1) }]);
  assert.equal(await remindedOn(K), daysAgo(-1), "claimed for another day since: left alone");
  await owner.transaction([owner`UPDATE profiles SET reminded_on = ${today}::date WHERE user_id = ${K}`]);
  await store.releaseReminders([{ userId: K, day: today, previous: null }]);
  assert.equal(await remindedOn(K), null, "back to never reminded");
  const claims = await Promise.all([0, 1].map(() => store.claimReminders([{ userId: K, day: today }])));
  assert.deepEqual(claims.map(rows => rows.length).sort(), [0, 1], "one run claims it, the other gets nothing");
  const [row] = claims.find(rows => rows.length);
  assert.deepEqual([row.userId, row.previous, typeof row.enrolledAt], [K, null, "string"]);
});

test("refusals are counted on the device, a delivery resets them, and a device refused for a week is forgotten", { skip }, async () => {
  const device = await remindable(L, "rls-test-refused");
  const { endpoint } = device;
  await runWith(endpoint, 403);
  assert.deepEqual(await deviceRow(endpoint), { user_id: L, failed_count: 1, failed_since: NOW.getTime() });
  assert.equal(await remindedOn(L), null, "released: no push service accepted it");
  await runWith(endpoint, 400);
  assert.deepEqual(await deviceRow(endpoint), { user_id: L, failed_count: 2, failed_since: NOW.getTime() }, "the run's start stays");
  await runWith(endpoint, 201);
  assert.deepEqual(await deviceRow(endpoint), { user_id: L, failed_count: 0, failed_since: null }, "a delivery starts again");
  // Turning reminders on again with the device starts its count again too.
  await owner.transaction([owner`UPDATE push_subscriptions SET failed_count = 2, failed_since = now() WHERE endpoint = ${endpoint}`]);
  await remindWith(L, device);
  assert.equal((await deviceRow(endpoint)).failed_count, 0);
  // A refusal for a device that turned reminders on again since the run
  // claimed it isn't counted against the new subscription.
  await owner.transaction([owner`UPDATE profiles SET reminded_on = NULL WHERE user_id = ${L}`]);
  const [claimed] = await store.claimReminders([{ userId: L, day: today }]);
  await owner.transaction([owner`UPDATE push_subscriptions SET created_at = created_at + interval '1 second' WHERE endpoint = ${endpoint}`]);
  await store.recordDeliveries({ delivered: [], refused: [{ endpoint, enrolledAt: claimed.enrolledAt }], now: NOW, forgetAfter: { refusals: 3, days: 7 } });
  assert.equal((await deviceRow(endpoint)).failed_count, 0);
  // An account with a reminder hour but no device yet, which no removal may touch.
  await store.run(M, change({ op: "consent", version: CONSENT_VERSION }));
  await store.run(M, change({ op: "set-reminder", hour: 5, timeZone: "UTC" }));
  const hourOf = async userId => (await owner.transaction([owner`SELECT reminder_hour FROM profiles WHERE user_id = ${userId}`]))[0][0].reminder_hour;
  assert.equal(await hourOf(M), 5);
  const refuseAt = async (count, daysAgoFirst) => {
    const first = new Date(NOW.getTime() - daysAgoFirst * 86_400_000);
    await owner.transaction([owner`UPDATE push_subscriptions SET failed_count = ${count}, failed_since = ${first.toISOString()}::timestamptz WHERE endpoint = ${endpoint}`,
      owner`UPDATE profiles SET reminded_on = NULL WHERE user_id = ${L}`]);
    return runWith(endpoint, 400);
  };
  await refuseAt(2, 6.9);
  assert.equal((await deviceRow(endpoint)).failed_count, 3, "3 refusals inside 7 days keep the device");
  await refuseAt(1, 30);
  assert.equal((await deviceRow(endpoint)).failed_count, 2, "2 refusals over 30 days keep it");
  // Two refusals, the first 7 days ago: the third is one too many.
  const summary = await refuseAt(2, 7);
  assert.ok(summary.dropped >= 1);
  assert.equal(await deviceRow(endpoint), null, "forgotten");
  assert.equal(await hourOf(L), null, "its last device: reminders are off");
  assert.equal(await hourOf(M), 5, "an account that lost no device keeps its reminder hour");
  await store.removeDevices(["https://fcm.googleapis.com/fcm/send/none-" + tag]);
  assert.equal(await hourOf(M), 5, "and so it does when a subscription ends");
});

test("importing, deleting the data and deleting the account work as the app's role", { skip }, async () => {
  await store.run(C, change({ op: "consent", version: CONSENT_VERSION }));
  const imported = await store.run(C, change({ op: "import", log: { height: 180, entries: [{ date: daysAgo(5), weight: 90 }, { date: daysAgo(4), weight: 89.6, note: "moved in" }] } }));
  assert.equal(imported.imported, true);
  assert.equal(imported.log.entries.length, 2);
  const merged = await store.run(C, change({ op: "merge-import", batch: randomUUID(), source: "fitbit", entries: [{ date: daysAgo(6), weight: 90.4 }] }));
  assert.equal(merged.log.entries.length, 3);
  assert.equal(merged.log.imports.length, 1);
  await store.run(C, change({ op: "set-goal", goal: { weight: 85, startDate: daysAgo(5), startWeight: 90, rate: null, milestones: 5 } }));
  const replaced = await store.run(C, change({ op: "replace-goal", archiveId: randomUUID(), endedOn: daysAgo(1), goal: { weight: 84, startDate: daysAgo(1), startWeight: 89.6, rate: null, milestones: 5 } }));
  assert.equal(replaced.log.pastGoals.length, 1);
  const emptied = await store.run(C, change({ op: "delete-data", confirm: "delete" }));
  assert.deepEqual(emptied.log.entries, []);
  assert.deepEqual([emptied.log.goal, emptied.log.pastGoals], [null, []], "deleting the data deletes the past goals");
  // Kept again, for deleting the account.
  await store.run(C, change({ op: "consent", version: CONSENT_VERSION }));
  await store.run(C, change({ op: "set-goal", goal: { weight: 85, startDate: daysAgo(5), startWeight: 90, rate: null, milestones: 5 } }));
  await store.run(C, change({ op: "replace-goal", archiveId: randomUUID(), endedOn: daysAgo(1), goal: { weight: 84, startDate: daysAgo(1), startWeight: 89.6, rate: null, milestones: 5 } }));
  assert.equal(emptied.log.started, true);
  assert.equal(emptied.log.consent, null);
  await store.run(C, change({ op: "delete-account", confirm: "delete" }));
  const left = await owner.transaction(TABLES.map(table => owner.query("SELECT 1 FROM " + table + " WHERE user_id = $1", [C])));
  assert.deepEqual(left, TABLES.map(() => []), "no row for C in any table");
});
