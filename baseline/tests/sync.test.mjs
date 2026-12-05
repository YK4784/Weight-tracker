import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { outboxKeyFor, readOutbox, writeOutbox } from "../dist/account.mjs";
import { AuthSetupError } from "../dist/auth.mjs";
import { Refused, Unreachable, turnedDown } from "../dist/request.mjs";
import { GIVE_UP_AFTER, GIVE_UP_FAILURES, Outbox, failedRun, keptMessage, keptWhere, outboxLock, sentElsewhere, syncOutcome, syncProblemOf } from "../dist/sync.mjs";

const USER = "user_a";

// localStorage as account.test.mjs fakes it, counting every call. `fail`
// names the methods that throw, as storage that's full or blocked does.
class MemoryStorage {
  constructor() {
    this.items = new Map();
    this.calls = 0;
    this.fail = new Set();
  }
  touch(method) {
    this.calls++;
    if (this.fail.has(method)) throw new Error(method + " failed.");
  }
  get length() { return this.items.size; }
  key(index) { this.touch("key"); return [...this.items.keys()][index] ?? null; }
  getItem(key) { this.touch("getItem"); return this.items.has(key) ? this.items.get(key) : null; }
  setItem(key, value) { this.touch("setItem"); this.items.set(key, String(value)); }
  removeItem(key) { this.touch("removeItem"); this.items.delete(key); }
}

// An Outbox on its own storage. `blocked` makes reaching the storage throw,
// as reading localStorage does where the browser blocks it.
function outboxOn(storage = new MemoryStorage(), userId = USER) {
  const access = { blocked: false, reads: 0 };
  const outbox = new Outbox(() => {
    access.reads++;
    if (access.blocked) throw new DOMException("The operation is insecure.", "SecurityError");
    return storage;
  }, userId);
  return { outbox, storage, access };
}

const weighIn = (id, date = "2026-11-20") => ({ id, change: { op: "save-weight", date, weight: 80 } });
const append = item => items => [...items, item];
const ids = items => items.map(item => item.id);

// Every kind of failure sendLog rejects with, and none.
const FAILURES = {
  none: null,
  offline: new Unreachable(new Error("The browser is offline.")),
  "bad request": new Refused(400),
  "sign-in": new Refused(401),
  consent: new Refused(403),
  "not found": new Refused(404),
  timeout: new Refused(408),
  conflict: new Refused(409),
  "too large": new Refused(413),
  invalid: new Refused(422),
  "too many": new Refused(429),
  "server error": new Refused(500),
  "bad gateway": new Refused(502),
  unavailable: new Refused(503),
  "other account": new Error("The log's account isn't the one signed in."),
  "auth setup": new AuthSetupError("Sign-in isn't set up.")
};
const REPLY = { log: { entries: [] } };

test("sync.mjs reads nothing of the page and imports only the outbox's storage and the request errors", async () => {
  const source = await readFile(new URL("../dist/sync.mjs", import.meta.url), "utf8");
  assert.deepEqual([...source.matchAll(/^import .* from "([^"]+)";$/gm)].map(match => match[1]), ["./account.mjs", "./request.mjs"]);
  assert.doesNotMatch(source.replace(/\/\/.*$/gm, ""), /\b(document|window|localStorage|navigator)\b/);
  const app = await readFile(new URL("../dist/app.mjs", import.meta.url), "utf8");
  assert.match(app, /^import \{[^}]*\} from "\.\/sync\.mjs";$/m);
});

test("a change the server saved leaves the outbox, whether or not the user is waiting for it", () => {
  for (const fresh of [true, false]) assert.deepEqual(syncOutcome({ result: REPLY, fresh }), { kind: "saved", remove: true });
});

test("without the agreement to the policy, a change waits for it, ahead of every other branch", () => {
  for (const fresh of [true, false]) {
    assert.deepEqual(syncOutcome({ failure: FAILURES.consent, fresh }), { kind: "consent", remove: false });
  }
  // 403 is a 4xx, but it isn't turned down for good: the change waits.
  assert.equal(turnedDown(FAILURES.consent), false);
});

test("a change that had waited and is turned down is dropped, and the user told", () => {
  for (const name of ["bad request", "not found", "conflict", "too large", "invalid"]) {
    assert.deepEqual(syncOutcome({ failure: FAILURES[name], fresh: false }), { kind: "rejected", remove: true }, name);
  }
});

