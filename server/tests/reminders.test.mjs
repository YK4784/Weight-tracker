import assert from "node:assert/strict";
import test from "node:test";
import { CATCH_UP_HOURS, FORGET_AFTER, MESSAGE, REFUSED, dueReminders, isScheduleRun, localTime, sendReminders } from "../reminders.mjs";

const at = iso => new Date(iso);
const account = (hour, timeZone, remindedOn = null, userId = "user_1") => ({ userId, hour, timeZone, remindedOn });

test("local time follows each time zone, with daylight saving and half hours", () => {
  assert.deepEqual(localTime(at("2026-11-22T07:30:00Z"), "Europe/London"), { date: "2026-11-22", hour: 7, seconds: 7.5 * 3600 });
  assert.deepEqual(localTime(at("2026-07-01T07:30:00Z"), "Europe/London").hour, 8, "British Summer Time");
  assert.deepEqual(localTime(at("2026-11-22T03:10:00Z"), "America/New_York"), { date: "2026-11-21", hour: 22, seconds: 22 * 3600 + 600 });
  assert.deepEqual(localTime(at("2026-11-22T03:00:00Z"), "Asia/Kolkata"), { date: "2026-11-22", hour: 8, seconds: 8.5 * 3600 });
  assert.equal(localTime(at("2026-11-22T00:00:00Z"), "UTC").hour, 0, "midnight is hour 0, not 24");
});

test("an account is due at its reminder hour and for a while after, once a day", () => {
  const due = (hour, now, remindedOn) => dueReminders([account(hour, "Europe/London", remindedOn)], at(now));
  assert.deepEqual(due(8, "2026-11-22T08:05:00Z"), [{ userId: "user_1", day: "2026-11-22", ttl: 86_400 - (8 * 3600 + 300) }]);
  assert.equal(due(8, "2026-11-22T07:59:00Z").length, 0, "not before");
  assert.equal(due(8, "2026-11-22T10:10:00Z").length, 1, "a missed run is caught up");
  assert.equal(due(8, "2026-11-22T" + String(8 + CATCH_UP_HOURS).padStart(2, "0") + ":00:00Z").length, 0, "but not all day");
  assert.equal(due(8, "2026-11-22T08:05:00Z", "2026-11-22").length, 0, "already reminded today");
  assert.equal(due(8, "2026-11-22T08:05:00Z", "2026-11-21").length, 1, "reminded yesterday");
  assert.equal(due(23, "2026-11-23T00:30:00Z").length, 0, "a late reminder never spills into the next day");
});

test("each account is due by its own clock, and a bad time zone is skipped", () => {
  const now = at("2026-11-22T13:15:00Z");
  const accounts = [account(8, "America/New_York", null, "a"), account(13, "Europe/London", null, "b"), account(18, "Asia/Kolkata", null, "c"), account(8, "Not/AZone", null, "d")];
  assert.deepEqual(dueReminders(accounts, now).map(item => [item.userId, item.day]), [["a", "2026-11-22"], ["b", "2026-11-22"], ["c", "2026-11-22"]]);
  // 2 a.m. doesn't happen in New York on 8 March 2026; 3 a.m. still counts.
  assert.equal(dueReminders([account(2, "America/New_York")], at("2026-03-08T07:05:00Z")).length, 1);
});

test("only Vercel's schedule runs are accepted", () => {
  const request = headers => new Request("https://baseline.test/api/remind", { method: "POST", headers });
  const run = { "ce-specversion": "1.0", "ce-type": "com.vercel.schedule.v1beta", "ce-id": "run_1" };
  assert.equal(isScheduleRun(request(run)), true);
  assert.equal(isScheduleRun(request({ ...run, "ce-type": "com.example" })), false);
  assert.equal(isScheduleRun(request({ "ce-specversion": "1.0", "ce-type": "com.vercel.schedule.v1beta" })), false);
  assert.equal(isScheduleRun(request({})), false);
});

