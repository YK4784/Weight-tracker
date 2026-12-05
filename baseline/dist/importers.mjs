// Reading weigh-ins from a file for the importer on Your data: a CSV from a
// spreadsheet or another app, Baseline's own export, Fitbit's weight files from
// Google Takeout, or Apple Health's export, zipped or not. import-worker.mjs
// reads the file off the page's thread (readImportFiles); the page then turns
// what it read into weigh-ins (resolveImport), with the user's answers to any
// questions, and compares them with the log (previewImport). No DOM access,
// so Node can test it.
//
// Presets are named only where a public, primary source documents the file:
// the app's own help pages, or open-source code that writes it. Files from
// other apps, such as Withings and MacroFactor, go through the generic CSV
// reader, whose header names cover the usual ones.
import { GOAL_MAX_MILESTONES, GOAL_MIN_RATE, GOAL_STAY_CHOICES, GOAL_STORED_MAX_RATE, KG_PER_LB, NOTE_MAX_LENGTH, SEXES, WAIST_MAX, WAIST_MIN, cleanNote, goalHasDirection, goalRateAllowed, goalStayRange, noteLength, roundHeight, roundRate, roundWaist, roundWeight, shortNote, validDate, validSource } from "./model.mjs";

// A file Baseline can't read, with a message for the user.
export class ImportError extends Error {
  constructor(message) {
    super(message);
    this.name = "ImportError";
  }
}

// What a file holds before any question about it is answered: where it came
// from (a key of IMPORT_SOURCES in model.mjs), and each reading as written.
// A reading is { place, date, weight, unit, note, source? }: `place` says where
// it is in the file ("Row 14"), `date` and `weight` are as written, `unit` is
// the unit the file states for it, or null, `source` is a weigh-in's own
// source in Baseline's export, and `month` is the month a Fitbit file's name
// says its weigh-ins are in (see readFitbit). `decimalComma` says whether "84,5" is a weight
// (see readWeight); a CSV reading carries its own, which wins.
// `warnings` are things to tell the user about the file as a whole.
// `restore` is what Baseline's JSON export holds beside its weigh-ins that an
// import can restore (see readBaselineJson), or null.
const read = (source, readings, { decimalComma = false, warnings = [], skipped = 0, restore = null } = {}) => ({ source, readings, decimalComma, warnings, skipped, restore });

const plural = (count, one, many = one + "s") => count.toLocaleString("en-US") + " " + (count === 1 ? one : many);

// ---------------------------------------------------------------------------
// CSV

// The delimiter of a CSV file: the comma, semicolon or tab that splits its
// first lines most evenly, outside quotes. A comma when none does.
export function csvDelimiter(text) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r\n|\n|\r/, 40).filter(line => line.trim()).slice(0, 12);
  let best = ",";
  let bestScore = 0;
  for (const delimiter of [",", ";", "\t"]) {
    const counts = lines.map(line => {
      let count = 0;
      let quoted = false;
      for (const char of line) {
        if (char === '"') quoted = !quoted;
        else if (char === delimiter && !quoted) count++;
      }
      return count;
    });
    // The most common count above zero, and how many lines have it.
    const tally = new Map();
    for (const count of counts) if (count) tally.set(count, (tally.get(count) ?? 0) + 1);
    const [usual, steady] = [...tally].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0] ?? [0, 0];
    const score = steady * 1000 + usual;
    if (score > bestScore) [best, bestScore] = [delimiter, score];
  }
  return best;
}

// Splits CSV text into records of fields, as RFC 4180 has it: a field in double
// quotes can hold the delimiter, line breaks and doubled quotes. Records end
// with CRLF, LF or CR. Blank lines are left out, and so are records whose
// fields are all empty, such as the ",," lines Excel can write at the end.
// Each record's `line` is the line of the file it starts on, as a spreadsheet
// numbers its rows.
export function parseCsv(text, delimiter = csvDelimiter(text)) {
  const records = [];
  let record = [];
  let field = "";
  let quoted = false;
  let started = false; // Whether the field has begun, so a quote is literal.
  let line = 1;
  let first = 1; // The line the record starts on.
  const end = () => {
    record.push(field);
    if (record.some(value => value.trim())) records.push(Object.assign(record, { line: first }));
    record = [];
    field = "";
    started = false;
    first = line;
  };
  const source = text.replace(/^\uFEFF/, "");
  for (let index = 0; index < source.length; index++) {
    let char = source[index];
    // A line break is CRLF, LF or CR, and reads as "\n" inside a quoted field.
    if (char === "\r") {
      if (source[index + 1] === "\n") index++;
      char = "\n";
    }
    if (char === "\n") line++;
    if (quoted) {
      if (char !== '"') field += char;
      else if (source[index + 1] === '"') { field += '"'; index++; }
      else quoted = false;
    } else if (char === '"' && !started) {
      quoted = started = true;
    } else if (char === delimiter) {
      record.push(field);
      field = "";
      started = false;
    } else if (char === "\n") {
      end();
    } else {
      field += char;
      started = true;
    }
  }
  if (field || record.length) end();
  return records;
}

// A header as it's matched: lower case, single spaces, without a byte order
// mark or a leading "#" (Libra starts its header line with one).
const headerName = name => String(name).replace(/^\uFEFF/, "").replace(/^#\s*/, "").trim().toLowerCase().replace(/[\s_]+/g, " ");

const UNIT_WORDS = { kg: "kg", kgs: "kg", kilogram: "kg", kilograms: "kg", lb: "lb", lbs: "lb", pound: "lb", pounds: "lb", st: "st", stone: "st", stones: "st" };
// A unit at the end of a header: "Weight (kg)", "weight kg", "Body weight [lbs]", or just "kg".
function headerUnit(name) {
  const match = /^(.*?)[\s([]*\b(kgs?|kilograms?|lbs?|pounds?|st|stones?)\b[)\]]?$/.exec(name);
  return match ? { base: match[1].trim(), unit: UNIT_WORDS[match[2]] } : { base: name, unit: null };
}

const WEIGHT_NAMES = new Set(["weight", "body weight", "bodyweight", "body mass", "mass", "scale weight", "actual weight", "weight measurement", ""]);
const NOT_WEIGHT = /trend|average|avg|mean|goal|target|lean|fat|change|diff|bone|muscle|water|bmi|interpolated|moving|delta|loss|gain/;
const DATE_NAMES = new Set(["date", "day", "datetime", "date time", "date/time", "date and time", "timestamp", "measured at", "recorded at"]);
const NOTE_NAMES = new Set(["note", "notes", "comment", "comments", "memo"]);
const UNIT_NAMES = new Set(["unit", "units", "weight unit"]);

// Which columns hold what, from the headers: the date, a separate time of day,
// the weight (with the unit its header states), a unit for each row and a
// note. Null if there's no date or no weight column.
export function findColumns(headers) {
  const names = headers.map(headerName);
  const find = test => names.findIndex(test);
  let date = find(name => DATE_NAMES.has(name));
  if (date < 0) date = find(name => /\bdate\b/.test(name));
  if (date < 0) date = find(name => /\bday\b/.test(name) && !/\bper day\b/.test(name));
  const time = find((name, index) => index !== date && (name === "time" || name === "time of day"));
  if (date < 0 && time >= 0) date = time;
  const weights = names.map((name, index) => ({ index, ...headerUnit(name) }));
  const named = weights.filter(item => WEIGHT_NAMES.has(item.base) && (item.base || item.unit));
  const weight = named.find(item => item.unit) ?? named[0]
    ?? weights.find(item => /weight/.test(item.base) && !NOT_WEIGHT.test(item.base));
  if (date < 0 || !weight) return null;
  return {
    date,
    time: time === date ? -1 : time,
    weight: weight.index,
    unit: weight.unit,
    unitColumn: find(name => UNIT_NAMES.has(name)),
    note: find(name => NOTE_NAMES.has(name))
  };
}

// The record that holds the headers: the first of the first few with a date
// and a weight column. Files can start with lines of their own, as Libra's
// "#Version" and "#Units" lines do.
function headerRecord(records) {
  for (let index = 0; index < Math.min(records.length, 20); index++) {
    const columns = findColumns(records[index]);
    if (columns) return { index, columns };
  }
  return null;
}

const cell = (record, index) => index >= 0 ? (record[index] ?? "").trim() : "";

// Baseline's own CSV export (weighInsCsv in export.mjs). Its `weight` column
// shows the weight in the user's unit, so weight_kg is the one read. A note
// that starts with =, +, - or @ was written with an apostrophe in front, so a
// spreadsheet doesn't run it as a formula, and so was one that starts with an
// apostrophe, so it comes back whole; that one apostrophe comes off. The last
// column was average_14d_kg while the average covered 14 days, and files
// exported then still import.
const BASELINE_CSV = ["date", "weight kg", "weight", "note", "average 10d kg"];
const BASELINE_CSV_14D = [...BASELINE_CSV.slice(0, 4), "average 14d kg"];
const unformula = note => /^'[=+\-@']/.test(note) ? note.slice(1) : note;

