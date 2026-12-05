import { describeError } from "./log.mjs";

// Weigh-in reminders. Vercel runs api/remind.mjs once an hour, a few minutes
// after the hour. Each run finds the accounts whose reminder hour has come in
// their own time zone and sends a push message to each of their devices,
// unless they have already logged a weigh-in that day.

// Vercel Schedules calls the function with these CloudEvent headers, as the
// @vercel/schedules package's handleSchedule checks them. The schedule trigger
// already makes the function private, so this only turns away anything else.
export function isScheduleRun(request) {
  const headers = request.headers;
  return headers.get("ce-specversion") === "1.0" && headers.get("ce-type") === "com.vercel.schedule.v1beta" && Boolean(headers.get("ce-id"));
}

// A run can be missed, so an account stays due for this many hours after its
// reminder hour, within the same day.
export const CATCH_UP_HOURS = 3;

export const MESSAGE = { title: "Weigh-in reminder", body: "You haven’t logged a weigh-in today." };

// The calendar date, hour and seconds since midnight at `now` in `timeZone`.
export function localTime(now, timeZone) {
  const parts = {};
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit"
  });
  for (const part of format.formatToParts(now)) parts[part.type] = part.value;
  const hour = Number(parts.hour);
  return { date: parts.year + "-" + parts.month + "-" + parts.day, hour, seconds: hour * 3600 + Number(parts.minute) * 60 + Number(parts.second) };
}

// Which of `accounts` ({ userId, hour, timeZone, remindedOn }) are due a
// reminder at `now`: it is their hour or up to CATCH_UP_HOURS − 1 later, on a
// local day they haven't had one. `day` is that local date, and `ttl` is the
// seconds left until local midnight, after which the message is out of date.
export function dueReminders(accounts, now) {
  const due = [];
  for (const account of accounts) {
    let local;
    try { local = localTime(now, account.timeZone); } catch { continue; }
    const late = local.hour - account.hour;
    if (late < 0 || late >= CATCH_UP_HOURS || account.remindedOn === local.date) continue;
    due.push({ userId: account.userId, day: local.date, ttl: 86_400 - local.seconds });
  }
  return due;
}

// Statuses with which a push service turns a device down for good, other than
// 404 and 410 (the subscription has ended, so the device goes at once): 400
// for a malformed or expired subscription, 403 for one bound to another VAPID
// key. A device is forgotten only once it has been turned down like this on
// REFUSALS_TO_FORGET runs, over at least DAYS_TO_FORGET days, without a
// delivery in between, so a day's misconfiguration can't wipe every device.
// Anything else (401, 413, 429, 5xx, a timeout or a network error) is the
// server's or the network's fault, not the device's, and never counts.
export const REFUSED = [400, 403];
export const REFUSALS_TO_FORGET = 3;
export const DAYS_TO_FORGET = 7;

// Whether a device turned down again at `now` has been turned down long
// enough to forget. `failedCount` is its refusals so far, and `failedSince`
// the time of the first of them in ms, or null.
export function refusedForGood(device, now) {
  const count = (device.failedCount ?? 0) + 1;
  const since = device.failedSince ?? now.getTime();
  return count >= REFUSALS_TO_FORGET && now.getTime() - since >= DAYS_TO_FORGET * 86_400_000;
}

// One run: claims the accounts that are due (see store.claimReminders), sends
// to their devices with `send` (see createPusher in push.mjs) and forgets
// devices whose subscription has ended or that keep being turned down. An
// account none of whose devices took the reminder is released, so the next
// run in its catch-up window tries again; one delivery is enough to keep the
// claim. Returns counts for the log, without any account or device details:
// `retry` is the accounts released, and `dropped` the devices forgotten after
// repeated refusals.
export async function sendReminders({ store, send, now = new Date() }) {
  const due = dueReminders(await store.reminderAccounts(), now);
  const summary = { due: due.length, sent: 0, gone: 0, failed: 0, retry: 0, dropped: 0 };
  if (!due.length) return summary;
  const devices = await store.claimReminders(due);
  const dueBy = new Map(due.map(item => [item.userId, item]));
  // One topic, so a push service holding an undelivered reminder replaces it.
  const results = await Promise.allSettled(devices.map(device => send(device, MESSAGE, { ttl: dueBy.get(device.userId).ttl, topic: "weigh-in" })));
  const reached = new Set();
  const gone = [];
  const delivered = [];
  const refused = [];
  results.forEach((result, index) => {
    const device = devices[index];
    const status = result.status === "fulfilled" ? result.value : null;
    if (status >= 200 && status < 300) {
      summary.sent++;
      reached.add(device.userId);
      if (device.failedCount > 0) delivered.push(device.endpoint);
    } else if (status === 404 || status === 410) gone.push(device.endpoint);
    else {
      summary.failed++;
      if (REFUSED.includes(status)) {
        if (refusedForGood(device, now)) {
          gone.push(device.endpoint);
          summary.dropped++;
        } else refused.push(device.endpoint);
      }
      // The push service's status, or the kind of error, never the device's endpoint.
      console.error("A reminder couldn't be sent: " + (status ?? describeError(result.reason)));
    }
  });
  const release = [];
  for (const device of devices) {
    if (reached.has(device.userId) || release.some(item => item.userId === device.userId)) continue;
    release.push({ userId: device.userId, day: dueBy.get(device.userId).day, previous: device.previous ?? null });
  }
  summary.retry = release.length;
  summary.gone = gone.length - summary.dropped;
  if (release.length) await store.releaseReminders(release);
  if (delivered.length || refused.length) await store.recordDeliveries({ delivered, refused, now });
  if (gone.length) await store.removeDevices(gone);
  return summary;
}