// Keeps its accounts and devices as the real store does, so runs can follow
// one another: claiming sets remindedOn and hands back the earlier one,
// releasing puts it back only while it's still the claimed day, and refusals
// are counted on each device, which is forgotten as forgetAfter says (the
// real store's SQL for that is tested in rls.test.mjs).
function fakeStore(accounts, devices) {
  const calls = { claimed: null, removed: null, released: null, recorded: null };
  devices = devices.map(device => ({ failedCount: 0, failedSince: null, enrolledAt: "enrolled", ...device }));
  return {
    calls,
    accounts,
    devices,
    reminderAccounts: async () => accounts.filter(item => devices.some(device => device.userId === item.userId)).map(item => ({ ...item })),
    claimReminders: async due => {
      calls.claimed = due;
      const claimed = new Map();
      for (const item of due) {
        const held = accounts.find(entry => entry.userId === item.userId);
        if (!held || held.remindedOn === item.day) continue;
        claimed.set(item.userId, held.remindedOn);
        held.remindedOn = item.day;
      }
      return devices.filter(device => claimed.has(device.userId)).map(device => ({ ...device, previous: claimed.get(device.userId) }));
    },
    releaseReminders: async items => {
      calls.released = items;
      for (const item of items) {
        const held = accounts.find(entry => entry.userId === item.userId);
        if (held?.remindedOn === item.day) held.remindedOn = item.previous;
      }
    },
    recordDeliveries: async ({ delivered, refused, now, forgetAfter }) => {
      calls.recorded = { delivered, refused, forgetAfter };
      for (const device of devices) {
        if (delivered.includes(device.endpoint)) Object.assign(device, { failedCount: 0, failedSince: null });
        if (refused.some(item => item.endpoint === device.endpoint && item.enrolledAt === device.enrolledAt)) {
          Object.assign(device, { failedCount: device.failedCount + 1, failedSince: device.failedSince ?? now.getTime() });
        }
      }
      const worn = devices.filter(device => refused.some(item => item.endpoint === device.endpoint) &&
        device.failedCount >= forgetAfter.refusals && now.getTime() - device.failedSince >= forgetAfter.days * 86_400_000);
      devices.splice(0, devices.length, ...devices.filter(device => !worn.includes(device)));
      return worn.length;
    },
    removeDevices: async endpoints => {
      calls.removed = endpoints;
      devices.splice(0, devices.length, ...devices.filter(device => !endpoints.includes(device.endpoint)));
    }
  };
}

// Runs sendReminders with console.error silenced, returning its summary and what it logged.
async function quietly(options) {
  const lines = [];
  const original = console.error;
  console.error = (...args) => lines.push(args.map(String).join(" "));
  try {
    return { summary: await sendReminders(options), lines };
  } finally {
    console.error = original;
  }
}

test("a run sends to each device of the accounts it claims, and forgets ended subscriptions", async () => {
  const devices = [
    { userId: "a", endpoint: "https://fcm.googleapis.com/1" }, { userId: "a", endpoint: "https://web.push.apple.com/2" },
    { userId: "b", endpoint: "https://fcm.googleapis.com/3" }, { userId: "b", endpoint: "https://fcm.googleapis.com/4" }
  ];
  const store = fakeStore([account(8, "UTC", null, "a"), account(8, "UTC", null, "b"), account(9, "UTC", null, "c")], devices);
  const sent = [];
  const replies = { 1: 201, 2: 410, 3: 404, 4: 500 };
  const original = console.error;
  console.error = () => {};
  let summary;
  try {
    summary = await sendReminders({ store, now: at("2026-11-22T08:10:00Z"), send: async (device, message, options) => {
      sent.push([device.endpoint, message, options]);
      return replies[device.endpoint.at(-1)];
    } });
  } finally {
    console.error = original;
  }
  assert.deepEqual(store.calls.claimed.map(item => item.userId), ["a", "b"], "c isn't due until 9");
  assert.deepEqual(sent[0], ["https://fcm.googleapis.com/1", MESSAGE, { ttl: 16 * 3600 - 600, topic: "weigh-in" }]);
  assert.deepEqual(summary, { due: 2, sent: 1, gone: 2, failed: 1, retry: 1, dropped: 0 });
  assert.deepEqual(store.calls.removed, ["https://web.push.apple.com/2", "https://fcm.googleapis.com/3"]);
  assert.deepEqual(store.calls.released, [{ userId: "b", day: "2026-11-22", previous: null }], "no device of b's took it, so b is tried again");
  assert.deepEqual(store.calls.recorded.delivered, ["https://fcm.googleapis.com/1"]);
  assert.deepEqual(store.calls.recorded.refused, [], "neither 404, 410 nor 500 counts as a refusal");
});