// TrendWeight's downloads, written by apps/web/src/lib/download/csv-export.ts
// in github.com/ervwalter/trendweight (lines 6-10 at 3135fbf): the computed
// view, which fills in days without a weigh-in, and a scale's own readings.
// Weights follow the account's unit, which the file doesn't name.
const TRENDWEIGHT_COMPUTED = ["date", "actual weight", "weight is interpolated", "trend weight", "actual fat %", "fat is interpolated", "trend fat %"];
const TRENDWEIGHT_READINGS = ["date", "time", "weight", "body fat %"];

// Libra's CSV, as its help page documents it (libra-app.eu/support/csv): a
// "#Units: kg" or "#Units: lbs" line, then "#date;weight;weight trend;…;log",
// with dates in UTC such as 2023-10-16T05:19:20.000Z.
const isLibra = names => names[0] === "date" && names[1] === "weight" && names[2] === "weight trend";

const same = (names, expected) => names.length === expected.length && names.every((name, index) => name === expected[index]);

// Reads a CSV file: one of the presets above if its headers are one's, or else
// any file with a date column and a weight column. In a semicolon or tab file
// a weight can have a decimal comma. In a comma file a weight can hold a comma
// only if it was quoted, as a spreadsheet in a European language writes
// "84,5", so there a comma followed by one or two digits is a decimal comma
// ("short" in readWeight), and "1,234" is still not a weight.
export function readCsv(text) {
  const delimiter = csvDelimiter(text);
  const records = parseCsv(text, delimiter);
  const found = headerRecord(records);
  if (!found) {
    throw new ImportError(records.length ? "Baseline couldn’t find a date column and a weight column in this file. Check that its first line names them, such as “Date” and “Weight”."
      : "This file is empty.");
  }
  const names = records[found.index].map(headerName);
  const { columns } = found;
  let source = "csv";
  let unit = columns.unit;
  let note = text => text;
  let skip = () => false;
  let skippedWhy = "";
  if (same(names, BASELINE_CSV) || same(names, BASELINE_CSV_14D)) {
    source = "baseline";
    columns.weight = 1;
    unit = "kg";
    note = unformula;
  } else if (same(names, TRENDWEIGHT_COMPUTED)) {
    source = "trendweight";
    columns.weight = 1;
    skip = record => cell(record, 2).toLowerCase() === "yes";
    skippedWhy = "TrendWeight filled in between weigh-ins";
  } else if (same(names, TRENDWEIGHT_READINGS)) {
    source = "trendweight";
  } else if (isLibra(names)) {
    source = "libra";
    if (columns.note < 0) columns.note = names.indexOf("log");
    const units = records.slice(0, found.index).map(record => /^units?\s*:\s*(kgs?|lbs?)\b/.exec(headerName(record.join(" ")))?.[1]).find(Boolean);
    if (units) unit = UNIT_WORDS[units];
  }
  const decimalComma = delimiter === "," ? "short" : true;
  const readings = [];
  let skipped = 0;
  for (let index = found.index + 1; index < records.length; index++) {
    const record = records[index];
    if (skip(record)) {
      skipped++;
      continue;
    }
    const time = cell(record, columns.time);
    const rowUnit = UNIT_WORDS[cell(record, columns.unitColumn).toLowerCase()] ?? unit;
    readings.push({
      place: "Row " + record.line,
      date: time ? cell(record, columns.date) + " " + time : cell(record, columns.date),
      weight: cell(record, columns.weight),
      unit: rowUnit,
      note: columns.note >= 0 ? note(cell(record, columns.note)) : null,
      decimalComma
    });
  }
  const warnings = skipped ? [plural(skipped, "day") + " " + skippedWhy + " " + (skipped === 1 ? "is" : "are") + " left out."] : [];
  return read(source, readings, { decimalComma: delimiter !== ",", warnings, skipped });
}

// ---------------------------------------------------------------------------
// JSON

const inRange = (value, min, max) => typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;

// The goal in Baseline's export as set-goal sends it, checked as the server
// checks one (see set-goal in server/ops.mjs), apart from the start date's
// latest day, which resolveImport checks against today. A goal saved before
// the cap on its target rate (see goalRateAllowed in model.mjs) comes back
// without its rate, with `rateLeftOut` set to that rate, so the server takes
// it. What happens once the goal is reached (`stay` and `stayRangeKg`) is
// checked as set-goal checks it too, and an export made before the choice
// existed, without them, comes back with none. Null if the goal can't be saved.
function exportedGoal(goal) {
  const stored = storedGoal(goal);
  if (!stored) return null;
  const allowed = stored.rate === null || goalRateAllowed(stored.rate, stored.startWeight);
  return { goal: { ...stored, rate: allowed ? stored.rate : null }, rateLeftOut: allowed ? null : stored.rate };
}

// A goal in Baseline's export as the server stores one: checked as
// exportedGoal checks it, but with its target rate kept within the storage
// bound (GOAL_STORED_MAX_RATE), however fast. Null if it can't be stored.
function storedGoal(goal) {
  if (!inRange(goal?.weightKg, .1, 2000) || !inRange(goal.startWeightKg, .1, 2000) || !validDate(goal.startDate)) return null;
  if (!Number.isInteger(goal.milestones) || goal.milestones < 1 || goal.milestones > GOAL_MAX_MILESTONES) return null;
  const rate = goal.rateKgPerWeek ?? null;
  if (rate !== null && !inRange(rate, GOAL_MIN_RATE, GOAL_STORED_MAX_RATE)) return null;
  const stay = goal.stay ?? null;
  const range = goal.stayRangeKg ?? null;
  if (stay !== null && !GOAL_STAY_CHOICES.includes(stay)) return null;
  if (stay === "beyond" && !goalHasDirection(goal.weightKg, goal.startWeightKg)) return null;
  if (range !== null && (stay !== "around" || goalStayRange(range) === null)) return null;
  return {
    weight: roundWeight(goal.weightKg), startDate: goal.startDate, startWeight: roundWeight(goal.startWeightKg), rate: rate === null ? null : roundRate(rate),
    milestones: goal.milestones, stay, stayRange: range === null ? null : goalStayRange(range)
  };
}

// A past goal's id, as the server checks it (see validId in server/ops.mjs).
const validId = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);

// The past goals in Baseline's export (see normalizePastGoals in model.mjs),
// each as merge-past-goals sends one: its id, the goal as storedGoal has it,
// so a rate from before the cap comes back as replace-goal kept it, and its
// end date, no earlier than its start. Oldest first. An id that comes twice
// keeps its first. A file without them, from before Baseline kept past goals,
// has none. Also how many were left out.
function exportedPastGoals(items) {
  const byId = new Map();
  let left = 0;
  for (const item of Array.isArray(items) ? items : []) {
    const goal = storedGoal(item);
    if (!goal || !validId(item.id) || byId.has(item.id) || !validDate(item.endDate) || item.endDate < goal.startDate) left++;
    else byId.set(item.id, { id: item.id, ...goal, endDate: item.endDate });
  }
  return { pastGoals: [...byId.values()].sort((a, b) => a.endDate.localeCompare(b.endDate) || a.startDate.localeCompare(b.startDate)), left };
}

