// The outbox's storage and the sync loop's decisions. app.mjs keeps one Outbox
// for the open log and runs the loop (sendOutbox), with every message, timer
// and redraw. What it does with the change at the front of the outbox after a
// send comes from syncOutcome here, so each branch is tested in Node. Nothing
// here reads the page: the Outbox is handed its storage.

import { readOutbox, writeOutbox } from "./account.mjs";
import { Refused, Unreachable, lacksConsent, turnedDown } from "./request.mjs";

// One user's outbox: every change that can wait, from the moment it's made
// until the server has it, kept in storage (see readOutbox) so it survives a
// reload. If storage fails, the outbox lives only in this page from then on,
// until it starts over for the next log.
export class Outbox {
  items = []; // [{ id, change }], oldest first.
  inPage = false; // Whether storage failed, so the outbox lives only in this page.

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
    this.userId = userId;
  }

  // Reads the outbox again, in case another tab changed it.
  load() {
    if (this.inPage) return;
    try { this.items = readOutbox(this.storage(), this.userId); } catch { this.inPage = true; }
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
        this.inPage = true;
      }
    }
    this.items = edit(this.items);
  }

  // Writes the page's items back to storage, as after a sign-out that failed
  // once the device's copy had gone. If that fails, they live only in the page.
  persist() {
    if (this.inPage) return;
    try { writeOutbox(this.storage(), this.userId, this.items); } catch { this.inPage = true; }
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

// What sendOutbox does with the change at the front of the outbox once its
// request has settled, with the server's reply `result` or the error
// `failure`. `fresh` is whether it was made in this page and the user hasn't
// been told it's saved on this device, so they're still waiting for it.
// `kind` is one of:
// - "consent": the account hasn't agreed to the health data policy, so the
//   change waits for the agreement (unless one has gone ahead of it meanwhile).
// - "saved": the server has it.
// - "rejected": the server turned down a change that had waited, so it's
//   dropped and the user told it wasn't accepted.
// - "failed": a change the user is waiting for failed, so it's undone and the
//   message offers Try again.
// - "stop": it can wait, so the outbox stops there until it can try again,
//   for the reason `problem` (see syncProblemOf).
// `remove` is whether the change leaves the outbox.
export function syncOutcome({ result = null, failure = null, fresh = false }) {
  if (lacksConsent(failure)) return { kind: "consent", remove: false };
  if (result) return { kind: "saved", remove: true };
  if (turnedDown(failure) && !fresh) return { kind: "rejected", remove: true };
  if (fresh && !(failure instanceof Unreachable)) return { kind: "failed", remove: true };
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
// turn (see outboxLock).
export function keptMessage(reason) {
  if (reason === "offline") return "Saved on this device. It’ll sync when you’re back online.";
  if (reason === "consent") return "Saved on this device. It’ll sync once you agree to the health data policy.";
  if (reason === "tab") return "Saved on this device. It’ll sync once another Baseline tab has finished syncing.";
  return "Saved on this device. It’ll sync once Baseline can reach your account.";
}
