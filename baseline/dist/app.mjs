import { CM_PER_IN, CONSENT_VERSION, sourceName, sourcePhrase, GOAL_MILESTONES, GOAL_RATE_CAP, GOAL_STAY_DEFAULT_RANGE, KG_PER_LB, QUEUEABLE_OPS, RATE_MIN_ENTRIES, RATE_MIN_SPAN, SEXES, WINDOW_DAYS, applyOps, averageChanges, bmi, bodyFat, bodyFatChange, bodyFatHistory, calculateRate, changeTarget, calculateTrend, checkWeighIn, cleanNote, dayOf, defaultUnits, fastGoalRate, fastLossCaution, forecastReach, forecastTrend, formatAmount, formatRange, formatWaist, formatWeight, fromTenths, goalProgress, goalsOf, goalHasDirection, goalRateAllowed, goalRateLimit, goalStayRange, hasConsent, heightParts, installHintDue, inverseOf, localToday, logLinkWeight, logStatus, monthlyReports, normalizeGoal, normalizeState, oneDecimal, overallRate, parseLogLink, positive, prettyDate, rateAsOf, recentRange, roundHeight, roundWaist, roundWeight, shiftDate, spokenHeight, spokenWeight, toTenths, todayHeading, todayLabel, validDate, validWaist, waistParts, waistTenths, weeklyReports, weeklyTrendShown, weeklyTrendWords, weighInQuestion, weightParts, yearlyReports } from "./model.mjs";
import { BodyFatChart, TrendChart, rangeStart, sparklineView, svg } from "./chart.mjs";
import { OUTBOX_PREFIX, claimLegacyLog, clearDeviceData, clearLogCache, clearOutbox, clearSignOutMark, discardWarning, dismissInstallHint, fastLossHiddenKeyFor, forgetLogLink, hasLegacyLog, installHintHidden, keepLogLink, keptNotice, lastUser, lostInPageNotice, markSignOut, readLogCache, signOutMarked, signOutWarning, storageKeyFor, takeLogLink, waitingChanges, writeLogCache } from "./account.mjs";
import { csvFileName, exportJson, jsonFileName, weighInsCsv } from "./export.mjs";
import { UNCLEAR_MARK, count, dashCell, daysAgo, devicesText, duration, hourFormat, hourLabel, icon, lengthMessage, noted, percent, signedPercent, unitNames, unitWords, zoneName } from "./words.mjs";
import { OFFER_DURATION, UNDO_DURATION, closeToast, firstShown, notify, rebuildRows, refocus, rowButton, setToastReturn, toast, watchToast } from "./toast.mjs";
import { Unreachable, changeName, enqueue, lacksConsent, newId, resetQueue, sendLog, setClerkLoader, turnedDown } from "./request.mjs";
import { AuthSetupError, startClerk } from "./auth.mjs";
import { Outbox, failedRun, keptMessage, keptWhere, outboxLock, sentElsewhere, syncOutcome } from "./sync.mjs";
import { fastLossText, forecastView, holdingOf, progressView } from "./goal.mjs";
import { WEEK_ROWS, dateCell, monthEntries, monthView, noteFilterView, signedAmount, tableBodies, tablePage, weekEntries, weekView, weightCell, yearEntries, yearView } from "./log-views.mjs";
import { printChartView, printView } from "./print.mjs";
import { PUSH_PUBLIC_KEY } from "./config.mjs";

const $ = id => document.getElementById(id);
const WAIST_ROWS = 5; // Waist measurements listed before "Show all".
// On a phone, the charts' tooltips keep clear of the log bar.
const chart = new TrendChart({ cover: "log-bar" });
const fatChart = new BodyFatChart({ cover: "log-bar" });
let today = localToday();
let clerk;
let clerkReady = null; // Resolves to Clerk once it has loaded. Null before that starts, or after it failed.
let mounted = null; // Which Clerk component is on the page: "sign-in" or "user".
// { id, email, confirmed } of the user whose log is open. `confirmed` is false
// while the log shown is the copy on this device and Clerk hasn't yet said
// that this user is signed in.
let account = null;
let session = null; // The open log. Replies meant for an earlier one are ignored.
let state = null; // The log on screen: `saved` with the changes on their way replayed on top. Null while signed out or loading.
let saved = null; // The log as the server last returned it, or as it was cached on this device.
let cachedAt = null; // When the cached copy on screen was saved. Null once the server has answered.
let cacheUpdating = false; // Whether the server's copy is on its way to replace the cached one.

// The outbox holds every change that can wait (see QUEUEABLE_OPS) from the
// moment it's made until the server has it, so a change survives a failed
// request, going offline and a reload. It lives in localStorage under the
// account (see Outbox in sync.mjs), and syncOutbox sends it in order, one
// change at a time. Changes that need a connection, such as reminders, skip it
// (see sendNow). It holds the open log's account's changes (see beginSession).
const outbox = new Outbox(() => localStorage);
// Changes made in this page that are in the outbox, by id: { done, kept, offer, announced, resolve }.
// `announced` is whether the user has been told the change is saved on this device.
// `offer` is an action the message about it carries (see changeState).
const madeHere = new Map();
let sending = []; // Changes that skip the outbox, sent and not yet answered: [{ change }].
let syncing = null; // The running syncOutbox, or null.
let waitingTurn = null; // The open log while its syncOutbox waits for another tab to finish sending the outbox (see sendOutbox), or null.
let syncProblem = null; // Why the outbox stopped: "offline", "server", "sign-in" or "consent". Null when it didn't.
let syncTimer; // Tries the outbox again while the device seems to have a connection.
const SYNC_RETRY = 60_000;
// Whether a deletion of the log or the account is on its way to the server.
// Nothing else is sent or read meanwhile, so nothing lands after it.
let deleting = false;
// Whether this tab is ending the session on purpose, with Baseline's own Sign
// out or by deleting the account, so the session end that follows keeps
// nothing on this device (see showSignedOut). Other tabs learn of it from the
// mark on this device (see markSignOut in account.mjs).
let ownSignOut = false;
let trend;
let weeklyRate; // The weekly trend as of the last weigh-in (rateAsOf), or null.
let progress; // goalProgress for today's average, which is as of the last weigh-in, or null without a goal.
let status; // logStatus for today: whether the log is empty, active or back after a break.
let highLow; // recentRange for the days behind today's average: their highest and lowest weigh-ins, or null.
let fat = []; // bodyFatHistory through today: each waist measurement and its estimate.
let allWaists = false; // Whether the body fat table lists every measurement.
let allWeeks = false; // Whether the weekly summary lists every week.
let waistAutoFill = true; // The waist dialog shows the measurement on its date until the user types in it.
let deletingWaist = null; // The date of the waist measurement waiting for the user to confirm its deletion.
let rateSource = null; // The rate the forecast uses. Null picks one from the goal.
let startWeightFrom = "average"; // Where the goal dialog's start weight came from: "average", "saved" or "typed".
let startingGoal = false; // Whether the goal dialog starts a new goal, keeping the one there is in the history.
const FIRST_RANGE = "30"; // The chart's range as the page starts, which #ranges marks pressed.
let range = FIRST_RANGE;
// Whether the chart shows the trend forecast. It starts hidden on every visit,
// until Show forecast is pressed.
let trendForecast = false;
let page = 0;
let noteFilter = { notesOnly: false, query: "" }; // Finding notes on the log's Entries tab. It stays until sign-out.
let editingDate = null;
let autoFill = true; // The log form shows the weigh-in on its date until the user types in it.
let entryEdits = 0; // Counts what's typed into the log form, so a save that's answered later doesn't refill it.
let sheetAutoFill = true; // The log sheet shows today's weigh-in until the user types in it.
let sheetReturn = null; // What had focus as the log sheet opened, to return to as it closes.
let sheetEdits = 0; // Counts what's typed into the log sheet, as entryEdits does for the form.
let fieldUnits = null; // The units the inputs are set up for, which follow state.units.
let worker = null; // The service worker's registration, which receives reminders. Null until it's ready or where there is none.
let deviceEndpoint = null; // This device's push subscription, if it has one.

// Where focus goes when the entries or the waist measurements have no row to take it.
const entriesFallback = () => [$("table-empty"), $("note-filter-clear"), $("note-search"), $("main")];
const waistFallback = () => [...$("body-fat").querySelectorAll("[data-waist]"), $("main")];
// The goal's controls, for focus once the button that opened the goal dialog
// has gone, as Edit goal goes with the forecast.
const goalControls = () => [$("goal-label"), ...document.querySelectorAll("[data-goal]"), $("main")];

// Loads Clerk and starts following who is signed in. Resolves to Clerk once
// it has loaded and said who that is. After a failure, the next call tries again.
// Clerk holds the account and nothing else: weights, measurements, notes, the
// goal, sex and every other part of the log must never go into Clerk, including
// its user metadata (publicMetadata, privateMetadata, unsafeMetadata). Clerk's
// data processing agreement forbids health data, and the privacy policy says
// none of the log goes to Clerk. The log lives only in Baseline's database.
function connectClerk() {
  clerkReady ??= startClerk().then(instance => {
    clerk = instance;
    // Fires now with the current user, then on every sign-in, sign-out and profile change,
    // including ones made in other tabs.
    clerk.addListener(({ user }) => {
      if (user) showSignedIn(user);
      else if (user === null) showSignedOut();
    });
    return clerk;
  }, error => {
    clerkReady = null;
    throw error;
  });
  return clerkReady;
}

// sendLog loads Clerk through this, so it's set before anything is sent.
setClerkLoader(connectClerk);

// The log on screen: the server's copy with every change still on its way
// replayed on top, in order. Until the account has agreed to the health data
// policy, counting an agreement still on its way, the consent step shows in
// the log's place (see showConsent).
function showState() {
  state = applyOps(saved, [...outbox.items, ...sending].map(item => item.change));
  if (!hasConsent(state)) {
    showConsent();
    return;
  }
  if ($("main").hidden) {
    $("auth").hidden = true;
    $("consent").hidden = true;
    $("main").hidden = false;
    $("main-nav").hidden = false;
    $("account-bar").hidden = false;
  }
  render();
  followLogLink();
}

// Shows a change at once, then saves it. A change that can wait goes into the
// outbox first, and syncOutbox sends it. If it can't be sent for lack of a
// connection, it stays on this device and is sent later. If the server turns
// it down or fails, it's undone, and the toast offers "Try again", which makes
// the same change again. `kept()` runs once the change is saved, on the server
// or on this device; `done(reply)` runs once the server has it, at first or on
// a retry. Resolves to the server's reply, or null if the server doesn't have
// the change yet. The agreement to the health data policy goes ahead of
// everything waiting, since the server saves nothing without it. `offer`, an
// action { label, run }, goes with the message that the change is saved on
// this device; `done` shows its own message, so it offers it there.
function changeState(change, done = null, kept = null, offer = null) {
  if (!QUEUEABLE_OPS.includes(change.op)) return sendNow(change, done);
  const item = { id: newId(), change };
  outbox.edit(items => change.op === "consent" ? [item, ...items] : [...items, item]);
  const reply = new Promise(resolve => madeHere.set(item.id, { done, kept, offer, announced: false, resolve }));
  showState();
  syncOutbox();
  return reply;
}

// Sends a change that needs a connection straight away. If it fails, it's
// undone, and the toast offers "Try again".
async function sendNow(change, done) {
  const current = session;
  const userId = account.id;
  const item = { change };
  sending.push(item);
  showState();
  let result = null;
  let failure = null;
  try { result = await enqueue(() => sendLog(change, userId)); } catch (error) { failure = error; console.error(error); }
  if (session !== current) return null;
  sending = sending.filter(other => other !== item);
  if (result) receive(result.log);
  // The account hasn't agreed to the policy, so the consent step shows instead (see showState).
  if (lacksConsent(failure)) forgetConsent();
  showState();
  if (!result) {
    if (!lacksConsent(failure)) saveFailed(change, done);
    return null;
  }
  savedChange(change, null, done, result);
  return result;
}

// A change made in this page has reached the server.
function savedChange(change, kept, done, result) {
  // Saving the same thing again, by "Try again" or from the form, settles the
  // error about it, which would otherwise offer to send an older change.
  const target = changeTarget(change);
  if (target && toast?.target === target) closeToast();
  kept?.();
  done?.(result);
}

function saveFailed(change, done = null, kept = null, offer = null) {
  notify("Couldn’t save that change. Check your connection and try again.", {
    error: true,
    action: { label: "Try again", run: () => changeState(change, done, kept, offer) }
  }).target = changeTarget(change);
}

// The server has no agreement for this account, as after the data was deleted
// on another device, so the log on screen hasn't either. The consent step
// shows until the user agrees again.
function forgetConsent() {
  if (saved?.consent) saved = normalizeState({ ...saved, consent: null });
}

// Sends the outbox to the server, oldest change first, one at a time, through
// the queue. It stops at a change it can't send yet, so nothing goes out of
// order, and tries again on the next sign-in, `online` event, return to the
// tab or SYNC_RETRY. A change the server turns down is dropped. Resolves once
// it has stopped; while it runs, calling it again returns the same promise.
// While it waits for another tab to finish sending, a change made here is
// saved on this device at once, so the user isn't left waiting for it.
function syncOutbox() {
  if (!syncing && account && !deleting) {
    const current = session;
    let read = false;
    // It starts once `syncing` is set, so the status line says it's syncing.
    const run = syncing = Promise.resolve().then(() => sendOutbox(current)).then(again => { read = again; }).finally(() => {
      if (syncing === run) syncing = null;
      if (session !== current) return;
      showLogStatus();
      // Now that it has stopped, the log can be read again (see refreshLog).
      if (read) refreshLog();
    });
  } else if (syncing && waitingTurn === session) {
    announceKept("tab");
  }
  return syncing;
}

// One tab at a time sends a user's outbox: the one holding its Web Lock (see
// outboxLock in sync.mjs), for as long as it sends. A tab that finds the lock
// taken leaves the sending to that tab, tells the user the changes made here
// are saved on this device, and waits its turn. Once the lock is free, it
// sends whatever is left, which is often nothing, since the other tab sends
// every change in the outbox, this tab's too, and then reads the log again
// for what that tab sent (see sentElsewhere).
// A page that closes releases its lock, and one whose log has closed returns
// at once, so no tab waits forever. Where there are no Web Locks, the tab
// sends without one, as before them, and so it does where the browser refuses
// them, as it does where it blocks storage. An outbox that lives only in this
// page (see Outbox in sync.mjs) isn't shared, so it needs no lock either.
// Resolves to whether to read the log again once it has stopped.
async function sendOutbox(current) {
  const locks = navigator.locks;
  if (!locks || outbox.inPage) return sendItems(current);
  const name = outboxLock(account.id);
  let turn = false;
  try {
    const again = await locks.request(name, { ifAvailable: true }, lock => {
      if (!lock || session !== current) return false;
      turn = true;
      return sendItems(current);
    });
    if (turn || session !== current) return again;
  } catch (error) {
    if (turn) throw error;
    return session === current && sendItems(current);
  }
  waitingTurn = current;
  announceKept("tab");
  turn = false;
  try {
    return await locks.request(name, () => {
      if (waitingTurn === current) waitingTurn = null;
      if (session !== current) return false;
      turn = true;
      return sendItems(current);
    });
  } catch (error) {
    if (turn) throw error;
    if (waitingTurn === current) waitingTurn = null;
    return session === current && sendItems(current);
  }
}

// Sends the outbox, holding its lock where there is one (see sendOutbox).
// Resolves to whether to read the log again once it has stopped: after
// changes reached the server, here or from another tab.
async function sendItems(current) {
  const userId = account.id;
  clearTimeout(syncTimer);
  syncProblem = null;
  let synced = false; // Whether a change that had waited on this device reached the server.
  // The changes this page knew were waiting, and those it took out of the
  // outbox itself, to tell the ones another tab sent meanwhile.
  const known = [...outbox.items.map(item => item.id), ...madeHere.keys()];
  const removed = new Set();
  showLogStatus();
  for (;;) {
    outbox.load();
    const item = outbox.items[0];
    if (!item || deleting) break;
    const local = madeHere.get(item.id);
    const fresh = local && !local.announced; // Made in this page and not yet said to be on this device.
    let result = null;
    let failure = null;
    try { result = await enqueue(() => sendLog(item.change, userId)); } catch (error) { failure = error; }
    if (session !== current) return false;
    // The change's run of server errors, which a change the server keeps failing ends with.
    const failed = failedRun(item.failed, failure, Date.now());
    let outcome = syncOutcome({ result, failure, fresh, failed, now: Date.now() });
    if (outcome.unread) {
      // Before giving up on it, read the log, every time: a server that can't
      // be read now either may be down altogether, and then the change waits.
      // A read from before this send doesn't count.
      let readAt = null;
      try {
        const read = await enqueue(() => sendLog(null, userId));
        if (session !== current) return false;
        readAt = Date.now();
        receive(read.log);
        showState();
      } catch (error) {
        if (session !== current) return false;
        console.error(error);
      }
      outcome = syncOutcome({ result, failure, fresh, failed, readAt, now: Date.now() });
    }
    // A change that stays keeps its run, so it survives a reload, and a run that ended is cleared.
    if (!outcome.remove && (item.failed || failed)) {
      outbox.edit(items => items.map(other => other.id !== item.id ? other : failed ? { ...other, failed } : { id: other.id, change: other.change }));
    }
    if (outcome.kind === "consent") {
      outbox.load();
      // An agreement made meanwhile has gone to the front, so it goes next.
      if (outbox.items[0]?.change.op === "consent" && outbox.items[0].id !== item.id) continue;
      console.error(failure);
      syncProblem = "consent";
      forgetConsent();
      showState();
      break;
    }
    if (outcome.remove) {
      outbox.edit(items => items.filter(other => other.id !== item.id));
      madeHere.delete(item.id);
      removed.add(item.id);
    }
    if (outcome.kind === "saved") {
      receive(result.log);
      showState();
      if (fresh) savedChange(item.change, local.kept, local.done, result);
      else synced = true;
      local?.resolve(result);
      continue;
    }
    console.error(failure);
    if (outcome.kind === "rejected") {
      showState();
      notify("Couldn’t sync " + changeName(item.change) + ". Baseline didn’t accept it, so it wasn’t saved.", { error: true }).target = changeTarget(item.change);
      continue;
    }
    if (outcome.kind === "failed") {
      // As before the outbox, a change that fails while the user waits for it is undone.
      showState();
      saveFailed(item.change, local.done, local.kept, local.offer);
      local.resolve(null);
      continue;
    }
    syncProblem = outcome.problem;
    break;
  }
  // Changes that another tab sent while this one waited its turn are no
  // longer waiting here: the server's copy comes with the log read below.
  const elsewhere = sentElsewhere(known.filter(id => !removed.has(id)), outbox.items);
  for (const id of elsewhere) {
    const local = madeHere.get(id);
    if (!local) continue;
    madeHere.delete(id);
    if (!local.announced) local.kept?.();
    local.resolve(null);
  }
  if (syncProblem) {
    announceKept();
    // Without the agreement, trying again changes nothing until the user agrees (see agree).
    if (navigator.onLine !== false && syncProblem !== "consent") syncTimer = setTimeout(reconnect, SYNC_RETRY);
    return false;
  }
  if (!synced && !elsewhere.length) return false;
  // The last reply was the whole log, and reading it again picks up anything
  // another tab sent from this outbox.
  if (synced) notify("Synced.");
  return true;
}

// Tells the user that changes made in this page that the server doesn't have
// yet are saved on this device, or kept only in this tab where storage is
// blocked, once each. `reason` is why they're waiting
// (see keptMessage).
function announceKept(reason = syncProblem) {
  let told = false;
  let offer = null; // What one of them offers, if any (see changeState).
  for (const item of outbox.items) {
    const local = madeHere.get(item.id);
    if (!local || local.announced) continue;
    local.announced = true;
    const target = changeTarget(item.change);
    if (target && toast?.target === target) closeToast();
    local.kept?.();
    local.resolve(null);
    told = true;
    offer = local.offer ?? offer;
  }
  if (told) notify(keptMessage(reason, { inPage: outbox.inPage }), offered(offer));
  showLogStatus();
}

// Back online, or back in the tab: loads sign-in if it failed, sends what's
// waiting on this device, and picks up changes made elsewhere.
function reconnect() {
  clearTimeout(syncTimer);
  if (!state || navigator.onLine === false) return;
  if (!account.confirmed) {
    if (clerkReady) return; // Still loading.
    cacheUpdating = cachedAt !== null;
    showLogStatus();
    // Once Clerk has loaded, its listener confirms the user (see confirmLog).
    connectClerk().catch(error => {
      console.error(error);
      if (!state || account.confirmed) return;
      cacheUpdating = false;
      showLogStatus();
    });
    return;
  }
  if (outbox.length) syncOutbox();
  else refreshLog();
}

// Takes the log as the server returned it. It becomes the saved copy and the
// copy kept on this device, and the screen no longer shows an older copy.
function receive(log) {
  saved = normalizeState(log);
  cachedAt = null;
  try { writeLogCache(localStorage, account.id, saved); } catch { /* Nothing is cached, so the next start shows the skeleton. */ }
  showLogStatus();
  clearBadge();
  return saved;
}

// A reminder marks the app's icon with a badge (see sw.js). It goes once the
// server has a weigh-in for today: on opening, after a save, and after a save
// that waited on this device reaches the server. `saved` is the server's copy,
// so a weigh-in still waiting doesn't count yet. Where there are no badges,
// as in Chrome on Android, this does nothing.
function clearBadge() {
  if (!saved?.entries.some(entry => entry.date === today)) return;
  try { navigator.clearAppBadge?.().catch(() => {}); } catch { /* No badges here. */ }
}

// When a cached copy was saved: "9:41 AM" today, or "Nov 21, 9:41 AM" before.
function cacheTime(ms) {
  const date = new Date(ms);
  const day = localToday(date);
  return (day === today ? "" : shortDate(day) + ", ") + hourFormat.format(date);
}

// Quiet lines under the heading: one while the log on screen is the copy kept
// on this device, and one while changes are waiting on this device (or, with
// storage blocked, only in this tab).
function showLogStatus() {
  const lines = [];
  if (cachedAt !== null) {
    lines.push(cacheUpdating ? "Updating…" : navigator.onLine === false ? "Offline · showing your log as of " + cacheTime(cachedAt)
      : "Couldn’t update. Showing your log as of " + cacheTime(cachedAt) + ".");
  }
  // Changes from an earlier visit, or another tab, count as told.
  if (outbox.items.some(item => madeHere.get(item.id)?.announced !== false)) {
    lines.push(keptWhere({ inPage: outbox.inPage }) + " · " + (syncing || cacheUpdating ? "syncing…" : syncProblem === "offline" || syncProblem === null ? "syncing when you’re back online" : "not synced yet"));
  }
  const element = $("log-status");
  element.hidden = !lines.length;
  element.replaceChildren(...lines.map(text => {
    const line = document.createElement("span");
    line.textContent = text;
    return line;
  }));
}

function shortDate(date) {
  return date.slice(0, 4) === today.slice(0, 4) ? prettyDate(date) : prettyDate(date, "full");
}

// Weights are stored in kg and shown in the user's unit (see weightParts).
const unit = () => state.units.weight;
// "61.6 kg", "135.8 lb" or "9 st 9.8 lb".
const weight = kg => formatWeight(kg, unit());
// A change in weight without its sign: kg, or pounds for stones too.
const amount = kg => formatAmount(kg, unit());
const rateUnit = () => unit() === "kg" ? "kg" : "lb";
const perUnit = kg => unit() === "kg" ? kg : kg / KG_PER_LB;

