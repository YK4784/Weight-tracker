import { CONSENT_VERSION, GOAL_MAX_MILESTONES, GOAL_MIN_RATE, GOAL_STAY_CHOICES, GOAL_STORED_MAX_RATE, HEIGHT_UNITS, NOTE_MAX_LENGTH, SEXES, WAIST_MAX, WAIST_MIN, WEIGHT_UNITS, cleanNote, dateOf, dayOf, goalHasDirection, goalRateAllowed, goalStayRange, noteLength, normalizeState, preferencesChange, roundHeight, roundRate, roundWaist, roundWeight, validDate, validSource, validTimeZone } from "../baseline/dist/model.mjs";
import { parseSubscription } from "./push.mjs";

export const MAX_IMPORT_ENTRIES = 20_000;
// The most weigh-ins one merge-import request carries. The app sends a larger
// import in parts of this size with the same batch, which keeps each request
// well under Vercel's 4.5 MB limit on a request body.
export const MAX_MERGE_ENTRIES = 5000;
// The most waist measurements one merge-waists request carries. The app sends
// more in parts of this size with the same batch, as it does weigh-ins.
export const MAX_MERGE_WAISTS = 5000;
// The most past goals one merge-past-goals request carries. An account starts
// a new goal by hand, so a file holds far fewer, and the app sends them in one.
export const MAX_MERGE_PAST_GOALS = 200;
// An import's batch id, which the app makes with crypto.randomUUID().
const BATCH = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// What a deletion's `confirm` must be. The app sends it once the user has typed it.
export const DELETE_WORD = "delete";

// Changes that save nothing new, so an account that hasn't agreed to the
// health data policy can still make them: agreeing, and taking data away.
// Every other change needs the agreement, including any op added later.
export const OPS_WITHOUT_CONSENT = ["consent", "delete-weight", "delete-waist", "clear-goal", "clear-reminder", "delete-data", "delete-account"];

// Whether a change needs the account's agreement to the current policy (see
// require_consent_locked in schema.mjs). Reading the log never does.
export const needsConsent = change => Boolean(change) && !OPS_WITHOUT_CONSENT.includes(change.op);

// The SQLSTATE require_consent_locked raises, and the error the store turns it into.
export const CONSENT_ERROR_CODE = "BL403";
export class ConsentRequired extends Error {
  constructor() {
    super("Agree to the health data policy first.");
    this.name = "ConsentRequired";
  }
}

const inRange = (value, min, max) => typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;

// Clients log by their own calendar date. A day past UTC's date covers every time zone.
export function latestDate(now = new Date()) {
  return dateOf(dayOf(now.toISOString().slice(0, 10)) + 1);
}

// A weigh-in's date and weight, and its note if `item` has one, checked as a
// weigh-in saved in the app is: a real date no later than `latest`, a weight
// of 0.1 to 2,000 kg kept to 0.01 kg, and a note of text no longer than
// NOTE_MAX_LENGTH. Null if any of them is wrong.
function weighIn(item, latest) {
  if (!validDate(item?.date) || item.date > latest || !inRange(item.weight, 0.1, 2000)) return null;
  const entry = { date: item.date, weight: roundWeight(item.weight) };
  if (item.note === undefined) return entry;
  if (item.note !== null && typeof item.note !== "string") return null;
  const note = cleanNote(item.note);
  return note && noteLength(note) > NOTE_MAX_LENGTH ? null : { ...entry, note };
}

// A past goal's id, which the app makes (see newId in request.mjs).
const validId = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);

// A new or edited goal, as set-goal and replace-goal send it, cleaned. Its
// target rate can be no faster than the cap for its start weight (see
// maxGoalRate in model.mjs), unless `legacyRate` is set: a past goal restored
// from an export keeps a rate saved before the cap, within the storage bound
// (GOAL_STORED_MAX_RATE), as replace-goal archived it. `stay`, what happens
// once the goal is reached (see GOAL_STAY_CHOICES), is optional, and a range
// goes only with "around". Null if it is invalid.
function newGoal(goal, latest, { legacyRate = false } = {}) {
  const stay = goal?.stay ?? null;
  const range = goal?.stayRange ?? null;
  const valid = inRange(goal?.weight, 0.1, 2000) && inRange(goal.startWeight, 0.1, 2000)
    && validDate(goal.startDate) && goal.startDate <= latest
    && (goal.rate == null || inRange(goal.rate, GOAL_MIN_RATE, GOAL_STORED_MAX_RATE) && (legacyRate || goalRateAllowed(goal.rate, roundWeight(goal.startWeight))))
    && Number.isInteger(goal.milestones) && goal.milestones >= 1 && goal.milestones <= GOAL_MAX_MILESTONES
    && (stay === null || GOAL_STAY_CHOICES.includes(stay))
    && (stay !== "beyond" || goalHasDirection(goal.weight, goal.startWeight))
    && (range === null || stay === "around" && goalStayRange(range) !== null);
  return valid ? {
    weight: roundWeight(goal.weight), startDate: goal.startDate, startWeight: roundWeight(goal.startWeight),
    rate: goal.rate == null ? null : roundRate(goal.rate), milestones: goal.milestones,
    stay, stayRange: range === null ? null : goalStayRange(range)
  } : null;
}