test("a change the user is waiting for that fails, for any reason but the connection, is undone with Try again", () => {
  // Turned down while fresh is "failed", not "rejected", so the user gets Try again.
  for (const name of ["bad request", "not found", "conflict", "too large", "invalid", "sign-in", "timeout", "too many", "server error", "bad gateway", "unavailable", "other account", "auth setup", "none"]) {
    assert.deepEqual(syncOutcome({ failure: FAILURES[name], fresh: true }), { kind: "failed", remove: true }, name);
  }
});

test("offline, a change stays and the outbox stops, even while the user waits for it", () => {
  for (const fresh of [true, false]) {
    assert.deepEqual(syncOutcome({ failure: FAILURES.offline, fresh }), { kind: "stop", remove: false, problem: "offline" });
  }
});

test("a change that had waited stops the outbox for a sign-in or a server failure, and stays", () => {
  assert.deepEqual(syncOutcome({ failure: FAILURES["sign-in"], fresh: false }), { kind: "stop", remove: false, problem: "sign-in" });
  for (const name of ["server error", "bad gateway", "unavailable", "timeout", "too many", "other account", "auth setup", "none"]) {
    assert.deepEqual(syncOutcome({ failure: FAILURES[name], fresh: false }), { kind: "stop", remove: false, problem: "server" }, name);
  }
});

// A change's run of server errors: `count` in a row, the first at START.
const START = Date.UTC(2026, 11, 14, 17);
const run = (count = GIVE_UP_FAILURES) => ({ count, since: START });
// The time once the run has gone on for GIVE_UP_AFTER, and a read after its start.
const LATER = START + GIVE_UP_AFTER;
const READ = START + 1;
const STOP = { kind: "stop", remove: false, problem: "server" };

test("the thresholds for a change the server keeps failing are five failures over an hour", () => {
  assert.equal(GIVE_UP_FAILURES, 5);
  assert.equal(GIVE_UP_AFTER, 3_600_000);
});

test("a server error starts a change's run or adds to it, and any other outcome ends it", () => {
  for (const name of ["server error", "bad gateway"]) {
    assert.deepEqual(failedRun(null, FAILURES[name], START), { count: 1, since: START }, name);
    assert.deepEqual(failedRun(run(3), FAILURES[name], LATER), { count: 4, since: START }, name);
  }
  // A 503 never counts and leaves the run as it was.
  assert.equal(failedRun(null, FAILURES.unavailable, LATER), null);
  assert.deepEqual(failedRun(run(3), FAILURES.unavailable, LATER), run(3));
  // Being offline or signed out, or any other outcome, never counts, and ends the run.
  for (const name of Object.keys(FAILURES).filter(name => !["server error", "bad gateway", "unavailable"].includes(name))) {
    assert.equal(failedRun(run(3), FAILURES[name], LATER), null, name);
    assert.equal(failedRun(null, FAILURES[name], LATER), null, name);
  }
});

test("a change the server keeps failing stays until all three thresholds are met", () => {
  for (const name of ["server error", "bad gateway"]) {
    const failure = FAILURES[name];
    // Below the count.
    assert.deepEqual(syncOutcome({ failure, failed: run(GIVE_UP_FAILURES - 1), readAt: LATER, now: LATER + GIVE_UP_AFTER }), STOP, name);
    // Below the hour.
    assert.deepEqual(syncOutcome({ failure, failed: run(GIVE_UP_FAILURES * 10), readAt: LATER - 2, now: LATER - 1 }), STOP, name);
    // Without a run at all, as an outbox saved before runs were kept.
    assert.deepEqual(syncOutcome({ failure, readAt: LATER, now: LATER }), STOP, name);
    // No read since the run began: the server may be down altogether, so the
    // outbox reads the log and asks again before dropping it.
    for (const readAt of [null, START - 1, START]) {
      assert.deepEqual(syncOutcome({ failure, failed: run(), readAt, now: LATER }), { ...STOP, unread: true }, `${name}, read at ${readAt}`);
    }
  }
});

test("once it has failed five times over an hour and the log was read since, it's dropped and the user told", () => {
  for (const name of ["server error", "bad gateway"]) {
    for (const [count, now] of [[GIVE_UP_FAILURES, LATER], [GIVE_UP_FAILURES * 20, LATER + GIVE_UP_AFTER]]) {
      assert.deepEqual(syncOutcome({ failure: FAILURES[name], failed: run(count), readAt: READ, now }), { kind: "rejected", remove: true }, name);
    }
  }
});