// Missing values show a quiet dash instead of a big bold one.
function setText(id, text) {
  $(id).textContent = text ?? "—";
  $(id).classList.toggle("is-empty", text == null);
}

function setValue(id, value) {
  setText(id, Number.isFinite(value) ? oneDecimal(value) : null);
}

function setWeight(id, kg) {
  setText(id, Number.isFinite(kg) ? weight(kg) : null);
}

function showHero(average) {
  const hero = $("hero");
  hero.classList.toggle("is-empty", !Number.isFinite(average));
  if (!Number.isFinite(average)) {
    hero.textContent = "—";
    return;
  }
  hero.replaceChildren(...weightParts(average, unit()).flatMap(([number, name]) => {
    const unitSpan = document.createElement("span");
    unitSpan.className = "hero-unit";
    unitSpan.textContent = name;
    return [number, unitSpan];
  }));
}

// The date the overview's figures are as of when it isn't today: the last
// weigh-in's. Days without a weigh-in keep its average (see calculateTrend in
// model.mjs), and so does every figure that comes from it: the hero, the
// weekly trend, the changes, goal progress and its forecast. Null for an empty
// log, or with a weigh-in today.
const asOf = () => status.kind !== "empty" && status.lastDate !== today ? status.lastDate : null;

// The top of the overview, which depends on the state of the log (see logStatus
// in model.mjs, and data-status on #main for the styles):
// - An empty log has "Log your first weigh-in" and a line on the average, with
//   no facts. showPage and showBodyFat leave out the rest of the overview.
// - After a break of 10 days or more, the hero keeps the last average in grey,
//   says when it was, and invites the next weigh-in, which ends the state.
// - Otherwise, the average as of the last weigh-in, with its date when that
//   isn't today. It's the same figure as after a break, which only greys it
//   once there's no average today.
// Nothing here blames anyone for a break.
function showMetrics() {
  const latest = trend.readings.at(-1);
  const height = state.height;
  const { kind } = status;
  $("main").dataset.status = kind;
  $("avg-title").textContent = kind === "empty" ? "Log your first weigh-in" : kind === "lapsed" ? "Last 10-day average" : "10-day average";
  $("hero").hidden = kind === "empty";
  showHero(status.lastAverage);
  const count = trend.current?.count ?? 0;
  const since = asOf();
  // After the count, the highest and lowest of those weigh-ins, once there are
  // two. The Trend section has the same pair, with when each was.
  const spread = highLow ? " · highest " + weight(highLow.high.weight) + ", lowest " + weight(highLow.low.weight) : "";
  $("avg-detail").textContent = kind === "empty" ? "Baseline averages your last " + WINDOW_DAYS + " days, so day-to-day swings don’t hide where you are."
    : kind === "lapsed" ? "Your last weigh-in was " + shortDate(status.lastDate) + ", " + status.daysAgo + " days ago. Your average then was " + weight(status.lastAverage) + ". Log today to pick up where you left off."
    : (since ? "As of " + shortDate(since) + " · from " : "From ") + count + (count === 1 ? " weigh-in" : " weigh-ins") + (since ? " in " : " in the last ") + WINDOW_DAYS + " days" + spread;
  showRate();
  showFigures();
  $("facts").hidden = kind === "empty";
  setWeight("weight-value", latest?.weight);
  $("weight-detail").textContent = latest ? shortDate(latest.date) : "";
  // Height lives in Settings. Without one, BMI offers to add it here. BMI uses
  // the latest weigh-in, so its date shows with it.
  $("bmi-fact").hidden = !state.preferences.showBmi;
  const bmiValue = bmi(latest?.weight, height);
  setValue("bmi-value", bmiValue);
  $("bmi-detail").textContent = Number.isFinite(bmiValue) ? shortDate(latest.date) : "";
  $("bmi-add").hidden = Boolean(height);
  $("fat-fact").hidden = !state.preferences.showBodyFat;
  showFatFact();
  showGoal();
  // A quiet offer of a goal, for the first two weeks of a log without one.
  $("goal-invite").hidden = Boolean(state.goal) || !latest || logAge() >= NEW_LOG_DAYS;
}

// A log's first two weeks, while the goal line under the average and the hint
// about past dates under the log form show.
const NEW_LOG_DAYS = 14;
// Days since the first weigh-in, for a log that has one through today.
const logAge = () => dayOf(today) - dayOf(state.entries[0].date);

// "Your weekly trend shows after 8 weigh-ins over 2 weeks.", or "returns" for a
// log where it has shown before, as after a break.
const trendPending = () => "Your weekly trend " + (weeklyTrendShown(state.entries, today) ? "returns" : "shows") +
  " after " + RATE_MIN_ENTRIES + " weigh-ins over " + RATE_MIN_SPAN / 7 + " weeks.";

// Waists follow the height unit: centimeters, or inches for feet and inches.
const waist = cm => formatWaist(cm, state.units.height);

// A change in waist between two measurements as shown: "−3.0 cm".
function waistChange(from, to) {
  const tenths = waistTenths(to, state.units.height) - waistTenths(from, state.units.height);
  return (tenths < 0 ? "−" : tenths > 0 ? "+" : "") + oneDecimal(Math.abs(tenths) / 10) + " " + waistParts(to, state.units.height)[0][1];
}

// The latest body fat estimate, among the facts, with its date, even when a
// later waist measurement has none. Without any estimate, a dash with what one
// needs instead of a date. The section at the bottom of the overview has the rest.
function showFatFact() {
  const latest = fat.at(-1);
  const estimate = fat.findLast(point => point.bodyFat !== null);
  setText("fat-value", estimate ? percent(estimate.bodyFat) : null);
  $("fat-detail").textContent = estimate ? shortDate(estimate.date) : latest ? fatNeeds(latest) : "";
  $("fat-label").textContent = latest ? "Update" : "Add";
  // The name starts with the word shown, so voice control finds it.
  $("fat-label").setAttribute("aria-label", latest ? "Update body fat with a new waist measurement" : "Add a waist measurement for body fat");
}

// Why a waist measurement has no estimate (see bodyFat in model.mjs), short
// enough to sit on the fact's line on a phone.
const fatNeeds = point => !state.sex ? "No formula chosen" : point.weight === null ? "No weigh-in near its date" : "Outside the formula’s range";

// Up to two decimals, as the target rate is entered, and at least one.
const rateFormat = new Intl.NumberFormat("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 2 });

function showGoal() {
  const goal = state.goal;
  setWeight("goal-value", goal?.weight);
  $("goal-label").textContent = goal ? "Edit" : "Set";
  $("goal-label").setAttribute("aria-label", goal ? "Edit your goal of " + spokenWeight(goal.weight, unit()) : "Set a goal weight");
  showProgress();
  showCaution();
  showForecast();
}

// A bold lead followed by quieter detail, as in the weekly trend line.
function writeLine(element, lead, rest = "") {
  const strong = document.createElement("strong");
  strong.textContent = lead;
  element.replaceChildren(strong, rest);
}

// Progress is measured with the average as of the last weigh-in, and the note
// starts with that weigh-in's date when it isn't today. After a break, the bar
// stays where the last average left it, in grey. `progress` stays today's,
// which then has none, so the forecast stays hidden and the next weigh-in
// isn't counted as reaching milestones (see celebrate). Once a goal with a
// choice of what happens then has been reached, the note speaks to that choice
// (holdingOf). The words come from progressView in goal.mjs.
function showProgress() {
  const stale = status.kind === "lapsed";
  const view = progressView(stale ? goalProgress(state.goal, status.lastAverage, unit()) : progress, { unit: unit(), since: asOf(), today, holding: holdingOf(state.goal, trend.readings, unit()) });
  $("goal-progress").hidden = !view.shown;
  $("goal-progress").classList.toggle("is-stale", stale);
  if (!view.shown) return;
  const note = $("progress-note");
  $("progress-track").hidden = !view.track;
  note.classList.toggle("is-pending", view.pending);
  if (view.track) {
    $("progress-fill").style.width = view.track.fill * 100 + "%";
    $("progress-track").replaceChildren($("progress-fill"), ...view.track.ticks.map(at => {
      const tick = document.createElement("span");
      tick.className = "progress-tick";
      tick.style.left = at * 100 + "%";
      return tick;
    }));
  }
  if (view.note.text !== undefined) note.textContent = view.note.text;
  else {
    writeLine(note, view.note.lead, view.note.rest);
    if (view.note.prefix) note.prepend(view.note.prefix);
  }
}

// Hiding the note about fast loss lasts for that goal, known by its start date,
// on this device. The page also remembers it, in case the device can't store it.
const hiddenCautions = new Set();
const cautionKey = () => fastLossHiddenKeyFor(account.id);

function cautionHidden(goal) {
  if (hiddenCautions.has(account.id + " " + goal.startDate)) return true;
  try { return localStorage.getItem(cautionKey()) === goal.startDate; } catch { return false; }
}

// A quiet line under the progress when a loss goal's weight has come down
// faster than its cap for three weeks (see fastLossCaution). It informs and
// never changes the goal.
function showCaution() {
  const goal = state.goal;
  const show = Boolean(goal) && !cautionHidden(goal) && fastLossCaution(state.entries, goal, today, unit());
  $("fast-loss").hidden = !show;
  if (!show) return;
  $("fast-loss-text").textContent = fastLossText(goal, unit());
}

function setRate(id, { text, empty }) {
  $(id).textContent = text;
  $(id).classList.toggle("is-empty", empty);
}

// The forecast of when the goal is reached, as forecastView in goal.mjs says.
// Like the average, the rates and dates run from the last weigh-in. It stays
// closed once a goal with a choice of what happens then has been reached.
function showForecast() {
  const view = forecastView({
    goal: state.goal, progress, source: rateSource, weeklyRate,
    overall: overallRate(state.goal, trend.current?.average, status.lastDate, unit()),
    lastDate: status.lastDate, today, unit: unit(), pending: trendPending(),
    holding: holdingOf(state.goal, trend.readings, unit())
  });
  $("forecast").hidden = !view.open;
  if (!view.open) return;
  for (const input of $("rate-choice").querySelectorAll("input")) input.checked = input.value === view.checked;
  setRate("rate-committed", view.rates.committed);
  setRate("rate-current", view.rates.current);
  $("rate-overall-name").textContent = view.overallName;
  setRate("rate-overall", view.rates.overall);

  const lead = $("forecast-lead");
  $("forecast-table").hidden = !view.table;
  if (view.lead.button) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "text-button";
    button.dataset.goalRate = "";
    button.textContent = view.lead.button;
    lead.replaceChildren(button, view.lead.after);
  } else if (view.lead.strong) {
    const strong = document.createElement("strong");
    strong.textContent = view.lead.strong;
    lead.replaceChildren(view.lead.before, strong, view.lead.after);
  } else lead.textContent = view.lead.text;
  if (!view.rows) return;
  $("forecast-rows").innerHTML = view.rows.map(row => "<tr><td>" + row.label + "</td>" +
    '<td class="num">' + weightCell(row.weightKg, unit()) + '</td><td class="num">' + row.due + "</td></tr>").join("");
}

// The change in the average that sits beside the weekly trend under it.
const HERO_CHANGE_DAYS = 30;

// The line under the average: the weekly trend in words (weeklyTrendWords in
// model.mjs), bold when it's moving or steady but not while it isn't clear yet,
// with the 30-day change after it.
function showRate() {
  const line = $("rate-detail");
  line.hidden = status.kind === "empty";
  line.classList.toggle("is-pending", !weeklyRate);
  if (!weeklyRate) {
    line.textContent = trendPending();
    return;
  }
  const { lead, rest } = weeklyTrendWords(weeklyRate, unit());
  // Then the 30-day change in the average, the figure from the Trend section.
  // Like the average above it and the trend, it runs to the last weigh-in, and
  // says so when that isn't today.
  const month = averageChanges(trend, unit()).find(change => change.days === HERO_CHANGE_DAYS);
  const since = asOf();
  const change = !month ? "" : " · " + signedAmount(month.change, unit()) + (since ? " in the " + HERO_CHANGE_DAYS + " days to " + shortDate(since) : " in " + HERO_CHANGE_DAYS + " days");
  if (lead) writeLine(line, lead, rest + change);
  else line.replaceChildren(rest + change);
}

// One label and value in a row of figures, styled like the facts. A null
// value shows a quiet dash, read out as `missing`. A `quiet` value is a word
// rather than a figure, such as "Steady", or a figure that isn't clear yet.
// `value` can be a node, for words only screen readers hear.
function figure(label, value, note = "", missing = "", quiet = false) {
  const item = document.createElement("div");
  item.className = "fact";
  const term = document.createElement("dt");
  term.textContent = label;
  const number = document.createElement("span");
  number.className = "fact-value";
  number.classList.toggle("is-empty", value === null || quiet);
  if (value === null) {
    number.innerHTML = '<span aria-hidden="true">—</span><span class="sr-only"></span>';
    number.lastChild.textContent = missing;
  } else number.replaceChildren(value);
  const detail = document.createElement("dd");
  detail.append(number);
  if (note) {
    const span = document.createElement("span");
    span.className = "fact-note";
    span.textContent = note;
    detail.append(span);
  }
  item.append(term, detail);
  return item;
}

// Changes in the average and the recent high and low, above the chart. They
// need a weigh-in in the last 10 days, like the average itself, and like it
// they're as of the last weigh-in, with a line that says so when that isn't
// today. An empty log has no Trend section at all, rather than an empty chart.
function showFigures() {
  $("trend").hidden = status.kind === "empty";
  $("trend-figures").hidden = !trend.current;
  if (!trend.current) return;
  const changes = averageChanges(trend, unit());
  $("change-figures").hidden = !changes.length;
  $("change-pending").hidden = changes.length > 0;
  $("change-figures").replaceChildren(...changes.map(({ days, change }) => figure(days === null ? "All-time change" : days + "-day change", signedAmount(change, unit()))));
  const since = asOf();
  $("figures-as-of").hidden = !since;
  $("figures-as-of").textContent = since ? "As of " + shortDate(since) + ", your last weigh-in." : "";
  // The 10 days end on the last weigh-in, so with an earlier one, "16 days ago"
  // would read as outside them: the date says when instead.
  const when = entry => since ? shortDate(entry.date) : daysAgo(entry.daysAgo);
  $("range-figures").hidden = !highLow;
  $("range-figures").replaceChildren(...!highLow ? [] : [
    figure("Highest in " + WINDOW_DAYS + " days", weight(highLow.high.weight), when(highLow.high)),
    figure("Lowest in " + WINDOW_DAYS + " days", weight(highLow.low.weight), when(highLow.low))
  ]);
}

function syncEntryForm() {
  const date = $("entry-date").value;
  const entry = state.entries.find(item => item.date === date);
  if (autoFill) writeWeight("entry-weight", entry?.weight);
  // aria-disabled keeps the button focusable when repeated presses reach today.
  $("next-day").setAttribute("aria-disabled", String(validDate(date) && date >= today));
  $("save-label").textContent = entry ? "Update entry" : "Save entry";
  // The hint about past dates helps while the log is new, and once a date other
  // than today is picked. After that it would sit under Save every day.
  $("entry-hint").textContent = status.kind === "empty" ? "Your first weigh-in starts your log."
    : entry ? "You have a weigh-in on this date."
    : logAge() < NEW_LOG_DAYS || date !== today ? "Choose an earlier date to add a past weigh-in." : "";
}

// The log page groups each page's rows by month (see tableBodies in log-views.mjs),
// and on it, notes can be found (see noteFilterView). Overview's Recent entries
// are never filtered.
function showTable(isLog) {
  const filter = isLog ? noteFilterView(trend.readings, noteFilter) : null;
  const readings = filter ? filter.readings : trend.readings;
  const total = readings.length;
  $("note-filter").hidden = !filter?.controls;
  $("note-filter-status").textContent = filter?.message ?? "";
  $("note-filter-clear").hidden = !filter?.empty;
  const shown = tablePage({ total, page, isLog });
  page = shown.page;
  const rows = readings.slice(shown.start, shown.end).reverse()
    .map(point => ({ ...point, rate: calculateRate(state.entries, point.date, unit()) }));
  // The note on "~" shows while a row shown has one.
  $("trend-note").hidden = !rows.some(point => point.rate?.state === "unclear");
  $("entries-title").textContent = isLog ? "All entries" : "Recent entries";
  $("view-log").hidden = isLog || !trend.readings.length;
  $("action-heading").hidden = !total;
  const table = $("entry-table");
  $("table-empty").hidden = trend.readings.length > 0;
  rebuildRows(table, "data-edit", () => {
    for (const body of [...table.tBodies]) body.remove();
    table.insertAdjacentHTML("beforeend", tableBodies(rows, { isLog, unit: unit(), today }));
  }, entriesFallback);
  $("pagination").hidden = !isLog || shown.pages <= 1;
  $("page-count").textContent = "Page " + (page + 1) + " of " + shown.pages;
  $("prev-page").disabled = page === 0;
  $("next-page").disabled = page >= shown.pages - 1;
}

// The body fat section at the bottom of the overview: the latest estimate and
// the change since the first, a chart of every estimate, and the measurements.
// With no weigh-ins and no measurements, the section is one line that offers
// Log waist.
function showBodyFat() {
  const estimates = fat.filter(point => point.bodyFat !== null);
  const latest = estimates.at(-1);
  const invite = status.kind === "empty" && !fat.length;
  $("fat-invite").hidden = !invite;
  $("fat-head").hidden = invite;
  $("fat-note").hidden = invite;
  const lead = $("fat-lead");
  lead.hidden = invite || estimates.length > 0;
  lead.textContent = !fat.length ? "Measure your waist now and then and log it here. Baseline estimates your body fat from it and your 10-day average."
    : !state.sex ? "Choose a formula in Log waist to see your body fat."
    : "Your body fat shows once a waist measurement has a weigh-in in the 10 days up to it.";
  $("fat-figures").hidden = !latest;
  $("fat-chart-wrap").hidden = !latest;
  if (latest) {
    const lastWaist = fat.at(-1);
    const change = bodyFatChange(fat);
    $("fat-figures").replaceChildren(
      figure("Body fat", percent(latest.bodyFat), shortDate(latest.date)),
      figure("Waist", waist(lastWaist.waist), lastWaist === latest ? "" : shortDate(lastWaist.date)),
      ...change ? [figure("Change since " + shortDate(change.from.date), signedPercent(change.change), waistChange(change.from.waist, change.to.waist) + " waist")] : []
    );
    fatChart.update(estimates, today, state.units);
  }
  showWaistRows();
}

// The measurements, newest first: the latest few, or all of them.
function showWaistRows() {
  const rows = [...fat].reverse();
  const shown = allWaists ? rows : rows.slice(0, WAIST_ROWS);
  $("waist-table-wrap").hidden = !rows.length;
  rebuildRows($("waist-rows"), "data-waist-edit", () => { $("waist-rows").innerHTML = shown.map(point => '<tr data-waist-edit="' + point.date + '">' + dateCell(point.date, today) +
    '<td class="num">' + waistParts(point.waist, state.units.height).map(([number, name]) => number + '<span class="table-unit">' + name + "</span>").join("") + "</td>" +
    '<td class="num">' + (point.weight === null ? dashCell("No weigh-ins in the 10 days up to it") : weightCell(point.weight, unit())) + "</td>" +
    '<td class="num fat-cell">' + (point.bodyFat === null ? dashCell("No estimate") : percent(point.bodyFat)) + "</td>" +
    '<td class="row-action"><button type="button" class="icon-button" data-waist-edit="' + point.date + '" aria-label="Edit waist measurement for ' + prettyDate(point.date, "full") + '">' + icon("pencil") + "</button></td></tr>").join(""); }, waistFallback);
  const more = $("waist-more");
  more.hidden = rows.length <= WAIST_ROWS;
  more.textContent = allWaists ? "Show fewer" : "Show all " + rows.length;
  more.setAttribute("aria-expanded", String(allWaists));
}

// A month, week or year of the monthly, weekly or yearly summary, from its
// view (see monthView, weekView and yearView in log-views.mjs). A month's or a
// year's card can have a small chart of its average under its dates (`spark`,
// see sparklineView in chart.mjs), or null for none. A week's has none.
function periodItem(view, spark = null) {
  const item = document.createElement("li");
  item.className = "month";
  const head = document.createElement("div");
  head.className = "month-head";
  const title = document.createElement("h3");
  title.textContent = view.title;
  const detail = document.createElement("p");
  detail.className = "month-detail";
  detail.textContent = view.detail;
  head.append(title, detail);
  if (spark) head.append(sparkline(spark));
  // Figures and the milestone note share a column beside the month's name.
  const body = document.createElement("div");
  body.className = "month-body";
  item.append(head, body);
  if (view.figures.length) {
    const figures = document.createElement("dl");
    figures.className = "figures month-figures";
    figures.append(...view.figures.map(({ label, value, note, missing, quiet }) => figure(label, value?.unclear ? unclearValue(value.text) : value, note, missing, quiet)));
    body.append(figures);
  }
  if (view.note) {
    const note = document.createElement("p");
    note.className = "month-note";
    note.textContent = view.note;
    body.append(note);
  }
  return item;
}

// A month's or a year's small chart of its 10-day average, drawn from
// sparklineView in chart.mjs. It's hidden from screen readers: the card's figures say every
// number it shows.
function sparkline(view) {
  const chart = svg("svg", { class: "month-spark", viewBox: view.viewBox, "aria-hidden": "true", focusable: "false" });
  for (const range of view.ranges) chart.append(svg("rect", { class: "spark-goal-range", ...range }));
  for (const goal of view.goals) chart.append(svg("line", { class: "spark-goal", x1: goal.x1, x2: goal.x2, y1: goal.y, y2: goal.y }));
  for (const piece of view.pieces) chart.append(svg("path", { class: piece.thin ? "spark-avg is-thin" : "spark-avg", d: piece.d }));
  for (const point of view.points) chart.append(svg("circle", { class: point.thin ? "spark-single is-thin" : "spark-single", cx: point.cx, cy: point.cy, r: 1.75 }));
  chart.append(svg("circle", { class: "spark-end", cx: view.end.cx, cy: view.end.cy, r: 2.75 }));
  return chart;
}

// A figure that isn't clear yet: a quiet "~−0.2 kg/wk", as in the log (see rateCell in log-views.mjs).
function unclearValue(text) {
  const value = document.createElement("span");
  value.innerHTML = UNCLEAR_MARK;
  value.append(text);
  return value;
}

// Newest month first. Months without weigh-ins (or milestones) share a line
// (see monthEntries in log-views.mjs). Each month's small chart reads the
// days of today's trend, worked out once in render.
function showMonths() {
  const reports = monthlyReports(state.entries, today, unit(), goalsOf(state));
  $("month-list").replaceChildren(...monthEntries(reports).map(entry => {
    if (entry.kind === "month") {
      const view = monthView(entry.report, { unit: unit() });
      return periodItem(view, entry.report.count ? sparklineView(trend.days, { first: entry.report.first, through: entry.report.through, goals: goalsOf(state) }) : null);
    }
    return gapItem(entry.text);
  }));
  $("month-list").hidden = !reports.length;
  $("months-empty").hidden = reports.length > 0;
  $("months-note").hidden = !reports.length;
}

// A line for a run of months, weeks or years without weigh-ins.
function gapItem(text) {
  const gap = document.createElement("li");
  gap.className = "month-gap";
  gap.textContent = text;
  return gap;
}