test("a run with nobody due claims nothing, and a send that throws counts as failed", async () => {
  const quiet = fakeStore([account(8, "UTC")], []);
  assert.deepEqual(await sendReminders({ store: quiet, now: at("2026-11-22T05:00:00Z"), send: async () => 201 }), { due: 0, sent: 0, gone: 0, failed: 0, retry: 0, dropped: 0 });
  assert.equal(quiet.calls.claimed, null);
  const store = fakeStore([account(8, "UTC")], [{ userId: "user_1", endpoint: "https://fcm.googleapis.com/1" }]);
  const original = console.error;
  console.error = () => {};
  try {
    assert.deepEqual(await sendReminders({ store, now: at("2026-11-22T08:00:00Z"), send: async () => { throw new Error("timed out"); } }), { due: 1, sent: 0, gone: 0, failed: 1, retry: 1, dropped: 0 });
  } finally {
    console.error = original;
  }
  assert.equal(store.calls.removed, null);
});

test("a failed reminder is logged by its status or kind of error, never by its device or account", async () => {
  const store = fakeStore([account(8, "UTC", null, "user_secret")], [
    { userId: "user_secret", endpoint: "https://fcm.googleapis.com/fcm/send/device-secret-1" },
    { userId: "user_secret", endpoint: "https://fcm.googleapis.com/fcm/send/device-secret-2" }
  ]);
  const lines = [];
  const original = console.error;
  console.error = (...args) => lines.push(args.map(String).join(" "));
  try {
    await sendReminders({ store, now: at("2026-11-22T08:00:00Z"), send: async device => {
      if (device.endpoint.endsWith("1")) return 500;
      throw Object.assign(new Error("fetch failed for " + device.endpoint), { code: "UND_ERR_CONNECT_TIMEOUT" });
    } });
  } finally {
    console.error = original;
  }
  assert.deepEqual(lines, ["A reminder couldn't be sent: 500", "A reminder couldn't be sent: Error UND_ERR_CONNECT_TIMEOUT"]);
});

test("an account no push service accepted the reminder for is released, and the next run in its window sends again", async () => {
  const store = fakeStore([account(8, "UTC", "2026-11-21", "a")], [
    { userId: "a", endpoint: "https://fcm.googleapis.com/1" }, { userId: "a", endpoint: "https://fcm.googleapis.com/2" },
    { userId: "a", endpoint: "https://fcm.googleapis.com/3" }
  ]);
  // A 5xx, a 429 and a thrown error: nothing delivered.
  const failing = async device => {
    const last = device.endpoint.at(-1);
    if (last === "3") throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    return last === "1" ? 503 : 429;
  };
  const first = await quietly({ store, send: failing, now: at("2026-11-22T08:05:00Z") });
  assert.deepEqual(first.summary, { due: 1, sent: 0, gone: 0, failed: 3, retry: 1, dropped: 0 });
  assert.deepEqual(store.calls.released, [{ userId: "a", day: "2026-11-22", previous: "2026-11-21" }]);
  assert.equal(store.accounts[0].remindedOn, "2026-11-21", "back to its earlier value");
  assert.equal(store.calls.recorded, null, "429, 5xx and errors neither count toward forgetting a device nor reset the count");
  assert.equal(store.devices.length, 3);
  const sent = [];
  const second = await sendReminders({ store, now: at("2026-11-22T09:05:00Z"), send: async device => { sent.push(device.endpoint); return 201; } });
  assert.deepEqual(second, { due: 1, sent: 3, gone: 0, failed: 0, retry: 0, dropped: 0 });
  assert.equal(store.accounts[0].remindedOn, "2026-11-22");
  const third = await sendReminders({ store, now: at("2026-11-22T10:05:00Z"), send: async () => 201 });
  assert.equal(third.due, 0, "one delivered reminder a day");
});

