// The outbox's storage and the sync loop's decisions. app.mjs keeps one Outbox
// for the open log and runs the loop (sendOutbox), with every message, timer
// and redraw. What it does with the change at the front of the outbox after a
// send comes from syncOutcome here, so each branch is tested in Node. Nothing
// here reads the page: the Outbox is handed its storage.

import { outboxKeyFor, readOutbox, writeOutbox } from "./account.mjs";
import { Refused, Unreachable, lacksConsent, turnedDown } from "./request.mjs";

// One user's outbox: every change that can wait, from the moment it's made
// until the server has it, kept in storage (see readOutbox) so it survives a
// reload. If storage fails, the outbox lives only in this page from then on,
// until it starts over for the next log.
export class Outbox {
  items = []; // [{ id, change, failed? }], oldest first (see readOutbox).
  inPage = false; // Whether storage failed, so the outbox lives only in this page.
  // The ids this page held as storage failed. Their copies in storage stop
  // following the page from then on, so they're out of date once it sends
  // or drops them (see release).
  stale = new Set();

  // `storage` returns the Storage, localStorage in the page. It's called on
  // each use, since reading localStorage itself throws where storage is blocked.
  constructor(storage, userId = null) {
    this.storage = storage;
    this.userId = userId;
  }

  get length() {
    return this.items.length;
  }

  // Starts over, empty and in storage again, for the user `userId`, or for no
  // one once the log has closed. load() then reads that user's outbox.
  reset(userId = null) {
    this.items = [];
    this.inPage = false;
    this.stale = new Set();
    this.userId = userId;
  }

  // From now on the outbox lives only in this page.
  moveIntoPage() {
    this.inPage = true;
    this.stale = new Set(this.items.map(item => item.id));
  }

  // Reads the outbox again, in case another tab changed it.
  load() {
    if (this.inPage) return;
    try { this.items = readOutbox(this.storage(), this.userId); } catch { this.moveIntoPage(); }
  }

  // Changes the outbox in storage, or only in the page if storage fails.
  // `edit` takes the items and returns the new ones.
  edit(edit) {
    if (!this.inPage) {
      try {
        const storage = this.storage();
        const next = edit(readOutbox(storage, this.userId));
        writeOutbox(storage, this.userId, next);
        this.items = next;
        return;
      } catch {
        this.moveIntoPage();
      }
    }
    this.items = edit(this.items);
  }

  // Writes the page's items back to storage, as after a sign-out that failed
  // once the device's copy had gone. If that fails, they live only in the page.
  persist() {
    if (this.inPage) return;
    try { writeOutbox(this.storage(), this.userId, this.items); } catch { this.moveIntoPage(); }
  }

  // Before a log whose outbox lives only in this page closes, keeping the
  // outbox in storage (see showSignedOut in app.mjs): storage's copy loses the
  // changes this page has sent or dropped since storage failed, and keeps the
  // ones it still holds and any another tab added. Resolves to how many
  // changes can't be kept: this page's that storage doesn't hold. If the copy
  // can't be rewritten, as when storage is full, it's removed first to make
  // room, and if even that write fails, nothing is kept, so nothing sent is
  // sent again, and the changes it held count as not kept too.
  release() {
    if (!this.inPage) return 0;
    const waiting = new Map(this.items.map(item => [item.id, item]));
    let kept = [];
    try {
      const storage = this.storage();
      const stored = readOutbox(storage, this.userId);
      const fresh = stored.filter(item => !this.stale.has(item.id) || waiting.has(item.id));
      for (const item of fresh) waiting.set(item.id, item);
      if (fresh.length < stored.length) {
        try {
          writeOutbox(storage, this.userId, fresh);
        } catch {
          storage.removeItem(outboxKeyFor(this.userId));
          writeOutbox(storage, this.userId, fresh);
        }
      }
      kept = fresh;
    } catch {
      kept = [];
    }
    for (const item of kept) waiting.delete(item.id);
    return waiting.size;
  }
}

// Why the outbox stopped at a change it couldn't send: "offline" when the
// server couldn't be reached, "sign-in" when it wanted a sign-in, and
// "server" for any other failure.
export function syncProblemOf(failure) {
  if (failure instanceof Unreachable) return "offline";
  if (failure instanceof Refused && failure.status === 401) return "sign-in";
  return "server";
}

// A change the server keeps failing with an error of its own (a 5xx) is
// dropped, as one it turned down is, once it has failed GIVE_UP_FAILURES times
// in a row over at least GIVE_UP_AFTER, and a read of the log right after the
// last of them succeeded. Without that read, the server may be down
// altogether, and the change waits for it. Until then the change waits, and
// so does every change behind it, so nothing goes out of order.
export const GIVE_UP_FAILURES = 5;
export const GIVE_UP_AFTER = 60 * 60_000;