// Newest week first, as the monthly summary lists months, showing the newest
// WEEK_ROWS entries until Show all (see weekEntries in log-views.mjs).
function showWeeks() {
  const reports = weeklyReports(state.entries, today, unit(), goalsOf(state));
  const entries = weekEntries(reports, today);
  const shown = allWeeks ? entries : entries.slice(0, WEEK_ROWS);
  $("week-list").replaceChildren(...shown.map(entry => entry.kind === "week"
    ? periodItem(weekView(entry.report, { today, unit: unit() }))
    : gapItem(entry.text)));
  $("week-list").hidden = !reports.length;
  $("weeks-empty").hidden = reports.length > 0;
  $("weeks-note").hidden = !reports.length;
  const more = $("weeks-more");
  more.hidden = entries.length <= WEEK_ROWS;
  more.textContent = allWeeks ? "Show fewer" : "Show all " + entries.length;
  more.setAttribute("aria-expanded", String(allWeeks));
}

// Newest year first, as the monthly summary lists months (see yearEntries in
// log-views.mjs). Years are few, so all of them show. Each year's small chart
// reads the days of today's trend, as each month's does.
function showYears() {
  const reports = yearlyReports(state.entries, today, unit(), goalsOf(state));
  $("year-list").replaceChildren(...yearEntries(reports).map(entry => {
    if (entry.kind === "year") {
      const view = yearView(entry.report, { unit: unit() });
      return periodItem(view, entry.report.count ? sparklineView(trend.days, { first: entry.report.first, through: entry.report.through, goals: goalsOf(state) }) : null);
    }
    return gapItem(entry.text);
  }));
  $("year-list").hidden = !reports.length;
  $("years-empty").hidden = reports.length > 0;
  $("years-note").hidden = !reports.length;
}

// The printed summary (see print.mjs). Print summary and the browser's own
// Print both fill #print-summary as printing starts, and while <html> carries
// data-print the print styles show only it. A log without weigh-ins has
// nothing to print: the buttons are off and say why, and the browser's Print
// prints the screen as it is.
function showPrintButtons() {
  const empty = status.kind === "empty";
  for (const id of ["print-data", "print-months"]) $(id).disabled = empty;
  for (const id of ["print-data-reason", "print-months-reason"]) $(id).hidden = !empty;
}

function printElement(tag, className, text = "") {
  const element = document.createElement(tag);
  if (className) element.className = className;
  element.textContent = text;
  return element;
}

// Labels and values, as in the overview's figures. A null value is a dash,
// and one that isn't clear yet has a ~, as in the monthly summary.
function printFigures(figures) {
  const list = printElement("dl", "print-figures");
  list.append(...figures.map(({ label, value, note }) => {
    const item = printElement("div", "print-figure");
    const detail = document.createElement("dd");
    detail.append(printElement("span", "print-value", value === null ? "—" : value?.unclear ? "~" + value.text : value));
    if (note) detail.append(printElement("span", "print-note", note));
    item.append(printElement("dt", "", label), detail);
    return item;
  }));
  return list;
}

// A bold lead followed by quieter words, after an optional prefix.
function printLine(className, { lead = null, rest = "", prefix = "" }) {
  const line = printElement("p", className, prefix);
  if (lead) line.append(printElement("strong", "", lead));
  line.append(rest);
  return line;
}

function printBlock(title, ...children) {
  const block = printElement("section", "print-block");
  block.append(printElement("h2", "", title), ...children.filter(Boolean));
  return block;
}

// The block with the chart of the 10-day average, drawn from printChartView in
// print.mjs at its fixed size, in print-only classes so it's dark on white in
// either theme. Its dates, and why its line is dashed, sit beside the heading.
function printChart(view) {
  const text = ({ x, y, text }, attributes = {}) => svg("text", { x, y, ...attributes }, text);
  const chart = svg("svg", { class: "print-chart", viewBox: view.viewBox, role: "img", "aria-label": view.label });
  // A goal to stay around has a light band under everything else, its gridlines included.
  if (view.range) chart.append(svg("rect", { class: "print-goal-range", ...view.range }));
  for (const line of view.grid) chart.append(svg("line", { class: "print-grid", x1: line.x1, x2: line.x2, y1: line.y, y2: line.y }), text(line.label, { "text-anchor": "end" }));
  for (const date of view.dates) {
    if (date.grid) chart.append(svg("line", { class: "print-grid-v", x1: date.grid.x, x2: date.grid.x, y1: date.grid.y1, y2: date.grid.y2 }));
    chart.append(text(date, { "text-anchor": "middle" }));
  }
  // Past goals are gray hairlines over their own days, under the goal's line.
  for (const line of view.pastGoals) chart.append(svg("line", { class: "print-goal-past", x1: line.x1, x2: line.x2, y1: line.y, y2: line.y }));
  if (view.goal) chart.append(svg("line", { class: "print-goal", x1: view.goal.x1, x2: view.goal.x2, y1: view.goal.y, y2: view.goal.y }));
  for (const piece of view.pieces) chart.append(svg("path", { class: piece.thin ? "print-avg is-thin" : "print-avg", d: piece.d }));
  for (const point of view.points) chart.append(svg("circle", { class: point.thin ? "print-avg-single is-thin" : "print-avg-single", cx: point.cx, cy: point.cy, r: 2.5 }));
  chart.append(svg("circle", { class: "print-end", cx: view.end.cx, cy: view.end.cy, r: 3.5 }), text(view.end.label, { class: "print-end-label" }));
  if (view.goal) chart.append(text(view.goal.label, { class: "print-goal-label" }));
  const figure = printElement("figure", "print-chart-figure");
  figure.append(chart);
  const block = printBlock(view.title, printElement("p", "print-note", view.caption), view.note && printElement("p", "print-note print-chart-key", view.note), figure);
  block.classList.add("print-chart-block");
  return block;
}

// Empties #print-summary, so the page prints as it is. Closing the log does
// this too, so no copy of it stays on the page after signing out.
function clearPrintSummary() {
  delete document.documentElement.dataset.print;
  $("print-summary").replaceChildren();
}

// Fills #print-summary from the log on screen, and says whether there's a summary to print.
function fillPrintSummary() {
  if (state && !$("main").hidden) syncDay();
  const view = state && !$("main").hidden ? printView(state, today) : null;
  if (!view) {
    clearPrintSummary();
    return false;
  }
  const section = $("print-summary");
  const head = printElement("header", "print-head");
  const heading = printElement("h1", "", view.heading);
  heading.id = "print-heading";
  head.append(heading, printElement("p", "print-range", view.range), printElement("p", "print-dates", view.asOf + " · " + view.printed));

  const average = printBlock(view.average.title,
    printElement("p", "print-hero" + (view.average.stale ? " is-stale" : ""), view.average.value),
    printElement("p", "print-detail", view.average.detail),
    printLine("print-trend", view.trend));

  const chartView = printChartView(state, today);
  const chart = chartView && printChart(chartView);

  const changes = printBlock("Figures",
    view.figuresNote && printElement("p", "print-detail", view.figuresNote),
    !view.changes.length && printElement("p", "print-detail", view.changesPending),
    printFigures([...view.changes, ...view.highLow, ...view.body]));

  let goal = null;
  if (view.goal) {
    const { forecast } = view.goal;
    let lead = null;
    if (forecast) {
      lead = printElement("p", "print-detail", forecast.text ?? forecast.before);
      if (forecast.strong) lead.append(printElement("strong", "", forecast.strong), forecast.after);
    }
    goal = printBlock("Goal", printFigures(view.goal.figures), printLine("print-progress", view.goal.progress),
      lead, forecast && printElement("p", "print-note", forecast.basis));
  }

  const months = printElement("ol", "print-months");
  months.append(...view.months.map(month => {
    const item = printElement("li", "print-month");
    const title = printElement("div", "print-month-head");
    title.append(printElement("h3", "", month.title), printElement("p", "print-note", month.detail));
    item.append(title);
    if (month.figures.length) item.append(printFigures(month.figures));
    if (month.note) item.append(printElement("p", "print-detail", month.note));
    return item;
  }));
  const monthly = printBlock("Last " + (view.months.length === 1 ? "month" : view.months.length + " months") + " with weigh-ins", months,
    view.unclear && printElement("p", "print-note", "~ marks a weekly trend that isn’t clear yet."));

  section.replaceChildren(head, average, ...chart ? [chart] : [], changes, ...goal ? [goal] : [], monthly);
  document.documentElement.dataset.print = "summary";
  return true;
}

function printSummary() {
  if (fillPrintSummary()) window.print();
}

const VIEWS = { "#weight-log": "entries", "#monthly-summary": "months", "#weekly-summary": "weeks", "#yearly-summary": "years", "#settings": "settings", "#your-data": "data" };
// "overview", one of the log's views ("entries", "months", "weeks" or "years"), "settings" or
// "data" (Your data, linked from Settings and the footer).
function currentView() { return VIEWS[location.hash] ?? "overview"; }
const VIEW_TITLES = { overview: "Baseline", entries: "Weight log · Baseline", months: "Monthly summary · Baseline", weeks: "Weekly summary · Baseline", years: "Yearly summary · Baseline", settings: "Settings · Baseline", data: "Your data · Baseline" };
const PAGE_TITLES = { log: "Weight log", settings: "Settings", data: "Your data" };

function markCurrent(links, current) {
  for (const id of links) {
    if (id === current) $(id).setAttribute("aria-current", "page");
    else $(id).removeAttribute("aria-current");
  }
}

function showPage() {
  const view = currentView();
  // The page: "overview", "log", "settings" or "data". The nav marks the first
  // three; Your data has no link of its own there.
  const summary = view === "months" || view === "weeks" || view === "years";
  const section = view === "entries" || summary ? "log" : view;
  const isLog = section === "log";
  // A new account's overview is the first-run screen (see showFirstRun).
  const firstRun = section === "overview" && wantsFirstRun();
  const overview = section === "overview" && !firstRun;
  document.body.dataset.view = firstRun ? "first-run" : section;
  document.title = firstRun ? "Your first weigh-in · Baseline" : VIEW_TITLES[view];
  // The overview is a page for today, so today's date is its heading.
  $("page-title").textContent = firstRun ? "Your first weigh-in" : PAGE_TITLES[section] ?? prettyDate(today, "day");
  $("overview-view").hidden = !overview;
  showFirstRun(firstRun);
  $("log-tabs").hidden = !isLog;
  // An empty log's overview leaves out Recent entries; the log keeps its line about them.
  $("entries").hidden = !(overview && status.kind !== "empty" || view === "entries");
  $("months").hidden = view !== "months";
  $("weeks").hidden = view !== "weeks";
  $("years").hidden = view !== "years";
  $("settings-view").hidden = section !== "settings";
  $("data-view").hidden = section !== "data";
  // Settings and Your data show the account in full, so the line about it would repeat it.
  $("storage-status").hidden = section === "settings" || section === "data";
  $("footer-data-link").hidden = section === "data";
  markCurrent(["overview-link", "log-link", "settings-link"], section + "-link");
  markCurrent(["entries-link", "months-link", "weeks-link", "years-link"], summary ? view + "-link" : "entries-link");
  const first = trend.readings[0];
  const last = trend.readings.at(-1);
  const total = trend.readings.length;
  $("heading-detail").textContent = !isLog || !first ? ""
    : (first === last ? prettyDate(first.date, "full") : prettyDate(first.date, "full") + " – " + prettyDate(last.date, "full")) +
      " · " + total + (total === 1 ? " entry" : " entries");
  if (view === "months") showMonths();
  else if (view === "weeks") showWeeks();
  else if (view === "years") showYears();
  else if (overview || isLog) showTable(isLog);
  // Body fat sits under the recent entries, on the overview only, unless it's hidden in Settings.
  const bodyFatShown = overview && state.preferences.showBodyFat;
  $("body-fat").hidden = !bodyFatShown;
  if (overview) drawChart();
  if (bodyFatShown) showBodyFat();
  showInstallHint();
}

// A new account's overview: one screen that takes the first weigh-in, in a
// unit picked from the browser's language (see defaultUnits in model.mjs). It
// shows in the overview's place once the account has agreed to the health
// data policy, until anything is saved or "Skip for now" starts the log. It
// waits while a log from before accounts is on its way into the account (see
// importAfterConsent), so an account that takes one in never sees it.
let firstRunUnits = null; // The units it offers: from the browser's language, then as picked. Null until it shows.
let firstRunOpen = false; // Whether it's on the page.

function wantsFirstRun() {
  if (!state || state.started || !hasConsent(state)) return false;
  try { return !hasLegacyLog(localStorage, account.id); } catch { return true; }
}

function showFirstRun(open) {
  const appearing = open && !firstRunOpen;
  firstRunOpen = open;
  $("first-run").hidden = !open;
  if (!open) return;
  firstRunUnits ??= defaultUnits(navigator.languages?.[0] ?? navigator.language);
  pickFirstRunUnit(firstRunUnits.weight);
  if (appearing) $("first-run-weight").focus({ preventScroll: true });
}

// Picking a unit says what the number typed is in, so the number stays as it is.
function pickFirstRunUnit(choice) {
  firstRunUnits = { ...firstRunUnits, weight: choice };
  for (const input of document.querySelectorAll('[name="first-run-unit"]')) input.checked = input.value === choice;
  setWeightInput("first-run-weight", choice);
  $("first-run-lead").textContent = "Your weight swings by " + (choice === "kg" ? "a kilo" : "two pounds") +
    " or more from day to day, so Baseline shows the average of your last " + WINDOW_DAYS + " days.";
}

// Saving the first weigh-in, or skipping it, saves the unit picked, with the
// height unit that goes with the browser's language, unless they're the
// units already saved.
function saveFirstRunUnits() {
  const units = { weight: firstRunUnits.weight, height: firstRunUnits.height };
  if (units.weight !== state.units.weight || units.height !== state.units.height) changeState({ op: "set-units", units });
}

// Either change starts the log, so the overview takes the screen's place.
function leaveFirstRun() {
  window.scrollTo({ top: 0, behavior: "auto" });
  $("main").focus({ preventScroll: true });
}

// `announce` reads the forecast out, as after a press of Show forecast.
function drawChart(announce = false) {
  $("legend-goal").hidden = !state.goal;
  // The forecast looks half as far ahead as the chart looks back.
  const span = dayOf(today) - rangeStart(trend, range, today) + 1;
  const forecast = trendForecast ? forecastTrend(state.entries, today, forecastReach(span), unit()) : null;
  showTrendForecast(forecast, announce);
  chart.update(trend, range, today, goalsOf(state), unit(), forecast);
}

// The first weeks of a loss often include water, which makes the pace look
// faster than it will stay. They count from the first weigh-in, or from the
// start of a loss goal when that's later.
const EARLY_LOSS_DAYS = 28;

function earlyLoss() {
  const goalStart = progress?.direction === "lose" ? dayOf(state.goal.startDate) : -Infinity;
  return dayOf(today) - Math.max(dayOf(state.entries[0].date), goalStart) < EARLY_LOSS_DAYS;
}

// What goes with the forecast on the chart (forecastTrend): the button's
// label, the legend's key, and the forecast in words under the chart. The
// forecast follows the weekly trend, so it waits for one. With nothing to
// show, the words say when it will.
function showTrendForecast(forecast, announce) {
  $("forecast-toggle").textContent = trendForecast ? "Hide forecast" : "Show forecast";
  $("legend-forecast").hidden = !forecast;
  $("trend-forecast").hidden = !trendForecast;
  $("forecast-method").hidden = !forecast;
  const words = $("forecast-words");
  if (!trendForecast) {
    if (announce) $("chart-announce").textContent = "Forecast hidden.";
    return;
  }
  if (!forecast) {
    words.textContent = "The forecast follows your weekly trend, which " + (weeklyTrendShown(state.entries, today) ? "returns" : "shows") +
      " after " + RATE_MIN_ENTRIES + " weigh-ins over " + RATE_MIN_SPAN / 7 + " weeks.";
  } else {
    const last = forecast.points.at(-1);
    const strong = document.createElement("strong");
    // In the same three states as the line under the average, from the same trend.
    if (forecast.state === "moving") {
      strong.textContent = weight(last.average) + " on " + shortDate(last.date);
      words.replaceChildren("If your average keeps going " + (forecast.perWeek < 0 ? "down " : "up ") + amount(forecast.perWeek) + " a week, it would be about ", strong,
        ", likely " + formatRange(last.low, last.high, unit()) + "." + (forecast.perWeek < 0 && earlyLoss() ? " Early weeks often include water loss, so the pace may slow." : ""));
    } else {
      strong.textContent = formatRange(last.low, last.high, unit());
      words.replaceChildren((forecast.state === "steady" ? "Your weight is steady" : "Your weekly trend isn’t clear yet") + ", so on " + shortDate(last.date) + " your average would likely be ", strong, ".");
    }
  }
  if (announce) $("chart-announce").textContent = words.textContent;
}

function render() {
  trend = calculateTrend(state.entries, today);
  status = logStatus(state.entries, today);
  highLow = trend.current ? recentRange(state.entries, status.lastDate) : null;
  weeklyRate = rateAsOf(state.entries, today, unit());
  progress = goalProgress(state.goal, trend.current?.average, unit());
  fat = bodyFatHistory(state.entries, state.waists, state.sex, today);
  $("entry-date").max = today;
  applyUnits();
  showMetrics();
  showSettings();
  syncEntryForm();
  showLogBar();
  showPage();
  showAccount();
  showLogStatus();
  showPrintButtons();
}

// The account: the line at the bottom of the page, the email in Settings, the
// agreement and what Your data offers, and the consent step's way out.
function showAccount() {
  $("storage-status").textContent = (account.email ? "Signed in as " + account.email + ". " : "") + "Your log is saved to your account.";
  // Before Clerk has loaded, the log on screen is the copy on this device, which doesn't keep the email.
  $("account-email").textContent = account.email || "Shows once Baseline reaches your account.";
  $("account-email").classList.toggle("is-empty", !account.email);
  showYourData();
  if (!$("consent").hidden) showConsentChoices();
}

// When the account agreed, in the reader's time zone: "Agreed on Nov 23, 2026".
// An agreement made on this device has no time until the server records it.
function showAgreement() {
  // Clerk can report a profile change while a log is still loading.
  if (!state) return;
  const consent = state.consent;
  $("consent-value").textContent = !consent ? "" : consent.at ? "Agreed on " + prettyDate(localToday(new Date(consent.at)), "full") : "Agreed on this device, not synced yet";
  $("consent-version").textContent = prettyDate(CONSENT_VERSION, "full");
}

// Until the account agrees to the current health data policy, this step shows
// in place of the log (see showState). Nothing is saved before, and the server
// turns down any change that would save data (see needsConsent in
// server/ops.mjs). An account that already holds a log can still download or
// delete it without agreeing, or sign out.
function showConsent() {
  const appearing = $("consent").hidden;
  showAuth("consent");
  if (appearing) {
    $("consent-agree").checked = false;
    $("consent-continue").disabled = true;
    window.scrollTo({ top: 0, behavior: "auto" });
  }
  // The agreement on record, if any, is to an older version of the policy.
  const earlier = state.consent;
  const change = $("consent-change");
  change.hidden = !earlier && !holdsData(state);
  change.textContent = earlier ? "The health data policy has changed since you agreed to it" + (earlier.at ? " on " + prettyDate(localToday(new Date(earlier.at)), "full") : "") + ". Read what it says now, then agree to keep using Baseline."
    : "Baseline now asks before it stores health data. Your log is still here, and nothing changes until you choose.";
  showConsentChoices();
}

// Whether the account holds anything that a download would carry.
const holdsData = log => log.entries.length > 0 || log.waists.length > 0 || log.height !== null || log.goal !== null || log.reminder !== null;

function showConsentChoices() {
  const data = holdsData(state);
  const whole = canDeleteAccount();
  $("consent-other-text").textContent = data ? "Your log stays as it is, and nothing new is saved. You can download it or delete it, or sign out."
    : "Nothing has been saved. You can sign out" + (whole ? " or delete your account." : ".");
  $("consent-download").hidden = !data;
  $("consent-delete-data").hidden = !data;
  $("consent-delete-account").hidden = !whole;
}

// Agreeing shows the log at once. The agreement can wait on this device like
// any change, ahead of the rest, and the server records the time it arrives.
function agree() {
  if (!$("consent-agree").checked || !state || hasConsent(state)) return;
  changeState({ op: "consent", version: CONSENT_VERSION }, importAfterConsent);
  // Unless the first-run screen has put focus in its weight field.
  if (!$("main").hidden && !$("main").contains(document.activeElement)) $("main").focus({ preventScroll: true });
}

// A log saved in this browser before accounts moves into an empty account once
// it has agreed to the policy, as it would have at sign-in (see importBrowserLog).
async function importAfterConsent(reply) {
  if (normalizeState(reply.log).started) return;
  const current = session;
  const userId = account.id;
  let result;
  try { result = await enqueue(() => importBrowserLog(reply, userId)); } catch (error) { console.error(error); return; }
  if (session !== current || !result.imported) return;
  receive(result.log);
  showState();
}

// Until a log is open, the page shows one of these in place of the app.
const authViews = ["auth-loading", "auth-setup", "auth-error", "sign-in", "log-loading", "log-error", "consent"];
const AUTH_TITLES = { "sign-in": "Sign in · Baseline", consent: "Your health data · Baseline" };
// A message over the sign-in form, such as the confirmation that an account
// was deleted. It stays until someone signs in. Null when there is none.
let authNotice = null;

function showAuth(view) {
  for (const id of authViews) $(id).hidden = id !== view;
  $("auth").dataset.view = view;
  // The sign-in screen is Baseline's front page, so it links the health data policy.
  $("auth-note").hidden = view !== "sign-in";
  const notice = view === "sign-in" ? authNotice : null;
  $("auth-notice").textContent = notice ?? "";
  $("auth-notice").hidden = !notice;
  $("auth").setAttribute("aria-busy", String(view.endsWith("-loading")));
  $("auth").hidden = false;
  $("main").hidden = true;
  $("account-bar").hidden = !account;
  $("main-nav").hidden = true;
  document.title = AUTH_TITLES[view] ?? "Baseline";
  showKeptChanges();
}

// How many changes wait on this device for whoever signs in next, while
// nobody is signed in here. Zero where storage is blocked.
function keptChanges() {
  if (account) return 0;
  try { return waitingChanges(localStorage); } catch { return 0; }
}

// The notice over the sign-in form while changes from a session that ended
// without Baseline's Sign out wait on this device (see showSignedOut). It
// gives their count only, and follows other tabs as they send or discard them.
function showKeptChanges() {
  const text = $("auth").dataset.view === "sign-in" ? keptNotice(keptChanges()) : null;
  $("kept-notice-text").textContent = text ?? "";
  $("kept-notice").hidden = !text;
  if (!text && $("discard-dialog").open) $("discard-dialog").close();
}

// Discard them asks first, with Cancel focused, then removes every outbox.
function discardKept() {
  const warning = discardWarning(keptChanges());
  if (!warning) {
    showKeptChanges();
    return;
  }
  $("discard-warning").textContent = warning;
  $("discard-dialog").showModal();
  $("discard-dialog").querySelector(".button.secondary").focus();
}

function confirmDiscard() {
  $("discard-dialog").close();
  if (account) return;
  try { clearOutbox(localStorage); } catch { /* Storage is blocked, so nothing was kept. */ }
  showKeptChanges();
  $("auth").focus();
}

function emailOf(user) {
  return user.primaryEmailAddress?.emailAddress ?? "";
}

// The server saves nothing for an account that hasn't agreed to the health data
// policy, so a browser's old log waits for the agreement (see importAfterConsent).
const importOnceAgreed = (read, userId) => hasConsent(read.log) ? importBrowserLog(read, userId) : read;

