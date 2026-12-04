// The request layer: sendLog, the errors it rejects with, the queue that keeps
// requests in order, and the helpers that read those errors and name a change
// for a message. Every save, read, import and deletion goes through it. It
// reads nothing of the page or the log on screen: app.mjs hands it Clerk's
// loader with setClerkLoader, since loading Clerk shows who's signed in.

import { prettyDate, validDate } from "./model.mjs";
import { AuthSetupError } from "./auth.mjs";

let queue = Promise.resolve(); // Requests reach the server one at a time, in order.

// Loads Clerk and resolves to it (connectClerk in app.mjs). Null until app.mjs sets it.
let connectClerk = null;

// app.mjs calls this once, at the top level, before anything can be sent.
export function setClerkLoader(load) {
  connectClerk = load;
}

// A request that couldn't reach the server: the device is offline, the network
// failed or took too long, or sign-in couldn't load or give a token. It may
// work later.
export class Unreachable extends Error {
  constructor(cause) {
    super("Couldn’t reach Baseline.", { cause });
    this.name = "Unreachable";
  }
}

// The server answered with an error status.
export class Refused extends Error {
  constructor(status) {
    super("The log request failed with status " + status + ".");
    this.name = "Refused";
    this.status = status;
  }
}

const REQUEST_TIMEOUT = 15_000;

// Reads the log, or applies one change to it on the server (see server/ops.mjs),
// for the account `userId`. It waits for Clerk and a session token first, so a
// change made to the cached log before Clerk has loaded is sent once it has.
// Resolves to { log, ... } as the server returns it. Rejects with Unreachable
// when the server can't be reached, and Refused when it answers with an error.
export async function sendLog(change, userId) {
  if (!connectClerk) throw new Error("sendLog has no Clerk loader. app.mjs sets one with setClerkLoader as it starts.");
  if (navigator.onLine === false) throw new Unreachable(new Error("The browser is offline."));
  let instance;
  try { instance = await connectClerk(); } catch (error) { throw error instanceof AuthSetupError ? error : new Unreachable(error); }
  // A change made to one account's log is never sent as another account.
  if (!userId || instance.user?.id !== userId) throw new Error("The log's account isn't the one signed in.");
  let token;
  try { token = await instance.session?.getToken(); } catch (error) { throw new Unreachable(error); }
  // Clerk still has the user, so a missing token means it couldn't refresh one.
  if (!token) throw new Unreachable(new Error("No session token."));
  let response;
  try {
    response = await fetch("/api/log", {
      method: change ? "POST" : "GET",
      headers: { Authorization: "Bearer " + token, ...(change && { "Content-Type": "application/json" }) },
      body: change ? JSON.stringify(change) : undefined,
      cache: "no-store",
      signal: AbortSignal.timeout?.(REQUEST_TIMEOUT)
    });
    // A redirect comes from a network that wants a sign-in of its own, as some Wi-Fi does.
    if (response.ok && !response.redirected) return await response.json();
  } catch (error) {
    throw new Unreachable(error);
  }
  if (response.redirected) throw new Unreachable(new Error("The request was redirected."));
  throw new Refused(response.status);
}

// Runs `task` once the requests before it have finished.
export function enqueue(task) {
  const result = queue.then(task);
  queue = result.catch(() => {});
  return result;
}

// Starts a new queue, for a new session: its first request doesn't wait on
// one still pending from the log open before.
export function resetQueue() {
  queue = Promise.resolve();
}

export const newId = () => crypto.randomUUID?.() ?? Date.now().toString(36) + Math.random().toString(36).slice(2);

// What a change was, for a message: "the weigh-in for Nov 23".
export function changeName(change) {
  const day = validDate(change.date) ? " for " + prettyDate(change.date) : "";
  switch (change.op) {
    case "save-weight":
    case "update-weight": return "the weigh-in" + day;
    case "delete-weight": return "the deletion of the weigh-in" + day;
    case "save-waist": return "the waist measurement" + day;
    case "delete-waist": return "the deletion of the waist measurement" + day;
    case "set-goal": return "your goal";
    case "clear-goal": return "the removal of your goal";
    case "replace-goal": return "your new goal";
    case "restore-goal": return "the return of your previous goal";
    case "set-height": return "your height";
    case "set-units": return "your choice of units";
    case "set-preferences": return "your choice of what the overview shows";
    case "consent": return "your agreement to the health data policy";
    default: return "a change";
  }
}

// Whether the server turned a change down because the account hasn't agreed
// to the health data policy (see needsConsent in server/ops.mjs). The change
// waits for the agreement rather than being dropped.
export const lacksConsent = error => error instanceof Refused && error.status === 403;

// Whether the server turned a change down for good, rather than failing for now.
export const turnedDown = error => error instanceof Refused && error.status >= 400 && error.status < 500 && ![401, 403, 408, 429].includes(error.status);