// The waist measurements in Baseline's export, each { date, waist } in cm to
// 0.01, oldest first, checked as save-waist checks one (see server/ops.mjs),
// apart from the latest day, which resolveImport checks against today. A date
// that comes twice keeps its first. Also how many were left out.
function exportedWaists(items) {
  const byDate = new Map();
  let left = 0;
  for (const item of Array.isArray(items) ? items : []) {
    if (!validDate(item?.date) || !inRange(item.waistCm, WAIST_MIN, WAIST_MAX) || byDate.has(item.date)) left++;
    else byDate.set(item.date, { date: item.date, waist: roundWaist(item.waistCm) });
  }
  return { waists: [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)), left };
}

// Baseline's own JSON export (exportJson in export.mjs), version 1: its
// weigh-ins, with their notes and sources, and in `restore` its height (in
// cm) and goal (as set-goal sends it), each null if the file has none, its
// waist measurements (`waists`, see exportedWaists), the body fat formula
// (`sex`, or null) and its past goals (`pastGoals`, see exportedPastGoals).
// `restore.goalRateLeftOut` is the target rate a goal comes back without, or
// null. A height, goal, waist, formula or past goal the server would turn
// down is left out with a warning. The reminder isn't imported.
function readBaselineJson(data) {
  if (data.version !== 1) {
    throw new ImportError(Number(data.version) > 1 ? "This export comes from a newer version of Baseline. Reload Baseline, then try again."
      : "Baseline can’t read this export.");
  }
  const entries = Array.isArray(data.entries) ? data.entries : [];
  const readings = entries.map((entry, index) => ({
    place: "Weigh-in " + (index + 1),
    date: typeof entry?.date === "string" ? entry.date : "",
    weight: entry?.weightKg ?? "",
    unit: "kg",
    note: typeof entry?.note === "string" ? entry.note : null,
    source: validSource(entry?.source) ? entry.source : null
  }));
  const warnings = [];
  let heightCm = null;
  if (data.heightCm != null) {
    if (inRange(data.heightCm, .1, 400)) heightCm = roundHeight(data.heightCm);
    else warnings.push("The file’s height isn’t one Baseline can save, so it isn’t restored.");
  }
  let goal = null;
  if (data.goal != null) {
    goal = exportedGoal(data.goal);
    if (!goal) warnings.push("The file’s goal isn’t one Baseline can save, so it isn’t restored.");
  }
  const { waists, left } = exportedWaists(data.waists);
  if (left) {
    warnings.push(plural(left, "waist measurement") + " in the file " + (left === 1 ? "isn’t one" : "aren’t ones") + " Baseline can save, so " +
      (left === 1 ? "it isn’t" : "they aren’t") + " restored.");
  }
  let sex = null;
  if (data.sex != null) {
    if (SEXES.includes(data.sex)) sex = data.sex;
    else warnings.push("The file’s body fat formula isn’t one Baseline knows, so it isn’t restored.");
  }
  const past = exportedPastGoals(data.pastGoals);
  if (past.left) {
    warnings.push(plural(past.left, "past goal") + " in the file " + (past.left === 1 ? "isn’t one" : "aren’t ones") + " Baseline can save, so " +
      (past.left === 1 ? "it isn’t" : "they aren’t") + " restored.");
  }
  if (data.reminder) warnings.push("The file also has a reminder, which isn’t imported.");
  const pastGoals = past.pastGoals;
  const restore = heightCm !== null || goal || waists.length || pastGoals.length
    ? { heightCm, goal: goal?.goal ?? null, goalRateLeftOut: goal?.rateLeftOut ?? null, waists, sex, pastGoals } : null;
  return read("baseline", readings, { warnings, restore });
}

// Fitbit's weight files from Google Takeout (Takeout/Fitbit/Global Export
// Data/weight-YYYY-MM-DD.json), one a month: [{ logId, weight, bmi, date,
// time, source }]. Neither the date's format nor the weight's unit is
// documented, so dates are read as any file's are, and the user confirms the unit.
// Each reading carries the month the file's name gives (`month`), which
// settles a date that reads two ways, such as 03/04/26 in March's file (see
// dateOrderOf). A file named otherwise gives none.
const isFitbit = data => Array.isArray(data) && data.some(item => item && typeof item === "object" && "logId" in item && "bmi" in item);
const FITBIT_NAME = /^weight-\d{4}-(\d{2})-\d{2}\.json$/i;

function readFitbit(data, name) {
  const month = Number(FITBIT_NAME.exec(name)?.[1]);
  const readings = data.filter(item => item && typeof item === "object").map((item, index) => ({
    place: "Weigh-in " + (index + 1),
    date: [item.date, item.time].filter(part => typeof part === "string" && part).join(" "),
    weight: item.weight ?? "",
    unit: null,
    note: null,
    ...month >= 1 && month <= 12 && { month }
  }));
  return read("fitbit", readings);
}

export function readJson(text, name = "") {
  let data;
  try { data = JSON.parse(text.replace(/^\uFEFF/, "")); } catch { throw new ImportError("This file isn’t valid JSON, so Baseline can’t read it."); }
  if (data?.format === "baseline-export") return readBaselineJson(data);
  if (isFitbit(data) || Array.isArray(data) && !data.length && FITBIT_NAME.test(name)) return readFitbit(data, name);
  throw new ImportError("Baseline can’t read this JSON file. It reads Baseline’s own export, and Fitbit’s weight files from Google Takeout.");
}

// ---------------------------------------------------------------------------
// Apple Health

// Apple Health's export.xml holds every kind of health record, so it's often
// hundreds of megabytes. Weigh-ins are records such as
// <Record type="HKQuantityTypeIdentifierBodyMass" sourceName="…" unit="kg"
// startDate="2024-02-06 07:30:00 -0800" … value="84.5">. The scanner reads
// the text a piece at a time, as the file streams in, and keeps only those
// records' opening tags. A tag cut off at the end of one piece is kept until
// the next arrives. It never holds the whole file.
const BODY_MASS = 'type="HKQuantityTypeIdentifierBodyMass"';
const APPLE_UNITS = { kg: "kg", lb: "lb", st: "st", g: "g" };
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescapeXml = text => text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (whole, name) => name[0] === "#"
  ? String.fromCodePoint(name[1].toLowerCase() === "x" ? parseInt(name.slice(2), 16) : Number(name.slice(1))) : ENTITIES[name] ?? whole);

// The index of the ">" that ends the tag `from` is in, outside quoted
// attribute values, or -1 if the text ends first.
function tagEnd(text, from) {
  let quoted = false;
  for (let index = from; index < text.length; index++) {
    const char = text[index];
    if (char === '"') quoted = !quoted;
    else if (char === ">" && !quoted) return index;
  }
  return -1;
}

export function appleHealthScanner() {
  let carry = "";
  const readings = [];
  const record = tag => {
    const attributes = {};
    for (const [, name, value] of tag.matchAll(/([\w:-]+)="([^"]*)"/g)) attributes[name] = unescapeXml(value);
    readings.push({
      place: "Record " + (readings.length + 1),
      date: attributes.startDate ?? "",
      weight: attributes.value ?? "",
      unit: attributes.unit ? APPLE_UNITS[attributes.unit] ?? "unknown" : null,
      note: null
    });
  };
  return {
    push(text) {
      const buffer = carry + text;
      let from = 0;
      let done = 0;
      for (;;) {
        const hit = buffer.indexOf(BODY_MASS, from);
        if (hit < 0) break;
        const end = tagEnd(buffer, hit);
        if (end < 0) break;
        const start = buffer.lastIndexOf("<", hit);
        if (start >= done && buffer.startsWith("<Record", start) && /\s/.test(buffer[start + 7])) record(buffer.slice(start, end + 1));
        from = done = end + 1;
      }
      // The last tag may be cut off, so it waits for the next piece.
      const last = buffer.lastIndexOf("<");
      carry = buffer.slice(Math.max(done, last < 0 ? buffer.length : last));
    },
    end() {
      carry = "";
      return readings;
    }
  };
}