// Logs from before accounts were saved online live in this browser. The first
// time an account's online log is empty, the browser's log moves into it.
async function importBrowserLog(result, userId) {
  if (normalizeState(result.log).started) return result;
  const key = storageKeyFor(userId);
  let local;
  try {
    claimLegacyLog(localStorage, userId);
    local = normalizeState(JSON.parse(localStorage.getItem(key)));
  } catch {
    return result;
  }
  if (!local.started) return result;
  const imported = await sendLog({ op: "import", log: local }, userId);
  if (imported.imported) {
    try { localStorage.removeItem(key); } catch { /* Harmless: the account is no longer empty, so it won't import again. */ }
  }
  return imported;
}

// Starts a new open log for an account, leaving the one before behind. The
// account's outbox comes with it.
function beginSession(id, email, confirmed) {
  forgetChanges();
  session = {};
  account = { id, email, confirmed };
  state = saved = null;
  cachedAt = null;
  cacheUpdating = false;
  resetQueue();
  outbox.reset(id);
  outbox.load();
  return session;
}

// Drops what this page knows about changes on their way. Changes made here
// that were still waiting resolve to null.
function forgetChanges() {
  for (const local of madeHere.values()) local.resolve(null);
  madeHere.clear();
  outbox.reset();
  sending = [];
  syncing = null;
  waitingTurn = null;
  syncProblem = null;
  clearTimeout(syncTimer);
}

// Puts the open log on the page, starting from the overview for today, or the
// consent step until the account has agreed (see showState).
function showLog() {
  today = localToday();
  page = 0;
  editingDate = null;
  autoFill = true;
  sheetAutoFill = true;
  rateSource = null;
  allWaists = false;
  allWeeks = false;
  $("entry-date").value = today;
  for (const form of Object.keys(CHECKED_FIELDS)) closeCheck(form);
  firstRunUnits = null;
  $("first-run-weight").value = "";
  $("first-run-weight-lb").value = "";
  showState();
}

// Shows the log cached on this device at once, before Clerk has loaded, with
// the changes still waiting on this device. It's marked "Updating…" until
// Clerk confirms the user and the server's copy arrives.
function showCachedLog(cached) {
  beginSession(cached.userId, "", false);
  saved = cached.log;
  cachedAt = cached.savedAt;
  cacheUpdating = true;
  showLog();
  clearBadge();
}

async function openLog(user) {
  authNotice = null;
  if (account && account.id !== user.id) closeLog();
  // Changes kept from another account's session go before this log loads, so
  // they never reach it. The account's own are sent once it has loaded.
  try { clearOutbox(localStorage, { except: user.id }); } catch { /* Storage is blocked, so nothing was kept. */ }
  const current = beginSession(user.id, emailOf(user), true);
  showAuth("log-loading");
  let result;
  try {
    result = await enqueue(() => sendLog(null, user.id).then(read => importOnceAgreed(read, user.id)));
  } catch (error) {
    if (session !== current) return;
    console.error(error);
    showAuth("log-error");
    return;
  }
  if (session !== current) return;
  receive(result.log);
  showLog();
  if (outbox.length) syncOutbox();
}

// Clerk has confirmed the user whose cached log is on screen. Changes made
// while it loaded go out first, then the server's copy replaces the cached
// one, and then anything still waiting on this device is sent.
async function confirmLog(user) {
  const current = session;
  account.confirmed = true;
  account.email = emailOf(user);
  cacheUpdating = true;
  showAccount();
  showLogStatus();
  let result;
  try {
    result = await enqueue(() => sendLog(null, user.id).then(read => importOnceAgreed(read, user.id)));
  } catch (error) {
    if (session !== current) return;
    console.error(error);
    cacheUpdating = false;
    showLogStatus();
    return;
  }
  if (session !== current) return;
  cacheUpdating = false;
  receive(result.log);
  showState();
  if (outbox.length) syncOutbox();
}

// Whether changes are on their way, so a read could come back without them.
const changesPending = () => outbox.length > 0 || sending.length > 0 || syncing !== null || deleting;

// Picks up changes made in other tabs or on other devices.
async function refreshLog() {
  if (!state || changesPending() || !account.confirmed || cacheUpdating) return;
  const current = session;
  let result;
  try { result = await sendLog(null, account.id); } catch { return; }
  if (session !== current || changesPending()) return;
  const before = JSON.stringify(saved);
  receive(result.log);
  if (JSON.stringify(saved) === before) return;
  showState();
}

// Closes the open log, on sign-out or when another account signs in. The page
// is left as it started, and the copy kept on this device goes too, with any
// changes that haven't synced, so a shared device keeps no one's weights.
// `keepOutbox` keeps those changes when nobody signed out and they exist
// nowhere else: the account's own, or every outbox when no log was open.
function closeLog({ keepOutbox = false } = {}) {
  const userId = account?.id ?? null;
  // Signing out also removes a #log link that was waiting for sign-in.
  if (account) forgetWaitingLink();
  forgetChanges();
  cancelImport();
  importResult = null;
  undoingImports.clear();
  importRestores.clear();
  account = null;
  session = null;
  state = saved = null;
  cachedAt = null;
  cacheUpdating = false;
  for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close();
  closeToast();
  clearPrintSummary();
  // Nothing of the log or the account stays in the page either, not even in
  // its hidden views: every view, dialog and field goes back to how the page
  // started (see blankPage), and the charts drop what they plotted. The views
  // that follow the page's state start again as on a fresh page.
  setNoteFilter({ notesOnly: false, query: "" });
  chart.clear();
  fatChart.clear();
  fieldUnits = null;
  firstRunOpen = false;
  range = FIRST_RANGE;
  trendForecast = false;
  delete document.body.dataset.weightUnit;
  blankPage?.();
  try {
    clearLogCache(localStorage, { keepOutbox });
    if (keepOutbox && userId) clearOutbox(localStorage, { except: userId });
  } catch { /* Storage is blocked, so nothing was cached. */ }
}

// Puts the page back as it was before any log was on it (see keepBlankPage).
// Null until the app has started.
let blankPage = null;

// Remembers the parts of the page that show a log or an account as they are
// before any has been shown: the log's views (#main), the consent step and
// every dialog, each element with its attributes and its children, and each
// field's default. The function it returns puts them all back. It keeps the
// same elements, so every listener stays, drops whatever render and its
// helpers added (rows, list items, chart drawings), and empties what was typed
// or filled in. Whatever a later view shows is covered without being listed,
// as long as it's inside one of these.
function keepBlankPage(roots) {
  const kept = [];
  const texts = [];
  const fields = [];
  for (const element of roots.flatMap(root => [root, ...root.querySelectorAll("*")])) {
    const children = [...element.childNodes];
    kept.push({ element, attributes: [...element.attributes].map(({ name, value }) => [name, value]), children });
    for (const node of children) if (node.nodeType === Node.TEXT_NODE) texts.push([node, node.data]);
    if (element.matches("input, select, textarea")) fields.push(element);
  }
  return () => {
    for (const { element, attributes, children } of kept) {
      const names = new Set(attributes.map(([name]) => name));
      for (const name of element.getAttributeNames()) if (!names.has(name)) element.removeAttribute(name);
      for (const [name, value] of attributes) if (element.getAttribute(name) !== value) element.setAttribute(name, value);
      const now = element.childNodes;
      if (now.length !== children.length || children.some((node, index) => now[index] !== node)) element.replaceChildren(...children);
    }
    for (const [node, data] of texts) if (node.data !== data) node.data = data;
    for (const field of fields) {
      if (field.matches("select")) for (const option of field.options) option.selected = option.defaultSelected;
      else if (field.type === "checkbox" || field.type === "radio") field.checked = field.defaultChecked;
      else field.value = field.type === "file" ? "" : field.defaultValue;
    }
  };
}

function showSignedIn(user) {
  // Someone is signed in, so no sign-out is under way.
  try { clearSignOutMark(localStorage); } catch { /* Storage is blocked, so there's no mark. */ }
  if (account?.id !== user.id) openLog(user);
  else if (!account.confirmed) confirmLog(user);
  else {
    // The email, or whether the user may delete their account, can change.
    account.email = emailOf(user);
    showAccount();
    // A change the server turned away for want of a sign-in can go now.
    if (syncProblem === "sign-in") syncOutbox();
  }
  if (mounted === "user") return;
  if (mounted === "sign-in") clerk.unmountSignIn($("sign-in-card"));
  clerk.mountUserButton($("user-button"), userButtonOptions);
  mounted = "user";
}

// The avatar's menu. Clerk's own Sign out (and, with several accounts, Sign
// out of all accounts) would end the session without signOut()'s checks, as
// an expired one ends, so the changes that haven't synced would stay on the
// device for the next sign-in (see showSignedOut). Both are hidden and the
// menu's Sign out is signOut(). The option names are in
// @clerk/shared's types, which @clerk/clerk-js@6 and @clerk/ui@1 use:
// UserButtonProps.customMenuItems, and the userButtonPopoverActionButton
// element's "signOut" and "signOutAll" ids. Clerk drops an item with onClick
// that hasn't both mountIcon and unmountIcon.
const userButtonOptions = {
  appearance: {
    elements: {
      userButtonAvatarBox: { width: "2rem", height: "2rem" },
      userButtonPopoverActionButton__signOut: { display: "none" },
      userButtonPopoverActionButton__signOutAll: { display: "none" }
    }
  },
  customMenuItems: [{
    label: "Sign out",
    onClick: () => signOut(),
    mountIcon: node => node.replaceChildren(signOutIcon()),
    unmountIcon: node => node?.replaceChildren()
  }]
};

// A door with an arrow leaving it, drawn as icons.svg draws its icons, sized
// by the box Clerk gives a menu item's icon.
function signOutIcon() {
  const icon = svg("svg", {
    viewBox: "0 0 24 24", width: "100%", height: "100%", fill: "none", stroke: "currentColor",
    "stroke-width": 1.8, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true", focusable: "false"
  });
  icon.append(svg("path", { d: "M9.5 20.5H6A2.5 2.5 0 0 1 3.5 18V6A2.5 2.5 0 0 1 6 3.5h3.5M15.5 16.5 20 12l-4.5-4.5M20 12H9.5" }));
  return icon;
}

// Nobody is signed in. Baseline's own Sign out, in this tab or another, keeps
// nothing on this device. Any other end of the session, such as one that
// expired while offline or was ended from Clerk's account page, keeps the
// account's changes that haven't synced, so they sync when it signs in again,
// and the sign-in screen says how many wait (see showKeptChanges). Changes
// kept only in the page, where storage is blocked or a write failed, can't
// outlive the log, so the sign-in screen says how many went, and storage's
// older copy loses the ones that have synced since (see release in sync.mjs).
function showSignedOut() {
  const signingOut = account !== null;
  const deliberate = ownSignOut || signingOut && marked(account.id);
  const lost = deliberate ? 0 : outbox.release();
  closeLog({ keepOutbox: !deliberate });
  if (lost) authNotice = lostInPageNotice(lost);
  // Clerk's sign-in steps live in the hash ("#/factor-one"), so drop the app's
  // own views from it. A #log link opened while signed out waits for sign-in
  // (see followLogLink). One still waiting when someone signs out, as from
  // the consent step, goes with their log.
  if (!signingOut && parseLogLink(location.hash, today)) keepWaitingLink(location.hash);
  if (location.hash && !location.hash.startsWith("#/")) history.replaceState(null, "", location.pathname + location.search);
  showAuth("sign-in");
  if (mounted === "sign-in") return;
  if (mounted === "user") clerk.unmountUserButton($("user-button"));
  // Clerk styles the node it mounts into, so it gets a child of the centered wrapper.
  clerk.mountSignIn($("sign-in-card"), { withSignUp: true });
  mounted = "sign-in";
}

// Whether another tab has just signed `userId` out with Baseline's Sign out.
function marked(userId) {
  try { return signOutMarked(localStorage, userId); } catch { return false; }
}

// A #log link opened while signed out, kept in this tab's sessionStorage until
// sign-in (see keepLogLink in account.mjs). Where storage is blocked, the link
// is lost, as before, and sign-in shows the overview.
function keepWaitingLink(hash) {
  try { keepLogLink(sessionStorage, hash); } catch { /* Lost: see above. */ }
}

function takeWaitingLink() {
  try { return takeLogLink(sessionStorage); } catch { return null; }
}

function forgetWaitingLink() {
  try { forgetLogLink(sessionStorage); } catch { /* Nothing was kept. */ }
}

// Shows the last user's cached log straight away, if this device has one,
// then loads Clerk to find out who is signed in.
async function startAuth() {
  let userId = null;
  let cached = null;
  try {
    userId = lastUser(localStorage);
    cached = readLogCache(localStorage, userId);
  } catch { /* Storage is blocked, so there's no copy to show. */ }
  if (cached) showCachedLog(cached);
  // Without a copy, the skeleton shows when someone was signed in here last time.
  else showAuth(userId ? "log-loading" : "auth-loading");
  try {
    await connectClerk();
  } catch (error) {
    console.error(error);
    if (error instanceof AuthSetupError) {
      // Sign-in isn't set up, so nobody signed out: changes waiting on this
      // device stay until it is, and then sync.
      closeLog({ keepOutbox: true });
      showAuth("auth-setup");
    } else if (state) {
      // Offline, Clerk can't load, so the cached log stays, marked as not
      // updated. Coming back online, returning to the tab or saving tries again.
      cacheUpdating = false;
      showLogStatus();
    } else showAuth("auth-error");
  }
}

// Brings the log form into view on the overview, with focus in `field`.
function focusEntry(field = "entry-weight") {
  if (currentView() !== "overview") {
    window.addEventListener("hashchange", () => focusEntry(field), { once: true });
    location.hash = "overview";
    return;
  }
  requestAnimationFrame(() => {
    // A new account's first weigh-in comes from the first-run screen, in the unit it picks.
    if (firstRunOpen) {
      $("first-run-weight").focus();
      return;
    }
    $("entry-panel").scrollIntoView({ block: "center", behavior: "auto" });
    $(field).focus({ preventScroll: true });
  });
}

// Today's weigh-in on phones: the bar at the bottom of the overview and the
// log opens the log sheet, a dialog with the weight field focused and Save
// right above the keyboard. The log form stays for other dates, and on wider
// screens it's the only way in. The width matches the bar's in styles.css.
const phoneLayout = matchMedia("(max-width: 600px)");

// The bar's label, and the sheet's heading and fields, for today. Once today
// has a weigh-in, the bar shows it and turns from the accent to an outline.
function showLogBar() {
  const label = todayLabel(state.entries, today, unit());
  const logged = state.entries.some(entry => entry.date === today);
  const button = $("log-bar-button");
  button.textContent = label.text;
  if (label.spoken === label.text) button.removeAttribute("aria-label");
  else button.setAttribute("aria-label", label.spoken);
  button.classList.toggle("primary", !logged);
  button.classList.toggle("secondary", logged);
  syncSheet();
}

function syncSheet() {
  const entry = state.entries.find(item => item.date === today);
  $("sheet-title").textContent = todayHeading(today);
  $("sheet-save").textContent = entry ? "Update entry" : "Save entry";
  if (!sheetAutoFill) return;
  writeWeight("sheet-weight", entry?.weight);
  $("sheet-note").value = entry?.note ?? "";
  // Today's note shows, so it can be changed. Without one, the field waits behind "Add a note".
  showSheetNote(Boolean(entry?.note));
}

function showSheetNote(shown) {
  $("sheet-note-field").hidden = !shown;
  $("sheet-add-note").hidden = shown;
}

// Opens the sheet with focus in the weight field, or on `focus`. Called from
// a tap, the focus is part of it, which iOS needs before it raises the keyboard.
function openSheet(focus = "sheet-weight") {
  if (!state || $("main").hidden || document.querySelector("dialog[open]:not(#log-sheet)")) return;
  syncDay();
  const sheet = $("log-sheet");
  if (!sheet.open) {
    sheetReturn = document.activeElement;
    fitSheet();
    window.visualViewport?.addEventListener("resize", fitSheet);
    window.visualViewport?.addEventListener("scroll", fitSheet);
    sheet.showModal();
  }
  $(focus).focus();
}

// Keeps the sheet's bottom at the bottom of the visible part of the screen,
// which an on-screen keyboard moves up: the visual viewport ends at
// --view-bottom, measured from the top of the layout viewport that fixed
// elements sit in (see dialog.sheet in styles.css). Over a keyboard, which
// covers the home indicator, the sheet leaves no room for it. On a short
// screen the fields scroll, and the one being typed in stays in view.
function fitSheet() {
  const view = window.visualViewport;
  if (!view) return;
  const root = document.documentElement.style;
  root.setProperty("--view-bottom", view.offsetTop + view.height + "px");
  root.setProperty("--view-height", view.height + "px");
  $("log-sheet").classList.toggle("over-keyboard", window.innerHeight - view.height > 100);
  const fields = $("sheet-fields");
  const typing = document.activeElement?.closest(".input-frame");
  if (!typing || !fields.contains(typing)) return;
  const shown = fields.getBoundingClientRect();
  const field = typing.getBoundingClientRect();
  if (field.bottom > shown.bottom) fields.scrollTop += field.bottom - shown.bottom;
  else if (field.top < shown.top) fields.scrollTop -= shown.top - field.top;
}

// Today's weigh-in, from a reminder, the home-screen shortcut or a #log link:
// the sheet on phones, and the log form on wider screens. A link with values,
// such as "#log?weight=84.9" (see parseLogLink in model.mjs), fills them in
// and puts focus on Save, but never saves: Save still asks about a weigh-in
// that looks mistyped (see saveChecked). The sheet is for today, so a link to
// another date opens the form on phones too. The form has no note field, so
// a link's note fills in only the sheet. A new account's first weigh-in comes
// from the first-run screen, in the unit it picks, so a link fills nothing in there.
function openLogEntry(hash = "#log") {
  if (wantsFirstRun()) {
    focusEntry();
    return;
  }
  syncDay();
  const link = /^#log\?./.test(hash) ? parseLogLink(hash, today) : null;
  if (phoneLayout.matches && (!link || link.date === today)) {
    if (document.querySelector("dialog[open]:not(#log-sheet)")) return;
    openSheet(link && fillSheet(link) ? "sheet-save" : "sheet-weight");
  } else {
    focusEntry(link && fillEntryForm(link) ? "entry-save" : "entry-weight");
  }
}

// Fills the sheet from a link: the weight (see logLinkWeight), in place of
// anything typed or today's weigh-in, and the note, opened. A weight the field
// can't take, or none, leaves it as it was. Returns whether there was a weight.
function fillSheet(link) {
  const kg = logLinkWeight(link, unit());
  if (kg === null && !link.note) return false;
  sheetAutoFill = true;
  syncSheet();
  closeCheck("sheet");
  if (kg !== null) writeWeight("sheet-weight", kg);
  if (link.note) {
    $("sheet-note").value = link.note;
    showSheetNote(true);
  }
  // As if typed, so the log on screen changing doesn't refill the sheet.
  sheetAutoFill = false;
  sheetEdits++;
  return kg !== null;
}

// Fills the log form from a link: its date and, if it can take it, its weight.
// Returns whether there was a weight.
function fillEntryForm(link) {
  const kg = logLinkWeight(link, unit());
  $("entry-date").value = link.date;
  autoFill = true;
  dateChanged();
  if (kg === null) return false;
  writeWeight("entry-weight", kg);
  autoFill = false;
  entryEdits++;
  syncEntryForm();
  return true;
}

// Opening Baseline at #log asks for today's weigh-in, and a link can fill it
// in: "#log?weight=84.9&unit=kg&date=2026-11-23&note=after%20run". #log isn't
// a view, so the overview shows, and once the log is on the page the address
// goes back to the overview, so a reload doesn't fill it in again, and the
// weigh-in opens. While sign-in loads or the consent step shows, the hash
// waits. Signed out, the sign-in page takes over the hash, so the link waits
// in this tab's sessionStorage instead (see showSignedOut) and opens once,
// after sign-in.
function followLogLink() {
  if (!state || $("main").hidden) return;
  const waiting = takeWaitingLink();
  const linked = parseLogLink(location.hash, today) ? location.hash : null;
  if (!linked && !waiting) return;
  if (linked) history.replaceState(null, "", location.pathname + location.search + "#overview");
  openLogEntry(linked ?? waiting);
}

// Weight inputs: a main input in kg, pounds or stones, and a pounds input
// (id + "-lb") that shows only for stones. Heights work the same way, with an
// inches input for feet. The inputs use `fieldUnits`, which applyUnits keeps
// in step with the saved units, converting anything already typed.
const WEIGHT_FIELDS = ["entry-weight", "sheet-weight", "edit-weight", "goal-weight", "goal-start-weight"];

// The weight typed into a field, in kg, or NaN. A field that still shows
// `stored` as it was filled in returns it unchanged, so saving again never
// rounds away hundredths that another unit needed. The first-run screen's
// field is in the unit picked there, rather than the saved one.
function readWeight(id, stored, weightUnit = fieldUnits.weight) {
  const main = $(id).valueAsNumber;
  const pounds = $(id + "-lb").valueAsNumber;
  const kg = weightUnit === "kg" ? main
    : weightUnit === "lb" ? main * KG_PER_LB
    : Number.isNaN(main) && Number.isNaN(pounds) ? NaN : ((main || 0) * 14 + (pounds || 0)) * KG_PER_LB;
  return Number.isFinite(stored) && Number.isFinite(kg) && toTenths(kg, weightUnit) === toTenths(stored, weightUnit) ? stored : kg;
}

function writeWeight(id, kg) {
  const parts = Number.isFinite(kg) ? weightParts(kg, fieldUnits.weight).map(([number]) => number.replaceAll(",", "")) : [];
  $(id).value = parts[0] ?? "";
  $(id + "-lb").value = parts[1] ?? "";
}

function readHeight(stored) {
  const heightUnit = fieldUnits.height;
  const main = $("profile-height").valueAsNumber;
  const inches = $("profile-height-in").valueAsNumber;
  const cm = heightUnit === "cm" ? main
    : Number.isNaN(main) && Number.isNaN(inches) ? NaN : ((main || 0) * 12 + (inches || 0)) * CM_PER_IN;
  const shown = value => heightParts(value, heightUnit).flat().join(" ");
  return Number.isFinite(stored) && Number.isFinite(cm) && cm > 0 && shown(cm) === shown(stored) ? stored : cm;
}

function writeHeight(cm) {
  const parts = Number.isFinite(cm) ? heightParts(cm, fieldUnits.height).map(([number]) => number) : [];
  $("profile-height").value = parts[0] ?? "";
  $("profile-height-in").value = parts[1] ?? "";
}

// A waist is typed in centimeters or, with feet and inches for height, inches.
function readWaist(stored) {
  const value = $("waist-size").valueAsNumber;
  const cm = fieldUnits.height === "cm" ? value : value * CM_PER_IN;
  return Number.isFinite(stored) && Number.isFinite(cm) && waistTenths(cm, fieldUnits.height) === waistTenths(stored, fieldUnits.height) ? stored : cm;
}

function writeWaist(cm) {
  $("waist-size").value = Number.isFinite(cm) ? waistParts(cm, fieldUnits.height)[0][0].replaceAll(",", "") : "";
}

// The target rate is typed to 0.01 kg or lb a week.
const typedRate = kg => Math.round((fieldUnits.weight === "kg" ? kg : kg / KG_PER_LB) * 100) / 100;