test("a 503, as the API answers when sign-in can't be checked, never drops a change that waited, however long its run", () => {
  // During an outage of Clerk's keys, one server can answer a read from its
  // cached keys while another answers the change with a 503.
  for (const [count, now] of [[GIVE_UP_FAILURES, LATER], [GIVE_UP_FAILURES * 20, LATER + GIVE_UP_AFTER]]) {
    const failed = failedRun(run(count), FAILURES.unavailable, now);
    for (const readAt of [null, READ]) {
      assert.deepEqual(syncOutcome({ failure: FAILURES.unavailable, failed, readAt, now }), { kind: "stop", remove: false, problem: "server" }, `${count}, read at ${readAt}`);
    }
  }
  // A change the user is waiting for is undone with Try again, as for any other server error.
  assert.deepEqual(syncOutcome({ failure: FAILURES.unavailable, fresh: true }), { kind: "failed", remove: true });
});

test("a long run of server errors changes nothing for any other outcome", () => {
  const failed = run(GIVE_UP_FAILURES * 20);
  const now = LATER + GIVE_UP_AFTER;
  // A change the user is waiting for fails as before, with Try again.
  for (const name of ["server error", "bad gateway"]) {
    assert.deepEqual(syncOutcome({ failure: FAILURES[name], fresh: true, failed, readAt: READ, now }), { kind: "failed", remove: true }, name);
  }
  // A 422, as the server answers a change the database turned down, is dropped as other 4xx are.
  assert.deepEqual(syncOutcome({ failure: FAILURES.invalid, failed, readAt: READ, now }), { kind: "rejected", remove: true });
  // Offline, signed out, without the agreement, and other failures still wait.
  for (const fresh of [true, false]) {
    assert.deepEqual(syncOutcome({ failure: FAILURES.offline, fresh, failed, readAt: READ, now }), { kind: "stop", remove: false, problem: "offline" });
    assert.deepEqual(syncOutcome({ failure: FAILURES.consent, fresh, failed, readAt: READ, now }), { kind: "consent", remove: false });
  }
  assert.deepEqual(syncOutcome({ failure: FAILURES["sign-in"], failed, readAt: READ, now }), { kind: "stop", remove: false, problem: "sign-in" });
  for (const name of ["timeout", "too many", "other account", "auth setup"]) {
    assert.deepEqual(syncOutcome({ failure: FAILURES[name], failed, readAt: READ, now }), STOP, name);
  }
  assert.deepEqual(syncOutcome({ result: REPLY, failed, readAt: READ, now }), { kind: "saved", remove: true });
});

test("a change leaves the outbox exactly when the sync loop always removed it", () => {
  for (const [name, failure] of Object.entries(FAILURES)) {
    for (const result of [null, REPLY]) {
      if (result && failure) continue; // A request either answers or fails.
      for (const fresh of [true, false]) {
        const outcome = syncOutcome({ result, failure, fresh });
        if (outcome.kind === "consent") continue; // It waits before this condition.
        const before = Boolean(result || turnedDown(failure) || fresh && !(failure instanceof Unreachable));
        assert.equal(outcome.remove, before, `${name}, ${result ? "a reply" : "no reply"}, fresh: ${fresh}`);
      }
    }
  }
});

test("syncProblemOf says why the outbox stopped", () => {
  assert.equal(syncProblemOf(FAILURES.offline), "offline");
  assert.equal(syncProblemOf(new Unreachable(new Error("No session token."))), "offline");
  assert.equal(syncProblemOf(FAILURES["sign-in"]), "sign-in");
  for (const name of ["server error", "bad gateway", "unavailable", "timeout", "too many", "consent", "bad request", "other account", "auth setup", "none"]) {
    assert.equal(syncProblemOf(FAILURES[name]), "server", name);
  }
  // The API answers 503 when Clerk's signing keys can't be fetched: that's the
  // server's problem, retried like any other, never a reason to sign in again.
  assert.equal(syncProblemOf(new Refused(503)), "server");
});