test("one device taking the reminder keeps the account claimed for the day", async () => {
  const store = fakeStore([account(8, "UTC", null, "a")], [
    { userId: "a", endpoint: "https://fcm.googleapis.com/1" }, { userId: "a", endpoint: "https://fcm.googleapis.com/2" }
  ]);
  const { summary } = await quietly({ store, now: at("2026-11-22T08:05:00Z"), send: async device => device.endpoint.endsWith("1") ? 201 : 500 });
  assert.deepEqual(summary, { due: 1, sent: 1, gone: 0, failed: 1, retry: 0, dropped: 0 });
  assert.equal(store.calls.released, null);
  assert.equal(store.accounts[0].remindedOn, "2026-11-22");
  assert.equal((await sendReminders({ store, now: at("2026-11-22T09:05:00Z"), send: async () => 201 })).due, 0, "no later run that day sends again");
});

test("a release never undoes a claim made after it", async () => {
  const store = fakeStore([account(8, "UTC", "2026-11-21", "a")], [{ userId: "a", endpoint: "https://fcm.googleapis.com/1" }]);
  // While this run's send fails, the account is claimed for another day
  // (standing in for a later claim): the release must leave that alone.
  await quietly({ store, now: at("2026-11-22T08:05:00Z"), send: async () => {
    store.accounts[0].remindedOn = "2026-11-23";
    return 500;
  } });
  assert.equal(store.calls.released.length, 1);
  assert.equal(store.accounts[0].remindedOn, "2026-11-23");
});

test("a device is forgotten after 3 refusals over 7 days, and only 400 and 403 are refusals", () => {
  assert.deepEqual(FORGET_AFTER, { refusals: 3, days: 7 });
  assert.deepEqual(REFUSED, [400, 403]);
});