function readRate(stored) {
  const value = $("goal-rate").valueAsNumber;
  if (!Number.isFinite(value)) return null;
  if (stored && typedRate(stored) === Math.round(value * 100) / 100) return stored;
  return fieldUnits.weight === "kg" ? value : value * KG_PER_LB;
}

function writeRate(kg) {
  $("goal-rate").value = kg ? String(typedRate(kg)) : "";
}

// What happens once the goal is reached (see GOAL_STAY_CHOICES in model.mjs),
// and the range for staying around it, typed to 0.1 kg, or 0.1 lb for pounds
// and for stones. Its limits keep to the 0.2 to 5 kg that can be saved.
const chosenStay = () => document.querySelector('#goal-form [name="stay"]:checked')?.value ?? null;
const typedRange = kg => Math.round((fieldUnits.weight === "kg" ? kg : kg / KG_PER_LB) * 10) / 10;

function readStayRange(stored) {
  const value = $("goal-stay-range").valueAsNumber;
  if (!Number.isFinite(value)) return null;
  if (stored && typedRange(stored) === Math.round(value * 10) / 10) return stored;
  return fieldUnits.weight === "kg" ? value : value * KG_PER_LB;
}

function writeStayRange(kg) {
  $("goal-stay-range").value = kg ? typedRange(kg).toFixed(1) : "";
}

function setStayRangeInput(weightUnit) {
  setInput("goal-stay-range", { max: weightUnit === "kg" ? 5 : 11, placeholder: weightUnit === "kg" ? "1.0" : "2.0" });
  $("goal-stay-range-unit").textContent = weightUnit === "kg" ? "kg" : "lb";
}

// The smallest range that can be typed: 0.2 kg, or 0.5 lb, the first 0.1 lb
// over 0.2 kg. A saved range can show below that in pounds (0.2 kg is 0.4 lb),
// and still saves as it was (see readStayRange), so the limit goes down to it,
// as the target rate's does for a saved rate.
function checkStayRange() {
  const saved = goalStayRange(state.goal?.stayRange);
  const floor = fieldUnits.weight === "kg" ? 0.2 : 0.5;
  $("goal-stay-range").min = String(saved === null ? floor : Math.min(floor, typedRange(saved)));
}

function setInput(id, attributes) {
  for (const [name, value] of Object.entries(attributes)) $(id).setAttribute(name, value);
}

// Sets a weight field and its pounds field up for kg, lb or st: limits that
// keep to the 0.1 to 2,000 kg that can be saved, the unit, and the pounds
// field for stones.
function setWeightInput(id, weightUnit) {
  const stones = weightUnit === "st";
  setInput(id, stones ? { min: 0, max: 314, step: 1, placeholder: "0", inputmode: "numeric" }
    : { min: 0.1, max: weightUnit === "kg" ? 2000 : 4409.2, step: 0.1, placeholder: "0.0", inputmode: "decimal" });
  $(id + "-unit").textContent = weightUnit;
  $(id + "-lb").parentElement.hidden = !stones;
}

// Sets the inputs up for the saved units. Anything typed is converted, so it
// still means the same weight or height.
function applyUnits() {
  const { weight: weightUnit, height: heightUnit } = state.units;
  for (const button of document.querySelectorAll(":is(#weight-units, #settings-weight-units) [data-unit]")) button.setAttribute("aria-pressed", String(button.dataset.unit === weightUnit));
  for (const button of document.querySelectorAll(":is(#height-units, #waist-units, #settings-length-units) [data-unit]")) button.setAttribute("aria-pressed", String(button.dataset.unit === heightUnit));
  document.body.dataset.weightUnit = weightUnit;
  const previous = fieldUnits;
  if (previous?.weight !== weightUnit) {
    const weights = previous ? WEIGHT_FIELDS.map(id => readWeight(id)) : [];
    const rate = previous ? readRate() : null;
    const range = previous ? readStayRange() : null;
    fieldUnits = { ...fieldUnits, weight: weightUnit };
    for (const id of WEIGHT_FIELDS) setWeightInput(id, weightUnit);
    WEIGHT_FIELDS.forEach((id, index) => writeWeight(id, weights[index]));
    setStayRangeInput(weightUnit);
    writeStayRange(range);
    checkStayRange();
    // A question about a weigh-in names weights in the old unit.
    for (const form of Object.keys(CHECKED_FIELDS)) closeCheck(form);
    $("goal-rate-unit").textContent = rateUnit() + "/wk";
    $("goal-rate").placeholder = weightUnit === "kg" ? "e.g. 0.5" : "e.g. 1";
    writeRate(rate);
    checkRate();
  }
  if (previous?.height !== heightUnit) {
    const height = previous ? readHeight() : NaN;
    const typedWaist = previous ? readWaist() : NaN;
    fieldUnits = { ...fieldUnits, height: heightUnit };
    const feet = heightUnit === "ft";
    setInput("profile-height", feet ? { min: 0, max: 13, step: 1, placeholder: "e.g. 5", inputmode: "numeric" }
      : { min: 0.1, max: 400, step: 0.1, placeholder: "e.g. 178", inputmode: "decimal" });
    $("height-unit").textContent = heightUnit;
    $("profile-height-in").parentElement.hidden = !feet;
    writeHeight(height);
    // 4 to 157.4 inches stays within the 10 to 400 cm that can be saved.
    setInput("waist-size", feet ? { min: 4, max: 157.4, placeholder: "e.g. 34" } : { min: 10, max: 400, placeholder: "e.g. 86.5" });
    $("waist-size-unit").textContent = feet ? "in" : "cm";
    writeWaist(typedWaist);
    if ($("waist-dialog").open) previewFat();
  }
}

function changeUnits(units, message) {
  if (units.weight === state.units.weight && units.height === state.units.height) return;
  changeState({ op: "set-units", units }, () => notify(message));
}

function openProfile() {
  writeHeight(state.height);
  $("profile-description").textContent = trend.readings.length
    ? "Your height and latest weight are used to calculate BMI."
    : "Your height and latest weight are used to calculate BMI. Your BMI will appear after your first weigh-in.";
  previewBmi();
  $("profile-dialog").showModal();
  $("profile-height").focus();
}

// The goal dialog edits the goal there is, or sets one. With `starting`, and a
// goal, it starts a new goal instead, as setting one does: from today, at the
// 10-day average, with no target. The goal there is goes into the history
// (see replace-goal in server/store.mjs), so it starts no earlier than that
// goal did.
function openGoal(focusId = "goal-weight", starting = false) {
  startingGoal = starting && Boolean(state.goal);
  const goal = startingGoal ? null : state.goal;
  $("goal-title").textContent = startingGoal ? "Start a new goal" : goal ? "Edit your goal" : "Set a goal";
  $("goal-mode-note").hidden = !startingGoal;
  $("goal-mode-switch").textContent = startingGoal ? "Edit your current goal instead" : "Start a new goal";
  $("save-goal").textContent = startingGoal ? "Start goal" : "Save goal";
  writeWeight("goal-weight", goal?.weight);
  $("goal-start-date").max = today;
  // A goal starts no earlier than the one before it ended, so no two goals
  // credit the same days in the summaries.
  const floor = startingGoal ? state.goal.startDate : state.pastGoals.at(-1)?.endDate;
  if (floor) $("goal-start-date").min = floor;
  else $("goal-start-date").removeAttribute("min");
  $("goal-start-date").value = goal?.startDate ?? today;
  writeRate(goal?.rate);
  $("goal-milestones").value = goal?.milestones ?? GOAL_MILESTONES;
  // A new goal, or one saved before the choice, opens on staying around it,
  // so saving it stores a choice.
  const stay = goal?.stay ?? "around";
  for (const input of document.querySelectorAll('#goal-form [name="stay"]')) input.checked = input.value === stay;
  writeStayRange(goal?.stayRange ?? GOAL_STAY_DEFAULT_RANGE[unit()]);
  startWeightFrom = goal ? "saved" : "average";
  if (goal) writeWeight("goal-start-weight", goal.startWeight);
  else fillStartWeight();
  $("clear-goal").hidden = !goal;
  showGoalForm();
  showStartHint();
  updateGoalForm();
  if (!$("goal-dialog").open) $("goal-dialog").showModal();
  $(focusId).focus();
}

// What the goal dialog's fields fall back on, and keep where they show it
// unchanged: the goal being edited, or none for a new one.
const goalBase = () => startingGoal ? null : state.goal;

// The goal dialog shows its form, or asks before removing the goal.
function showGoalForm(confirming = false) {
  $("goal-detail").hidden = confirming;
  // Starting a new goal, or going back to editing, needs a goal to keep.
  $("goal-mode").hidden = confirming || !state.goal;
  $("goal-form").hidden = confirming;
  $("goal-confirm").hidden = !confirming;
}

// The start weight defaults to the 10-day average on the start date.
function fillStartWeight() {
  const date = $("goal-start-date").value;
  const average = validDate(date) ? calculateTrend(state.entries, date).current?.average : undefined;
  writeWeight("goal-start-weight", average);
}

function showStartHint() {
  const date = $("goal-start-date").value;
  const filled = $("goal-start-weight").value !== "";
  $("goal-start-hint").hidden = startWeightFrom !== "average" || !validDate(date);
  $("goal-start-hint").textContent = !filled ? "No weigh-ins in the 10 days up to " + shortDate(date) + ", so enter your weight then."
    : "Your 10-day average on " + shortDate(date) + ".";
}

function readGoal() {
  const saved = goalBase();
  return normalizeGoal({
    weight: readWeight("goal-weight", saved?.weight),
    startDate: $("goal-start-date").value,
    startWeight: readWeight("goal-start-weight", saved?.startWeight),
    rate: readRate(saved?.rate),
    milestones: $("goal-milestones").valueAsNumber,
    stay: chosenStay(),
    stayRange: readStayRange(saved?.stayRange)
  }, unit());
}

// The target rate can be no faster than the cap for the start weight (see
// maxGoalRate), so the field's limit and message follow the start weight. On a
// loss goal, a rate above 1% of the start weight a week brings a note.
function checkRate() {
  const input = $("goal-rate");
  const saved = goalBase();
  const start = roundWeight(readWeight("goal-start-weight", saved?.startWeight));
  const target = roundWeight(readWeight("goal-weight", saved?.weight));
  const rate = readRate(saved?.rate);
  const limit = goalRateLimit(start, fieldUnits.weight);
  const losing = positive(target) && toTenths(target, unit()) < toTenths(start, unit());
  // A saved rate within the cap can round, as typed, to just past the limit.
  const kept = saved?.rate && goalRateAllowed(saved.rate, start) ? typedRate(saved.rate) : 0;
  if (limit === null) input.removeAttribute("max");
  else input.max = String(Math.max(limit, kept));
  const over = rate !== null && limit !== null && !goalRateAllowed(rate, start);
  input.setCustomValidity(!over ? "" : "The fastest target rate Baseline saves is " + rateFormat.format(limit) + " " + rateUnit() + " a week for a start weight of " +
    weight(start) + "." + (losing ? " Faster loss raises health risks." : ""));
  $("goal-rate-note").textContent = losing && rate !== null && fastGoalRate(rate, start)
    ? "That’s faster than most guidance suggests. Losing more than about " + amount(GOAL_RATE_CAP) + " a week raises the risk of gallstones." : "";
}

// Which way a goal goes, from its weights as stored, as the server decides
// whether it can have "beyond" (goalHasDirection): two weights that differ by
// less than the 0.1 shown still have a direction.
const goalDirection = goal => !goalHasDirection(goal.weight, goal.startWeight) ? "maintain" : goal.weight < goal.startWeight ? "lose" : "gain";

// The third choice of what happens once the goal is reached follows the
// direction of the weights typed: below a loss goal, above a gain goal, and
// none for a goal to stay at the start weight, which picks "Stay at it"
// instead. The range shows, and is needed, only for "Stay around it".
function syncStay() {
  const goal = readGoal();
  const direction = goal && goalDirection(goal);
  const beyond = document.querySelector('#goal-form [name="stay"][value="beyond"]');
  if (direction === "lose" || direction === "gain") $("goal-stay-beyond").textContent = direction === "lose" ? "Stay below it" : "Stay above it";
  beyond.closest("label").hidden = direction === "maintain";
  if (direction === "maintain" && beyond.checked) document.querySelector('#goal-form [name="stay"][value="at"]').checked = true;
  const around = chosenStay() === "around";
  $("goal-stay-range-field").hidden = !around;
  $("goal-stay-range").disabled = !around;
  $("goal-stay-range").required = around;
  checkStayRange();
}

// Everything in the goal dialog that follows what's typed.
function updateGoalForm() {
  checkRate();
  syncStay();
  previewGoal();
}

// What the goal preview says happens once the goal is reached, or "" without a choice.
function staySentence(goal) {
  const target = weight(goal.weight);
  if (goal.stay === "at") return "stay at " + target + ".";
  if (goal.stay === "around") return "stay within " + amount(goal.stayRange) + " of " + target + ".";
  if (goal.stay === "beyond") return "stay " + (goalDirection(goal) === "lose" ? "below " : "above ") + target + ".";
  return "";
}

function previewGoal() {
  const preview = $("goal-preview");
  const goal = readGoal();
  preview.hidden = !goal;
  if (!goal) return;
  const plan = goalProgress(goal, goal.startWeight, unit());
  const stay = staySentence(goal);
  if (plan.direction === "maintain") {
    // Staying at the start weight is the goal itself, so it's said once.
    preview.textContent = stay ? "S" + stay.slice(1) : "Stay at " + weight(plan.goal) + ".";
    return;
  }
  // The distance in tenths of the unit shown.
  const tenths = Math.abs(toTenths(plan.goal, unit()) - toTenths(plan.start, unit()));
  const count = plan.milestones.length;
  let text = (plan.direction === "lose" ? "Lose " : "Gain ") + amount(fromTenths(tenths, unit()));
  if (count > 1) text += " in " + count + " milestones of " + (tenths % count ? "about " : "") + amount(fromTenths(tenths / count, unit()));
  text += ".";
  if (goal.rate) text += " At " + rateFormat.format(perUnit(goal.rate)) + " " + rateUnit() + " a week, that’s " + duration(Math.round(fromTenths(tenths, unit()) / goal.rate * 7)) + ".";
  if (stay) text += " Then " + stay;
  preview.textContent = text;
}

// The waist dialog logs a measurement, or edits or deletes the one on its date.
function openWaist(date = today) {
  syncDay();
  $("waist-date").max = today;
  $("waist-date").value = date;
  waistAutoFill = true;
  for (const input of document.querySelectorAll('#waist-form [name="sex"]')) input.checked = input.value === state.sex;
  $("waist-form").hidden = false;
  $("waist-confirm").hidden = true;
  syncWaistForm();
  $("waist-dialog").showModal();
  $("waist-size").focus();
}

const chosenSex = () => document.querySelector('#waist-form [name="sex"]:checked')?.value ?? null;

function syncWaistForm() {
  const existing = state.waists.find(item => item.date === $("waist-date").value);
  if (waistAutoFill) writeWaist(existing?.waist);
  $("waist-title").textContent = existing ? "Edit waist measurement" : "Log your waist";
  $("save-waist").textContent = existing ? "Update waist" : "Save waist";
  $("delete-waist").hidden = !existing;
  previewFat();
}

// The estimate for what's in the dialog, and what it's based on.
function previewFat() {
  const date = $("waist-date").value;
  const sex = chosenSex();
  const size = readWaist(state.waists.find(item => item.date === date)?.waist);
  const average = validDate(date) ? calculateTrend(state.entries, date).current?.average : undefined;
  const estimate = bodyFat(average, size, sex);
  $("waist-fat").textContent = estimate === null ? "—" : percent(estimate);
  $("waist-hint").textContent = !validDate(date) ? ""
    : !Number.isFinite(average) ? "No weigh-ins in the 10 days up to " + shortDate(date) + ". Your body fat shows once there is one."
    : !sex ? "Choose the formula to see your body fat."
    : validWaist(size) && estimate === null ? "That waist is outside what the formula covers. Check that it’s in " + (fieldUnits.height === "cm" ? "centimeters." : "inches.")
    : "Uses your 10-day average on " + shortDate(date) + ", " + weight(average) + ".";
}

// Reminders are push notifications (see sw.js and server/reminders.mjs). The
// hour and time zone belong to the account; each device that turns reminders
// on adds its own push subscription.
const deviceZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const onThisDevice = () => Boolean(deviceEndpoint && state.reminder?.devices.includes(deviceEndpoint));

function showReminder() {
  const reminder = state.reminder;
  $("reminder-value").textContent = reminder ? hourLabel(reminder.hour) : "Off";
  $("reminder-value").classList.toggle("is-empty", !reminder);
  // One short note at most; the dialog has the details.
  $("reminder-detail").textContent = !reminder ? "" : !onThisDevice() ? "Reminders go to another device"
    : reminder.timeZone !== deviceZone() ? zoneName(reminder.timeZone) + " time" : "";
  $("reminder-label").textContent = reminder ? "Edit" : "Set";
  $("reminder-label").setAttribute("aria-label", reminder ? "Edit your daily reminder at " + hourLabel(reminder.hour) : "Set a daily reminder");
  if ($("reminder-dialog").open) showReminderStatus();
}

// The settings page: units (see applyUnits), height, the reminder, what the
// overview shows, Import (see showImport), your data and your account (see
// showAccount).
function showSettings() {
  const height = state.height;
  $("height-value").textContent = height ? heightParts(height, state.units.height).map(part => part.join(" ")).join(" ") : "Not set";
  $("height-value").classList.toggle("is-empty", !height);
  $("height-label").textContent = height ? "Edit" : "Add";
  $("height-label").setAttribute("aria-label", height ? "Edit height, currently " + spokenHeight(height, state.units.height) : "Add your height for BMI");
  showReminder();
  for (const input of document.querySelectorAll("[data-preference]")) input.checked = state.preferences[input.dataset.preference];
  showImport();
}

// What each preference's checkbox says once its change is saved.
const preferenceMessages = {
  showBmi: { true: "BMI shows on the overview again.", false: "BMI hidden from the overview. Your height is kept." },
  showBodyFat: { true: "Body fat shows on the overview again.", false: "Body fat hidden from the overview. Your waist measurements are kept." }
};

// Hiding something on the overview changes only what shows, so it can wait on
// the device like units can.
function changePreference(key, value) {
  if (state.preferences[key] === value) return;
  changeState({ op: "set-preferences", preferences: { [key]: value } }, () => notify(preferenceMessages[key][value]));
}

// Whether this device can get reminders: "ready", "blocked" (notifications are
// turned off for the site), "home-screen" (an iPhone or iPad, where push needs
// Baseline on the Home Screen) or "unsupported".
function reminderAccess() {
  if (!worker?.pushManager || !("Notification" in window)) return appleTouch() && !navigator.standalone ? "home-screen" : "unsupported";
  return Notification.permission === "denied" ? "blocked" : "ready";
}

// An iPhone or iPad, including an iPad that reports itself as a Mac.
const appleTouch = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

// Installing Baseline puts it a tap away on the Home Screen, and on iPhone and
// iPad it's what lets reminders reach it. Once the log is a habit (see
// installHintDue in model.mjs), one quiet line on the overview suggests it,
// above the line about the account. Chromium browsers offer their own install
// dialog through beforeinstallprompt, which the line's Install button opens.
// Safari on iPhone and iPad has no such event, so the line says how to add
// Baseline from the Share menu. Other browsers get no line, and the installed
// app never does. "Not now" hides it for 30 days, then for good (see
// installHintHidden in account.mjs).
let installPrompt = null; // Chromium's beforeinstallprompt event, kept for Install. It can prompt once.
let installHintClosed = false; // The line was turned down in this page, which holds even if storage couldn't keep it.

const installedApp = () => navigator.standalone === true || matchMedia("(display-mode: standalone)").matches;

// Safari on an iPhone or iPad, whose Share menu has Add to Home Screen. Other
// browsers there name themselves in the user agent, and apps that show pages
// in a view of their own leave out "Safari".
const appleSafari = () => appleTouch() && /\bSafari\//.test(navigator.userAgent) &&
  !/\b(CriOS|FxiOS|EdgiOS|OPiOS|OPT|GSA|YaBrowser|DuckDuckGo|Brave)\//.test(navigator.userAgent);

function showInstallHint() {
  const kind = installPrompt ? "install" : appleSafari() ? "home-screen" : null;
  let shown = kind !== null && !installHintClosed && !installedApp() && state !== null && document.body.dataset.view === "overview" && installHintDue(state.entries, today);
  if (shown) {
    try { shown = !installHintHidden(localStorage); } catch { shown = false; /* Storage is blocked, so a Not now couldn't be kept. */ }
  }
  $("install-hint").hidden = !shown;
  if (!shown) return;
  $("install-hint-text").textContent = kind === "install" ? "Install Baseline to log in one tap and get reminders."
    : "Add Baseline to your Home Screen to log in one tap and get reminders: tap Share, then Add to Home Screen.";
  $("install-hint-install").hidden = kind !== "install";
}

// "Not now": the line goes from this page, and from this device for 30 days or for good.
function turnDownInstall() {
  installHintClosed = true;
  try { dismissInstallHint(localStorage); } catch { /* Kept only in this page. */ }
}

const blockedText = "Notifications are blocked for Baseline in this browser. Allow them in its site settings, then try again.";

function showReminderStatus(message = "") {
  const reminder = state.reminder;
  const access = reminderAccess();
  const others = reminder ? reminder.devices.length - (onThisDevice() ? 1 : 0) : 0;
  const zone = deviceZone();
  $("reminder-zone").textContent = zoneName(zone) + " time";
  const lines = [];
  if (reminder && reminder.timeZone !== zone) lines.push("Your reminder is at " + hourLabel(reminder.hour) + " " + zoneName(reminder.timeZone) + " time. Saving changes it to " + zoneName(zone) + " time.");
  if (message) lines.push(message);
  else if (access === "home-screen") lines.push("On iPhone and iPad, reminders need Baseline on your Home Screen. In Safari, tap Share, then Add to Home Screen, and open Baseline from there.");
  else if (access === "unsupported") lines.push("This browser can’t show notifications, so reminders can’t reach this device.");
  else if (access === "blocked") lines.push(blockedText);
  else if (reminder && !onThisDevice()) lines.push("Reminders go to " + devicesText(others) + ". Saving adds this one.");
  else if (others) lines.push("Reminders also go to " + devicesText(others) + ".");
  $("reminder-status").textContent = lines.join(" ");
  $("reminder-status").hidden = !lines.length;
  $("save-reminder").textContent = reminder ? "Save reminder" : "Turn on reminders";
  // Without notifications here, only the time of reminders already on elsewhere can change.
  $("save-reminder").disabled = !reminder && access !== "ready";
  $("clear-reminder").hidden = !reminder;
}

function openReminder() {
  const select = $("reminder-hour");
  if (!select.options.length) select.append(...Array.from({ length: 24 }, (_, hour) => new Option(hourLabel(hour), String(hour))));
  select.value = String(state.reminder?.hour ?? 8);
  showReminderStatus();
  $("reminder-dialog").showModal();
  select.focus();
}

const pushKey = Uint8Array.from(atob(PUSH_PUBLIC_KEY.replaceAll("-", "+").replaceAll("_", "/")), char => char.charCodeAt(0));

// This device's push subscription, made with Baseline's key. A subscription
// made with another key can't receive Baseline's messages, so it's replaced.
async function subscribeDevice() {
  let subscription = await worker.pushManager.getSubscription();
  const key = subscription?.options?.applicationServerKey;
  if (subscription && key && new Uint8Array(key).join() !== pushKey.join()) {
    await subscription.unsubscribe();
    subscription = null;
  }
  subscription ??= await worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: pushKey });
  deviceEndpoint = subscription.endpoint;
  return subscription.toJSON();
}