// ---------------------------------------------------------------------------
// Zip files

// Health's Export All Health Data makes export.zip, which holds
// apple_health_export/export.xml beside export_cda.xml and folders of workout
// routes and ECGs. Baseline reads export.xml out of the zip without unzipping
// the rest: the zip's central directory, at its end, says where each file's
// bytes are, so only that file's are read, and they're inflated as they
// stream (DecompressionStream). No library, and never the whole file at once.
// ZIP64, which a zip over 4 GB needs, is read too. The format is PKWARE's
// APPNOTE.TXT, sections 4.3 and 4.5.
const ZIP_LOCAL = 0x04034b50;
const ZIP_CENTRAL = 0x02014b50;
const ZIP_END = 0x06054b50;
const ZIP64_END = 0x06064b50;
const ZIP64_LOCATOR = 0x07064b50;
const ZIP_END_MAX = 22 + 0xffff; // The end record, with the longest comment it can have.

const DAMAGED_ZIP = "This zip file is incomplete or damaged. Export it again, then choose the new one.";

// The files in a zip, from its central directory: [{ name, method, flags,
// size, offset }], `size` as stored and `offset` where its local header starts.
async function zipEntries(file) {
  const bytes = async (start, length) => {
    if (start < 0 || length < 0 || start + length > file.size) throw new ImportError(DAMAGED_ZIP);
    return new DataView(await file.slice(start, start + length).arrayBuffer());
  };
  const tailStart = Math.max(0, file.size - ZIP_END_MAX);
  const tail = await bytes(tailStart, file.size - tailStart);
  // The end record is the last one whose comment reaches the end of the file,
  // since the comment could hold the record's signature too.
  let end = -1;
  for (let at = tail.byteLength - 22; at >= 0; at--) {
    if (tail.getUint32(at, true) !== ZIP_END) continue;
    if (end < 0) end = at;
    if (at + 22 + tail.getUint16(at + 20, true) === tail.byteLength) { end = at; break; }
  }
  if (end < 0) throw new ImportError(DAMAGED_ZIP);
  let directorySize = tail.getUint32(end + 12, true);
  let directoryAt = tail.getUint32(end + 16, true);
  // A ZIP64 zip puts its own end record before this one, found by a locator just before it.
  const locator = tailStart + end - 20;
  if (locator >= 0) {
    const found = await bytes(locator, 20);
    if (found.getUint32(0, true) === ZIP64_LOCATOR) {
      const record = await bytes(Number(found.getBigUint64(8, true)), 56);
      if (record.getUint32(0, true) !== ZIP64_END) throw new ImportError(DAMAGED_ZIP);
      directorySize = Number(record.getBigUint64(40, true));
      directoryAt = Number(record.getBigUint64(48, true));
    }
  }
  if (directorySize > MAX_TEXT_BYTES) throw new ImportError(DAMAGED_ZIP);
  const directory = await bytes(directoryAt, directorySize);
  const names = new TextDecoder();
  const entries = [];
  for (let at = 0; at + 46 <= directory.byteLength && directory.getUint32(at, true) === ZIP_CENTRAL;) {
    const nameLength = directory.getUint16(at + 28, true);
    const extraLength = directory.getUint16(at + 30, true);
    const extraEnd = at + 46 + nameLength + extraLength;
    const next = extraEnd + directory.getUint16(at + 32, true);
    if (next > directory.byteLength) throw new ImportError(DAMAGED_ZIP);
    const entry = {
      name: names.decode(new Uint8Array(directory.buffer, at + 46, nameLength)),
      flags: directory.getUint16(at + 8, true),
      method: directory.getUint16(at + 10, true),
      size: directory.getUint32(at + 20, true),
      offset: directory.getUint32(at + 42, true)
    };
    // Sizes and offsets too big for 4 bytes are 0xFFFFFFFF here, and in the
    // ZIP64 extra field instead, in a fixed order, only those that overflowed.
    if (entry.size === 0xffffffff || entry.offset === 0xffffffff) {
      for (let field = at + 46 + nameLength; field + 4 <= extraEnd;) {
        const length = directory.getUint16(field + 2, true);
        if (directory.getUint16(field, true) === 1) {
          let value = field + 4;
          const take = () => {
            if (value + 8 > Math.min(field + 4 + length, extraEnd)) throw new ImportError(DAMAGED_ZIP);
            value += 8;
            return Number(directory.getBigUint64(value - 8, true));
          };
          if (directory.getUint32(at + 24, true) === 0xffffffff) take(); // The unzipped size, not needed.
          if (entry.size === 0xffffffff) entry.size = take();
          if (entry.offset === 0xffffffff) entry.offset = take();
          break;
        }
        field += 4 + length;
      }
    }
    entries.push(entry);
    at = next;
  }
  return entries;
}

// The Health export in a zip: export.xml, or, where Health names it in the
// phone's language, the largest XML file that isn't the clinical
// export_cda.xml. Never a file deeper than apple_health_export/, nor the
// copies a Mac adds under __MACOSX/ or as ._export.xml.
function healthExportIn(entries) {
  const candidates = entries.filter(({ name }) => {
    const parts = name.split("/");
    const base = parts.at(-1);
    return parts.length <= 2 && parts[0] !== "__MACOSX" && !base.startsWith("._") && /\.xml$/i.test(base) && !/_cda\.xml$/i.test(base);
  });
  return candidates.find(entry => /^export\.xml$/i.test(entry.name.split("/").at(-1)))
    ?? candidates.sort((a, b) => b.size - a.size)[0] ?? null;
}

// A stream that inflates a zip's deflated bytes, or null in a browser that
// can't: Safari before 16.4, Firefox before 113 and Chrome before 103.
function inflater() {
  try { return new globalThis.DecompressionStream("deflate-raw"); } catch { return null; }
}

async function readZip(file, onProgress) {
  const name = file.name || "export.zip";
  const entry = healthExportIn(await zipEntries(file));
  if (!entry) throw new ImportError("Unzip " + name + " first, then choose the file with your weigh-ins inside it.");
  const unzip = "unzip " + name + " first, then choose the " + entry.name.split("/").at(-1) + " inside it.";
  if (entry.flags & 1 || entry.method !== 0 && entry.method !== 8) throw new ImportError("Baseline can’t open how this zip is packed. Instead, " + unzip);
  const inflate = entry.method === 8 ? inflater() : null;
  if (entry.method === 8 && !inflate) throw new ImportError("This browser can’t open zip files. Instead, " + unzip);
  const local = new DataView(await file.slice(entry.offset, entry.offset + 30).arrayBuffer());
  if (local.byteLength < 30 || local.getUint32(0, true) !== ZIP_LOCAL) throw new ImportError(DAMAGED_ZIP);
  const start = entry.offset + 30 + local.getUint16(26, true) + local.getUint16(28, true);
  if (start + entry.size > file.size) throw new ImportError(DAMAGED_ZIP);
  return scanAppleHealth(file.slice(start, start + entry.size), onProgress, { inflate, zipped: true });
}

// ---------------------------------------------------------------------------
// Files

// How much of a file is read to tell what it is, and the largest file read
// whole. Only Apple Health's export, which streams, can be larger.
const HEAD_BYTES = 256 * 1024;
export const MAX_TEXT_BYTES = 64 * 1024 * 1024;

