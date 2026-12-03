import { PUSH_PUBLIC_KEY } from "../../dist/config.mjs";
import { devicesText, hourLabel, zoneName } from "../../dist/words.mjs";
import { USER_ID, expect, seededLog, test, violations } from "./fixtures.mjs";

// The daily reminder: the settings row, the reminder dialog, and what it sends
// to /api/log, on each branch the browser's push and notification APIs take it
// down (see showReminder, showReminderStatus and the reminder form in app.mjs).
//
// Service workers are blocked in these projects, so before the page's scripts
// run, fakePush puts in navigator.serviceWorker, its registration's
// pushManager and Notification, as each test scripts them, and records every
// call to them in window.__push.calls. Hour labels, time zone names and device
// counts come from words.mjs, as the page shows them. app.mjs exports none of
// its sentences, so those are copied below, once.

const BLOCKED = "Notifications are blocked for Baseline in this browser. Allow them in its site settings, then try again.";
const ASK_AGAIN = "Allow notifications when your browser asks, so reminders can reach this device.";
const UNSUPPORTED = "This browser can’t show notifications, so reminders can’t reach this device.";
const HOME_SCREEN = "On iPhone and iPad, reminders need Baseline on your Home Screen. In Safari, tap Share, then Add to Home Screen, and open Baseline from there.";
const SUBSCRIBE_FAILED = "This device couldn’t sign up for notifications. Check your connection and try again.";
const OFFLINE = "Reminders need a connection. Try again when you’re back online.";
const OTHER_DEVICE = "Reminders go to another device";
const TURNED_OFF = "Reminders turned off.";
const turnedOn = hour => "You’ll get a reminder at " + hourLabel(hour) + " on days you haven’t weighed in.";
const goesTo = others => "Reminders go to " + devicesText(others) + ". Saving adds this one.";
const alsoGoesTo = others => "Reminders also go to " + devicesText(others) + ".";
const otherZone = (hour, from, to) => "Your reminder is at " + hourLabel(hour) + " " + zoneName(from) + " time. Saving changes it to " + zoneName(to) + " time.";

// Push endpoints on a push service the server accepts (see parseSubscription
// in server/push.mjs), and a device's keys: a P-256 public key, uncompressed,
// and a 16-byte auth secret.
const NEW_DEVICE = "https://fcm.googleapis.com/fcm/send/this-device-new";
const THIS_DEVICE = "https://fcm.googleapis.com/fcm/send/this-device";
const OTHER_A = "https://fcm.googleapis.com/fcm/send/other-device-a";
const OTHER_B = "https://web.push.apple.com/other-device-b";
const KEYS = {
  p256dh: Buffer.from([4, ...Array.from({ length: 64 }, (_, i) => i + 1)]).toString("base64url"),
  auth: Buffer.alloc(16, 9).toString("base64url")
};
// A server key that isn't Baseline's, as an older key pair would have been.
const STALE_KEY = Buffer.from([4, ...Array(64).fill(7)]).toString("base64url");
const subscriptionJson = endpoint => ({ endpoint, expirationTime: null, keys: KEYS });

const HOME = "America/New_York"; // The projects' timezoneId.
const ISTANBUL = "Europe/Istanbul";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";