// Unsubscribes this device from push once the server has forgotten its
// subscription, so it starts afresh the next time reminders are turned on.
async function forgetDevice() {
  try { await (await worker?.pushManager?.getSubscription())?.unsubscribe(); } catch { /* Harmless: the server no longer sends to it. */ }
  deviceEndpoint = null;
  if (state) showReminder();
}

// Registers the service worker that shows reminders, and finds out whether
// this device already has a push subscription.
async function startWorker() {
  if (!("serviceWorker" in navigator)) return;
  try {
    await navigator.serviceWorker.register("./sw.js");
    worker = await navigator.serviceWorker.ready;
    deviceEndpoint = (await worker.pushManager?.getSubscription())?.endpoint ?? null;
  } catch (error) {
    console.warn("Reminders aren't available in this browser.", error);
    worker = null;
  }
  if (state) showReminder();
}

// Your data: downloading the log, and deleting it or the whole account.
// Withdrawing the agreement to the health data policy deletes the data too.
const DELETE_WORD = "delete"; // What the user types to confirm, and what server/ops.mjs checks.
let erasing = null; // What the delete dialog deletes: "data" or "account".
let withdrawing = false; // Whether the data is deleted to withdraw the agreement.
let accountDataGone = false; // The account's rows are deleted, and only the Clerk user is left.

// Deleting the account needs the Clerk Dashboard setting that lets users delete
// their own accounts, so without it the button doesn't show and the log is
// never deleted on the way to a deletion Clerk would refuse.
const canDeleteAccount = () => clerk?.user?.id === account?.id && clerk.user.deleteSelfEnabled === true;

function showYourData() {
  const whole = canDeleteAccount();
  $("delete-account").hidden = !whole;
  $("delete-note").textContent = "Delete my data empties your log on every device and keeps your account." +
    (whole ? " Delete my account deletes your log, then your account." : "");
  showAgreement();
}

// Import: weigh-ins from a file, in Settings. The file is read on this
// device, off the page's thread (import-worker.mjs), and only the weigh-ins
// in it are sent, with the waist measurements, height, goal, body fat formula
// and past goals of Baseline's own export. Before anything is saved, a
// preview compares them with the log on screen (see importers.mjs). Importing
// adds weigh-ins, then waists, only on dates the log doesn't have, in parts
// of MERGE_PART, then past goals the log doesn't have, all under one batch,
// which the recent imports list can undo. It needs a connection, and never
// waits on this device (see merge-import, merge-waists, merge-past-goals and
// undo-import in server/ops.mjs).
const MERGE_PART = 5000; // MAX_MERGE_ENTRIES and MAX_MERGE_WAISTS in server/ops.mjs.
const PAST_GOAL_PART = 200; // MAX_MERGE_PAST_GOALS in server/ops.mjs.
const IMPORT_EXAMPLES = 3; // Weigh-ins shown from each group in the preview.
// The import on screen, or null: { names, stage, progress, error, file,
// answers, resolved, key, send }. `stage` is "reading", "error", "preview",
// "sending" or "failed"; `file` is what the worker read; `answers` holds the
// user's { dateOrder, unit }; `resolved` is resolveImport's result for them;
// `send` follows the parts on their way, with the preview and the log as they
// were when they set off, so the counts hold still while the parts land.
let importing = null;
let importWorker = null;
let importLib = null; // importers.mjs, once it has loaded.
let importLoading = null;
let importResult = null; // The line under Import after the last import, or null.
const undoingImports = new Set(); // Batches whose undo is on its way.
// What each import made in this page restored beside its weigh-ins, by batch,
// as restoreChanges gave it, for the undo dialog to say it stays. Only this
// page knows: after a reload, or for an import made on another device, the
// dialog says nothing about it.
const importRestores = new Map();
// The first file chosen loads importers.mjs, which most visits never need.
const loadImporters = () => importLoading ??= import("./importers.mjs").then(lib => importLib = lib, error => {
  importLoading = null;
  throw error;
});

// Stops reading a file, and closes the panel.
function cancelImport() {
  importWorker?.terminate();
  importWorker = null;
  importing = null;
}

async function startImport(files) {
  if (!files.length || !state) return;
  cancelImport();
  const job = importing = { names: files.map(file => file.name), stage: "reading", progress: null, answers: { dateOrder: null, unit: null } };
  importResult = null;
  showImport();
  const done = (file, message) => {
    if (importing !== job) return;
    importWorker?.terminate();
    importWorker = null;
    if (message) Object.assign(job, { stage: "error", error: message });
    else Object.assign(job, { stage: "preview", file });
    showImport();
    focusImport();
  };
  let lib;
  try { lib = await loadImporters(); } catch (error) { console.error(error); return done(null, "Baseline couldn’t open the importer. Check your connection, then try again."); }
  if (importing !== job) return;
  // A browser without module workers reads the file on the page instead.
  const readHere = () => lib.readImportFiles(files, { onProgress: showReadProgress(job) })
    .then(file => done(file), error => { console.error(error); done(null, error instanceof lib.ImportError ? error.message : "Baseline couldn’t read this file."); });
  let worker;
  try { worker = importWorker = new Worker("./import-worker.mjs", { type: "module" }); } catch { return readHere(); }
  worker.addEventListener("message", ({ data }) => {
    if (data.type === "progress") showReadProgress(job)(data);
    else done(data.file ?? null, data.type === "error" ? data.message : null);
  });
  worker.addEventListener("error", event => {
    event.preventDefault();
    if (importing !== job) return;
    worker.terminate();
    importWorker = null;
    readHere();
  });
  worker.postMessage({ files });
}

const showReadProgress = job => ({ read, total }) => {
  if (importing !== job) return;
  job.progress = total ? read / total : null;
  showImportProgress();
};

// Moves focus to the panel's heading, so a screen reader starts there.
function focusImport() {
  if (currentView() === "settings" && !$("import-panel").hidden) $("import-file-name").focus({ preventScroll: true });
}

// What the file holds, read with the user's answers, and how it compares with the log on screen.
function resolveImporting() {
  const job = importing;
  const key = [job.answers.dateOrder, job.answers.unit, today].join(" ");
  if (job.key !== key) {
    job.resolved = importLib.resolveImport(job.file, { ...job.answers, today, log: state.entries.map(entry => entry.weight), accountUnit: unit() });
    job.key = key;
  }
  return { resolved: job.resolved, preview: job.resolved.ready ? importLib.previewImport(job.resolved.rows, state.entries) : null };
}

function listOf(id, lines) {
  $(id).replaceChildren(...lines.map(text => {
    const item = document.createElement("li");
    item.textContent = text;
    return item;
  }));
}

// A group in the preview: its count as a heading, then a line for each of
// `examples`, and how many more there are.
function importGroup(head, examples, describe, more = 0) {
  const group = document.createElement("div");
  group.className = "import-group";
  const title = document.createElement("p");
  title.className = "import-group-head" + (examples.length ? "" : " is-empty");
  title.textContent = head;
  const list = document.createElement("ul");
  list.className = "import-examples";
  list.hidden = !examples.length;
  const lines = examples.map(describe);
  if (more > 0) lines.push("and " + more.toLocaleString("en-US") + " more");
  for (const text of lines) {
    const item = document.createElement("li");
    item.textContent = text;
    list.append(item);
  }
  group.append(title, list);
  return group;
}
// The first few of `rows`, for importGroup.
const firstOf = (head, rows, describe) => importGroup(head, rows.slice(0, IMPORT_EXAMPLES), describe, rows.length - IMPORT_EXAMPLES);

// The Import section: the line after the last import, the panel for a file,
// and the recent imports. Every value from a file goes in as text.
function showImport() {
  if (!state) return;
  const offline = navigator.onLine === false;
  $("import-result").textContent = importResult ?? "";
  $("import-result").hidden = !importResult;
  $("import-choose").disabled = importing?.stage === "sending";
  showRecentImports(offline);
  const job = importing;
  $("import-panel").hidden = !job;
  if (!job) return;
  $("import-file-name").textContent = job.names.length === 1 ? job.names[0] : count(job.names.length, "file") + ": " + job.names.join(", ");
  const source = job.file?.source;
  $("import-kind").textContent = source ? "From " + sourcePhrase(source) : "";
  $("import-kind").hidden = !source;
  const reading = job.stage === "reading";
  $("import-reading").hidden = !reading && job.stage !== "sending";
  let status = "";
  let submit = null; // The button's label, or null to hide it.
  let ready = false;
  if (job.stage === "error") {
    status = job.error;
  } else if (!reading) {
    const { resolved, preview, log } = job.send ? job.send.shown : { ...resolveImporting(), log: state };
    showImportQuestions(resolved);
    // Once parts are on their way, the answers they were read with stay.
    $("import-order").disabled = $("import-unit").disabled = Boolean(job.send);
    $("import-summary").hidden = !preview;
    if (preview) {
      showImportPreview(resolved, preview, log);
      const fresh = preview.fresh.length;
      const restores = importLib.restoreChanges(resolved.restore, log);
      const waists = importLib.waistRestore(resolved.restore, log).fresh.length;
      const pastGoals = importLib.pastGoalRestore(resolved.restore, log).fresh.length;
      submit = job.stage === "failed" ? "Try again" : fresh ? "Import " + importedWords(fresh, waists, pastGoals)
        : restores.length || waists || pastGoals ? "Restore your " + restoredWords(restores, waists, pastGoals) : "Nothing to import";
      ready = (fresh > 0 || restores.length > 0 || waists > 0 || pastGoals > 0) && job.stage !== "sending";
      if (!resolved.rows.length && !resolved.rejected.length) status = "There are no weigh-ins in this file.";
      else if (!fresh && resolved.rows.length) status = "Every date in this file is already in your log.";
    } else {
      submit = "Import";
      status = "Answer the question above to see what this file holds.";
    }
    if (job.stage === "failed") status = job.error;
    else if (job.stage === "sending") submit = "Importing…";
    else if (offline && ready) {
      status = "Importing needs a connection. Try again when you’re back online.";
      ready = false;
    }
  }
  if (reading || job.stage === "error") {
    $("import-order").hidden = $("import-unit").hidden = $("import-summary").hidden = true;
  }
  $("import-status").textContent = status;
  $("import-submit").hidden = submit === null;
  $("import-submit").textContent = submit ?? "";
  $("import-submit").disabled = !ready;
  $("import-cancel").textContent = job.stage === "error" ? "Close" : "Cancel";
  $("import-cancel").disabled = job.stage === "sending";
  showImportProgress();
}

function showImportProgress() {
  const job = importing;
  if (!job || $("import-reading").hidden) return;
  let share = job.progress;
  let text = share === null ? "Reading…" : "Reading… " + Math.floor(share * 100) + "%";
  if (job.stage === "sending") {
    share = job.send.total ? job.send.sent / job.send.total : 0;
    text = "Importing… " + job.send.sent.toLocaleString("en-US") + " of " + count(job.send.total, "weigh-in");
  }
  $("import-progress-fill").style.width = share === null ? "0%" : (share * 100).toFixed(1) + "%";
  $("import-progress").textContent = text;
}

function showImportQuestions(resolved) {
  const order = resolved.ask.dateOrder;
  $("import-order").hidden = !order;
  if (order) {
    $("import-order-question").textContent = order.text;
    $("import-day-first").textContent = order.dayFirst[0].toUpperCase() + order.dayFirst.slice(1);
    $("import-month-first").textContent = order.monthFirst;
    for (const input of document.querySelectorAll('[name="import-order"]')) input.checked = input.value === order.answer;
  }
  const units = resolved.ask.unit;
  $("import-unit").hidden = !units;
  if (units) {
    const chosen = units.answer ?? units.guess;
    $("import-unit-hint").textContent = units.answer ? "The file doesn’t say." : "The file doesn’t say. They look like " + unitWords[units.guess] + ", so check before you import.";
    for (const input of document.querySelectorAll('[name="import-unit"]')) input.checked = input.value === chosen;
  }
}

function showImportPreview(resolved, preview, log) {
  const range = preview.from ? (preview.from === preview.to ? prettyDate(preview.from, "full") : prettyDate(preview.from, "full") + " – " + prettyDate(preview.to, "full")) : "";
  $("import-range").textContent = [range, resolved.unit && "weights in " + unitWords[resolved.unit]].filter(Boolean).join(" · ");
  $("import-range").hidden = !$("import-range").textContent;
  const groups = [
    firstOf(count(preview.fresh.length, "new date"), preview.fresh, row => shortDate(row.date) + " · " + weight(row.weightKg) + noted(row)),
    firstOf(preview.same.length.toLocaleString("en-US") + " already in your log with the same weight", preview.same, row => shortDate(row.date) + " · " + weight(row.weightKg)),
    firstOf(count(preview.different.length, "date where your log has", "dates where your log has") + " a different weight", preview.different,
      row => shortDate(row.date) + " · " + weight(row.weightKg) + " in the file, " + weight(row.logKg) + " in your log")
  ];
  // Rows that can't be imported: a few of each reason, as written in the file.
  if (resolved.rejected.length) {
    const reasons = new Map();
    for (const row of resolved.rejected) reasons.set(row.reason, [...reasons.get(row.reason) ?? [], row]);
    const examples = [...reasons].flatMap(([reason, rows]) => rows.slice(0, IMPORT_EXAMPLES).map(row => ({ reason, row, total: rows.length })));
    groups.push(importGroup(count(resolved.rejected.length, "row") + " can’t be imported", examples, ({ reason, row, total }) =>
      reason + (total > 1 ? " (" + total.toLocaleString("en-US") + ")" : "") + ": " + row.place + [row.date, row.weight].filter(Boolean).map(text => " · " + text).join("")));
  }
  $("import-groups").replaceChildren(...groups);
  listOf("import-restores", restoreLines(resolved.restore, log));
  const overlap = importLib.overlapWarning(importLib.pastGoalRestore(resolved.restore, log).overlapping);
  listOf("import-warnings", overlap ? [...resolved.warnings, overlap] : resolved.warnings);
}

// "a, b and c". An item may hold a comma itself, as in "1,200 weigh-ins".
const listed = items => items.length > 1 ? items.slice(0, -1).join(", ") + " and " + items.at(-1) : items.join("");

// "height", "goal", "height and goal", or with "waist measurements" when
// `waists` is more than 0 and "past goals" when `pastGoals` is, for what
// `changes` (from restoreChanges) restore.
const restoredWords = (changes, waists = 0, pastGoals = 0) =>
  listed([...changes.map(change => change.op === "set-height" ? "height" : "goal"), ...waists ? [waists === 1 ? "waist measurement" : "waist measurements"] : [],
    ...pastGoals ? [pastGoals === 1 ? "past goal" : "past goals"] : []]);

// "340 weigh-ins, 12 waist measurements and 2 past goals", leaving out a count of 0.
const importedWords = (weighIns, waists = 0, pastGoals = 0) =>
  listed([weighIns && count(weighIns, "weigh-in"), waists && count(waists, "waist measurement"), pastGoals && count(pastGoals, "past goal")].filter(Boolean));

// A line for each part of the log that Baseline's export can restore: what it
// restores, in the account's units, where `log` has none, or that the log
// keeps its own.
function restoreLines(restore, log) {
  if (!restore) return [];
  const lines = [];
  if (restore.heightCm !== null) {
    lines.push(log.height === null ? "Restores your height, " + heightParts(restore.heightCm, state.units.height).map(part => part.join(" ")).join(" ") + "."
      : "Keeps your height. The file’s isn’t imported.");
  }
  if (restore.goal) {
    let text = "Keeps your goal. The file’s isn’t imported.";
    if (!log.goal) {
      text = "Restores your goal: " + weight(restore.goal.weight) + ", started " + shortDate(restore.goal.startDate);
      // A goal saved before the cap on the target rate comes back without it.
      text += restore.goalRateLeftOut === null ? "." : ". Its target rate of " + rateFormat.format(perUnit(restore.goalRateLeftOut)) + " " + rateUnit() +
        " a week is faster than Baseline now saves, so the goal is restored without one.";
    }
    lines.push(text);
  }
  const waists = importLib.waistRestore(restore, log);
  if (waists.fresh.length) {
    const latest = waists.fresh.at(-1);
    lines.push("Restores " + count(waists.fresh.length, "waist measurement") + (waists.fresh.length > 1 ? ", the latest " : ", ") + waist(latest.waist) + " on " + shortDate(latest.date) +
      (waists.sex ? ", and the " + waists.sex + " body fat formula." : "."));
  }
  if (waists.kept.length) {
    lines.push("Keeps your waist " + (waists.kept.length === 1 ? "measurement on 1 date. The file’s isn’t imported." : "measurements on " + count(waists.kept.length, "date") + ". The file’s aren’t imported."));
  }
  // Past goals keep the summaries' "Reached …" notes from before each new goal.
  const pastGoals = importLib.pastGoalRestore(restore, log);
  if (pastGoals.fresh.length) {
    const latest = pastGoals.fresh.at(-1);
    lines.push("Restores " + count(pastGoals.fresh.length, "past goal") + (pastGoals.fresh.length > 1 ? ", the latest " : ", ") + weight(latest.weight) +
      ", ended " + shortDate(latest.endDate) + ".");
  }
  if (pastGoals.kept.length) {
    lines.push(pastGoals.kept.length === 1 ? "Keeps 1 past goal your log already has." : "Keeps " + count(pastGoals.kept.length, "past goal") + " your log already has.");
  }
  return lines;
}

function showRecentImports(offline) {
  const imports = state.imports;
  $("import-recent").hidden = !imports.length;
  $("import-list").replaceChildren(...imports.map(item => {
    const row = document.createElement("li");
    row.className = "setting-row";
    const text = document.createElement("div");
    text.className = "setting-text";
    const name = document.createElement("h4");
    name.className = "import-source";
    name.textContent = sourceName(item.source);
    const detail = document.createElement("p");
    detail.textContent = importedWords(item.count, item.waists, item.pastGoals) + " · imported " + shortDate(localToday(new Date(item.createdAt)));
    text.append(name, detail);
    const actions = document.createElement("div");
    actions.className = "setting-actions";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "small-button";
    button.dataset.undoImport = item.id;
    const busy = undoingImports.has(item.id);
    button.textContent = busy ? "Undoing…" : "Undo import";
    button.disabled = busy || offline || importing?.stage === "sending";
    actions.append(button);
    row.append(text, actions);
    return row;
  }));
}

// Sends the new dates in parts, one after another, with one batch id. After a
// failure, sending again goes on from the part that failed: a part the server
// already has adds nothing a second time.
async function sendImport() {
  const job = importing;
  if (!job || !state || job.stage !== "preview" && job.stage !== "failed" || navigator.onLine === false) return;
  if (job.stage === "preview") {
    const { resolved, preview } = resolveImporting();
    const waists = importLib.waistRestore(resolved.restore, state);
    const pastGoals = importLib.pastGoalRestore(resolved.restore, state).fresh.length;
    if (!preview || !preview.fresh.length && !importLib.restoreChanges(resolved.restore, state).length && !waists.fresh.length && !pastGoals) return;
    job.send = {
      batch: crypto.randomUUID(), source: resolved.source, parts: importLib.importParts(preview.fresh, MERGE_PART), next: 0, sent: 0, total: preview.fresh.length,
      waistParts: importLib.waistImportParts(waists.fresh, waists.sex, MERGE_PART), waistNext: 0, waistTotal: waists.fresh.length,
      pastGoalTotal: pastGoals, pastGoalParts: null, pastGoalNext: 0, pastGoalsSent: 0, restored: null,
      restore: resolved.restore, shown: { resolved, preview, log: state }
    };
  }
  const send = job.send;
  const current = session;
  const userId = account.id;
  Object.assign(job, { stage: "sending", error: null });
  showImport();
  // Sends one part, and takes the log it brings back. False, with the panel
  // showing why, if it didn't land.
  const sendPart = async change => {
    let result = null;
    let failure = null;
    try { result = await enqueue(() => sendLog(change, userId)); } catch (error) { failure = error; }
    if (session !== current || importing !== job) return false;
    if (failure) {
      console.error(failure);
      if (lacksConsent(failure)) {
        importing = null;
        forgetConsent();
        showState();
        return false;
      }
      const sofar = (send.sent ? " " + send.sent.toLocaleString("en-US") + " of " + count(send.total, "weigh-in") + " are in your log, and Recent imports can undo them." : "") +
        (send.restored?.restores.length ? " Your " + restoredWords(send.restored.restores) + (send.restored.restores.length > 1 ? " are" : " is") + " restored." : "");
      Object.assign(job, { stage: "failed", error: (turnedDown(failure) ? "Baseline didn’t accept part of this file." : failure instanceof Unreachable ? "Couldn’t reach Baseline. Check your connection and try again." : "Couldn’t import. Try again.") + sofar });
      showImport();
      return false;
    }
    receive(result.log);
    return true;
  };
  while (send.next < send.parts.length) {
    const part = send.parts[send.next];
    if (!await sendPart({ op: "merge-import", batch: send.batch, source: send.source, entries: part })) return;
    send.next++;
    send.sent += part.length;
    showState();
  }
  // The waist measurements go after the weigh-ins, under the same batch, and
  // only on dates the log has none: one saved since the preview stays.
  while (send.waistNext < send.waistParts.length) {
    if (!await sendPart({ op: "merge-waists", batch: send.batch, source: send.source, ...send.waistParts[send.waistNext] })) return;
    send.waistNext++;
    showState();
  }
  // Without anything to send, no reply has brought the log as the server has
  // it now, so it's read first, and a height, goal or past goal saved on
  // another device since this page last read the log stays.
  if (!send.parts.length && !send.waistParts.length && !send.restored) {
    let result = null;
    let failure = null;
    try { result = await enqueue(() => sendLog(null, userId)); } catch (error) { failure = error; }
    if (session !== current || importing !== job) return;
    if (failure) {
      console.error(failure);
      Object.assign(job, { stage: "failed", error: failure instanceof Unreachable ? "Couldn’t reach Baseline. Check your connection and try again." : "Couldn’t import. Try again." });
      showImport();
      return;
    }
    receive(result.log);
    showState();
  }
  // The height and goal go only where the log still has none, as it is now:
  // one set since the preview stays. Each is an ordinary change, which waits
  // on this device and is sent again like any other. Only those saved, on the
  // server or on this device, count as restored: one the server turns down is
  // undone, and its own message offers Try again. Once they're saved, a
  // second try after the past goals failed doesn't make them again.
  if (!send.restored) {
    const wanted = importLib.restoreChanges(send.restore, state);
    const restores = [];
    await Promise.all(wanted.map(change => {
      let kept = false;
      return changeState(change, null, () => { kept = true; }).then(() => { if (kept) restores.push(change); });
    }));
    if (session !== current) return;
    restores.sort((a, b) => wanted.indexOf(a) - wanted.indexOf(b));
    send.restored = { wanted, restores };
    // For the undo question to say they stay, even if a later part fails.
    if (restores.length) importRestores.set(send.batch, restores);
    if (importing !== job) return;
  }
  // The past goals go last, after a goal the import restores, so they land
  // in order with it, in parts of PAST_GOAL_PART, and only those the log, as
  // it is now, doesn't have and that don't overlap its goals (see
  // pastGoalRestore).
  send.pastGoalParts ??= importLib.pastGoalImport(importLib.pastGoalRestore(send.restore, state).fresh).reduce((parts, item, index) =>
    (index % PAST_GOAL_PART ? parts.at(-1).push(item) : parts.push([item]), parts), []);
  while (send.pastGoalNext < send.pastGoalParts.length) {
    const part = send.pastGoalParts[send.pastGoalNext];
    if (!await sendPart({ op: "merge-past-goals", batch: send.batch, source: send.source, pastGoals: part })) return;
    send.pastGoalNext++;
    send.pastGoalsSent += part.length;
    showState();
  }
  importing = null;
  const { wanted, restores } = send.restored;
  const batch = saved.imports.find(item => item.id === send.batch);
  const added = importedWords(batch?.count ?? 0, batch?.waists ?? 0);
  const pastGoals = batch?.pastGoals ?? 0;
  const restoredItems = [...restores.map(change => change.op === "set-height" ? "height" : "goal"), ...pastGoals ? [count(pastGoals, "past goal")] : []];
  const restored = restoredItems.length ? "your " + listed(restoredItems) : "";
  const unsaved = wanted.filter(change => !restores.includes(change));
  // A past goal the server left out: one saved since the preview overlaps
  // it, or its ID is another account's, from importing the same export there.
  const skipped = Math.max(0, send.pastGoalsSent - pastGoals);
  const failed = (unsaved.length ? " Your " + restoredWords(unsaved) + " couldn’t be restored." : "") +
    (skipped ? " " + count(skipped, "past goal") + " couldn’t be restored, as " + (skipped === 1 ? "it overlaps a goal saved since or belongs to another account." : "they overlap goals saved since or belong to another account.") : "");
  if (added) importResult = "Imported " + added + " from " + sourcePhrase(send.source) + (restored ? ", and restored " + restored : "") + "." + failed;
  else if (restored) importResult = "Restored " + restored + " from " + sourcePhrase(send.source) + "." + failed;
  else if (failed) importResult = "Nothing was imported." + failed;
  else if (send.total || send.waistTotal) importResult = "Nothing was imported. Every date was already in your log.";
  else importResult = "Nothing was imported. Your log already has " + importLib.restoreChanges(send.restore, {}).map(change => change.op === "set-height" ? "a height" : "a goal").join(" and ") + ".";
  showImport();
  $("import-choose").focus({ preventScroll: true });
  // Undo removes what the batch added: its weigh-ins, waists and past goals.
  if (added || pastGoals) notify(importResult, offered({ label: "Undo", duration: UNDO_DURATION, run: () => undoImport(send.batch) }));
  else if (restored) notify(importResult);
}