test("edits keep the order the changes were made in and are written to storage", () => {
  const { outbox, storage } = outboxOn();
  assert.equal(outbox.length, 0);
  outbox.edit(append(weighIn("1")));
  outbox.edit(append(weighIn("2", "2026-11-21")));
  outbox.edit(items => [weighIn("0", "2026-11-19"), ...items]);
  assert.deepEqual(ids(outbox.items), ["0", "1", "2"]);
  assert.equal(outbox.length, 3);
  assert.deepEqual(readOutbox(storage, USER), outbox.items);
  outbox.edit(items => items.filter(item => item.id !== "1"));
  assert.deepEqual(ids(readOutbox(storage, USER)), ["0", "2"]);
  assert.equal(outbox.inPage, false);
});

test("load and edit see what another tab wrote", () => {
  const { outbox, storage } = outboxOn();
  outbox.edit(append(weighIn("1")));
  // Another tab sends the first change and adds one of its own.
  writeOutbox(storage, USER, [weighIn("2", "2026-11-21")]);
  outbox.load();
  assert.deepEqual(ids(outbox.items), ["2"]);
  writeOutbox(storage, USER, [weighIn("2", "2026-11-21"), weighIn("3", "2026-11-22")]);
  outbox.edit(append(weighIn("4", "2026-11-23")));
  assert.deepEqual(ids(outbox.items), ["2", "3", "4"]);
  assert.deepEqual(ids(readOutbox(storage, USER)), ["2", "3", "4"]);
});

test("each user's outbox is their own", () => {
  const storage = new MemoryStorage();
  outboxOn(storage, "user_a").outbox.edit(append(weighIn("1")));
  const { outbox } = outboxOn(storage, "user_b");
  outbox.load();
  assert.deepEqual(outbox.items, []);
  outbox.edit(append(weighIn("2")));
  assert.deepEqual(ids(readOutbox(storage, "user_a")), ["1"]);
  assert.deepEqual(ids(readOutbox(storage, "user_b")), ["2"]);
});

test("a write that fails keeps the edit in the page, and storage is left alone from then on", () => {
  const { outbox, storage, access } = outboxOn();
  outbox.edit(append(weighIn("1")));
  storage.fail.add("setItem");
  outbox.edit(append(weighIn("2", "2026-11-21")));
  assert.equal(outbox.inPage, true);
  assert.deepEqual(ids(outbox.items), ["1", "2"]);
  // Storage works again and another tab writes there, but this page no longer reads it.
  storage.fail.clear();
  writeOutbox(storage, USER, [weighIn("9", "2026-11-29")]);
  const [calls, reads] = [storage.calls, access.reads];
  outbox.load();
  outbox.edit(append(weighIn("3", "2026-11-22")));
  outbox.persist();
  assert.deepEqual(ids(outbox.items), ["1", "2", "3"]);
  assert.equal(storage.calls, calls);
  assert.equal(access.reads, reads);
  assert.deepEqual(ids(readOutbox(storage, USER)), ["9"]);
});

test("storage that can't be read or written keeps the edit in the page", () => {
  const { outbox, storage } = outboxOn();
  outbox.edit(append(weighIn("1")));
  storage.fail.add("getItem").add("setItem").add("removeItem");
  outbox.edit(append(weighIn("2", "2026-11-21")));
  assert.equal(outbox.inPage, true);
  assert.deepEqual(ids(outbox.items), ["1", "2"]);
});

test("blocked storage keeps the outbox in the page, from a load or an edit", () => {
  const loaded = outboxOn();
  loaded.access.blocked = true;
  loaded.outbox.load();
  assert.equal(loaded.outbox.inPage, true);
  assert.deepEqual(loaded.outbox.items, []);
  loaded.outbox.edit(append(weighIn("1")));
  assert.deepEqual(ids(loaded.outbox.items), ["1"]);

  const edited = outboxOn();
  edited.outbox.edit(append(weighIn("1")));
  edited.access.blocked = true;
  edited.outbox.edit(append(weighIn("2", "2026-11-21")));
  assert.equal(edited.outbox.inPage, true);
  assert.deepEqual(ids(edited.outbox.items), ["1", "2"]);
  // Unblocked, it still doesn't go back to storage on its own.
  edited.access.blocked = false;
  const reads = edited.access.reads;
  edited.outbox.load();
  edited.outbox.edit(append(weighIn("3", "2026-11-22")));
  assert.equal(edited.access.reads, reads);
  assert.deepEqual(ids(readOutbox(edited.storage, USER)), ["1"]);
});