// A 503 says the server can't serve anything just now, not that it failed
// this change: the API answers one when Clerk's signing keys can't be fetched
// to check the session token, and a read may meanwhile succeed elsewhere. So
// it never counts toward a change's run, and the change waits.
const unavailable = failure => failure instanceof Refused && failure.status === 503;
const serverError = failure => failure instanceof Refused && failure.status >= 500 && !unavailable(failure);

// A change's run of server errors in a row, { count, since }, after a send
// that ended with `failure` at the time `now` (in ms): one more than `failed`,
// the run before it, if the server failed again, or null, which ends the run,
// for any other outcome. Being offline or signed out never counts. A 503
// leaves the run as it was.
export function failedRun(failed, failure, now) {
  if (unavailable(failure)) return failed ?? null;
  if (!serverError(failure)) return null;
  return failed ? { count: failed.count + 1, since: failed.since } : { count: 1, since: now };
}

// What sendOutbox does with the change at the front of the outbox once its
// request has settled, with the server's reply `result` or the error
// `failure`. `fresh` is whether it was made in this page and the user hasn't
// been told it's saved on this device, so they're still waiting for it.
// `failed` is the change's run of server errors, this send's included (see
// failedRun), `readAt` when the log was read from the server to confirm it can
// be reached, or null, and `now` the time, all in ms. sendOutbox asks without
// a read first, and reads the log only when `unread` says it would decide.
// `kind` is one of:
// - "consent": the account hasn't agreed to the health data policy, so the
//   change waits for the agreement (unless one has gone ahead of it meanwhile).
// - "saved": the server has it.
// - "rejected": the server turned down a change that had waited, or kept
//   failing it (see GIVE_UP_FAILURES), so it's dropped and the user told it
//   wasn't accepted.
// - "failed": a change the user is waiting for failed, so it's undone and the
//   message offers Try again.
// - "stop": it can wait, so the outbox stops there until it can try again,
//   for the reason `problem` (see syncProblemOf). With `unread`, the change
//   would be dropped but for a read of the log after its run began, so
//   sendOutbox reads the log and asks again with the time of that read.
// `remove` is whether the change leaves the outbox.
export function syncOutcome({ result = null, failure = null, fresh = false, failed = null, readAt = null, now = Date.now() }) {
  if (lacksConsent(failure)) return { kind: "consent", remove: false };
  if (result) return { kind: "saved", remove: true };
  if (turnedDown(failure) && !fresh) return { kind: "rejected", remove: true };
  if (fresh && !(failure instanceof Unreachable)) return { kind: "failed", remove: true };
  if (serverError(failure) && failed?.count >= GIVE_UP_FAILURES && now - failed.since >= GIVE_UP_AFTER) {
    if (readAt !== null && readAt > failed.since) return { kind: "rejected", remove: true };
    return { kind: "stop", remove: false, problem: "server", unread: true };
  }
  return { kind: "stop", remove: false, problem: syncProblemOf(failure) };
}

// The Web Lock a tab holds while it sends a user's outbox, so only one tab
// sends it at a time: two tabs sending the same outbox at once would send a
// change twice, or a late copy of one after the change that followed it.
// Each user has their own, so a tab with another account's log never waits.
export const outboxLock = userId => "baseline.outbox:" + userId;

// The changes this page knew were waiting, by id (`ids`), that are no longer
// in the outbox `items`, as read again from storage: another tab sent them,
// or dropped them, while this one waited its turn. This page stops waiting
// for the ones made here, and reads the log again for the server's copy.
export function sentElsewhere(ids, items) {
  const waiting = new Set(items.map(item => item.id));
  return [...ids].filter(id => !waiting.has(id));
}

// The message that changes made in this page are saved on this device, for
// why they haven't synced yet: `reason` is a syncProblemOf reason, "consent",
// or "tab" while another tab is sending the outbox, so this one waits its
// turn (see outboxLock). With `inPage`, the browser won't let the outbox be
// saved (see Outbox), so the changes are kept only in this tab.
export function keptMessage(reason, { inPage = false } = {}) {
  return (inPage ? KEPT_IN_PAGE : "Saved on this device.") + " " + syncsWhen(reason);
}

const KEPT_IN_PAGE = "Kept in this tab only, because this browser won’t let Baseline save on this device. Keep the tab open.";

function syncsWhen(reason) {
  if (reason === "offline") return "It’ll sync when you’re back online.";
  if (reason === "consent") return "It’ll sync once you agree to the health data policy.";
  if (reason === "tab") return "It’ll sync once another Baseline tab has finished syncing.";
  return "It’ll sync once Baseline can reach your account.";
}

// The start of the line under the heading while changes wait: where they're kept.
export const keptWhere = ({ inPage = false } = {}) => inPage ? "Kept in this tab only" : "Saved on this device";