const isHealthData = head => /<HealthData[\s>]|<!DOCTYPE HealthData[\s[]/.test(head);

const NOT_READABLE = "Baseline can’t read this file. Choose a CSV, a JSON export or Apple Health’s export.";

// The Windows code page Excel saves a CSV in where the language is
// `language`, such as "tr-TR": { encoding, name }. Western European where
// it's none of the others.
const CODE_PAGES = [
  [/^tr\b/, "windows-1254", "Windows-1254 (Turkish)"],
  [/^sr-latn\b|^(pl|cs|sk|hu|hr|sl|ro)\b/, "windows-1250", "Windows-1250 (Central European)"],
  [/^(ru|uk|bg|sr)\b/, "windows-1251", "Windows-1251 (Cyrillic)"],
  [/^el\b/, "windows-1253", "Windows-1253 (Greek)"],
  [/(?:)/, "windows-1252", "Windows-1252 (Western European)"]
];
export function legacyCodePage(language = "") {
  const tag = String(language).toLowerCase().replace(/_/g, "-");
  const [, encoding, name] = CODE_PAGES.find(([pattern]) => pattern.test(tag));
  return { encoding, name };
}

const browserLanguage = () => globalThis.navigator?.languages?.[0] ?? globalThis.navigator?.language ?? "";

// A text file's text: UTF-16 where it starts with that BOM, as Excel's
// "Unicode Text" does, then UTF-8, and otherwise the code page Excel uses for
// `language` (legacyCodePage), with a warning, since that's only a guess.
async function decodeText(file, language) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : null;
  if (utf16) return { text: new TextDecoder(utf16).decode(bytes), warning: null };
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes), warning: null };
  } catch {
    const { encoding, name } = legacyCodePage(language);
    return {
      text: new TextDecoder(encoding).decode(bytes),
      warning: "This file isn’t saved as UTF-8, so its notes were read as " + name + ". Check them in the preview before importing."
    };
  }
}

// Reads one file, a File or Blob with a name. `onProgress({ read, total })`
// follows the bytes of an Apple Health export as they stream. `language`, the
// browser's by default, picks the code page for a CSV that isn't UTF-8.
export async function readImportFile(file, { onProgress = () => {}, language = browserLanguage() } = {}) {
  const name = file.name ?? "";
  if (!file.size) throw new ImportError("This file is empty.");
  const magic = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  // A zip starts with its first file's local header, or, if it's empty, its end record.
  if (/\.zip$/i.test(name) || magic[0] === 0x50 && magic[1] === 0x4b && (magic[2] === 3 && magic[3] === 4 || magic[2] === 5 && magic[3] === 6)) {
    return readZip(file, onProgress);
  }
  // Excel's "Unicode Text" is UTF-16 with a BOM, and tab separated: it's read as a CSV.
  const utf16 = magic[0] === 0xff && magic[1] === 0xfe || magic[0] === 0xfe && magic[1] === 0xff;
  const head = utf16 ? "" : (await file.slice(0, HEAD_BYTES).text()).replace(/^\uFEFF/, "").trimStart();
  if (head.startsWith("<")) {
    if (/<ClinicalDocument[\s>]/.test(head)) throw new ImportError("This is export_cda.xml. Choose export.xml, which is in the same folder.");
    if (!isHealthData(head)) throw new ImportError("Baseline can’t read this XML file. It reads Apple Health’s export.xml.");
    return scanAppleHealth(file, onProgress);
  }
  if (file.size > MAX_TEXT_BYTES) throw new ImportError("This file is too large to be a list of weigh-ins.");
  if (/^[[{]/.test(head)) return readJson(await file.text(), name);
  const { text, warning } = await decodeText(file, language);
  if (text.includes("\u0000")) throw new ImportError(NOT_READABLE);
  const result = readCsv(text);
  if (warning) result.warnings.push(warning);
  return result;
}

// Streams an export.xml through the scanner: the bytes of `blob`, inflated by
// `inflate` first if it's given. Progress counts the bytes of `blob`. For a
// file out of a zip (`zipped`), the start of the text is checked to be
// Health's, as readImportFile checks an export.xml chosen on its own, and
// bytes that don't inflate mean the zip is damaged.
async function scanAppleHealth(blob, onProgress, { inflate = null, zipped = false } = {}) {
  const scanner = appleHealthScanner();
  let bytes = 0;
  let told = 0;
  let head = zipped ? "" : null; // The text so far, until it has been checked.
  const check = () => {
    if (!isHealthData(head)) throw new ImportError("This zip doesn’t hold an Apple Health export. Choose the export.zip that Health makes, or the export.xml inside it.");
    head = null;
  };
  const counter = new TransformStream({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      controller.enqueue(chunk);
    }
  });
  let stream = blob.stream().pipeThrough(counter);
  if (inflate) stream = stream.pipeThrough(inflate);
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  for (;;) {
    let value, done;
    try {
      ({ value, done } = await reader.read());
    } catch (error) {
      // DecompressionStream fails with a TypeError on bytes that don't inflate.
      if (zipped && error instanceof TypeError) throw new ImportError(DAMAGED_ZIP);
      throw error;
    }
    if (done) break;
    if (head !== null) {
      head += value;
      if (head.length >= HEAD_BYTES) check();
    }
    scanner.push(value);
    if (bytes - told >= blob.size / 100) {
      told = bytes;
      onProgress({ read: bytes, total: blob.size });
    }
  }
  if (head !== null) check();
  return read("apple-health", scanner.end());
}

// Reads the files the user chose, which must all be from one app, as Fitbit's
// monthly files are. Their readings come in the order chosen, and with several
// files each carries the index of its own (`file`), since each file's order
// says which of a day's readings came first (see resolveImport).
export async function readImportFiles(files, options) {
  const list = [...files];
  if (!list.length) throw new ImportError("Choose a file to import.");
  const results = [];
  for (const file of list) {
    let result;
    try {
      result = await readImportFile(file, options);
    } catch (error) {
      if (error instanceof ImportError && list.length > 1) throw new ImportError(file.name + ": " + error.message);
      throw error;
    }
    if (list.length > 1) {
      for (const reading of result.readings) {
        reading.place = file.name + ", " + reading.place.toLowerCase();
        reading.file = results.length;
      }
    }
    results.push(result);
  }
  if (new Set(results.map(result => result.source)).size > 1) throw new ImportError("These files come from different apps. Choose files from one app at a time.");
  // A height, a goal, waist measurements and past goals are restored only
  // from a single export, since several could each have their own.
  const warnings = results.flatMap(result => result.warnings);
  if (list.length > 1 && results.some(result => result.restore)) {
    warnings.push("A height, a goal, waist measurements and past goals are restored only from one export at a time. To restore them, import one file on its own.");
  }
  return {
    ...results[0],
    names: list.map(file => file.name),
    readings: results.flatMap(result => result.readings),
    warnings: [...new Set(warnings)],
    decimalComma: results.some(result => result.decimalComma),
    restore: list.length > 1 ? null : results[0].restore ?? null
  };
}

// ---------------------------------------------------------------------------
// Dates

const pad = number => String(number).padStart(2, "0");

// A time of day as written after a date: "07:30", "7:30:15.250", "7:30 PM",
// with or without a zone: "Z", "UTC", "+01:00", "-0800". `utc` says the
// time is in UTC rather than the local time it was written in.
function readTime(text) {
  let rest = text.trim();
  const zone = /\s*(z|utc|gmt|[+-]\d{2}(?::?\d{2})?)$/i.exec(rest);
  if (zone) rest = rest.slice(0, zone.index);
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,]\d+)?)?(?:\s*([ap])\.?\s*m\.?)?$/i.exec(rest.trim());
  if (!match) return null;
  let hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = Number(match[3] ?? 0);
  if (match[4]) {
    if (hour < 1 || hour > 12) return null;
    hour = hour % 12 + (match[4].toLowerCase() === "p" ? 12 : 0);
  }
  if (hour > 23 || minute > 59 || second > 59) return null;
  return { time: pad(hour) + ":" + pad(minute) + ":" + pad(second), utc: Boolean(zone) && /^(z|utc|gmt)$/i.test(zone[1]) };
}

// A date as written: year first (2024-02-06, 2024/2/6, 2024.02.06), or year
// last with day and month in an order the file as a whole decides (03/04/2026,
// 3.4.26), either followed by a time. Returns { year, first, second, yearFirst,
// time, utc }, or null if it isn't a date in one of those forms.
export function readDate(text) {
  const value = String(text ?? "").trim();
  const match = /^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})(?:(?:T|\s+|,\s*)(.+))?$/i.exec(value)
    ?? /^(\d{1,2})([-/.])(\d{1,2})\2(\d{4}|\d{2})(?:(?:T|\s+|,\s*)(.+))?$/i.exec(value);
  if (!match) return null;
  const yearFirst = match[1].length === 4;
  const time = match[5] ? readTime(match[5]) : null;
  if (match[5] && !time) return null;
  return {
    yearFirst,
    year: yearFirst ? Number(match[1]) : match[4],
    first: Number(yearFirst ? match[3] : match[1]),
    second: Number(yearFirst ? match[4] : match[3]),
    time: time?.time ?? null,
    utc: time?.utc ?? false
  };
}