// "Your height and goal stay.", for an undo of an import that restored them in this page.
function restoresStay(batch) {
  const restores = importRestores.get(batch);
  return restores ? " Your " + restoredWords(restores) + (restores.length > 1 ? " stay." : " stays.") : "";
}

// Removes what an import added and hasn't been saved since. It needs a
// connection, and the log changes once the server has done it.
async function undoImport(batch) {
  if (!state || !account) return;
  if (navigator.onLine === false) {
    notify("Undoing an import needs a connection. Try again when you’re back online.");
    return;
  }
  const current = session;
  const userId = account.id;
  undoingImports.add(batch);
  showImport();
  let result = null;
  let failure = null;
  try { result = await enqueue(() => sendLog({ op: "undo-import", batch }, userId)); } catch (error) { failure = error; }
  if (session !== current) return;
  undoingImports.delete(batch);
  if (failure) {
    console.error(failure);
    if (lacksConsent(failure)) {
      forgetConsent();
      showState();
      return;
    }
    notify("Couldn’t undo the import. Check your connection and try again.", { error: true, action: { label: "Try again", run: () => undoImport(batch) } });
    showImport();
    return;
  }
  importResult = null;
  // An import that failed partway can't go on once undone: Try again would
  // start the batch again without what the undo removed.
  if (importing?.send?.batch === batch && importing.stage === "failed") importing = null;
  receive(result.log);
  showState();
  const removed = importedWords(result.removed ?? 0, result.removedWaists ?? 0, result.removedPastGoals ?? 0);
  notify("Import undone. " + (removed ? removed + " removed." : "Nothing was left to remove.") + restoresStay(batch));
}

let undoImportTarget = null;
function openUndoImport(batch) {
  const item = state?.imports.find(entry => entry.id === batch);
  if (!item) return;
  undoImportTarget = batch;
  // Past goals can't be edited, so only weigh-ins and waists can have left the import.
  const edited = item.count && item.waists ? "Weigh-ins and waist measurements" : item.waists ? "Waist measurements" : item.count ? "Weigh-ins" : null;
  $("undo-import-text").textContent = "Remove the " + importedWords(item.count, item.waists, item.pastGoals) + " this import added?" +
    (edited ? " " + edited + " you’ve edited since will stay." : "") + restoresStay(batch);
  $("undo-import-dialog").showModal();
  $("undo-import-cancel").focus();
}

// An iPhone or iPad app on the Home Screen, where a download link does nothing useful.
const homeScreenApple = () => appleTouch() && (navigator.standalone === true || matchMedia("(display-mode: standalone)").matches);

// Saves a file the page made. A Home Screen app on an iPhone or iPad offers
// the share sheet instead, which can save it to Files.
function download(name, type, text) {
  const blob = new Blob([text], { type });
  if (homeScreenApple() && navigator.canShare) {
    const file = new File([blob], name, { type });
    if (navigator.canShare({ files: [file] })) {
      navigator.share({ files: [file] }).catch(error => {
        if (error.name === "AbortError") return;
        console.error(error);
        saveLink(blob, name);
      });
      return;
    }
  }
  saveLink(blob, name);
}

function saveLink(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  // Some browsers read the file after the click has returned.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// The log on screen, with any changes still waiting on this device.
function downloadCsv() {
  syncDay();
  download(csvFileName(today), "text/csv;charset=utf-8", weighInsCsv(state, unit()));
}

function downloadJson() {
  syncDay();
  download(jsonFileName(today), "application/json", exportJson(state, new Date()));
}

// `withdraw` is when the user is withdrawing their agreement to the health data
// policy, which deletes the data as Delete my data does.
function openErase(kind, withdraw = false) {
  erasing = kind;
  withdrawing = withdraw && kind === "data";
  accountDataGone = false;
  const whole = kind === "account";
  $("erase-title").textContent = whole ? "Delete your account?" : withdrawing ? "Withdraw your agreement?" : "Delete your data?";
  $("erase-lead").textContent = (withdrawing ? "Withdrawing it permanently deletes" : "This permanently deletes") + " everything in your log, on every device:";
  $("erase-after").textContent = whole ? "Then your account is deleted and you’re signed out. This can’t be undone."
    : "Your account stays, with an empty log, and you stay signed in. Baseline asks you to agree again before it saves anything new. This can’t be undone.";
  $("erase-word").value = "";
  eraseBusy(false);
  showEraseStatus("");
  $("erase-dialog").showModal();
  $("erase-cancel").focus();
}

const eraseConfirmed = () => $("erase-word").value.trim().toLowerCase() === DELETE_WORD;

// While a deletion is on its way, the dialog can't be closed or sent again.
function eraseBusy(busy) {
  const dialog = $("erase-dialog");
  dialog.toggleAttribute("data-busy", busy);
  $("erase-word").readOnly = busy;
  for (const id of ["erase-close", "erase-cancel", "erase-download"]) $(id).disabled = busy;
  const submit = $("erase-submit");
  submit.setAttribute("aria-disabled", String(busy));
  submit.disabled = !busy && !eraseConfirmed();
  submit.textContent = accountDataGone ? "Try again" : erasing === "account" ? "Delete my account" : withdrawing ? "Withdraw and delete" : "Delete my data";
}

// A line in the delete dialog, or a message at the bottom of the page if the
// dialog has closed.
function showEraseStatus(message, error = false) {
  if (!$("erase-dialog").open) {
    if (message && error) notify(message, { error: true });
    return;
  }
  $("erase-status").textContent = message;
  $("erase-status").hidden = !message;
}

// Sends a deletion once the requests before it have finished. Nothing else is
// sent or read meanwhile (see `deleting`). Resolves to the server's reply, or
// to { failure } if it fails.
async function sendDeletion(op, userId) {
  deleting = true;
  clearTimeout(syncTimer);
  try {
    return await enqueue(() => sendLog({ op, confirm: DELETE_WORD }, userId));
  } catch (failure) {
    return { failure };
  } finally {
    deleting = false;
  }
}

function eraseFailed(failure, message) {
  console.error(failure);
  eraseBusy(false);
  showEraseStatus(failure instanceof Unreachable ? "Couldn’t reach Baseline. Check your connection and try again." : message, true);
  // What was waiting on this device can go now.
  if (outbox.length) syncOutbox();
}

// The server has deleted the log, so this device forgets it too: the changes
// waiting here, the copy kept here, any log from before accounts, the hidden
// note and this device's push subscription. A new session ignores replies to
// anything sent before the deletion. The empty log replaces it on screen.
function startAfresh(userId, log) {
  forgetChanges();
  // The same account's log stays open, so its outbox keeps saving to this device.
  outbox.reset(userId);
  cancelImport();
  importResult = null;
  undoingImports.clear();
  importRestores.clear();
  session = {};
  cachedAt = null;
  cacheUpdating = false;
  hiddenCautions.clear();
  try { clearDeviceData(localStorage, userId); } catch { /* Storage is blocked, so nothing was kept. */ }
  forgetDevice();
  receive(log);
  showLog();
}

// Not applied until the server has done it: the dialog waits for the reply.
async function deleteData() {
  const current = session;
  const userId = account.id;
  eraseBusy(true);
  showEraseStatus("Deleting your data…");
  const result = await sendDeletion("delete-data", userId);
  if (session !== current) return;
  if (result.failure) return eraseFailed(result.failure, "Couldn’t delete your data. Try again.");
  startAfresh(userId, result.log);
  $("erase-dialog").removeAttribute("data-busy");
  $("erase-dialog").close();
  notify(withdrawing ? "Your agreement is withdrawn and your data has been deleted." : "Your data has been deleted.");
}

// Deletes every row for the account, then the Clerk user. If Clerk fails after
// the data has gone, "Try again" deletes only the Clerk user.
async function deleteAccount() {
  const userId = account.id;
  if (!accountDataGone && !canDeleteAccount()) {
    showEraseStatus("Deleting your account isn’t available. Your data is unchanged.");
    return;
  }
  eraseBusy(true);
  showEraseStatus("Deleting your account…");
  if (!accountDataGone) {
    const current = session;
    const result = await sendDeletion("delete-account", userId);
    if (session !== current) return;
    if (result.failure) return eraseFailed(result.failure, "Couldn’t delete your account. Try again.");
    accountDataGone = true;
    startAfresh(userId, result.log);
  }
  // Set first, since Clerk's listener shows sign-in as soon as the user has gone.
  authNotice = "Your account and all your data have been deleted.";
  beginOwnSignOut(userId);
  try {
    const instance = await connectClerk();
    if (instance.user?.id !== userId) throw new Error("The account to delete isn't the one signed in.");
    await instance.user.delete();
  } catch (error) {
    authNotice = null;
    endOwnSignOut({ failed: true });
    if (account?.id !== userId) return;
    console.error(error);
    eraseBusy(false);
    showEraseStatus("Your data has been deleted, but your account couldn’t be. Check your connection and try again.", true);
    return;
  }
  // Deleting the user ends its session. If Clerk still reports one, sign out too.
  if (clerk.user) {
    try { await clerk.signOut(); } catch (error) { console.error(error); }
  }
  if (account) showSignedOut();
  endOwnSignOut();
}

// "Manage account" opens Clerk's account page, where the email, password and
// sign-in methods change.
async function manageAccount() {
  if (navigator.onLine === false) {
    notify("Managing your account needs a connection. Try again when you’re back online.");
    return;
  }
  const userId = account.id;
  let instance;
  try {
    instance = await connectClerk();
  } catch (error) {
    console.error(error);
    if (account?.id === userId) notify("Couldn’t reach your account. Check your connection and try again.", { error: true });
    return;
  }
  if (instance.user?.id === userId) instance.openUserProfile();
}

// Signing out removes the log from this device, with any changes that haven't
// synced, so it asks first when there are some. It needs a connection: Clerk
// ends the session on its server, and offline it would end only here.
function signOut() {
  if (navigator.onLine === false) {
    notify("Signing out needs a connection. Try again when you’re back online.");
    return;
  }
  outbox.load();
  const warning = signOutWarning(outbox.length);
  if (!warning) {
    finishSignOut();
    return;
  }
  $("sign-out-warning").textContent = warning;
  $("sign-out-dialog").showModal();
  $("sign-out-dialog").querySelector(".button.secondary").focus();
}

async function finishSignOut() {
  const userId = account?.id;
  if (!userId) return;
  let instance;
  try {
    instance = await connectClerk();
  } catch (error) {
    console.error(error);
    if (account?.id === userId) notify("Couldn’t sign out. Check your connection and try again.", { error: true });
    return;
  }
  if (instance.user?.id !== userId) return;
  // Marked before Clerk is asked, since Clerk tells other tabs the session
  // has ended before it runs the callback below.
  beginOwnSignOut(userId);
  try {
    // Without a callback Clerk reloads the page before it says the user has
    // gone, so the copy on this device would outlast the session until the
    // next load. With one, it stays on the page: the device's copy is removed
    // first, then Clerk's listener shows sign-in (see showSignedOut).
    await instance.signOut(() => {
      try { clearLogCache(localStorage); } catch { /* Storage is blocked, so nothing was kept. */ }
    });
  } catch (error) {
    console.error(error);
    endOwnSignOut({ failed: true });
    if (account?.id !== userId) return;
    // Still signed in, so the copy on this device comes back.
    try { writeLogCache(localStorage, userId, saved); } catch { /* The next reply caches it. */ }
    if (outbox.length) outbox.persist();
    notify("Couldn’t sign out. Check your connection and try again.", { error: true });
    return;
  }
  if (account?.id === userId && !instance.user) showSignedOut();
  endOwnSignOut();
}

// Baseline's own Sign out, or deleting the account, is ending the session
// for `userId`: this tab knows, and other tabs find the mark (see markSignOut).
function beginOwnSignOut(userId) {
  ownSignOut = true;
  try { markSignOut(localStorage, userId); } catch { /* Storage is blocked, so other tabs share nothing to keep. */ }
}

// The session has ended, or it hasn't, after all: then the mark goes, so it
// can't make another tab's later end of the session delete what's waiting.
function endOwnSignOut({ failed = false } = {}) {
  ownSignOut = false;
  if (!failed) return;
  try { clearSignOutMark(localStorage); } catch { /* Storage is blocked, so there's no mark. */ }
}

function previewBmi() {
  const latest = trend.readings.at(-1);
  $("profile-bmi").textContent = oneDecimal(bmi(latest?.weight, readHeight()));
}

function syncDay() {
  const now = localToday();
  if (now === today) return;
  if ($("entry-date").value === today && autoFill) $("entry-date").value = now;
  today = now;
  // The consent step draws the log once it gives way (see showState).
  if (state && !$("main").hidden) render();
}

function scheduleMidnight() {
  const now = new Date();
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  setTimeout(() => { syncDay(); scheduleMidnight(); }, midnight - now + 100);
}

function dateChanged() {
  closeCheck("entry");
  if (state.entries.some(item => item.date === $("entry-date").value)) autoFill = true;
  syncEntryForm();
}

function stepDate(delta) {
  syncDay();
  const input = $("entry-date");
  const date = shiftDate(input.value, delta, today);
  if (date === input.value) return;
  input.value = date;
  dateChanged();
  $("date-announce").textContent = prettyDate(date, "long");
}

$("entry-date").value = today;
$("entry-date").addEventListener("change", dateChanged);
$("prev-day").addEventListener("click", () => stepDate(-1));
$("next-day").addEventListener("click", () => {
  if ($("next-day").getAttribute("aria-disabled") !== "true") stepDate(1);
});
for (const id of ["entry-weight", "entry-weight-lb"]) $(id).addEventListener("input", () => {
  autoFill = false;
  entryEdits++;
});
// Saves a weigh-in from the log form or the log sheet. It shows at once, and
// a message confirms it once the server has it, with a word when it carries
// the average past a milestone. A failed save offers "Try again" (see
// changeState). `kept` runs once it's saved, on the server or on this device.
// Leaving out `note` keeps the date's note as it is. Returns false, saving
// nothing, for a date or weight that can't be saved. `offer` goes with the
// message (see changeState).
function saveWeighIn({ date, weight, note }, kept = null, offer = null) {
  if (!validDate(date) || date > today || !positive(weight)) return false;
  const updating = state.entries.some(entry => entry.date === date);
  const before = progress;
  const change = note === undefined ? { op: "save-weight", date, weight } : { op: "save-weight", date, weight, note };
  changeState(change, () => notify((updating ? "Weigh-in updated" : "Weigh-in saved") + " for " + prettyDate(date) + "." + celebrate(before, progress), offered(offer)), kept, offer);
  return true;
}

// The options for a message that carries an offer: { label, run }, and how
// long it stays if not OFFER_DURATION.
const offered = offer => offer ? { action: offer, duration: offer.duration ?? OFFER_DURATION } : undefined;

// Deletes a weigh-in or a waist measurement, removes the goal or starts a new
// one, at once, as any change is made (see changeState). The message that
// says it's done, or that it's saved on this device, offers Undo for
// UNDO_DURATION. Undo makes the change that puts back what was there, built
// from the log on screen just before (see inverseOf in model.mjs). It's sent
// like any other change, so it works however far the deletion has got,
// offline included. Deleting the whole log or the account, and turning
// reminders off, have no Undo. Once Undo has put it back, focus goes from the
// toast to what `back()` returns, such as the restored row's pencil. With
// `skipped`, { when(reply), message, undoWhen(reply), undoMessage }, a server
// that made no change, as when the log changed on another device, gets its own
// message, and for the change, no Undo.
function deleteWithUndo(change, message, restored, back, skipped = null) {
  const inverse = inverseOf(change, state);
  const userId = account.id;
  const offer = inverse && {
    label: "Undo",
    duration: UNDO_DURATION,
    run: () => {
      if (!state || account?.id !== userId) return null;
      setToastReturn(back);
      return changeState(inverse, reply => notify(skipped?.undoWhen?.(reply) ? skipped.undoMessage : restored));
    }
  };
  changeState(change, reply => skipped?.when(reply) ? notify(skipped.message) : notify(message, offered(offer)), null, offer);
}

// The question Baseline asks under a weight field before it saves a weigh-in
// that looks like a wrong unit, a slipped decimal point or an unlikely jump
// (see checkWeighIn in model.mjs): in the log form, the log sheet and the edit
// dialog. It's part of the form rather than a dialog. Its text goes through a
// live region and focus moves to its first button. Nothing is saved, and no
// weight changes, until a button is tapped. Typing a weight, picking another
// date or closing the form takes it away. Each form's weight field, by form.
const CHECKED_FIELDS = { entry: "entry-weight", sheet: "sheet-weight", edit: "edit-weight" };

// Saves `weight` (kg) for `date` through `save(weight, offer)` at once, or once
// a button in the question is tapped. Saving a weigh-in again as it was, as to
// change its note, asks nothing. `offer` is null, or after a unit mix-up, the
// offer to show weights in that unit (see changeState).
function saveChecked(form, { date, weight, unchanged }, save) {
  closeCheck(form);
  const check = unchanged ? null : checkWeighIn({ weight, date, entries: state.entries, unit: unit() });
  if (!check) {
    save(weight, null);
    return;
  }
  const question = weighInQuestion(check, weight, unit(), today);
  const buttons = question.choices.map(choice => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "button secondary";
    button.textContent = choice.label;
    // Screen readers may read "st" as "street" (see spokenLabel).
    if (choice.spoken !== choice.label) button.setAttribute("aria-label", choice.spoken);
    button.addEventListener("click", () => {
      closeCheck(form);
      if (choice.weight === null) $(CHECKED_FIELDS[form]).focus();
      else save(choice.weight, choice.unit && unitOffer(choice.unit));
    });
    return button;
  });
  $(form + "-check-text").textContent = question.text;
  $(form + "-check-actions").replaceChildren(...buttons);
  $(form + "-check-actions").hidden = false;
  $(form + "-check").classList.add("is-open");
  buttons[0].focus();
}

function closeCheck(form) {
  if (!$(form + "-check").classList.contains("is-open")) return;
  $(form + "-check").classList.remove("is-open");
  $(form + "-check-text").textContent = "";
  $(form + "-check-actions").replaceChildren();
  $(form + "-check-actions").hidden = true;
}

// After a weigh-in typed in the wrong unit is saved in the right one, the
// message offers to show every weight in that unit.
const offerNames = { kg: "kg", lb: "lb", st: "stones and pounds" };
const unitOffer = choice => ({
  label: "Show weights in " + offerNames[choice] + " from now on",
  run: () => { if (state) changeUnits({ ...state.units, weight: choice }, "Weights now show in " + unitNames[choice] + "."); }
});

for (const [form, id] of Object.entries(CHECKED_FIELDS)) {
  for (const field of [id, id + "-lb"]) $(field).addEventListener("input", () => closeCheck(form));
}

$("entry-form").addEventListener("submit", event => {
  event.preventDefault();
  syncDay();
  const date = $("entry-date").value;
  const existing = state.entries.find(entry => entry.date === date);
  const weight = roundWeight(readWeight("entry-weight", existing?.weight));
  if (!validDate(date) || date > today || !positive(weight)) return;
  saveChecked("entry", { date, weight, unchanged: weight === existing?.weight }, (chosen, offer) => {
    // What was typed stays in the form until the weigh-in is saved, so a failed
    // save loses nothing. Then the form shows the saved weigh-in, unless
    // something new was typed meanwhile.
    const edits = entryEdits;
    // The form has no note field, so the date's note stays as it is.
    saveWeighIn({ date, weight: chosen }, () => {
      if (entryEdits !== edits) return;
      autoFill = true;
      syncEntryForm();
    }, offer);
    // A button in the question had focus, and it has gone.
    if (!$("entry-form").contains(document.activeElement)) $("entry-form").querySelector(".save-button").focus();
  });
});