// Runs in the page before its scripts. Options:
// - pushManager: false leaves it off the registration, as Safari in a tab does.
// - notification: false takes Notification away.
// - permission: Notification.permission to start with; each requestPermission()
//   resolves to the next of `answers` (then "default"), and an answer other than
//   "default" becomes the permission, as browsers do.
// - existing: { endpoint, key } for a push subscription this device already
//   has, made with that server key (base64url).
// - subscribeFails: subscribe() rejects, as when the push service can't be reached.
// - userAgent and standalone: navigator's, for an iPhone.
function fakePush({ pushManager = true, notification = true, permission = "default", answers = [], existing = null, subscribeFails = false, userAgent = null, standalone = undefined, newEndpoint, keys }) {
  const calls = [];
  window.__push = { calls };
  const decode = text => Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), char => char.charCodeAt(0));
  const encode = buffer => btoa(String.fromCharCode(...new Uint8Array(buffer))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  let current = null;
  const subscription = (endpoint, key) => {
    const made = {
      endpoint,
      expirationTime: null,
      options: { userVisibleOnly: true, applicationServerKey: key.slice().buffer },
      toJSON: () => ({ endpoint, expirationTime: null, keys: { ...keys } }),
      async unsubscribe() {
        calls.push({ name: "unsubscribe", endpoint });
        if (current === made) current = null;
        return true;
      }
    };
    return made;
  };
  if (existing) current = subscription(existing.endpoint, decode(existing.key));
  const manager = {
    async getSubscription() {
      calls.push({ name: "getSubscription" });
      return current;
    },
    async subscribe(options) {
      calls.push({ name: "subscribe", userVisibleOnly: options.userVisibleOnly, applicationServerKey: encode(options.applicationServerKey) });
      if (subscribeFails) throw new DOMException("The push service couldn't be reached.", "AbortError");
      current = subscription(newEndpoint, new Uint8Array(options.applicationServerKey));
      return current;
    }
  };
  const registration = pushManager ? { pushManager: manager } : {};
  const container = {
    controller: null,
    async register(url) {
      calls.push({ name: "register", url });
      return registration;
    },
    get ready() {
      calls.push({ name: "ready" });
      return Promise.resolve(registration);
    },
    async getRegistrations() { return [registration]; },
    addEventListener() {},
    removeEventListener() {},
    startMessages() {}
  };
  Object.defineProperty(Navigator.prototype, "serviceWorker", { configurable: true, get: () => container });

  if (!notification) delete window.Notification;
  else {
    let state = permission;
    const left = [...answers];
    class FakeNotification {
      static get permission() { return state; }
      static async requestPermission() {
        const answer = left.shift() ?? "default";
        calls.push({ name: "requestPermission", answer });
        if (answer !== "default") state = answer;
        return answer;
      }
    }
    Object.defineProperty(window, "Notification", { configurable: true, writable: true, value: FakeNotification });
  }

  if (userAgent) Object.defineProperty(Navigator.prototype, "userAgent", { configurable: true, get: () => userAgent });
  if (standalone !== undefined) Object.defineProperty(Navigator.prototype, "standalone", { configurable: true, get: () => standalone });
}

// A log with a reminder at `hour` in `timeZone`, sent to `devices`, or none.
const logWith = reminder => ({ ...seededLog(30), reminder });

// Seeds the account, fakes the push APIs, and opens Settings once the page
// has asked for the service worker.
async function openSettings(page, store, { reminder = null, ...push } = {}) {
  store.seed(USER_ID, logWith(reminder));
  await page.addInitScript(fakePush, { newEndpoint: NEW_DEVICE, keys: KEYS, ...push });
  await page.goto("/#settings");
  await expect(page.locator("#reminder-label")).toBeVisible();
  await page.waitForFunction(() => window.__push.calls.some(call => call.name === "ready"));
}

// The calls to the fakes so far.
const calls = page => page.evaluate(() => window.__push.calls);
// The calls after the first `from`, without getSubscription, which only reads.
const changesToPush = async (page, from) => (await calls(page)).slice(from).filter(call => call.name !== "getSubscription");

// The reminder row on the settings page.
async function expectSettings(page, { hour = null, detail = "" }) {
  await expect(page.locator("#reminder-value")).toHaveText(hour === null ? "Off" : hourLabel(hour));
  if (hour === null) await expect(page.locator("#reminder-value")).toHaveClass(/\bis-empty\b/);
  else await expect(page.locator("#reminder-value")).not.toHaveClass(/\bis-empty\b/);
  await expect(page.locator("#reminder-detail")).toHaveText(detail);
  await expect(page.locator("#reminder-label")).toHaveText(hour === null ? "Set" : "Edit");
  await expect(page.locator("#reminder-label")).toHaveAttribute("aria-label", hour === null ? "Set a daily reminder" : "Edit your daily reminder at " + hourLabel(hour));
}

async function openDialog(page) {
  await page.locator("#reminder-label").click();
  await expect(page.locator("#reminder-dialog")).toBeVisible();
}

// The open dialog: its time zone line, its status line (null when hidden),
// and its buttons.
async function expectDialog(page, { zone = HOME, status = null, save, disabled = false, clear }) {
  await expect(page.locator("#reminder-dialog")).toBeVisible();
  await expect(page.locator("#reminder-zone")).toHaveText(zoneName(zone) + " time");
  if (status === null) await expect(page.locator("#reminder-status")).toBeHidden();
  else {
    await expect(page.locator("#reminder-status")).toBeVisible();
    await expect(page.locator("#reminder-status")).toHaveText(status);
  }
  await expect(page.locator("#save-reminder")).toHaveText(save);
  if (disabled) await expect(page.locator("#save-reminder")).toBeDisabled();
  else await expect(page.locator("#save-reminder")).toBeEnabled();
  if (clear) await expect(page.locator("#clear-reminder")).toBeVisible();
  else await expect(page.locator("#clear-reminder")).toBeHidden();
}