test("persist writes the page's changes back, as after a sign-out that failed", () => {
  const { outbox, storage } = outboxOn();
  outbox.edit(append(weighIn("1")));
  outbox.edit(append(weighIn("2", "2026-11-21")));
  // The sign-out removed every outbox from the device first.
  storage.removeItem(outboxKeyFor(USER));
  outbox.persist();
  assert.deepEqual(ids(readOutbox(storage, USER)), ["1", "2"]);
  assert.equal(outbox.inPage, false);
  storage.removeItem(outboxKeyFor(USER));
  storage.fail.add("setItem");
  outbox.persist();
  assert.equal(outbox.inPage, true);
  assert.deepEqual(ids(outbox.items), ["1", "2"]);
});

test("released as its log closes, an outbox in the page leaves storage without what it sent since, and with what it holds or another tab added", () => {
  const { outbox, storage } = outboxOn();
  outbox.edit(append(weighIn("1")));
  outbox.edit(append(weighIn("2", "2026-11-21")));
  storage.fail.add("setItem");
  outbox.edit(append(weighIn("3", "2026-11-22")));
  assert.equal(outbox.inPage, true);
  // The page sends 1, then storage works again and another tab adds 9.
  outbox.edit(items => items.filter(item => item.id !== "1"));
  storage.fail.clear();
  writeOutbox(storage, USER, [weighIn("1"), weighIn("2", "2026-11-21"), weighIn("9", "2026-11-29")]);
  // 3 was only ever in the page, so it can't be kept.
  assert.equal(outbox.release(), 1);
  assert.deepEqual(ids(readOutbox(storage, USER)), ["2", "9"]);
  // Released again, there's nothing to put right, so nothing is written.
  storage.fail.add("setItem").add("removeItem");
  assert.equal(outbox.release(), 1);
  assert.deepEqual(ids(readOutbox(storage, USER)), ["2", "9"]);
});

test("released, an outbox in storage keeps everything, and one whose storage can't be put right loses its copy", () => {
  const working = outboxOn();
  working.outbox.edit(append(weighIn("1")));
  assert.equal(working.outbox.release(), 0);
  assert.deepEqual(ids(readOutbox(working.storage, USER)), ["1"]);

  const full = outboxOn();
  full.outbox.edit(append(weighIn("1")));
  full.storage.fail.add("setItem");
  full.outbox.edit(append(weighIn("2", "2026-11-21")));
  full.outbox.edit(items => items.filter(item => item.id !== "1"));
  // Another tab adds 9, and storage is still full when the log closes, so
  // nothing can be kept: 2, only in the page, and 9, whose copy had to go.
  full.storage.fail.clear();
  writeOutbox(full.storage, USER, [weighIn("1"), weighIn("9", "2026-11-29")]);
  full.storage.fail.add("setItem");
  assert.equal(full.outbox.release(), 2);
  assert.equal(full.storage.getItem(outboxKeyFor(USER)), null);

  // Storage that has room once the old copy is removed keeps what's still waiting.
  const tight = outboxOn();
  tight.outbox.edit(append(weighIn("1")));
  tight.storage.fail.add("setItem");
  tight.outbox.edit(append(weighIn("2", "2026-11-21")));
  tight.outbox.edit(items => items.filter(item => item.id !== "1"));
  tight.storage.fail.clear();
  writeOutbox(tight.storage, USER, [weighIn("1"), weighIn("9", "2026-11-29")]);
  tight.storage.fail.add("setItem");
  const removeItem = tight.storage.removeItem.bind(tight.storage);
  tight.storage.removeItem = key => { removeItem(key); tight.storage.fail.clear(); };
  assert.equal(tight.outbox.release(), 1);
  assert.deepEqual(ids(readOutbox(tight.storage, USER)), ["9"]);

  const blocked = outboxOn();
  blocked.outbox.edit(append(weighIn("1")));
  blocked.access.blocked = true;
  blocked.outbox.edit(append(weighIn("2", "2026-11-21")));
  assert.equal(blocked.outbox.release(), 2);
});