// A past goal as merge-past-goals sends it: an id the app made, a goal checked
// as newGoal checks one, with a rate from before the cap kept, and the last
// day it was the goal, a real date no earlier than its start and no later
// than `latest`. Null if any of it is wrong.
function pastGoal(item, latest) {
  const goal = newGoal(item, latest, { legacyRate: true });
  return goal && validId(item.id) && validDate(item.endDate) && item.endDate >= goal.startDate && item.endDate <= latest
    ? { id: item.id, ...goal, endDate: item.endDate } : null;
}

// Whether two goals' dates overlap beyond a shared handover day: one may end
// on the day the next starts, as replace-goal allows.
export const goalsOverlap = (a, b) => a.startDate < b.endDate && b.startDate < a.endDate;

// Checks a change sent by the app. Returns the cleaned change, or null if it is invalid.
export function parseOp(body, now = new Date()) {
  const latest = latestDate(now);
  switch (body?.op) {
    // Without a note the existing one stays; null or "" removes it.
    case "save-weight":
    case "update-weight": {
      const entry = weighIn(body, latest);
      return entry && { op: body.op, ...entry };
    }
    // Weigh-ins from a file, added only on dates the log doesn't have (see
    // store.mjs). `batch` names the import, so it can be undone, and a large
    // one arrives in several requests with the same batch. `source` says where
    // it came from (see IMPORT_SOURCES in model.mjs). An entry can carry its
    // own source, or null for one typed in Baseline, as an entry in Baseline's
    // own export does; otherwise it takes the import's. Each entry is checked
    // as save-weight checks a weigh-in, and no date may come twice.
    case "merge-import": {
      if (typeof body.batch !== "string" || !BATCH.test(body.batch) || !validSource(body.source)) return null;
      if (!Array.isArray(body.entries) || !body.entries.length || body.entries.length > MAX_MERGE_ENTRIES) return null;
      const dates = new Set();
      const entries = [];
      for (const item of body.entries) {
        const entry = weighIn(item, latest);
        if (!entry || dates.has(entry.date)) return null;
        if (item.source !== undefined && item.source !== null && !validSource(item.source)) return null;
        dates.add(entry.date);
        entries.push({ date: entry.date, weight: entry.weight, note: entry.note ?? null, source: item.source === undefined ? body.source : item.source });
      }
      return { op: body.op, batch: body.batch, source: body.source, entries };
    }
    // Waist measurements from Baseline's own export, added only on dates the log
    // doesn't have (see store.mjs), under the same `batch` and `source` as the
    // import's weigh-ins, so undoing the import removes them too. A file whose
    // weigh-ins are all in the log can still send its waists, and the batch
    // starts here. Each is checked as save-waist checks one, and no date may
    // come twice. `sex`, the body fat formula, is optional, and is saved only
    // where the account has none and a waist went in.
    case "merge-waists": {
      if (typeof body.batch !== "string" || !BATCH.test(body.batch) || !validSource(body.source)) return null;
      if (!Array.isArray(body.waists) || !body.waists.length || body.waists.length > MAX_MERGE_WAISTS) return null;
      if (body.sex !== undefined && body.sex !== null && !SEXES.includes(body.sex)) return null;
      const dates = new Set();
      const waists = [];
      for (const item of body.waists) {
        if (!validDate(item?.date) || item.date > latest || !inRange(item.waist, WAIST_MIN, WAIST_MAX) || dates.has(item.date)) return null;
        dates.add(item.date);
        waists.push({ date: item.date, waist: roundWaist(item.waist) });
      }
      return { op: body.op, batch: body.batch, source: body.source, waists, sex: body.sex ?? null };
    }
    // Past goals from Baseline's own export, under the same `batch` and
    // `source` as the import's weigh-ins, so undoing the import removes them
    // too. A file whose weigh-ins and waists are all in the log can still
    // send its past goals, and the batch starts here. Each is checked as
    // pastGoal checks one, no id comes twice, and no two overlap. The store
    // checks them against the account's own goals (see store.mjs).
    case "merge-past-goals": {
      if (typeof body.batch !== "string" || !BATCH.test(body.batch) || !validSource(body.source)) return null;
      if (!Array.isArray(body.pastGoals) || !body.pastGoals.length || body.pastGoals.length > MAX_MERGE_PAST_GOALS) return null;
      const pastGoals = [];
      for (const item of body.pastGoals) {
        const goal = pastGoal(item, latest);
        if (!goal || pastGoals.some(other => other.id === goal.id || goalsOverlap(other, goal))) return null;
        pastGoals.push(goal);
      }
      return { op: body.op, batch: body.batch, source: body.source, pastGoals };
    }
    // Removes the weigh-ins, waist measurements and past goals an import
    // added that haven't been saved again since.
    case "undo-import":
      return typeof body.batch === "string" && BATCH.test(body.batch) ? { op: body.op, batch: body.batch } : null;
    case "delete-weight":
      return validDate(body.date) ? { op: body.op, date: body.date } : null;
    case "set-height":
      return inRange(body.height, 0.1, 400) ? { op: body.op, height: roundHeight(body.height) } : null;
    // A waist measurement in cm, kept to 0.01 cm, and the sex whose body fat
    // formula applies, which is saved to the profile with it.
    case "save-waist":
      return validDate(body.date) && body.date <= latest && inRange(body.waist, WAIST_MIN, WAIST_MAX) && SEXES.includes(body.sex)
        ? { op: body.op, date: body.date, waist: roundWaist(body.waist), sex: body.sex } : null;
    case "delete-waist":
      return validDate(body.date) ? { op: body.op, date: body.date } : null;
    // A new or edited goal (see newGoal). Goals stored before the cap on the
    // target rate keep their rate until they are saved again. set-goal sets
    // the whole goal, so a goal sent without `stay`, as an app from before the
    // choice sends it, stores none.
    case "set-goal": {
      const goal = newGoal(body.goal, latest);
      return goal && { op: body.op, goal };
    }
    // "Start a new goal": the goal the account has now goes into its past
    // goals under `archiveId`, ending on `endedOn` (inclusive), and `goal`,
    // checked as set-goal checks one, takes its place. The new goal starts no
    // earlier than the old one ends. The store checks the rest: that there is
    // a goal to keep, and that it started by `endedOn`.
    case "replace-goal": {
      const goal = newGoal(body.goal, latest);
      return goal && validId(body.archiveId) && validDate(body.endedOn) && body.endedOn <= goal.startDate
        ? { op: body.op, archiveId: body.archiveId, endedOn: body.endedOn, goal } : null;
    }
    // Undoes "Start a new goal": the past goal `id` becomes the goal again,
    // exactly as it was kept, and leaves the past goals.
    case "restore-goal":
      return validId(body.id) ? { op: body.op, id: body.id } : null;
    // The units the app shows. Weights are always stored in kg and heights in cm.
    case "set-units": {
      const units = body.units;
      return WEIGHT_UNITS.includes(units?.weight) && HEIGHT_UNITS.includes(units.height)
        ? { op: body.op, units: { weight: units.weight, height: units.height } } : null;
    }
    // Some of the preferences (see PREFERENCE_KEYS in model.mjs), such as
    // whether the overview shows BMI. Every key must be known and have the
    // right type, or the whole change is turned down. Keys left out keep
    // their saved value (see store.mjs).
    case "set-preferences": {
      const preferences = preferencesChange(body.preferences);
      return preferences ? { op: body.op, preferences } : null;
    }
    // A daily reminder at a whole hour in the account's time zone. The
    // subscription, when given, adds the device it came from (see push.mjs).
    case "set-reminder": {
      if (!Number.isInteger(body.hour) || body.hour < 0 || body.hour > 23 || !validTimeZone(body.timeZone)) return null;
      const change = { op: body.op, hour: body.hour, timeZone: body.timeZone };
      if (body.subscription === undefined) return change;
      const subscription = parseSubscription(body.subscription);
      return subscription ? { ...change, subscription } : null;
    }
    // Agreement to the health data policy, which the server records with the
    // time it arrives. Only the current version counts, so an app that shows
    // an older policy can't agree on the user's behalf to the newer one.
    case "consent":
      return body.version === CONSENT_VERSION ? { op: body.op, version: CONSENT_VERSION } : null;
    // Turns reminders off on every device.
    case "clear-reminder":
    case "clear-goal":
    case "start":
      return { op: body.op };
    // Deletes everything in the log and keeps the account, or deletes the
    // account's every row before the app deletes the Clerk user. Each needs the
    // word the user typed to confirm it, so a stray request can't delete anything.
    case "delete-data":
    case "delete-account":
      return body.confirm === DELETE_WORD ? { op: body.op } : null;
    case "import": {
      const log = body.log;
      if (typeof log !== "object" || log === null) return null;
      if (log.entries !== undefined && (!Array.isArray(log.entries) || log.entries.length > MAX_IMPORT_ENTRIES)) return null;
      const clean = normalizeState(log);
      return { op: body.op, height: clean.height === null ? null : roundHeight(clean.height), entries: clean.entries.filter(entry => entry.date <= latest) };
    }
    default:
      return null;
  }
}