const expectToast = (page, text) => expect(page.locator("#toast-message")).toHaveText(text);

// The reminder the server now keeps.
const stored = async store => (await store.run(USER_ID)).log.reminder;

// No CSP violations, CSP reports or page errors, and only the console errors expected.
async function expectClean(page, problems, consoleErrors = []) {
  expect(await violations(page)).toEqual([]);
  expect(problems.reports).toEqual([]);
  expect(problems.errors).toEqual([]);
  expect(problems.consoleErrors.map(text => text.split("\n")[0])).toEqual(consoleErrors);
}

test("turning reminders on asks for permission, subscribes with Baseline's key and sends the subscription", async ({ page, store, changes, problems }) => {
  await openSettings(page, store, { answers: ["granted"] });
  await expectSettings(page, { hour: null });
  await openDialog(page);
  await expectDialog(page, { save: "Turn on reminders", clear: false });

  const from = (await calls(page)).length;
  await page.locator("#reminder-hour").selectOption("7");
  await page.locator("#save-reminder").click();
  await expect(page.locator("#reminder-dialog")).toBeHidden();
  expect(await changesToPush(page, from)).toEqual([
    { name: "requestPermission", answer: "granted" },
    { name: "subscribe", userVisibleOnly: true, applicationServerKey: PUSH_PUBLIC_KEY }
  ]);
  await expectToast(page, turnedOn(7));
  expect(changes).toEqual([{ op: "set-reminder", hour: 7, timeZone: HOME, subscription: subscriptionJson(NEW_DEVICE) }]);
  expect(await stored(store)).toEqual({ hour: 7, timeZone: HOME, devices: [NEW_DEVICE] });
  await expectSettings(page, { hour: 7 });
  await expectClean(page, problems);
});

test("a dismissed prompt asks again, a denied one says notifications are blocked, and neither sends anything", async ({ page, store, changes, problems }) => {
  await openSettings(page, store, { answers: ["default", "denied"] });
  await openDialog(page);
  const from = (await calls(page)).length;

  await page.locator("#save-reminder").click();
  await expectDialog(page, { status: ASK_AGAIN, save: "Turn on reminders", clear: false });

  await page.locator("#save-reminder").click();
  // Now the browser has notifications blocked, so Turn on can't be pressed.
  await expectDialog(page, { status: BLOCKED, save: "Turn on reminders", disabled: true, clear: false });
  expect(await changesToPush(page, from)).toEqual([
    { name: "requestPermission", answer: "default" },
    { name: "requestPermission", answer: "denied" }
  ]);
  expect(changes).toEqual([]);
  await expectSettings(page, { hour: null });
  await expectClean(page, problems);
});

test("with notifications already blocked, the dialog says so and Turn on can't be pressed", async ({ page, store, changes, problems }) => {
  await openSettings(page, store, { permission: "denied" });
  await openDialog(page);
  await expectDialog(page, { status: BLOCKED, save: "Turn on reminders", disabled: true, clear: false });
  expect((await calls(page)).filter(call => call.name === "requestPermission" || call.name === "subscribe")).toEqual([]);
  expect(changes).toEqual([]);
  await expectClean(page, problems);
});

test.describe("where the browser can't show notifications", () => {
  for (const [name, push] of [["without a push manager", { pushManager: false }], ["without Notification", { notification: false }]]) {
    test(name + ", the dialog says reminders can't reach this device and Turn on can't be pressed", async ({ page, store, changes, problems }) => {
      await openSettings(page, store, push);
      await openDialog(page);
      await expectDialog(page, { status: UNSUPPORTED, save: "Turn on reminders", disabled: true, clear: false });
      expect(changes).toEqual([]);
      await expectClean(page, problems);
    });
  }

  test("a reminder that's on elsewhere can still change its time, without a subscription", async ({ page, store, changes, problems }) => {
    await openSettings(page, store, { pushManager: false, reminder: { hour: 8, timeZone: HOME, devices: [OTHER_A] } });
    await expectSettings(page, { hour: 8, detail: OTHER_DEVICE });
    await openDialog(page);
    await expectDialog(page, { status: UNSUPPORTED, save: "Save reminder", clear: true });

    await page.locator("#reminder-hour").selectOption("9");
    await page.locator("#save-reminder").click();
    await expect(page.locator("#reminder-dialog")).toBeHidden();
    await expectToast(page, turnedOn(9));
    expect(changes).toEqual([{ op: "set-reminder", hour: 9, timeZone: HOME }]);
    expect(await stored(store)).toEqual({ hour: 9, timeZone: HOME, devices: [OTHER_A] });
    expect((await calls(page)).filter(call => call.name === "subscribe")).toEqual([]);
    await expectSettings(page, { hour: 9, detail: OTHER_DEVICE });
    await expectClean(page, problems);
  });
});