// How a file writes day and month when its year comes last: "day-first" if
// any first number is over 12, "month-first" if any second one is, and
// otherwise null. `needed` says the user has to answer: some date reads two
// ways (both numbers 12 or less, and different), and the rest don't settle
// it. `example` is the first such date, for the question.
// A date can carry the month its file's name gives (`month`, see readFitbit):
// where only one of its numbers is that month, the name says which way round
// it is. That's only a hint, `hint`, and it's given when no date settles the
// order itself, every date that reads two ways has one, and they all agree;
// then nothing needs asking. Otherwise `example` is the first date the name
// doesn't settle, if any. resolveImport takes the hint only where it fits
// every date, and the dates' span (shortDateReading) still decides whether
// short dates are year first.
export function dateOrderOf(dates) {
  let dayFirst = false;
  let monthFirst = false;
  let example = null;
  let unnamed = null;
  const named = new Set();
  for (const { date, text, month } of dates) {
    if (!date || date.yearFirst) continue;
    if (date.first > 12) dayFirst = true;
    else if (date.second > 12) monthFirst = true;
    else if (date.first !== date.second) {
      example ??= { date, text };
      const hint = date.first === month ? "month-first" : date.second === month ? "day-first" : null;
      if (hint) named.add(hint);
      else unnamed ??= { date, text };
    }
  }
  const order = dayFirst === monthFirst ? null : dayFirst ? "day-first" : "month-first";
  const hint = !dayFirst && !monthFirst && !unnamed && named.size === 1 ? [...named][0] : null;
  return { needed: Boolean(example) && !order && !hint, order, example: unnamed ?? example, hint };
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const ordinal = day => day + (day % 100 >= 11 && day % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][day % 10] ?? "th");

// The question for a file whose dates could be either way round: "Is
// 03/04/2026 the 3rd of April or March 4th?", with the two answers.
export function dateOrderQuestion(example) {
  const { first, second } = example.date;
  const written = example.text.trim().split(/[T\s,]/)[0];
  const dayFirst = "the " + ordinal(first) + " of " + MONTHS[second - 1];
  const monthFirst = MONTHS[first - 1] + " " + ordinal(second);
  return { text: "Is " + written + " " + dayFirst + " or " + monthFirst + "?", dayFirst, monthFirst };
}

// The year of a two-digit year: the latest one up to `today`'s year that ends in it.
function fullYear(year, today) {
  if (typeof year === "number") return year;
  if (year.length === 4) return Number(year);
  const current = Number(today.slice(0, 4));
  const candidate = current - current % 100 + Number(year);
  return candidate > current ? candidate - 100 : candidate;
}

const zoneFormats = new Map();
// The date and time on the clock in `timeZone` at a UTC date and time.
function localTo(date, time, timeZone) {
  if (!zoneFormats.has(timeZone)) {
    zoneFormats.set(timeZone, new Intl.DateTimeFormat("en-CA", { timeZone, era: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }));
  }
  const parts = Object.fromEntries(zoneFormats.get(timeZone).formatToParts(Date.parse(date + "T" + time + "Z")).map(part => [part.type, part.value]));
  // The year is written without leading zeros, and the year before 1 AD as 1 BC: that's year 0000.
  const year = parts.era === "BC" ? 1 - Number(parts.year) : Number(parts.year);
  return { date: String(year).padStart(4, "0") + "-" + parts.month + "-" + parts.day, time: parts.hour + ":" + parts.minute + ":" + parts.second };
}

// The calendar date and time a reading was made, as YYYY-MM-DD and HH:MM:SS
// (or null), or null if the date isn't real in the file's `order`. Without an
// order, which happens only when no date in the file could be read both ways,
// each date is read the one way it can be. A time with an offset, such as
// Apple Health's "-0800", keeps the date written with it. A time in UTC is
// moved to `timeZone`, so a weigh-in at 7 in the morning in Tokyo, written as
// 22:00 the evening before in UTC, lands on the day it was made.
function calendarDate(date, order, today, timeZone) {
  const year = fullYear(date.year, today);
  const monthFirst = date.yearFirst || (order ? order === "month-first" : date.first <= 12);
  const [month, day] = monthFirst ? [date.first, date.second] : [date.second, date.first];
  const iso = String(year).padStart(4, "0") + "-" + pad(month) + "-" + pad(day);
  if (!validDate(iso)) return null;
  if (!date.time || !date.utc) return { date: iso, time: date.time };
  // Moved to the time zone, a date on the first day of year 0001 can land in year 0000.
  const local = localTo(iso, date.time, timeZone);
  return validDate(local.date) ? local : null;
}

// A date written as three two-digit numbers, such as 26-01-05 or 05/01/26,
// which can be year first (yy-MM-dd) as well as year last.
const isShortDate = ({ text, date }) => Boolean(date) && !date.yearFirst && date.year.length === 2 && /^\d{2}\D/.test(text.trim());

// A short date read year first: 26-01-05 as January 5th, 2026.
const asYearFirst = date => ({ ...date, yearFirst: true, year: pad(date.first), first: date.second, second: Number(date.year) });

const dayNumber = iso => Date.parse(iso + "T00:00:00Z") / 86_400_000;

// How a file reads its dates when every one written with the year last is a
// short date (see isShortDate): "year-first", "day-first" or "month-first",
// whichever leaves all of them real and no later than `today` while spanning
// the fewest days, since a log's dates sit close together. Day-first and
// month-first are weighed only where `order` (dateOrderOf) allows them.
// Returns null to read them as any year-last date: when no date is short,
// when another year-last date isn't, when no reading works, or when the
// fewest days are a tie, as with a file of one date.
function shortDateReading(dates, order, today, timeZone) {
  const yearLast = dates.filter(({ date }) => date && !date.yearFirst);
  if (!yearLast.length || !yearLast.every(isShortDate)) return null;
  const spans = ["year-first", ...(order.order ? [order.order] : ["day-first", "month-first"])].flatMap(reading => {
    // Counted as it goes, as a file can have more dates than Math.min takes arguments.
    let first = Infinity;
    let last = -Infinity;
    for (const { date } of yearLast) {
      const when = reading === "year-first" ? calendarDate(asYearFirst(date), null, today, timeZone) : calendarDate(date, reading, today, timeZone);
      if (!when || when.date > today) return [];
      const day = dayNumber(when.date);
      if (day < first) first = day;
      if (day > last) last = day;
    }
    return [{ reading, span: last - first }];
  });
  const fewest = Math.min(...spans.map(({ span }) => span));
  const best = spans.filter(({ span }) => span === fewest);
  return best.length === 1 ? best[0].reading : null;
}

// ---------------------------------------------------------------------------
// Weights