// The log sheet saves today's weigh-in and closes at once, as the dialogs do.
// What was typed stays in it until the weigh-in is saved, so after a failed
// save it opens with the same weight and note.
for (const id of ["sheet-weight", "sheet-weight-lb", "sheet-note"]) $(id).addEventListener("input", () => {
  sheetAutoFill = false;
  sheetEdits++;
});
// Until a new account has used the first-run screen, the bar on the log leads there.
$("log-bar-button").addEventListener("click", () => wantsFirstRun() ? focusEntry() : openSheet());
// A question about the weight (see saveChecked) keeps the sheet open until it's answered.
$("sheet-form").addEventListener("submit", event => {
  event.preventDefault();
  syncDay();
  const date = today;
  const existing = state.entries.find(entry => entry.date === date);
  const weight = roundWeight(readWeight("sheet-weight", existing?.weight));
  if (!positive(weight)) return;
  saveChecked("sheet", { date, weight, unchanged: weight === existing?.weight }, (chosen, offer) => {
    const edits = sheetEdits;
    const sent = saveWeighIn({
      date,
      weight: chosen,
      // Today's note shows in the sheet, so an empty field removes it. Left
      // behind "Add a note", the field changes nothing.
      note: $("sheet-note-field").hidden ? undefined : cleanNote($("sheet-note").value)
    }, () => {
      if (sheetEdits !== edits) return;
      sheetAutoFill = true;
      syncSheet();
    }, offer);
    if (sent) $("log-sheet").close();
  });
});
$("first-run-form").addEventListener("change", event => {
  if (event.target.name === "first-run-unit") pickFirstRunUnit(event.target.value);
});
// The first weigh-in has nothing to check against, so it's saved straight away.
$("first-run-form").addEventListener("submit", event => {
  event.preventDefault();
  syncDay();
  if (!firstRunOpen) return;
  const weight = roundWeight(readWeight("first-run-weight", undefined, firstRunUnits.weight));
  if (!positive(weight)) return;
  saveFirstRunUnits();
  // If the save fails, the screen comes back with the weight as it was typed.
  saveWeighIn({ date: today, weight }, () => {
    $("first-run-weight").value = "";
    $("first-run-weight-lb").value = "";
  });
  leaveFirstRun();
});
$("first-run-skip").addEventListener("click", () => {
  if (!firstRunOpen) return;
  saveFirstRunUnits();
  changeState({ op: "start" });
  leaveFirstRun();
});
$("sheet-add-note").addEventListener("click", () => {
  showSheetNote(true);
  $("sheet-note").focus();
});
// "Another day" goes to the log form, set to yesterday. A weight typed in the
// sheet moves into the form with it. The form has no note field, so a note
// typed in the sheet stays behind.
$("sheet-other-day").addEventListener("click", () => {
  const date = shiftDate(today, -1, today);
  $("entry-date").value = date;
  if (sheetAutoFill) dateChanged();
  else {
    $("entry-weight").value = $("sheet-weight").value;
    $("entry-weight-lb").value = $("sheet-weight-lb").value;
    autoFill = false;
    entryEdits++;
    sheetAutoFill = true;
    syncEntryForm();
    syncSheet();
  }
  $("log-sheet").close();
  focusEntry("entry-date");
});
$("log-sheet").addEventListener("close", () => {
  closeCheck("sheet");
  window.visualViewport?.removeEventListener("resize", fitSheet);
  window.visualViewport?.removeEventListener("scroll", fitSheet);
  $("log-sheet").classList.remove("over-keyboard");
  returnFromSheet();
});

// The log bar hides while a dialog is open or a field has focus, so the
// browser can't put focus back on it as the sheet closes: focus stays in the
// closed sheet, then drops to the page. It goes back to what opened the sheet,
// unless something else has taken it since.
function returnFromSheet() {
  const opener = sheetReturn;
  sheetReturn = null;
  const active = document.activeElement;
  if (!opener?.isConnected || opener === document.body || active && active !== document.body && !$("log-sheet").contains(active)) return;
  active?.blur();
  if (opener.checkVisibility()) opener.focus({ preventScroll: true });
}

// A word when a weigh-in carries the average past a milestone. Needs an average
// before the weigh-in too, so returning after a break doesn't count every milestone.
function celebrate(before, after) {
  if (before?.current == null || after?.current == null || after.direction === "maintain") return "";
  if (after.reached && !before.reached) return " You’ve reached your goal.";
  if (after.completed > before.completed) return " Milestone " + after.completed + " of " + after.milestones.length + " reached.";
  return "";
}
$("ranges").addEventListener("click", event => {
  const button = event.target.closest("[data-range]");
  if (!button) return;
  range = button.dataset.range;
  for (const item of $("ranges").querySelectorAll("button")) item.setAttribute("aria-pressed", String(item === button));
  drawChart();
});
$("forecast-toggle").addEventListener("click", () => {
  trendForecast = !trendForecast;
  drawChart(true);
});
$("quick-log").addEventListener("click", () => focusEntry());
// Finding notes in the log. Each change starts again from the first page.
function setNoteFilter(filter) {
  noteFilter = filter;
  $("note-search").value = filter.query;
  $("notes-only").checked = filter.notesOnly;
}
function filterNotes(filter) {
  setNoteFilter(filter);
  page = 0;
  if (state && currentView() === "entries") showTable(true);
}
$("note-search").addEventListener("input", () => filterNotes({ ...noteFilter, query: $("note-search").value }));
$("notes-only").addEventListener("change", () => filterNotes({ ...noteFilter, notesOnly: $("notes-only").checked }));
// Clear empties the search and turns Notes only off, then focus goes to the search.
$("note-filter-clear").addEventListener("click", () => {
  filterNotes({ notesOnly: false, query: "" });
  $("note-search").focus();
});
$("prev-page").addEventListener("click", () => { page--; showTable(true); });
$("next-page").addEventListener("click", () => { page++; showTable(true); });

for (const button of document.querySelectorAll("[data-profile]")) button.addEventListener("click", openProfile);
for (const button of document.querySelectorAll("[data-goal]")) button.addEventListener("click", () => openGoal());
$("forecast-lead").addEventListener("click", event => {
  if (event.target.closest("[data-goal-rate]")) openGoal("goal-rate");
});
$("hide-fast-loss").addEventListener("click", () => {
  hiddenCautions.add(account.id + " " + state.goal.startDate);
  try { localStorage.setItem(cautionKey(), state.goal.startDate); } catch { /* The page still remembers it until it reloads. */ }
  $("fast-loss").hidden = true;
  notify("Note hidden for this goal.");
});
$("rate-choice").addEventListener("change", event => {
  rateSource = event.target.value;
  showForecast();
});
// A new start date brings its own average, unless a start weight was typed.
$("goal-start-date").addEventListener("change", () => {
  if (startWeightFrom !== "typed") {
    startWeightFrom = "average";
    fillStartWeight();
  }
  showStartHint();
  updateGoalForm();
});
for (const id of ["goal-start-weight", "goal-start-weight-lb"]) $(id).addEventListener("input", () => {
  startWeightFrom = "typed";
  showStartHint();
});
$("goal-form").addEventListener("input", updateGoalForm);
$("goal-form").addEventListener("submit", event => {
  event.preventDefault();
  syncDay();
  const goal = readGoal();
  if (!goal || goal.startDate > today) return;
  const current = state.goal;
  if (startingGoal && (!current || goal.startDate < current.startDate)) return;
  if (!startingGoal && goal.startDate < (state.pastGoals.at(-1)?.endDate ?? "")) return;
  // Dialogs close at once. If the save fails, "Try again" sends exactly what was typed.
  $("goal-dialog").close();
  if (!startingGoal) {
    changeState({ op: "set-goal", goal }, () => notify("Goal saved."));
    return;
  }
  // The goal there is ends the day the new one starts, and keeps a milestone
  // reached that day. Undo puts it back as it was.
  // A goal removed or changed on another device in the meantime is left as it
  // is there, and the server keeps no past goal for this change.
  const change = { op: "replace-goal", archiveId: newId(), endedOn: goal.startDate, goal };
  const same = (a, b) => JSON.stringify(normalizeGoal(a)) === JSON.stringify(normalizeGoal(b));
  deleteWithUndo(change, "New goal started.", "Previous goal restored.", () => firstShown(goalControls()), {
    when: reply => !reply.log.pastGoals?.some(item => item.id === change.archiveId),
    message: "Your goal changed on another device, so no new goal was started.",
    // Undo finds the past goal gone, as after Delete my data on another device.
    undoWhen: reply => !same(reply.log.goal, current),
    undoMessage: "Your previous goal is no longer in your history, so it wasn’t restored."
  });
});
// Switches the goal dialog between editing the goal and starting a new one.
// Starting one goes to its empty target; going back stays on the switch.
$("goal-mode-switch").addEventListener("click", () => {
  const starting = !startingGoal;
  openGoal(starting ? "goal-weight" : "goal-mode-switch", starting);
});
// Removing the goal asks first, in the dialog, as deleting a weigh-in does,
// then offers Undo. A goal saved before the cap on the target rate can't be
// saved again as it was, so the question says it can't be undone.
$("clear-goal").addEventListener("click", () => {
  const permanent = Boolean(state.goal) && !inverseOf({ op: "clear-goal" }, state);
  $("goal-confirm-text").textContent = "Remove your goal? Your weigh-ins stay." +
    (permanent ? " Its target rate is faster than Baseline saves now, so removing it can’t be undone." : "");
  showGoalForm(true);
  $("keep-goal").focus();
});
$("keep-goal").addEventListener("click", () => {
  showGoalForm();
  $("goal-weight").focus();
});
$("confirm-clear-goal").addEventListener("click", () => {
  $("goal-dialog").close();
  deleteWithUndo({ op: "clear-goal" }, "Goal removed.", "Goal restored.", () => firstShown(goalControls()));
  // Edit goal goes with the forecast, so focus may have gone with it.
  refocus(goalControls());
});
for (const button of document.querySelectorAll("[data-reminder]")) button.addEventListener("click", openReminder);
// Reminders change which devices the server sends to, so they need a
// connection and never wait on this device.
const reminderOffline = "Reminders need a connection. Try again when you’re back online.";
$("reminder-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (navigator.onLine === false) {
    showReminderStatus(reminderOffline);
    return;
  }
  const hour = Number($("reminder-hour").value);
  const timeZone = deviceZone();
  let subscription;
  if (reminderAccess() === "ready") {
    // Safari only asks for permission straight from a tap, so this comes before anything else is awaited.
    const permission = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
    if (permission !== "granted") {
      showReminderStatus(permission === "denied" ? blockedText : "Allow notifications when your browser asks, so reminders can reach this device.");
      return;
    }
    try {
      subscription = await subscribeDevice();
    } catch (error) {
      console.error(error);
      showReminderStatus("This device couldn’t sign up for notifications. Check your connection and try again.");
      return;
    }
  } else if (!state.reminder) return;
  $("reminder-dialog").close();
  changeState({ op: "set-reminder", hour, timeZone, ...(subscription && { subscription }) },
    () => notify("You’ll get a reminder at " + hourLabel(hour) + " on days you haven’t weighed in."));
});
$("clear-reminder").addEventListener("click", () => {
  if (navigator.onLine === false) {
    showReminderStatus(reminderOffline);
    return;
  }
  $("reminder-dialog").close();
  changeState({ op: "clear-reminder" }, () => {
    notify("Reminders turned off.");
    // The server has forgotten every device, so this one starts afresh next time.
    forgetDevice();
  });
});
for (const id of ["profile-height", "profile-height-in"]) $(id).addEventListener("input", previewBmi);
for (const id of ["weight-units", "settings-weight-units"]) $(id).addEventListener("click", event => {
  const choice = event.target.closest("[data-unit]")?.dataset.unit;
  if (choice) changeUnits({ ...state.units, weight: choice }, "Weights now show in " + unitNames[choice] + ".");
});
for (const id of ["height-units", "waist-units", "settings-length-units"]) $(id).addEventListener("click", event => {
  const choice = event.target.closest("[data-unit]")?.dataset.unit;
  if (choice) changeUnits({ ...state.units, height: choice }, lengthMessage(choice));
});
for (const button of document.querySelectorAll("[data-waist]")) button.addEventListener("click", () => openWaist());
$("waist-table").addEventListener("click", event => {
  const date = rowTarget(event, "data-waist-edit");
  if (date) openWaist(date);
});
$("waist-more").addEventListener("click", () => {
  allWaists = !allWaists;
  showWaistRows();
});
$("weeks-more").addEventListener("click", () => {
  allWeeks = !allWeeks;
  showWeeks();
});
// Picking a date that has a measurement shows it, unless a waist was typed.
$("waist-date").addEventListener("change", () => {
  if (state.waists.some(item => item.date === $("waist-date").value)) waistAutoFill = true;
  syncWaistForm();
});
$("waist-size").addEventListener("input", () => {
  waistAutoFill = false;
  previewFat();
});
$("waist-form").addEventListener("change", event => {
  if (event.target.name === "sex") previewFat();
});
$("waist-form").addEventListener("submit", event => {
  event.preventDefault();
  syncDay();
  const date = $("waist-date").value;
  const existing = state.waists.find(item => item.date === date);
  const size = roundWaist(readWaist(existing?.waist));
  const sex = chosenSex();
  if (!validDate(date) || date > today || !validWaist(size) || !SEXES.includes(sex)) return;
  $("waist-dialog").close();
  changeState({ op: "save-waist", date, waist: size, sex }, () => {
    const estimate = fat.find(point => point.date === date)?.bodyFat;
    notify((existing ? "Waist updated" : "Waist saved") + " for " + prettyDate(date) + "." + (estimate == null ? "" : " Body fat " + percent(estimate) + "."));
  });
});
$("delete-waist").addEventListener("click", () => {
  deletingWaist = $("waist-date").value;
  $("waist-form").hidden = true;
  $("waist-confirm").hidden = false;
  $("keep-waist").focus();
});
$("keep-waist").addEventListener("click", () => {
  $("waist-confirm").hidden = true;
  $("waist-form").hidden = false;
  $("waist-size").focus();
});
$("confirm-waist-delete").addEventListener("click", () => {
  const date = deletingWaist;
  $("waist-dialog").close();
  deleteWithUndo({ op: "delete-waist", date }, "Waist measurement deleted.", "Waist measurement restored.", () => rowButton($("waist-rows"), "data-waist-edit", date));
});
$("waist-dialog").addEventListener("close", () => { deletingWaist = null; });
$("profile-form").addEventListener("submit", event => {
  event.preventDefault();
  const height = roundHeight(readHeight(state.height));
  if (!positive(height)) return;
  $("profile-dialog").close();
  changeState({ op: "set-height", height }, () => notify("Height saved."));
});

// A tap anywhere on a row of a table, a weigh-in's note included, does what its
// pencil does. The pencil stays as the cue and the way in from the keyboard.
// Selecting text in a row, as to copy a note, doesn't count as a tap on it.
function rowTarget(event, attribute) {
  const target = event.target.closest("[" + attribute + "]");
  if (!target || target.localName === "tr" && document.getSelection()?.isCollapsed === false) return null;
  return target.getAttribute(attribute);
}

$("entry-table").addEventListener("click", event => {
  const date = rowTarget(event, "data-edit");
  if (date) openEdit(date);
});

function openEdit(date) {
  const entry = state.entries.find(item => item.date === date);
  if (!entry) return;
  editingDate = entry.date;
  $("edit-date-label").textContent = prettyDate(entry.date, "long");
  writeWeight("edit-weight", entry.weight);
  $("edit-note").value = entry.note ?? "";
  $("edit-form").hidden = false;
  $("delete-confirm").hidden = true;
  $("edit-dialog").showModal();
  $("edit-weight").focus();
}
$("edit-form").addEventListener("submit", event => {
  event.preventDefault();
  const date = editingDate;
  const existing = state.entries.find(entry => entry.date === date);
  const weight = roundWeight(readWeight("edit-weight", existing?.weight));
  if (!date || !positive(weight)) return;
  saveChecked("edit", { date, weight, unchanged: weight === existing?.weight }, (chosen, offer) => {
    const note = cleanNote($("edit-note").value);
    $("edit-dialog").close();
    changeState({ op: "update-weight", date, weight: chosen, note },
      result => notify(result.found ? "Weigh-in updated." : "This weigh-in has already been removed.", result.found ? offered(offer) : undefined), null, offer);
  });
});
$("delete-entry").addEventListener("click", () => {
  $("edit-form").hidden = true;
  $("delete-confirm").hidden = false;
  $("keep-entry").focus();
});
$("keep-entry").addEventListener("click", () => {
  $("delete-confirm").hidden = true;
  $("edit-form").hidden = false;
  $("edit-weight").focus();
});
$("confirm-delete").addEventListener("click", () => {
  const date = editingDate;
  $("edit-dialog").close();
  deleteWithUndo({ op: "delete-weight", date }, "Weigh-in deleted.", "Weigh-in restored.", () => rowButton($("entry-table"), "data-edit", date));
});
// The close event comes a moment after the dialog closes, so a dialog opened
// again at once, as with Escape and then Enter on a pencil, is left as it is.
$("edit-dialog").addEventListener("close", () => {
  if ($("edit-dialog").open) return;
  editingDate = null;
  closeCheck("edit");
});
$("settings-view").addEventListener("change", event => {
  const key = event.target.dataset.preference;
  if (key) changePreference(key, event.target.checked);
});
$("manage-account").addEventListener("click", manageAccount);
$("sign-out").addEventListener("click", signOut);
$("confirm-sign-out").addEventListener("click", () => {
  $("sign-out-dialog").close();
  finishSignOut();
});
$("kept-discard").addEventListener("click", discardKept);
$("confirm-discard").addEventListener("click", confirmDiscard);
// Another tab can send, add to or discard the changes waiting on this device.
window.addEventListener("storage", event => {
  if (event.key === null || event.key.startsWith(OUTBOX_PREFIX)) showKeptChanges();
});
// Opened from the avatar's menu, the dialog has no button to give focus back
// to, as the menu closed behind it, so the avatar gets it. Focus is then
// still in the closed dialog, or on the page itself.
$("sign-out-dialog").addEventListener("close", () => {
  const active = document.activeElement;
  if (!active || active === document.body || $("sign-out-dialog").contains(active)) $("user-button").querySelector("button")?.focus();
});
$("import-choose").addEventListener("click", () => {
  $("import-file").value = "";
  $("import-file").click();
});
$("import-file").addEventListener("change", () => startImport([...$("import-file").files]));
$("import-cancel").addEventListener("click", () => {
  if (importing?.stage === "sending") return;
  cancelImport();
  showImport();
  $("import-choose").focus({ preventScroll: true });
});
$("import-submit").addEventListener("click", sendImport);
$("import-order").addEventListener("change", event => {
  if (!importing) return;
  importing.answers.dateOrder = event.target.value;
  showImport();
});
$("import-unit").addEventListener("change", event => {
  if (!importing) return;
  importing.answers.unit = event.target.value;
  showImport();
});
$("import-list").addEventListener("click", event => {
  const batch = event.target.closest("[data-undo-import]")?.dataset.undoImport;
  if (batch) openUndoImport(batch);
});
$("confirm-undo-import").addEventListener("click", () => {
  $("undo-import-dialog").close();
  undoImport(undoImportTarget);
});
$("download-csv").addEventListener("click", downloadCsv);
$("download-json").addEventListener("click", downloadJson);
$("print-data").addEventListener("click", printSummary);
$("print-months").addEventListener("click", printSummary);
window.addEventListener("beforeprint", fillPrintSummary);
$("erase-download").addEventListener("click", downloadJson);
$("delete-data").addEventListener("click", () => openErase("data"));
$("delete-account").addEventListener("click", () => openErase("account"));
$("withdraw-consent").addEventListener("click", () => openErase("data", true));
$("consent-agree").addEventListener("change", () => { $("consent-continue").disabled = !$("consent-agree").checked; });
$("consent-form").addEventListener("submit", event => {
  event.preventDefault();
  agree();
});
$("consent-download").addEventListener("click", downloadJson);
$("consent-delete-data").addEventListener("click", () => openErase("data"));
$("consent-delete-account").addEventListener("click", () => openErase("account"));
$("consent-sign-out").addEventListener("click", signOut);
$("erase-word").addEventListener("input", () => {
  if (!$("erase-dialog").hasAttribute("data-busy")) $("erase-submit").disabled = !eraseConfirmed();
});
// Deleting needs a connection, so it never waits on this device.
$("erase-form").addEventListener("submit", event => {
  event.preventDefault();
  if (!eraseConfirmed() || $("erase-dialog").hasAttribute("data-busy")) return;
  if (navigator.onLine === false) {
    showEraseStatus("Deleting needs a connection. Try again when you’re back online.");
    return;
  }
  if (erasing === "account") deleteAccount();
  else deleteData();
});
for (const button of document.querySelectorAll("[data-close]")) button.addEventListener("click", () => button.closest("dialog").close());
// The dialogs something has been typed or chosen in since they opened. A tap
// outside a dialog closes it only while nothing has, so a stray tap never
// throws away a half-filled form. Escape and the close button still close it,
// since they're deliberate.
const typedIn = new WeakSet();
for (const dialog of document.querySelectorAll("dialog")) {
  dialog.addEventListener("input", () => typedIn.add(dialog));
  // Closing forgets it, so the dialog opens again with nothing typed.
  dialog.addEventListener("close", () => typedIn.delete(dialog));
  // A dialog that's waiting for the server, as the delete dialog does, stays open.
  dialog.addEventListener("cancel", event => { if (dialog.hasAttribute("data-busy")) event.preventDefault(); });
  dialog.addEventListener("click", event => {
    if (event.target !== dialog || dialog.hasAttribute("data-busy") || typedIn.has(dialog)) return;
    const bounds = dialog.getBoundingClientRect();
    if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) dialog.close();
  });
}
window.addEventListener("hashchange", () => {
  // The consent step stands in for the log until the account agrees.
  if (!state || $("main").hidden) return;
  page = 0;
  allWeeks = false;
  showPage();
  window.scrollTo({ top: 0, behavior: "auto" });
  // The home-screen shortcut can reach an open window as a new hash.
  followLogLink();
});
// The browser would show its own install offer, such as Chrome's bar on
// Android. The quiet line takes its place, once the log is a habit.
window.addEventListener("beforeinstallprompt", event => {
  event.preventDefault();
  installPrompt = event;
  showInstallHint();
});
window.addEventListener("appinstalled", () => {
  installPrompt = null;
  showInstallHint();
});
$("install-hint-install").addEventListener("click", async () => {
  const prompt = installPrompt;
  if (!prompt) return;
  // The event prompts only once, so the line has nothing more to offer.
  installPrompt = null;
  showInstallHint();
  $("main").focus({ preventScroll: true });
  let choice = null;
  try {
    await prompt.prompt();
    choice = await prompt.userChoice;
  } catch (error) {
    console.error(error);
  }
  // Turning down the browser's own dialog counts as Not now.
  if (choice?.outcome === "dismissed") turnDownInstall();
});
$("install-hint-later").addEventListener("click", () => {
  turnDownInstall();
  showInstallHint();
  $("main").focus({ preventScroll: true });
});
// A tapped reminder asks an open window for today's weigh-in (see sw.js).
// While the log isn't on the page yet, #log waits for it (see followLogLink).
navigator.serviceWorker?.addEventListener("message", event => {
  if (event.data?.type !== "open-log" || !account) return;
  if (state && !$("main").hidden) openLogEntry();
  else history.replaceState(null, "", location.pathname + location.search + "#log");
});
navigator.serviceWorker?.startMessages();
document.querySelector(".skip-link").addEventListener("click", event => {
  event.preventDefault();
  ($("main").hidden ? $("auth") : $("main")).focus();
});
// Signed out, the wordmark's "#overview" would land in Clerk's hash routes.
document.querySelector(".wordmark").addEventListener("click", event => { if (!state) event.preventDefault(); });
$("auth-retry").addEventListener("click", () => location.reload());
$("log-retry").addEventListener("click", () => { if (clerk?.user) openLog(clerk.user); });
// The toast holds still while the mouse is over it or focus is in it.
watchToast();
// Coming back to the tab, or back online, sends what's waiting on this device
// and picks up changes made elsewhere. iOS has no Background Sync, so the page
// does this itself.
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  syncDay();
  reconnect();
});
window.addEventListener("online", () => {
  reconnect();
  if (state) showImport();
});
window.addEventListener("offline", () => {
  if (!state) return;
  showLogStatus();
  showImport();
});
window.addEventListener("focus", syncDay);
// With storage blocked, changes waiting live only in this page (see Outbox),
// so closing or reloading the tab would lose them: the browser asks first.
window.addEventListener("beforeunload", event => {
  if (!outbox.inPage || !outbox.length) return;
  event.preventDefault();
  event.returnValue = ""; // For browsers that still ask only when this is set.
});
// After the setup above and before any log can show (see closeLog).
blankPage = keepBlankPage([$("main"), $("consent"), ...document.querySelectorAll("dialog")]);
startAuth();
startWorker();
scheduleMidnight();
// The app has started, so start.js leaves the page alone (see there).
document.documentElement.dataset.started = "";