test.describe("on an iPhone", () => {
  test("in Safari, outside the Home Screen, the dialog says how to add Baseline there and Turn on can't be pressed", async ({ page, store, changes, problems }) => {
    // Safari in a tab has service workers, but no push manager and no Notification.
    await openSettings(page, store, { pushManager: false, notification: false, userAgent: IPHONE, standalone: false });
    await openDialog(page);
    await expectDialog(page, { status: HOME_SCREEN, save: "Turn on reminders", disabled: true, clear: false });
    expect(changes).toEqual([]);
    await expectClean(page, problems);
  });

  test("opened from the Home Screen, reminders can be turned on", async ({ page, store, problems }) => {
    await openSettings(page, store, { userAgent: IPHONE, standalone: true });
    await openDialog(page);
    await expectDialog(page, { save: "Turn on reminders", clear: false });
    await expectClean(page, problems);
  });
});

test.describe("with reminders on other devices", () => {
  test("when only other devices get them, the settings say so, and saving adds this one", async ({ page, store, changes, problems }) => {
    await openSettings(page, store, { permission: "granted", reminder: { hour: 8, timeZone: HOME, devices: [OTHER_A] } });
    await expectSettings(page, { hour: 8, detail: OTHER_DEVICE });
    await openDialog(page);
    await expectDialog(page, { status: goesTo(1), save: "Save reminder", clear: true });

    const from = (await calls(page)).length;
    await page.locator("#save-reminder").click();
    await expect(page.locator("#reminder-dialog")).toBeHidden();
    // Permission is already granted, so the browser isn't asked again.
    expect(await changesToPush(page, from)).toEqual([{ name: "subscribe", userVisibleOnly: true, applicationServerKey: PUSH_PUBLIC_KEY }]);
    await expectToast(page, turnedOn(8));
    expect(changes).toEqual([{ op: "set-reminder", hour: 8, timeZone: HOME, subscription: subscriptionJson(NEW_DEVICE) }]);
    expect(await stored(store)).toEqual({ hour: 8, timeZone: HOME, devices: [OTHER_A, NEW_DEVICE] });
    await expectSettings(page, { hour: 8 });
    await expectClean(page, problems);
  });

  test("when this device and others get them, the dialog counts the others", async ({ page, store, changes, problems }) => {
    await openSettings(page, store, {
      permission: "granted",
      existing: { endpoint: THIS_DEVICE, key: PUSH_PUBLIC_KEY },
      reminder: { hour: 8, timeZone: HOME, devices: [OTHER_A, THIS_DEVICE, OTHER_B] }
    });
    await expectSettings(page, { hour: 8 });
    await openDialog(page);
    await expectDialog(page, { status: alsoGoesTo(2), save: "Save reminder", clear: true });
    expect(changes).toEqual([]);
    await expectClean(page, problems);
  });
});

test.describe("on a device in another time zone", () => {
  test.use({ timezoneId: ISTANBUL });

  test("the settings name the reminder's time zone, and saving moves it to this device's", async ({ page, store, changes, problems }) => {
    await openSettings(page, store, {
      permission: "granted",
      existing: { endpoint: THIS_DEVICE, key: PUSH_PUBLIC_KEY },
      reminder: { hour: 7, timeZone: HOME, devices: [THIS_DEVICE] }
    });
    await expectSettings(page, { hour: 7, detail: zoneName(HOME) + " time" });
    await openDialog(page);
    await expectDialog(page, { zone: ISTANBUL, status: otherZone(7, HOME, ISTANBUL), save: "Save reminder", clear: true });

    const from = (await calls(page)).length;
    await page.locator("#save-reminder").click();
    await expect(page.locator("#reminder-dialog")).toBeHidden();
    // The subscription this device has is kept.
    expect(await changesToPush(page, from)).toEqual([]);
    await expectToast(page, turnedOn(7));
    expect(changes).toEqual([{ op: "set-reminder", hour: 7, timeZone: ISTANBUL, subscription: subscriptionJson(THIS_DEVICE) }]);
    expect(await stored(store)).toEqual({ hour: 7, timeZone: ISTANBUL, devices: [THIS_DEVICE] });
    await expectSettings(page, { hour: 7 });
    await expectClean(page, problems);
  });
});