// A weight as written: a number, with a decimal comma where the file allows
// one (`decimalComma` true), or a comma followed by one or two digits where
// only that is one ("short": "84,5" but not "1,234"), and perhaps its unit:
// "84.5", "84.5 kg", "186.3 lbs", or stones and pounds: "13 st 2",
// "13st 2.5lb", "13 st". Returns { amount, unit } with
// stones in pounds, unit null when none is written, or null if it isn't one.
export function readWeight(value, decimalComma = false) {
  if (typeof value === "number") return Number.isFinite(value) ? { amount: value, unit: null } : null;
  const text = String(value ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  const number = decimalComma === "short" ? "(\\d+(?:\\.\\d+|,\\d{1,2})?)" : decimalComma ? "(\\d+(?:[.,]\\d+)?)" : "(\\d+(?:\\.\\d+)?)";
  const toNumber = part => Number(part.replace(",", "."));
  const stones = new RegExp("^" + number + " ?(?:st|stones?)\\.?(?: ?" + number + " ?(?:lbs?|pounds?)?\\.?)?$").exec(text);
  if (stones) return { amount: toNumber(stones[1]) * 14 + (stones[2] ? toNumber(stones[2]) : 0), unit: "lb", stones: true };
  const plain = new RegExp("^" + number + " ?(kgs?|kilograms?|lbs?|pounds?|#)?\\.?$").exec(text);
  if (!plain) return null;
  return { amount: toNumber(plain[1]), unit: plain[2] ? plain[2] === "#" ? "lb" : UNIT_WORDS[plain[2]] : null };
}

const TO_KG = { kg: 1, g: .001, lb: KG_PER_LB, st: 14 * KG_PER_LB };

// The unit plain numbers are most likely in: the one that puts their median
// nearer the median of the user's log (`referenceKg`), or without a log,
// kilograms below 90 and pounds from 150, and between them the account's unit.
export function guessUnit(amounts, { referenceKg = null, accountUnit = "kg" } = {}) {
  if (!amounts.length) return accountUnit === "kg" ? "kg" : "lb";
  const sorted = [...amounts].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  if (referenceKg > 0 && median > 0) {
    return Math.abs(Math.log(median / referenceKg)) <= Math.abs(Math.log(median * KG_PER_LB / referenceKg)) ? "kg" : "lb";
  }
  if (median < 90) return "kg";
  if (median >= 150) return "lb";
  return accountUnit === "kg" ? "kg" : "lb";
}

const median = values => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
};

// ---------------------------------------------------------------------------
// Turning readings into weigh-ins

export const REJECT_REASONS = {
  noDate: "No date",
  badDate: "Date not recognized",
  future: "Date after today",
  noWeight: "No weight",
  badWeight: "Weight not recognized",
  badUnit: "Unit not recognized",
  range: "Weight outside 0.1–2,000 kg"
};

// Turns what readImportFiles read into weigh-ins, one per date, ready to
// compare with the log and send. `dateOrder` ("day-first" or "month-first")
// and `unit` ("kg" or "lb") are the user's answers to the questions a file can
// raise. `log` is the log's weights in kg, which help guess the unit;
// `accountUnit` is the unit Baseline shows. Returns:
// - `ask`: the questions, each null when it isn't needed. `dateOrder` holds
//   the question (dateOrderQuestion); `unit` holds the guess, which is used
//   until the user answers. While dateOrder is unanswered, `ready` is false
//   and there are no rows: Baseline never guesses a date.
// - `rows`: [{ date, weightKg, note, source? }], oldest first. A day with
//   several readings keeps its earliest: by time where the file gives one,
//   and otherwise by the order in the file, read oldest first. Each of
//   several files is read in its own order, and the files themselves in the
//   order of their dates, whatever order they were chosen in.
// - `rejected`: [{ place, date, weight, reason }] for readings that can't be
//   imported, `collapsed` the readings left out for another on the same day,
//   `unit` the unit the weights were read in ("kg", "lb", "st" or "mixed"),
//   and `warnings`, sentences about the file.
// - `restore`: the height, goal, waist measurements, body fat formula and
//   past goals Baseline's export can restore (see readBaselineJson), or null.
//   A goal that starts after `today` is left out, and so are waists after
//   `today` and past goals that end after it.
export function resolveImport(file, { dateOrder = null, unit = null, today, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone, log = [], accountUnit = "kg" } = {}) {
  let dates = file.readings.map(reading => {
    const text = typeof reading.date === "string" ? reading.date : "";
    return { text, date: text.trim() ? readDate(text) : null, month: reading.month ?? null };
  });
  const weights = file.readings.map(reading => readWeight(reading.weight, reading.decimalComma ?? file.decimalComma));
  const order = { ...dateOrderOf(dates) };
  // A Fitbit file's name says which way round its dates are, as an answer
  // would, but only where that leaves each of them real and no later than
  // today. Otherwise the file is read, and asked about, as any other.
  if (order.hint) {
    const fits = dates.every(({ date }) => !date || date.yearFirst || calendarDate(date, order.hint, today, timeZone)?.date <= today);
    if (fits) order.order = order.hint;
    else order.needed = true;
  }
  // Dates such as 26-01-05 may be year first, and their span may settle
  // which way round they are without asking.
  const short = shortDateReading(dates, order, today, timeZone);
  if (short === "year-first") dates = dates.map(item => isShortDate(item) ? { ...item, date: asYearFirst(item.date) } : item);
  if (short) Object.assign(order, { order: short === "year-first" ? null : short, needed: false });
  const effectiveOrder = order.order ?? (order.needed ? dateOrder : null);
  const ready = !order.needed || dateOrder === "day-first" || dateOrder === "month-first";
  const unstated = weights.filter((weight, index) => weight && !weight.unit && !file.readings[index].unit).map(weight => weight.amount);
  const guess = unstated.length ? guessUnit(unstated, { referenceKg: median(log), accountUnit }) : null;
  const ask = {
    dateOrder: order.needed && !order.order ? { ...dateOrderQuestion(order.example), answer: dateOrder } : null,
    unit: unstated.length ? { guess, answer: unit } : null
  };
  const result = { source: file.source, names: file.names ?? [], ask, ready, rows: [], rejected: [], collapsed: 0, collapsedDates: 0, notesCut: 0, unit: null, warnings: [...file.warnings], restore: null };
  let restore = file.restore ?? null;
  if (restore?.goal && restore.goal.startDate > today) {
    result.warnings.push("The file’s goal starts after today, so it isn’t restored.");
    restore = { ...restore, goal: null, goalRateLeftOut: null };
  }
  const waists = restore?.waists ?? [];
  const later = waists.filter(item => item.date > today).length;
  if (later) {
    result.warnings.push(plural(later, "waist measurement is", "waist measurements are") + " dated after today, so " + (later === 1 ? "it isn’t" : "they aren’t") + " restored.");
    restore = { ...restore, waists: waists.filter(item => item.date <= today) };
  }
  const pastGoals = restore?.pastGoals ?? [];
  const ending = pastGoals.filter(item => item.endDate > today).length;
  if (ending) {
    result.warnings.push(plural(ending, "past goal ends", "past goals end") + " after today, so " + (ending === 1 ? "it isn’t" : "they aren’t") + " restored.");
    restore = { ...restore, pastGoals: pastGoals.filter(item => item.endDate <= today) };
  }
  if (restore && (restore.heightCm !== null || restore.goal || restore.waists?.length || restore.pastGoals?.length)) result.restore = restore;
  if (!result.ready) return result;

  const plainUnit = unit === "kg" || unit === "lb" ? unit : guess;
  const kept = [];
  file.readings.forEach((reading, index) => {
    const reject = reason => result.rejected.push({ place: reading.place, date: dates[index].text.trim(), weight: String(reading.weight ?? "").trim(), reason: REJECT_REASONS[reason] });
    if (!dates[index].text.trim()) return reject("noDate");
    const when = dates[index].date && calendarDate(dates[index].date, effectiveOrder, today, timeZone);
    if (!when) return reject("badDate");
    const weight = weights[index];
    if (String(reading.weight ?? "").trim() === "") return reject("noWeight");
    if (!weight) return reject("badWeight");
    const weightUnit = weight.unit ?? reading.unit ?? plainUnit;
    if (!TO_KG[weightUnit]) return reject("badUnit");
    const kg = roundWeight(weight.amount * TO_KG[weightUnit]);
    if (!(kg >= .1 && kg <= 2000)) return reject("range");
    if (when.date > today) return reject("future");
    const shown = weight.stones ? "st" : weightUnit === "g" ? "kg" : weightUnit;
    kept.push({ index, file: reading.file ?? 0, date: when.date, time: when.time, weightKg: kg, shown, note: reading.note, source: reading.source });
  });

  // Without times, each file's own order says which of its readings came
  // first, and a file that lists the newest first is read from the end.
  // Between files, the one whose dates start earlier (or else end earlier)
  // comes first, then the one whose name sorts first, then the one chosen
  // first, so the order they were chosen in doesn't decide.
  const spans = new Map();
  for (const reading of kept) {
    const span = spans.get(reading.file);
    if (!span) spans.set(reading.file, { first: reading.date, last: reading.date, min: reading.date, max: reading.date });
    else Object.assign(span, { last: reading.date, min: reading.date < span.min ? reading.date : span.min, max: reading.date > span.max ? reading.date : span.max });
  }
  const names = file.names ?? [];
  const byName = (a, b) => a < b ? -1 : a > b ? 1 : 0; // The same in every language.
  const fileOrder = [...spans.keys()].sort((a, b) => {
    const [one, two] = [spans.get(a), spans.get(b)];
    return one.min.localeCompare(two.min) || one.max.localeCompare(two.max) || byName(names[a] ?? "", names[b] ?? "") || a - b;
  });
  const rank = new Map(fileOrder.map((index, position) => [index, position]));
  const earlier = (a, b) => {
    if (a.time && b.time && a.time !== b.time) return a.time < b.time;
    if (Boolean(a.time) !== Boolean(b.time)) return Boolean(a.time); // A reading without a time counts as later.
    if (a.file !== b.file) return rank.get(a.file) < rank.get(b.file);
    const span = spans.get(a.file);
    return span.first > span.last ? a.index > b.index : a.index < b.index;
  };
  const byDate = new Map();
  const counts = new Map();
  for (const reading of kept) {
    counts.set(reading.date, (counts.get(reading.date) ?? 0) + 1);
    const other = byDate.get(reading.date);
    if (!other || earlier(reading, other)) byDate.set(reading.date, reading);
  }
  result.collapsed = kept.length - byDate.size;
  result.collapsedDates = [...counts.values()].filter(count => count > 1).length;
  result.rows = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)).map(reading => {
    const clean = cleanNote(reading.note);
    if (clean && noteLength(clean) > NOTE_MAX_LENGTH) result.notesCut++;
    const row = { date: reading.date, weightKg: reading.weightKg, note: shortNote(clean) };
    if (reading.source !== undefined) row.source = reading.source;
    return row;
  });
  const units = new Set([...byDate.values()].map(reading => reading.shown));
  result.unit = units.size > 1 ? "mixed" : [...units][0] ?? null;
  if (result.collapsedDates) {
    result.warnings.push(plural(result.collapsedDates, "date has", "dates have") + " more than one weigh-in. Baseline keeps the earliest of each day and leaves out " +
      (result.collapsed === 1 ? "the other one." : "the other " + result.collapsed.toLocaleString("en-US") + "."));
  }
  if (result.notesCut) result.warnings.push(plural(result.notesCut, "note is", "notes are") + " longer than " + NOTE_MAX_LENGTH + " characters, so " + (result.notesCut === 1 ? "it’s" : "they’re") + " cut to fit.");
  return result;
}