test("starting over empties the outbox and goes back to storage, for the next user or none", () => {
  const { outbox, storage } = outboxOn();
  writeOutbox(storage, "user_b", [weighIn("b1")]);
  outbox.edit(append(weighIn("1")));
  storage.fail.add("setItem");
  outbox.edit(append(weighIn("2", "2026-11-21")));
  assert.equal(outbox.inPage, true);
  storage.fail.clear();

  outbox.reset("user_b");
  assert.equal(outbox.inPage, false);
  assert.deepEqual(outbox.items, []);
  outbox.load();
  assert.deepEqual(ids(outbox.items), ["b1"]);
  outbox.edit(append(weighIn("b2", "2026-11-21")));
  assert.deepEqual(ids(readOutbox(storage, "user_b")), ["b1", "b2"]);

  // The log closed: no one's outbox is read.
  outbox.reset();
  assert.equal(outbox.userId, null);
  outbox.load();
  assert.deepEqual(outbox.items, []);
  assert.deepEqual(ids(readOutbox(storage, USER)), ["1"]);
});

test("each user's outbox has its own lock, so tabs take turns only over the same outbox", () => {
  assert.equal(outboxLock("user_a"), "baseline.outbox:user_a");
  assert.notEqual(outboxLock("user_a"), outboxLock("user_b"));
});

test("sentElsewhere finds the changes this page knew of that another tab took out of the outbox", () => {
  const items = [weighIn("2"), weighIn("4", "2026-11-22")];
  assert.deepEqual(sentElsewhere(new Map([["1", {}], ["2", {}], ["3", {}]]).keys(), items), ["1", "3"]);
  assert.deepEqual(sentElsewhere(["2", "4"], items), []);
  assert.deepEqual(sentElsewhere([], items), []);
  assert.deepEqual(sentElsewhere(["1", "2"], []), ["1", "2"]);
});

test("keptMessage says why a change saved on this device hasn't synced yet", () => {
  assert.equal(keptMessage("offline"), "Saved on this device. It’ll sync when you’re back online.");
  assert.equal(keptMessage("consent"), "Saved on this device. It’ll sync once you agree to the health data policy.");
  assert.equal(keptMessage("tab"), "Saved on this device. It’ll sync once another Baseline tab has finished syncing.");
  for (const reason of ["server", "sign-in", null]) {
    assert.equal(keptMessage(reason), "Saved on this device. It’ll sync once Baseline can reach your account.", String(reason));
  }
});

test("with storage blocked, keptMessage says the change is kept only in this tab, with the same reason it hasn't synced", () => {
  const first = "Kept in this tab only, because this browser won’t let Baseline save on this device. Keep the tab open.";
  assert.equal(keptMessage("offline", { inPage: true }), first + " It’ll sync when you’re back online.");
  assert.equal(keptMessage("consent", { inPage: true }), first + " It’ll sync once you agree to the health data policy.");
  assert.equal(keptMessage("tab", { inPage: true }), first + " It’ll sync once another Baseline tab has finished syncing.");
  for (const reason of ["server", "sign-in", null]) {
    assert.equal(keptMessage(reason, { inPage: true }), first + " It’ll sync once Baseline can reach your account.", String(reason));
  }
  for (const reason of ["offline", "consent", "tab", "server", "sign-in", null]) {
    assert.equal(keptMessage(reason, { inPage: false }), keptMessage(reason), String(reason));
    assert.doesNotMatch(keptMessage(reason, { inPage: true }), /^Saved on this device/, String(reason));
  }
});

test("keptWhere starts the waiting line with where the changes are kept, following the outbox back to storage", () => {
  assert.equal(keptWhere(), "Saved on this device");
  assert.equal(keptWhere({ inPage: false }), "Saved on this device");
  assert.equal(keptWhere({ inPage: true }), "Kept in this tab only");

  const { outbox, access } = outboxOn();
  outbox.edit(append(weighIn("1")));
  assert.equal(keptWhere(outbox), "Saved on this device");
  access.blocked = true;
  outbox.edit(append(weighIn("2", "2026-11-21")));
  assert.equal(keptWhere(outbox), "Kept in this tab only");
  assert.match(keptMessage("offline", outbox), /^Kept in this tab only/);
  // Storage works again for the next log.
  access.blocked = false;
  outbox.reset(USER);
  assert.equal(keptWhere(outbox), "Saved on this device");
  assert.equal(keptMessage("offline", outbox), "Saved on this device. It’ll sync when you’re back online.");
});