test("when the device can't subscribe, the dialog says so and nothing is sent", async ({ page, store, changes, problems }) => {
  await openSettings(page, store, { permission: "granted", subscribeFails: true });
  await openDialog(page);
  await page.locator("#save-reminder").click();
  await expectDialog(page, { status: SUBSCRIBE_FAILED, save: "Turn on reminders", clear: false });
  expect(changes).toEqual([]);
  await expectSettings(page, { hour: null });
  // The form logs why.
  await expectClean(page, problems, ["AbortError: The push service couldn't be reached."]);
});

test("a subscription made with another server key is dropped before a new one is made", async ({ page, store, changes, problems }) => {
  await openSettings(page, store, { permission: "granted", existing: { endpoint: THIS_DEVICE, key: STALE_KEY } });
  await openDialog(page);
  const from = (await calls(page)).length;
  await page.locator("#reminder-hour").selectOption("7");
  await page.locator("#save-reminder").click();
  await expect(page.locator("#reminder-dialog")).toBeHidden();
  expect(await changesToPush(page, from)).toEqual([
    { name: "unsubscribe", endpoint: THIS_DEVICE },
    { name: "subscribe", userVisibleOnly: true, applicationServerKey: PUSH_PUBLIC_KEY }
  ]);
  expect(changes).toEqual([{ op: "set-reminder", hour: 7, timeZone: HOME, subscription: subscriptionJson(NEW_DEVICE) }]);
  await expectToast(page, turnedOn(7));
  await expectSettings(page, { hour: 7 });
  await expectClean(page, problems);
});

test("offline, saving and turning reminders off each say they need a connection, and send nothing", async ({ page, store, changes, network, problems }) => {
  await openSettings(page, store, {
    permission: "granted",
    existing: { endpoint: THIS_DEVICE, key: PUSH_PUBLIC_KEY },
    reminder: { hour: 7, timeZone: HOME, devices: [THIS_DEVICE] }
  });
  await openDialog(page);
  await expectDialog(page, { save: "Save reminder", clear: true });
  const from = (await calls(page)).length;
  await network.offline();

  await page.locator("#reminder-hour").selectOption("9");
  await page.locator("#save-reminder").click();
  await expectDialog(page, { status: OFFLINE, save: "Save reminder", clear: true });

  // Opened again, the dialog starts without the line, so the next is Turn off's.
  await page.locator("#reminder-dialog [data-close]").click();
  await expect(page.locator("#reminder-dialog")).toBeHidden();
  await openDialog(page);
  await expectDialog(page, { save: "Save reminder", clear: true });
  await page.locator("#clear-reminder").click();
  await expectDialog(page, { status: OFFLINE, save: "Save reminder", clear: true });

  expect(await changesToPush(page, from)).toEqual([]);
  expect(changes).toEqual([]);
  expect(await stored(store)).toEqual({ hour: 7, timeZone: HOME, devices: [THIS_DEVICE] });
  await expectSettings(page, { hour: 7 });
  await expectClean(page, problems);
});

test("turning reminders off clears them, unsubscribes this device, and the settings say Off", async ({ page, store, changes, problems }) => {
  await openSettings(page, store, {
    permission: "granted",
    existing: { endpoint: THIS_DEVICE, key: PUSH_PUBLIC_KEY },
    reminder: { hour: 7, timeZone: HOME, devices: [THIS_DEVICE, OTHER_A] }
  });
  await expectSettings(page, { hour: 7 });
  await openDialog(page);
  await expectDialog(page, { status: alsoGoesTo(1), save: "Save reminder", clear: true });

  const from = (await calls(page)).length;
  await page.locator("#clear-reminder").click();
  await expect(page.locator("#reminder-dialog")).toBeHidden();
  await expectToast(page, TURNED_OFF);
  expect(changes).toEqual([{ op: "clear-reminder" }]);
  expect(await stored(store)).toBeNull();
  await expect.poll(() => changesToPush(page, from)).toEqual([{ name: "unsubscribe", endpoint: THIS_DEVICE }]);
  await expectSettings(page, { hour: null });
  await expectClean(page, problems);
});