// ---------------------------------------------------------------------------
// Comparing with the log

// Weights within this much of each other, in kg, count as the same.
export const SAME_WEIGHT_KG = .05;

// Sorts an import's weigh-ins against the log: `fresh` on dates the log
// doesn't have, which are the ones imported; `same` where the log has the
// date with the same weight; `different` where it has another weight, which it
// keeps (each with `logKg`). Also the first and last date.
export function previewImport(rows, entries) {
  const byDate = new Map(entries.map(entry => [entry.date, entry.weight]));
  const preview = { fresh: [], same: [], different: [], from: rows[0]?.date ?? null, to: rows.at(-1)?.date ?? null };
  for (const row of rows) {
    const logKg = byDate.get(row.date);
    if (logKg === undefined) preview.fresh.push(row);
    else if (Math.round(Math.abs(logKg - row.weightKg) * 100) <= SAME_WEIGHT_KG * 100) preview.same.push(row);
    else preview.different.push({ ...row, logKg });
  }
  return preview;
}

// The changes that restore what an import holds beside its weigh-ins
// (`restore`, from resolveImport): set-height and set-goal, each only where
// `log` has none, so a height or goal the log has is never replaced.
export function restoreChanges(restore, log) {
  const changes = [];
  if (restore?.heightCm != null && log.height == null) changes.push({ op: "set-height", height: restore.heightCm });
  if (restore?.goal && !log.goal) changes.push({ op: "set-goal", goal: { ...restore.goal } });
  return changes;
}

// The waist measurements an import restores (`restore`, from resolveImport),
// sorted against `log`, a normalized log, as previewImport sorts weigh-ins:
// `fresh` on dates the log has no waist, which are the ones sent; `kept`
// where it has one, which stays as it is. `sex` is the body fat formula that
// comes with them, only where the log has none and a fresh waist goes in.
export function waistRestore(restore, log) {
  const dates = new Set((log?.waists ?? []).map(item => item.date));
  const fresh = [];
  const kept = [];
  for (const item of restore?.waists ?? []) (dates.has(item.date) ? kept : fresh).push(item);
  const sex = fresh.length && log?.sex == null && SEXES.includes(restore?.sex) ? restore.sex : null;
  return { fresh, kept, sex };
}

// The past goals an import restores (`restore`, from resolveImport), sorted
// against `log`, a normalized log: `kept` where the log has a past goal with
// the same id, which stays as it is; `fresh`, the ones sent with
// merge-past-goals, where the goals still run in order once each is added:
// each ends no later than the next one starts, and a shared handover day is
// fine, as "Start a new goal" allows. The order covers the log's past goals
// and its goal, or, where the log has none, the goal this import restores
// (see restoreChanges). `overlapping` are the ones left out for breaking it.
// The server checks the same (see merge-past-goals in server/store.mjs).
export function pastGoalRestore(restore, log) {
  const ids = new Set((log?.pastGoals ?? []).map(item => item.id));
  const current = log?.goal ?? restore?.goal ?? null;
  const placed = [...log?.pastGoals ?? []];
  const fresh = [];
  const kept = [];
  const overlapping = [];
  for (const item of restore?.pastGoals ?? []) {
    if (ids.has(item.id)) kept.push(item);
    else if (current && current.startDate < item.endDate || placed.some(other => other.startDate < item.endDate && item.startDate < other.endDate)) overlapping.push(item);
    else {
      fresh.push(item);
      placed.push(item);
    }
  }
  return { fresh, kept, overlapping };
}

// The sentence for the past goals pastGoalRestore leaves out for overlapping
// the log's goals, the goal the import restores or one another in the file,
// or null for none.
export function overlapWarning(overlapping) {
  const count = overlapping.length;
  return count ? plural(count, "past goal") + " in the file would overlap " + (count === 1 ? "another goal, so it isn’t" : "other goals, so they aren’t") + " restored." : null;
}

// The past goals as merge-past-goals sends them (see server/ops.mjs).
export const pastGoalImport = pastGoals => pastGoals.map(({ id, weight, startDate, startWeight, rate, milestones, stay, stayRange, endDate }) =>
  ({ id, weight, startDate, startWeight, rate, milestones, stay, stayRange, endDate }));

// The waist measurements as merge-waists sends them (see server/ops.mjs), in
// parts of at most `size`. The body fat formula goes with each part: the
// server saves it only where the account has none, once a waist goes in.
export function waistImportParts(waists, sex, size) {
  const parts = [];
  for (let start = 0; start < waists.length; start += size) {
    parts.push({ waists: waists.slice(start, start + size).map(item => ({ date: item.date, waist: item.waist })), ...sex && { sex } });
  }
  return parts;
}

// The weigh-ins as merge-import sends them (see server/ops.mjs), in parts of
// at most `size`: an entry carries its note only if it has one, and its own
// source only if it came from Baseline's export.
export function importParts(rows, size) {
  const entries = rows.map(row => {
    const entry = { date: row.date, weight: row.weightKg };
    if (row.note) entry.note = row.note;
    if (row.source !== undefined) entry.source = row.source;
    return entry;
  });
  const parts = [];
  for (let start = 0; start < entries.length; start += size) parts.push(entries.slice(start, start + size));
  return parts;
}