test("400 and 403 count toward forgetting a device, and nothing else does", async () => {
  const statuses = { 1: 400, 2: 403, 3: 401, 4: 413, 5: 429, 6: 500, 7: 502 };
  const endpoints = Object.keys(statuses).map(key => "https://fcm.googleapis.com/" + key);
  const store = fakeStore([account(8, "UTC", null, "a")], [...endpoints, "https://fcm.googleapis.com/8"].map(endpoint => ({ userId: "a", endpoint })));
  const send = async device => {
    const key = device.endpoint.at(-1);
    if (key === "8") throw new Error("network");
    return statuses[key];
  };
  const { summary, lines } = await quietly({ store, send, now: at("2026-11-22T08:05:00Z") });
  assert.deepEqual(summary, { due: 1, sent: 0, gone: 0, failed: 8, retry: 1, dropped: 0 });
  assert.deepEqual(store.calls.recorded, { delivered: [], refused: endpoints.slice(0, 2).map(endpoint => ({ endpoint, enrolledAt: "enrolled" })), forgetAfter: FORGET_AFTER });
  assert.deepEqual(store.devices.map(device => device.failedCount), [1, 1, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(lines.slice(0, 2), ["A reminder couldn't be sent: 400", "A reminder couldn't be sent: 403"], "the status only");
});

test("a device turned down for a week is forgotten, and reminders go off when it was the last one", async () => {
  const day = 86_400_000;
  const store = fakeStore([account(8, "UTC", null, "a"), account(8, "UTC", null, "b")], [
    { userId: "a", endpoint: "https://fcm.googleapis.com/a1" }, { userId: "a", endpoint: "https://fcm.googleapis.com/a2" },
    { userId: "b", endpoint: "https://fcm.googleapis.com/b1" }
  ]);
  // a1 and b1, b's only device, are always turned down; a2 always delivers.
  const send = async device => device.endpoint.endsWith("a2") ? 201 : 403;
  const start = at("2026-11-22T08:05:00Z").getTime();
  const run = days => quietly({ store, send, now: new Date(start + days * day) });
  await run(0);
  assert.deepEqual(store.devices.map(device => [device.endpoint.split("/").at(-1), device.failedCount]), [["a1", 1], ["a2", 0], ["b1", 1]]);
  assert.equal(store.devices[0].failedSince, start);
  await run(3);
  await run(6);
  assert.equal(store.devices.length, 3, "3 refusals inside 7 days keep the device");
  const { summary } = await run(7);
  assert.deepEqual(summary, { due: 2, sent: 1, gone: 0, failed: 2, retry: 1, dropped: 2 });
  assert.equal(store.calls.removed, null, "forgotten by recordDeliveries, which also turns off reminders for b (see rls.test.mjs)");
  assert.deepEqual(store.devices.map(device => device.endpoint.split("/").at(-1)), ["a2"]);

  // A delivery in between starts the count again.
  const reset = fakeStore([account(8, "UTC", null, "c")], [{ userId: "c", endpoint: "https://fcm.googleapis.com/c1", failedCount: 2, failedSince: start - 10 * day }]);
  await sendReminders({ store: reset, now: new Date(start), send: async () => 201 });
  assert.deepEqual(reset.calls.recorded, { delivered: ["https://fcm.googleapis.com/c1"], refused: [], forgetAfter: FORGET_AFTER });
  assert.deepEqual([reset.devices[0].failedCount, reset.devices[0].failedSince], [0, null]);
  await quietly({ store: reset, now: new Date(start + 8 * day), send: async () => 400 });
  assert.equal(reset.devices.length, 1, "one refusal after the delivery isn't enough");
});

test("refusals are recorded before an account is released, so a run that claims it next sees them", async () => {
  const order = [];
  const store = fakeStore([account(8, "UTC", null, "a")], [{ userId: "a", endpoint: "https://fcm.googleapis.com/1" }]);
  const record = store.recordDeliveries;
  const release = store.releaseReminders;
  store.recordDeliveries = async options => { order.push("record"); return record(options); };
  store.releaseReminders = async items => { order.push("release"); return release(items); };
  await quietly({ store, now: at("2026-11-22T08:05:00Z"), send: async () => 400 });
  assert.deepEqual(order, ["record", "release"]);
});

test("a database error while recording outcomes still releases the accounts nobody reached, and removes ended devices, then fails the run", async () => {
  const store = fakeStore([account(8, "UTC", "2026-11-21", "a"), account(8, "UTC", null, "b")], [
    { userId: "a", endpoint: "https://fcm.googleapis.com/a1" }, { userId: "a", endpoint: "https://fcm.googleapis.com/a2" },
    { userId: "b", endpoint: "https://fcm.googleapis.com/b1" }
  ]);
  const order = [];
  store.recordDeliveries = async () => { order.push("record"); throw Object.assign(new Error("deadlock"), { code: "40P01" }); };
  const remove = store.removeDevices;
  store.removeDevices = async endpoints => { order.push("remove"); return remove(endpoints); };
  const release = store.releaseReminders;
  store.releaseReminders = async items => { order.push("release"); return release(items); };
  const replies = { a1: 400, a2: 410, b1: 201 };
  const original = console.error;
  console.error = () => {};
  try {
    await assert.rejects(sendReminders({ store, now: at("2026-11-22T08:05:00Z"), send: async device => replies[device.endpoint.split("/").at(-1)] }),
      error => error.code === "40P01");
  } finally {
    console.error = original;
  }
  assert.deepEqual(order, ["record", "remove", "release"], "ended devices go before the account is open again");
  assert.deepEqual(store.calls.released, [{ userId: "a", day: "2026-11-22", previous: "2026-11-21" }], "b was reached and stays claimed");
  assert.deepEqual(store.accounts.map(item => item.remindedOn), ["2026-11-21", "2026-11-22"]);
  assert.deepEqual(store.calls.removed, ["https://fcm.googleapis.com/a2"]);
});

test("when releasing fails too, the run fails with the first error; a release that fails alone fails the run", async () => {
  const run = async (recordFails) => {
    const store = fakeStore([account(8, "UTC", null, "a")], [{ userId: "a", endpoint: "https://fcm.googleapis.com/1" }]);
    if (recordFails) store.recordDeliveries = async () => { throw Object.assign(new Error("record"), { code: "first" }); };
    store.releaseReminders = async () => { throw Object.assign(new Error("release"), { code: "second" }); };
    const original = console.error;
    console.error = () => {};
    try {
      return await sendReminders({ store, now: at("2026-11-22T08:05:00Z"), send: async () => 400 }).catch(error => error.code);
    } finally {
      console.error = original;
    }
  };
  assert.equal(await run(true), "first");
  assert.equal(await run(false), "second");
});
