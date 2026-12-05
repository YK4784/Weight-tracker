import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { deflateRawSync } from "node:zlib";
import test from "node:test";
import { exportJson, weighInsCsv } from "../dist/export.mjs";
import {
  ImportError, appleHealthScanner, csvDelimiter, dateOrderOf, findColumns, guessUnit, importParts, parseCsv, previewImport,
  legacyCodePage, readCsv, readDate, readImportFile, readImportFiles, readJson, readWeight, overlapWarning, pastGoalImport, pastGoalRestore, resolveImport, restoreChanges,
  waistImportParts, waistRestore
} from "../dist/importers.mjs";
import { KG_PER_LB, applyOps, normalizeState, roundWeight, saveWeight } from "../dist/model.mjs";
import { MAX_MERGE_ENTRIES, MAX_MERGE_PAST_GOALS, MAX_MERGE_WAISTS, parseOp } from "../../server/ops.mjs";

// Every fixture is synthetic: the headers and shape of a real export, with made-up values.
const fixture = name => readFile(new URL("fixtures/" + name, import.meta.url));
const fileOf = async name => new File([await fixture(name)], name);
const TODAY = "2026-11-24";
const NOW = new Date("2026-11-24T12:00:00Z");
const lb = pounds => roundWeight(pounds * KG_PER_LB);
const resolve = (file, options = {}) => resolveImport(file, { today: TODAY, timeZone: "America/Los_Angeles", ...options });
const rowsOf = result => result.rows.map(row => [row.date, row.weightKg, row.note]);

test("the CSV reader handles quotes, line breaks inside them, and every kind of line end", () => {
  const records = parseCsv('﻿date,note\r\n2026-01-05,"says ""hi"", then left"\n\n2026-01-06,"two\r\nlines"\r2026-01-07,plain "quote"\n', ",");
  assert.deepEqual(records.map(record => [...record]), [
    ["date", "note"], ["2026-01-05", 'says "hi", then left'], ["2026-01-06", "two\nlines"], ["2026-01-07", 'plain "quote"']
  ]);
  assert.deepEqual(records.map(record => record.line), [1, 2, 4, 6], "the line each record starts on, blank lines counted");
  assert.deepEqual(parseCsv("a;b\n1;2", ";").map(record => [...record]), [["a", "b"], ["1", "2"]]);
});

test("the delimiter is the one that splits the lines evenly, so a decimal comma isn't one", () => {
  assert.equal(csvDelimiter("Date,Weight\n2026-01-05,84.5\n"), ",");
  assert.equal(csvDelimiter("Datum;Gewicht\n05.01.2026;84,5\n06.01.2026;84,3\n"), ";");
  assert.equal(csvDelimiter("Date\tWeight\n2026-01-05\t84,5\n"), "\t");
  assert.equal(csvDelimiter('date,note\n2026-01-05,"a; b; c"\n'), ",");
  assert.equal(csvDelimiter("Weight\n84.5\n"), ",");
});

test("columns are found by their usual names, with the unit a header states", () => {
  const columns = headers => findColumns(headers);
  assert.deepEqual(columns(["Date", "Weight (kg)", "Notes"]), { date: 0, time: -1, weight: 1, unit: "kg", unitColumn: -1, note: 2 });
  assert.equal(columns(["Day", "Body weight [lbs]"]).unit, "lb");
  assert.deepEqual(columns(["Timestamp", "kg"]), { date: 0, time: -1, weight: 1, unit: "kg", unitColumn: -1, note: -1 });
  assert.equal(columns(["Date", "Time", "Weight", "Unit", "Comment"]).time, 1);
  assert.equal(columns(["Date", "Time", "Weight", "Unit", "Comment"]).unitColumn, 3);
  assert.equal(columns(["Time", "Mass"]).date, 0, "a lone Time column holds the date");
  // A stated unit wins, and nothing that only mentions weight is taken for it.
  assert.equal(columns(["date", "weight_kg", "weight", "note"]).weight, 1);
  assert.equal(columns(["Date", "Fat mass (kg)", "Weight (kg)", "Bone mass (kg)"]).weight, 2);
  assert.equal(columns(["Date", "Trend weight", "Goal weight", "Morning weight"]).weight, 3);
  assert.equal(columns(["Date", "Fat mass (kg)", "Calories"]), null);
  assert.equal(columns(["Weight"]), null);
});

test("weights can carry their unit, and stones and pounds read as pounds", () => {
  assert.deepEqual(readWeight("84.5"), { amount: 84.5, unit: null });
  assert.deepEqual(readWeight(84.5), { amount: 84.5, unit: null });
  assert.deepEqual(readWeight("84.5 kg"), { amount: 84.5, unit: "kg" });
  assert.deepEqual(readWeight("186.3lbs"), { amount: 186.3, unit: "lb" });
  assert.deepEqual(readWeight("13 st 2"), { amount: 13 * 14 + 2, unit: "lb", stones: true });
  assert.deepEqual(readWeight("13st 2.5lb"), { amount: 13 * 14 + 2.5, unit: "lb", stones: true });
  assert.deepEqual(readWeight("13 st"), { amount: 13 * 14, unit: "lb", stones: true });
  assert.deepEqual(readWeight("13 stone 5.2 pounds"), { amount: 13 * 14 + 5.2, unit: "lb", stones: true });
  // A decimal comma only where the file allows one.
  assert.equal(readWeight("84,5"), null);
  assert.deepEqual(readWeight("84,5", true), { amount: 84.5, unit: null });
  for (const junk of ["", "-84", "84.5.1", "eighty", "84 kg 2", "1,234.5"]) assert.equal(readWeight(junk, true), null, junk);
});

test("dates are read year first, or year last with dots, slashes or dashes, with any time after them", () => {
  assert.deepEqual(readDate("2026-01-05"), { yearFirst: true, year: 2026, first: 1, second: 5, time: null, utc: false });
  assert.deepEqual(readDate("2026/1/5 7:30 PM"), { yearFirst: true, year: 2026, first: 1, second: 5, time: "19:30:00", utc: false });
  assert.deepEqual(readDate("2024-02-06 07:30:00 -0800"), { yearFirst: true, year: 2024, first: 2, second: 6, time: "07:30:00", utc: false });
  assert.deepEqual(readDate("2023-10-16T05:19:20.000Z"), { yearFirst: true, year: 2023, first: 10, second: 16, time: "05:19:20", utc: true });
  assert.deepEqual(readDate("05.01.26"), { yearFirst: false, year: "26", first: 5, second: 1, time: null, utc: false });
  assert.deepEqual(readDate("13/04/2026, 06:15"), { yearFirst: false, year: "2026", first: 13, second: 4, time: "06:15:00", utc: false });
  for (const junk of ["Jan 5, 2026", "2026-01", "20260105", "2026-01-05 noonish", "5/1"]) assert.equal(readDate(junk), null, junk);
});

test("a day over 12 makes a file day-first, a second number over 12 month-first, and otherwise Baseline asks", () => {
  const order = texts => dateOrderOf(texts.map(text => ({ text, date: readDate(text) })));
  assert.deepEqual(order(["03/04/2026", "13/04/2026"]).order, "day-first");
  assert.equal(order(["03/04/2026", "13/04/2026"]).needed, false);
  assert.equal(order(["03/04/2026", "04/13/2026"]).order, "month-first");
  assert.equal(order(["2026-03-04", "05/05/2026"]).needed, false, "no date reads two ways");
  const unsure = order(["05/05/2026", "03/04/2026", "04/03/2026"]);
  assert.equal(unsure.needed, true);
  assert.equal(unsure.example.text, "03/04/2026");
});

test("a file whose dates read both ways asks instead of guessing, then reads them as answered", () => {
  const file = readCsv("Date,Weight (kg)\n03/04/2026,84.5\n03/05/2026,84.3\n12/05/2026,84.1\n");
  const unanswered = resolve(file);
  assert.equal(unanswered.ready, false);
  assert.deepEqual(unanswered.rows, []);
  assert.equal(unanswered.ask.dateOrder.text, "Is 03/04/2026 the 3rd of April or March 4th?");
  assert.equal(unanswered.ask.dateOrder.dayFirst, "the 3rd of April");
  assert.equal(unanswered.ask.dateOrder.monthFirst, "March 4th");
  assert.deepEqual(resolve(file, { dateOrder: "day-first" }).rows.map(row => row.date), ["2026-04-03", "2026-05-03", "2026-05-12"]);
  assert.deepEqual(resolve(file, { dateOrder: "month-first" }).rows.map(row => row.date), ["2026-03-04", "2026-03-05", "2026-12-05"].filter(date => date <= TODAY));
  assert.equal(resolve(file, { dateOrder: "month-first" }).rejected[0].reason, "Date after today");
  // A file settled by one date asks nothing.
  const settled = resolve(readCsv("Date,Weight (kg)\n13/04/2026,84.5\n03/04/2026,84.3\n"));
  assert.equal(settled.ask.dateOrder, null);
  assert.deepEqual(settled.rows.map(row => row.date), ["2026-04-03", "2026-04-13"]);
  // A file that goes both ways asks, and a date against the answer is turned down.
  const mixed = readCsv("Date,Weight (kg)\n13/04/2026,84.5\n03/04/2026,84.3\n04/14/2026,84.1\n");
  assert.equal(resolve(mixed).ready, false);
  const answered = resolve(mixed, { dateOrder: "day-first" });
  assert.deepEqual(answered.rows.map(row => row.date), ["2026-04-03", "2026-04-13"]);
  assert.deepEqual(answered.rejected.map(row => [row.place, row.date, row.reason]), [["Row 4", "04/14/2026", "Date not recognized"]]);
  assert.equal(resolve(readCsv("Date,Weight\n2026-02-30,84.5\n")).rejected[0].reason, "Date not recognized");
});

test("dates written as three two-digit numbers can be year first, and the reading whose dates sit closest wins", () => {
  const dated = (lines, options) => {
    const result = resolve(readCsv("Date,Weight\n" + lines.join("\n") + "\n"), options);
    return { asked: result.ask.dateOrder?.text ?? null, ready: result.ready, dates: result.rows.map(row => row.date) };
  };
  const daily = dates => dates.map(date => date + ",84.5");
  // yy-MM-dd, as some Japanese, Chinese, Korean and Swedish settings and many scales write it, with any separator and a time.
  for (const dates of [["26-01-05", "26-01-06", "26-01-07"], ["26/01/05", "26/01/06", "26/01/07"], ["26.01.05 07:30", "26.01.06 07:31", "26.01.07 07:29"]]) {
    assert.deepEqual(dated(daily(dates)), { asked: null, ready: true, dates: ["2026-01-05", "2026-01-06", "2026-01-07"] }, dates[0]);
  }
  // Day first, which would have asked, is settled the same way.
  assert.deepEqual(dated(daily(["05-01-26", "06-01-26", "07-01-26"])), { asked: null, ready: true, dates: ["2026-01-05", "2026-01-06", "2026-01-07"] });
  const days = [5, 6, 7, 8, 9].map(day => "2025-11-0" + day);
  assert.deepEqual(dated(daily(["25/11/05", "25/11/06", "25/11/07", "25/11/08", "25/11/09"])), { asked: null, ready: true, dates: days });
  assert.deepEqual(dated(daily(["11/05/25", "11/06/25", "11/07/25", "11/08/25", "11/09/25"])), { asked: null, ready: true, dates: days }, "month first");
  // A reading that puts a date after today isn't weighed: 26-12-01 isn't December 1st this year.
  assert.deepEqual(dated(daily(["26-12-01", "26-12-02"])).dates, ["2001-12-26", "2002-12-26"]);
  assert.deepEqual(dated(daily(["26-11-20", "26-11-23"])).dates, ["2026-11-20", "2026-11-23"]);
  // A tie keeps reading the year last: one date asks as before, and is read as answered.
  assert.deepEqual(dated(["05-06-07,84.5"]), { asked: "Is 05-06-07 the 5th of June or May 6th?", ready: false, dates: [] });
  assert.deepEqual(dated(["05-06-07,84.5"], { dateOrder: "day-first" }).dates, ["2007-06-05"]);
  assert.deepEqual(dated(["05-06-07,84.5"], { dateOrder: "month-first" }).dates, ["2007-05-06"]);
  assert.deepEqual(dated(daily(["01/01/01", "02/02/02"])), { asked: null, ready: true, dates: ["2001-01-01", "2002-02-02"] }, "every reading the same");
  // Four-digit years keep their reading, and the short dates are weighed among themselves.
  assert.deepEqual(dated(daily(["2026-01-03", "26-01-05", "26-01-06"])).dates, ["2026-01-03", "2026-01-05", "2026-01-06"]);
  assert.deepEqual(dated(daily(["03/01/2026", "26-01-05", "26-01-06"])).dates, ["2005-01-26", "2006-01-26", "2026-01-03"], "a year written last in full says the file writes it last");
  assert.deepEqual(dated(daily(["26-01-05", "6-01-06"])).dates, ["2005-01-26", "2006-01-06"], "a one-digit first number isn't a year");
  // One date that isn't real read year first (February 30th) rules that reading out.
  assert.deepEqual(dated(daily(["26-01-05", "26-01-06", "26-01-07", "26-02-30"])).dates, ["1930-02-26", "2005-01-26", "2006-01-26", "2007-01-26"]);
  // When no reading leaves every date real and no later than today, the dates are read as before.
  const result = resolve(readCsv("Date,Weight\n26-01-05,84.5\n31-04-31,84.2\n"));
  assert.deepEqual(result.rows.map(row => row.date), ["2005-01-26"]);
  assert.deepEqual(result.rejected.map(row => [row.date, row.reason]), [["31-04-31", "Date not recognized"]]);
  // More rows than a function takes arguments: the span is counted as it goes.
  const many = resolve(readCsv("Date,Weight (kg)\n" + Array.from({ length: 150_000 }, (_, index) => "26-01-0" + (5 + index % 3) + ",84.5").join("\n")));
  assert.deepEqual(many.rows.map(row => row.date), ["2026-01-05", "2026-01-06", "2026-01-07"]);
});

test("a time with an offset keeps the date written with it, and a time in UTC moves to the device's time zone", () => {
  const file = readCsv("Date,Weight (kg)\n2026-01-05 23:30:00 -0800,84.5\n2026-01-06T22:30:00Z,84.3\n");
  assert.deepEqual(resolve(file, { timeZone: "Asia/Tokyo" }).rows.map(row => row.date), ["2026-01-05", "2026-01-07"]);
  assert.deepEqual(resolve(file, { timeZone: "America/Los_Angeles" }).rows.map(row => row.date), ["2026-01-05", "2026-01-06"]);
  assert.deepEqual(resolve(file, { timeZone: "UTC" }).rows.map(row => row.date), ["2026-01-05", "2026-01-06"]);
});

test("a date in year 0000 is turned down, written so or moved there from UTC", () => {
  const file = readCsv("Date,Weight (kg)\n0000-06-01,84.5\n0001-01-01T03:00:00Z,84.3\n0001-01-02,84.1\n");
  const result = resolve(file, { timeZone: "America/Los_Angeles" });
  assert.deepEqual(result.rows.map(row => row.date), ["0001-01-02"]);
  assert.deepEqual(result.rejected.map(row => row.date), ["0000-06-01", "0001-01-01T03:00:00Z"]);
  // In UTC, the same time stays on Jan 1, 0001.
  assert.deepEqual(resolve(file, { timeZone: "UTC" }).rows.map(row => row.date), ["0001-01-01", "0001-01-02"]);
  // A year before 1000 keeps its leading zeros once moved.
  assert.deepEqual(resolve(readCsv("Date,Weight (kg)\n0999-05-01T12:00:00Z,84.5\n")).rows.map(row => row.date), ["0999-05-01"]);
});

test("a generic CSV in kg, lb or stones imports as kg", () => {
  const kg = resolve(readCsv("Date,Weight (kg),Note\n2026-01-05,84.5,after travel\n2026-01-06,84.25,\n"));
  assert.deepEqual(rowsOf(kg), [["2026-01-05", 84.5, "after travel"], ["2026-01-06", 84.25, null]]);
  assert.equal(kg.unit, "kg");
  assert.equal(kg.ask.unit, null, "the header says");
  // Semicolons, with a decimal comma and day-first dates.
  const pounds = resolve(readCsv("Date;Weight lbs\n13.01.2026;185,2\n05.01.2026;186\n"));
  assert.deepEqual(rowsOf(pounds), [["2026-01-05", lb(186), null], ["2026-01-13", lb(185.2), null]]);
  assert.equal(pounds.unit, "lb");
  const stones = resolve(readCsv("Date,Weight\n2026-01-05,13 st 5.2\n2026-01-06,13st 4lb\n"));
  assert.deepEqual(rowsOf(stones), [["2026-01-05", 84.91, null], ["2026-01-06", lb(13 * 14 + 4), null]]);
  assert.equal(stones.unit, "st");
  assert.equal(stones.ask.unit, null, "each weight says");
  // A unit column, row by row.
  const mixed = resolve(readCsv("Date,Weight,Unit\n2026-01-05,84.5,kg\n2026-01-06,186.0,lbs\n"));
  assert.deepEqual(rowsOf(mixed), [["2026-01-05", 84.5, null], ["2026-01-06", lb(186), null]]);
  assert.equal(mixed.unit, "mixed");
});

test("without a stated unit, Baseline guesses one for the user to confirm, and the answer wins", () => {
  const file = readCsv("Date,Weight\n2026-01-05,185.2\n2026-01-06,184.8\n");
  const guessed = resolve(file);
  assert.deepEqual(guessed.ask.unit, { guess: "lb", answer: null });
  assert.equal(guessed.ready, true, "the guess shows in the preview until the user changes it");
  assert.deepEqual(rowsOf(guessed)[0], ["2026-01-05", lb(185.2), null]);
  assert.deepEqual(rowsOf(resolve(file, { unit: "kg" }))[0], ["2026-01-05", 185.2, null]);
  // The log tells kilograms from pounds best; without one, the numbers and the account's unit do.
  assert.equal(guessUnit([120], { referenceKg: 118 }), "kg");
  assert.equal(guessUnit([120], { referenceKg: 55 }), "lb");
  assert.equal(guessUnit([70, 72, 71]), "kg");
  assert.equal(guessUnit([180, 182]), "lb");
  assert.equal(guessUnit([120]), "kg");
  assert.equal(guessUnit([120], { accountUnit: "lb" }), "lb");
  assert.equal(guessUnit([120], { accountUnit: "st" }), "lb");
  assert.equal(resolve(file, { log: [84, 85] }).ask.unit.guess, "lb");
  assert.equal(resolve(readCsv("Date,Weight\n2026-01-05,120\n"), { log: [118] }).ask.unit.guess, "kg");
});

test("rows that can't be imported say why, and the rest still import", () => {
  const result = resolve(readCsv([
    "Date,Weight (kg)", ",84.5", "someday,84.5", "2026-01-05,", "2026-01-06,heavy", "2026-01-07,0.05", "2026-01-08,2000.01",
    "2026-11-25,84.5", "2026-01-09,84.5", "2026-01-10,2000"
  ].join("\n")));
  assert.deepEqual(result.rejected.map(row => [row.place, row.date, row.weight, row.reason]), [
    ["Row 2", "", "84.5", "No date"],
    ["Row 3", "someday", "84.5", "Date not recognized"],
    ["Row 4", "2026-01-05", "", "No weight"],
    ["Row 5", "2026-01-06", "heavy", "Weight not recognized"],
    ["Row 6", "2026-01-07", "0.05", "Weight outside 0.1–2,000 kg"],
    ["Row 7", "2026-01-08", "2000.01", "Weight outside 0.1–2,000 kg"],
    ["Row 8", "2026-11-25", "84.5", "Date after today"]
  ]);
  assert.deepEqual(rowsOf(result), [["2026-01-09", 84.5, null], ["2026-01-10", 2000, null]]);
});

test("a day with several readings keeps its earliest, by time or else by the file's order", () => {
  const timed = resolve(readCsv("Date,Weight (kg),Note\n2026-01-05 21:10,85.9,evening\n2026-01-05 07:30,84.5,morning\n2026-01-05,86.0,no time\n2026-01-06 07:00,84.4,\n"));
  assert.deepEqual(rowsOf(timed), [["2026-01-05", 84.5, "morning"], ["2026-01-06", 84.4, null]]);
  assert.equal(timed.collapsed, 2);
  assert.equal(timed.collapsedDates, 1);
  assert.deepEqual(timed.warnings, ["1 date has more than one weigh-in. Baseline keeps the earliest of each day and leaves out the other 2."]);
  // Oldest first: the first of a day's rows is the earliest.
  assert.deepEqual(rowsOf(resolve(readCsv("Date,Weight (kg)\n2026-01-05,84.5\n2026-01-05,85.0\n2026-01-06,84.4\n"))), [["2026-01-05", 84.5, null], ["2026-01-06", 84.4, null]]);
  // Newest first, as many apps list them: the last of a day's rows is the earliest.
  const newest = resolve(readCsv("Date,Weight (kg)\n2026-01-06,84.4\n2026-01-05,85.0\n2026-01-05,84.5\n"));
  assert.deepEqual(rowsOf(newest), [["2026-01-05", 84.5, null], ["2026-01-06", 84.4, null]]);
  assert.deepEqual(newest.warnings, ["1 date has more than one weigh-in. Baseline keeps the earliest of each day and leaves out the other one."]);
});

test("in a comma file, a quoted weight with a decimal comma reads as a spreadsheet wrote it, and \"1,234\" still doesn't", () => {
  // Google Sheets and LibreOffice in a European language write the comma's cell in quotes.
  const sheets = resolve(readCsv('Date,Weight (kg)\n2026-01-05,"84,5"\n2026-01-06,"84,2"\n'));
  assert.deepEqual(rowsOf(sheets), [["2026-01-05", 84.5, null], ["2026-01-06", 84.2, null]]);
  assert.deepEqual(sheets.rejected, []);
  assert.deepEqual(rowsOf(resolve(readCsv('Date,Weight\n2026-01-05,"84,55 kg"\n2026-01-06,"13 st 2,5"\n'))), [["2026-01-05", 84.55, null], ["2026-01-06", lb(13 * 14 + 2.5), null]]);
  // A comma followed by three digits is a thousands separator, not a decimal comma.
  const thousands = resolve(readCsv('Date,Weight (kg)\n2026-01-05,"1,234"\n2026-01-06,84.5\n'));
  assert.deepEqual(thousands.rejected.map(row => [row.place, row.weight, row.reason]), [["Row 2", "1,234", "Weight not recognized"]]);
  assert.deepEqual(rowsOf(thousands), [["2026-01-06", 84.5, null]]);
  // Unquoted, the comma splits the row as before, so 84,5 is 84 with a stray field.
  assert.deepEqual(rowsOf(resolve(readCsv("Date,Weight (kg)\n2026-01-05,84,5\n"))), [["2026-01-05", 84, null]]);
  // Semicolon and tab files read any decimal comma, as before.
  assert.deepEqual(rowsOf(resolve(readCsv("Date;Weight (kg)\n2026-01-05;84,5\n2026-01-06;\"1,234\"\n"))), [["2026-01-05", 84.5, null], ["2026-01-06", 1.23, null]]);
  assert.deepEqual(rowsOf(resolve(readCsv("Date\tWeight (kg)\n2026-01-05\t84,25\n"))), [["2026-01-05", 84.25, null]]);
});

test("a comma file chosen with a semicolon file keeps its own rule for decimal commas", async () => {
  const files = [new File(['Date,Weight (kg)\n2026-01-05,"1,234"\n2026-01-06,"84,5"\n'], "a.csv"), new File(["Date;Weight (kg)\n2026-01-07;84,5\n2026-01-08;\"1,234\"\n"], "b.csv")];
  const result = resolve(await readImportFiles(files));
  assert.deepEqual(result.rejected.map(row => [row.place, row.reason]), [["a.csv, row 2", "Weight not recognized"]]);
  assert.deepEqual(rowsOf(result), [["2026-01-06", 84.5, null], ["2026-01-07", 84.5, null], ["2026-01-08", 1.23, null]]);
});

test("rows with only empty fields, as Excel writes at the end of a file, are left out, and rows keep the file's numbers", () => {
  const result = resolve(readCsv("Date,Weight (kg)\r\n2026-01-05,84.5\r\n,\r\n,\r\n"));
  assert.deepEqual(rowsOf(result), [["2026-01-05", 84.5, null]]);
  assert.deepEqual(result.rejected, []);
  const records = parseCsv('a,b\n , \n"",""\n1,\n;\n', ",");
  assert.deepEqual(records.map(record => [...record]), [["a", "b"], ["1", ""], [";"]]);
  assert.deepEqual(records.map(record => record.line), [1, 4, 5], "the line each record starts on, empty ones counted");
  // A row with a date and no weight still says so, under its own row number.
  const missing = resolve(readCsv("Date,Weight (kg)\n,\n2026-01-05,\n2026-01-06,84.5\n"));
  assert.deepEqual(missing.rejected.map(row => [row.place, row.reason]), [["Row 3", "No weight"]]);
});

test("with several files, each file's own order says which of a day's readings came first, whatever order they're chosen in", async () => {
  const csv = (name, text) => new File([text], name);
  const january = () => csv("jan.csv", "Date,Weight (kg)\n2026-01-30,85.2\n2026-01-31,85.0\n2026-02-01,84.9\n");
  const february = () => csv("feb.csv", "Date,Weight (kg)\n2026-02-01,86.0\n2026-02-02,84.7\n2026-02-03,84.6\n");
  for (const files of [[january(), february()], [february(), january()]]) {
    const result = resolve(await readImportFiles(files));
    assert.deepEqual(rowsOf(result).find(row => row[0] === "2026-02-01"), ["2026-02-01", 84.9, null], files.map(file => file.name).join(" + "));
    assert.equal(result.collapsed, 1);
  }
  // Newest first, each file is read from its end, and the earlier file still comes first.
  const janNewest = () => csv("jan.csv", "Date,Weight (kg)\n2026-02-01,84.9\n2026-01-31,85.0\n2026-01-30,85.2\n");
  const febNewest = () => csv("feb.csv", "Date,Weight (kg)\n2026-02-03,84.6\n2026-02-02,84.7\n2026-02-01,86.0\n");
  for (const files of [[janNewest(), febNewest()], [febNewest(), janNewest()]]) {
    assert.deepEqual(rowsOf(resolve(await readImportFiles(files))).find(row => row[0] === "2026-02-01"), ["2026-02-01", 84.9, null], files.map(file => file.name).join(" + "));
  }
  // A file listed newest first next to one listed oldest first: each keeps its own order.
  const sameDay = () => csv("b.csv", "Date,Weight (kg)\n2026-02-05,84.1\n2026-02-04,84.3\n2026-02-04,84.2\n");
  for (const files of [[january(), sameDay()], [sameDay(), january()]]) {
    assert.deepEqual(rowsOf(resolve(await readImportFiles(files))).find(row => row[0] === "2026-02-04"), ["2026-02-04", 84.2, null]);
  }
  // Files with the same dates go by name, and only the same name falls back to the order chosen.
  const named = (name, weight) => csv(name, "Date,Weight (kg)\n2026-03-01," + weight + "\n");
  for (const files of [[named("a.csv", 80), named("b.csv", 90)], [named("b.csv", 90), named("a.csv", 80)]]) {
    assert.deepEqual(rowsOf(resolve(await readImportFiles(files))), [["2026-03-01", 80, null]]);
  }
  // Two files that start on the same day: the one that ends earlier comes first.
  const short = () => csv("z.csv", "Date,Weight (kg)\n2026-03-01,80\n");
  const long = () => csv("a.csv", "Date,Weight (kg)\n2026-03-01,90\n2026-03-02,89\n");
  for (const files of [[short(), long()], [long(), short()]]) {
    assert.deepEqual(rowsOf(resolve(await readImportFiles(files)))[0], ["2026-03-01", 80, null]);
  }
  // Readings with times are still compared by their times.
  const morning = () => csv("m.csv", "Date,Time,Weight (kg)\n2026-02-01,07:00,84.0\n");
  const evening = () => csv("e.csv", "Date,Time,Weight (kg)\n2026-01-31,08:00,85.0\n2026-02-01,21:00,85.5\n");
  for (const files of [[morning(), evening()], [evening(), morning()]]) {
    assert.deepEqual(rowsOf(resolve(await readImportFiles(files))).find(row => row[0] === "2026-02-01"), ["2026-02-01", 84, null]);
  }
});

test("notes are cleaned and cut to 100 characters, and the preview says so", () => {
  const long = "x".repeat(120);
  const result = resolve(readCsv('Date,Weight (kg),Comment\n2026-01-05,84.5,"two\nlines  here"\n2026-01-06,84.4,' + long + "\n2026-01-07,84.3,   \n"));
  assert.deepEqual(result.rows.map(row => row.note), ["two lines here", "x".repeat(100), null]);
  assert.deepEqual(result.warnings, ["1 note is longer than 100 characters, so it’s cut to fit."]);
});

test("Baseline's JSON export imports into an empty log as the same weigh-ins, notes and sources", async () => {
  const log = normalizeState({
    started: true, units: { weight: "st", height: "cm" }, height: 178, goal: { weight: 75, startDate: "2026-01-01", startWeight: 85, rate: null, milestones: 10 },
    entries: [
      { date: "2026-01-01", weight: 85, note: null, source: "apple-health" },
      { date: "2026-01-02", weight: 84.91, note: "=1+1, a formula-looking note" },
      { date: "2026-01-03", weight: 84.37, note: "says \"hi\", then 🙂 left" }
    ],
    waists: [{ date: "2026-01-02", waist: 86.61 }]
  });
  const file = await readImportFiles([new File([exportJson(log, NOW)], "baseline-export-2026-11-24.json")]);
  assert.equal(file.source, "baseline");
  const result = resolve(file);
  assert.deepEqual(result.ask, { dateOrder: null, unit: null });
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.restore.waists, log.waists);
  assert.deepEqual(roundTrip(result.rows, normalizeState({})).entries, log.entries);
});

// Exports `log` as Baseline does, and reads it back as the page does.
const exported = async (log, name = "baseline-export-2026-11-24.json") => readImportFiles([new File([exportJson(normalizeState(log), NOW)], name)]);
// Sends the changes as the app does, checked as the server checks them, and
// applies them as the store does.
const restoreInto = (log, changes) => applyOps(log, changes.map(change => {
  const checked = parseOp(change, NOW);
  assert.ok(checked, "the server takes " + change.op);
  return checked;
}));

test("Baseline's JSON export restores its height and goal into a log that has neither, exactly as exported", async () => {
  const log = normalizeState({
    started: true, units: { weight: "lb", height: "ft" }, height: 178.5, sex: "female",
    goal: { weight: 75.25, startDate: "2026-11-01", startWeight: 84.91, rate: .456, milestones: 7 },
    reminder: { hour: 8, timeZone: "Europe/London", devices: ["https://push.example/device"] },
    entries: [{ date: "2026-11-01", weight: 84.91, note: null }],
    waists: [{ date: "2026-11-02", waist: 86.61 }]
  });
  const file = await exported(log);
  assert.deepEqual(file.restore, { heightCm: 178.5, goal: log.goal, goalRateLeftOut: null, waists: log.waists, sex: "female", pastGoals: [] });
  const result = resolve(file);
  assert.deepEqual(result.restore, file.restore);
  // The warning names only what isn't restored.
  assert.deepEqual(result.warnings, ["The file also has a reminder, which isn’t imported."]);

  const empty = normalizeState({ started: true });
  const changes = restoreChanges(result.restore, empty);
  assert.deepEqual(changes, [{ op: "set-height", height: 178.5 }, { op: "set-goal", goal: log.goal }]);
  const restored = restoreInto(empty, changes);
  assert.equal(restored.height, log.height);
  assert.deepEqual(restored.goal, log.goal);

  // A goal without a target rate comes back without one.
  const noRate = await exported({ ...log, goal: { ...log.goal, rate: null } });
  assert.equal(noRate.restore.goal.rate, null);
  assert.deepEqual(restoreInto(empty, restoreChanges(resolve(noRate).restore, empty)).goal, { ...log.goal, rate: null });

  // A reminder on its own is named alone.
  const reminderOnly = await exported({ ...log, waists: [] });
  assert.deepEqual(reminderOnly.warnings, ["The file also has a reminder, which isn’t imported."]);
  // A file with nothing more has no warning and nothing to restore.
  const bare = await exported({ entries: log.entries });
  assert.equal(bare.restore, null);
  assert.deepEqual(resolve(bare).warnings, []);
  assert.equal(resolve(bare).restore, null);
});

test("a height or goal the log already has is kept, and only what it lacks is restored", async () => {
  const goal = { weight: 75, startDate: "2026-11-01", startWeight: 85, rate: .5, milestones: 10 };
  const restore = resolve(await exported({ height: 178, goal, entries: [] })).restore;
  const own = { weight: 70, startDate: "2026-10-01", startWeight: 80, rate: null, milestones: 5 };
  assert.deepEqual(restoreChanges(restore, normalizeState({ height: 165, goal: own })), []);
  assert.deepEqual(restoreChanges(restore, normalizeState({ height: 165 })), [{ op: "set-goal", goal: { ...goal, stay: null, stayRange: null } }]);
  assert.deepEqual(restoreChanges(restore, normalizeState({ goal: own })), [{ op: "set-height", height: 178 }]);
  assert.deepEqual(restoreChanges(null, normalizeState({})), []);
});

test("a goal whose target rate is over today's cap is restored without it, which the server takes", async () => {
  // 1.5 kg a week was allowed before the cap, which for a start of 85 kg is 1.275.
  const goal = { weight: 75, startDate: "2026-11-01", startWeight: 85, rate: 1.5, milestones: 10 };
  assert.equal(parseOp({ op: "set-goal", goal }, NOW), null, "the server turns the goal down as it is");
  const file = await exported({ goal, entries: [] });
  assert.deepEqual(file.restore, { heightCm: null, goal: { ...goal, rate: null, stay: null, stayRange: null }, goalRateLeftOut: 1.5, waists: [], sex: null, pastGoals: [] });
  const result = resolve(file);
  assert.equal(result.restore.goalRateLeftOut, 1.5);
  const empty = normalizeState({ started: true });
  assert.deepEqual(restoreInto(empty, restoreChanges(result.restore, empty)).goal, { ...goal, rate: null, stay: null, stayRange: null });
});

test("a height or goal the server would turn down is left out with a warning, and the weigh-ins still import", async () => {
  const goal = { weightKg: 75, startDate: "2026-11-01", startWeightKg: 85, rateKgPerWeek: .5, milestones: 10 };
  const exportOf = (fields, name = "x.json") => new File([JSON.stringify({ format: "baseline-export", version: 1, entries: [{ date: "2026-11-02", weightKg: 84.5, note: null, source: null }], ...fields })], name);
  const read = async fields => readImportFiles([exportOf(fields)]);
  const badHeight = "The file’s height isn’t one Baseline can save, so it isn’t restored.";
  const badGoal = "The file’s goal isn’t one Baseline can save, so it isn’t restored.";
  for (const heightCm of [0, 400.1, -5, "178", Number.MAX_VALUE]) {
    const file = await read({ heightCm, goal });
    assert.equal(file.restore.heightCm, null, String(heightCm));
    assert.ok(file.restore.goal, String(heightCm));
    assert.deepEqual(file.warnings, [badHeight], String(heightCm));
  }
  for (const wrong of [
    { weightKg: 0 }, { weightKg: 2000.5 }, { startWeightKg: "85" }, { startWeightKg: null }, { startDate: "2026-02-30" }, { startDate: "Nov 1" },
    { milestones: 0 }, { milestones: 21 }, { milestones: 2.5 }, { rateKgPerWeek: 0 }, { rateKgPerWeek: 5.5 }, { rateKgPerWeek: "fast" }
  ]) {
    const file = await read({ heightCm: 178, goal: { ...goal, ...wrong } });
    assert.deepEqual(file.restore, { heightCm: 178, goal: null, goalRateLeftOut: null, waists: [], sex: null, pastGoals: [] }, JSON.stringify(wrong));
    assert.deepEqual(file.warnings, [badGoal], JSON.stringify(wrong));
  }
  const neither = await read({ heightCm: 0, goal: { ...goal, milestones: 0 } });
  assert.equal(neither.restore, null);
  assert.deepEqual(neither.warnings, [badHeight, badGoal]);
  assert.equal(resolve(neither).rows.length, 1);
  // A goal that starts after today can't be saved yet.
  const later = resolve(await read({ heightCm: 178, goal: { ...goal, startDate: "2026-11-25" } }));
  assert.deepEqual(later.restore, { heightCm: 178, goal: null, goalRateLeftOut: null, waists: [], sex: null, pastGoals: [] });
  assert.deepEqual(later.warnings, ["The file’s goal starts after today, so it isn’t restored."]);
  const onlyLater = resolve(await read({ goal: { ...goal, startDate: "2026-11-25" } }));
  assert.equal(onlyLater.restore, null);
  // Today's goal is fine.
  assert.equal(resolve(await read({ goal: { ...goal, startDate: TODAY } })).restore.goal.startDate, TODAY);
});

test("Baseline's JSON export restores what happens once the goal is reached, and an older export without it restores none", async () => {
  const empty = normalizeState({ started: true });
  const goal = { weight: 75.25, startDate: "2026-11-01", startWeight: 84.91, rate: .456, milestones: 7 };
  for (const stay of [{ stay: "at", stayRange: null }, { stay: "around", stayRange: 1.37 }, { stay: "beyond", stayRange: null }]) {
    const log = normalizeState({ started: true, goal: { ...goal, ...stay }, entries: [{ date: "2026-11-01", weight: 84.91 }] });
    const file = await exported(log);
    assert.deepEqual(file.restore.goal, { ...goal, ...stay }, stay.stay);
    const changes = restoreChanges(resolve(file).restore, empty);
    assert.deepEqual(changes, [{ op: "set-goal", goal: { ...goal, ...stay } }], stay.stay);
    // The server takes the change as it is.
    assert.deepEqual(parseOp(JSON.parse(JSON.stringify(changes[0])), NOW), changes[0], stay.stay);
    assert.deepEqual(restoreInto(empty, changes).goal, { ...goal, ...stay }, stay.stay);
  }
  // An export made before the choice has neither field.
  const older = { weightKg: 75, startDate: "2026-11-01", startWeightKg: 85, rateKgPerWeek: .5, milestones: 10 };
  const file = await readImportFiles([new File([JSON.stringify({ format: "baseline-export", version: 1, entries: [{ date: "2026-11-02", weightKg: 84.5, note: null, source: null }], goal: older })], "x.json")]);
  assert.deepEqual(file.warnings, []);
  assert.deepEqual(file.restore.goal, { weight: 75, startDate: "2026-11-01", startWeight: 85, rate: .5, milestones: 10, stay: null, stayRange: null });
  assert.equal(restoreInto(empty, restoreChanges(resolve(file).restore, empty)).goal.stay, null);
});

test("an after-goal choice the server would turn down leaves the goal out with a warning", async () => {
  const goal = { weightKg: 75, startDate: "2026-11-01", startWeightKg: 85, rateKgPerWeek: .5, milestones: 10 };
  const read = async fields => readImportFiles([new File([JSON.stringify({ format: "baseline-export", version: 1, entries: [{ date: "2026-11-02", weightKg: 84.5, note: null, source: null }], ...fields })], "x.json")]);
  for (const wrong of [
    { stay: "below" }, { stay: "" }, { stay: 1 }, { stay: "around", stayRangeKg: .19 }, { stay: "around", stayRangeKg: 5.01 }, { stay: "around", stayRangeKg: "1" },
    { stay: "at", stayRangeKg: 1 }, { stayRangeKg: 1 }, { stay: "beyond", weightKg: 85 }
  ]) {
    const file = await read({ heightCm: 178, goal: { ...goal, ...wrong } });
    assert.equal(file.restore.goal, null, JSON.stringify(wrong));
    assert.deepEqual(file.warnings, ["The file’s goal isn’t one Baseline can save, so it isn’t restored."], JSON.stringify(wrong));
    assert.equal(parseOp({ op: "set-goal", goal: { weight: goal.weightKg, startDate: goal.startDate, startWeight: goal.startWeightKg, milestones: 10, stay: null, stayRange: null,
      ...wrong.weightKg && { weight: wrong.weightKg }, ...("stay" in wrong) && { stay: wrong.stay }, ...("stayRangeKg" in wrong) && { stayRange: wrong.stayRangeKg } } }, NOW), null, "the server turns it down too: " + JSON.stringify(wrong));
  }
  // "around" without a range is restored, and the app fills the default range.
  const around = await read({ goal: { ...goal, stay: "around", stayRangeKg: null } });
  assert.equal(around.restore.goal.stay, "around");
  assert.equal(around.restore.goal.stayRange, null);
  assert.equal(normalizeState({ goal: around.restore.goal }).goal.stayRange, 1);
});

test("two Baseline exports chosen together restore no height, goal or waists, and say to import one", async () => {
  const goal = { weight: 75, startDate: "2026-11-01", startWeight: 85, rate: null, milestones: 10 };
  const first = new File([exportJson(normalizeState({ height: 178, goal, entries: [{ date: "2026-11-01", weight: 85 }] }), NOW)], "a.json");
  const second = new File([exportJson(normalizeState({ height: 180, entries: [{ date: "2026-11-02", weight: 84.5 }] }), NOW)], "b.json");
  const file = await readImportFiles([first, second]);
  assert.equal(file.restore, null);
  assert.deepEqual(file.warnings, ["A height, a goal, waist measurements and past goals are restored only from one export at a time. To restore them, import one file on its own."]);
  const result = resolve(file);
  assert.equal(result.restore, null);
  assert.deepEqual(result.rows.map(row => row.date), ["2026-11-01", "2026-11-02"]);
  // Two exports with neither have no such warning.
  const plain = await readImportFiles([new File([exportJson(normalizeState({ entries: [] }), NOW)], "c.json"), new File([exportJson(normalizeState({ entries: [] }), NOW)], "d.json")]);
  assert.deepEqual(plain.warnings, []);
  // Other files have nothing to restore.
  assert.equal(resolve(await readImportFiles([new File(["date,weight\n2026-11-01,84.5\n"], "w.csv")])).restore, null);
});

test("Baseline's JSON export restores its waist measurements and body fat formula into a log that has none, exactly as exported", async () => {
  const log = normalizeState({
    started: true, sex: "male",
    entries: [{ date: "2026-11-01", weight: 84.91, note: null }],
    waists: [{ date: "2026-10-01", waist: 90.17 }, { date: "2026-11-02", waist: 86.61 }, { date: TODAY, waist: 86 }]
  });
  const file = await exported(log);
  assert.deepEqual(file.restore, { heightCm: null, goal: null, goalRateLeftOut: null, waists: log.waists, sex: "male", pastGoals: [] });
  assert.deepEqual(file.warnings, []);
  const result = resolve(file);
  assert.deepEqual(result.restore.waists, log.waists);

  // Into an empty log every waist is fresh, and the formula comes with them.
  const empty = normalizeState({ started: true });
  const { fresh, kept, sex } = waistRestore(result.restore, empty);
  assert.deepEqual(fresh, log.waists);
  assert.deepEqual(kept, []);
  assert.equal(sex, "male");
  // Each part is one the server takes, as the app sends it.
  const parts = waistImportParts(fresh, sex, MAX_MERGE_WAISTS);
  assert.deepEqual(parts, [{ waists: log.waists, sex: "male" }]);
  const batch = "0b6f3c1e-2a4d-4c3b-9e1f-7a8b9c0d1e2f";
  for (const part of parts) {
    assert.deepEqual(parseOp(JSON.parse(JSON.stringify({ op: "merge-waists", batch, source: "baseline", ...part })), NOW),
      { op: "merge-waists", batch, source: "baseline", waists: part.waists, sex: "male" });
  }

  // A file whose weigh-ins are all in the log still restores its waists.
  const inLog = normalizeState({ started: true, entries: log.entries });
  assert.equal(previewImport(result.rows, inLog.entries).fresh.length, 0);
  assert.equal(waistRestore(result.restore, inLog).fresh.length, 3);
});

test("a waist the log already has is never sent, and the log's formula is never replaced", async () => {
  const restore = resolve(await exported({ sex: "female", entries: [], waists: [{ date: "2026-11-01", waist: 80 }, { date: "2026-11-02", waist: 81 }] })).restore;
  const own = normalizeState({ sex: "male", waists: [{ date: "2026-11-01", waist: 95 }] });
  assert.deepEqual(waistRestore(restore, own), { fresh: [{ date: "2026-11-02", waist: 81 }], kept: [{ date: "2026-11-01", waist: 80 }], sex: null });
  // The formula comes only with a waist that goes in.
  const all = normalizeState({ waists: [{ date: "2026-11-01", waist: 95 }, { date: "2026-11-02", waist: 96 }] });
  assert.deepEqual(waistRestore(restore, all), { fresh: [], kept: restore.waists, sex: null });
  assert.equal(waistRestore(restore, normalizeState({})).sex, "female");
  assert.deepEqual(waistRestore(null, normalizeState({})), { fresh: [], kept: [], sex: null });
  // Without a formula, the parts leave it out, and the server takes them.
  assert.deepEqual(waistImportParts([{ date: "2026-11-02", waist: 81 }], null, 10), [{ waists: [{ date: "2026-11-02", waist: 81 }] }]);
  // A large set goes in parts of the size given.
  const many = Array.from({ length: 5 }, (_, index) => ({ date: "2026-11-0" + (index + 1), waist: 80 + index }));
  assert.deepEqual(waistImportParts(many, "male", 2).map(part => [part.waists.length, part.sex]), [[2, "male"], [2, "male"], [1, "male"]]);
});

test("waists and a formula the server would turn down, or dated after today, are left out with a warning", async () => {
  const exportOf = fields => new File([JSON.stringify({ format: "baseline-export", version: 1, entries: [{ date: "2026-11-02", weightKg: 84.5, note: null, source: null }], ...fields })], "x.json");
  const read = async fields => readImportFiles([exportOf(fields)]);
  const file = await read({ sex: "male", waists: [
    { date: "2026-11-01", waistCm: 86.614 }, { date: "2026-02-30", waistCm: 86 }, { date: "2026-11-03", waistCm: 9.9 }, { date: "2026-11-04", waistCm: 400.5 },
    { date: "2026-11-05", waistCm: "86" }, { date: "2026-11-06" }, null, { date: "2026-11-01", waistCm: 99 }, { date: "2026-10-01", waistCm: 85 }
  ] });
  // Oldest first, to 0.01 cm, a date's first kept.
  assert.deepEqual(file.restore.waists, [{ date: "2026-10-01", waist: 85 }, { date: "2026-11-01", waist: 86.61 }]);
  assert.deepEqual(file.warnings, ["7 waist measurements in the file aren’t ones Baseline can save, so they aren’t restored."]);
  const one = await read({ sex: "male", waists: [{ date: "2026-11-01", waistCm: 86 }, { date: "2026-11-02", waistCm: 4 }] });
  assert.deepEqual(one.warnings, ["1 waist measurement in the file isn’t one Baseline can save, so it isn’t restored."]);
  // A formula Baseline doesn't know is left out; the waists still come.
  const badSex = await read({ sex: "other", waists: [{ date: "2026-11-01", waistCm: 86 }] });
  assert.equal(badSex.restore.sex, null);
  assert.equal(badSex.restore.waists.length, 1);
  assert.deepEqual(badSex.warnings, ["The file’s body fat formula isn’t one Baseline knows, so it isn’t restored."]);
  // Waists dated after today are left out, and today's is fine.
  const later = resolve(await read({ sex: "female", waists: [{ date: TODAY, waistCm: 80 }, { date: "2026-11-25", waistCm: 81 }, { date: "2026-12-01", waistCm: 82 }] }));
  assert.deepEqual(later.restore.waists, [{ date: TODAY, waist: 80 }]);
  assert.deepEqual(later.warnings, ["2 waist measurements are dated after today, so they aren’t restored."]);
  const onlyLater = resolve(await read({ waists: [{ date: "2026-11-25", waistCm: 81 }] }));
  assert.equal(onlyLater.restore, null);
  assert.deepEqual(onlyLater.warnings, ["1 waist measurement is dated after today, so it isn’t restored."]);
  // None at all, or nothing valid, restores nothing.
  assert.equal((await read({ waists: [] })).restore, null);
  assert.equal((await read({ sex: "male", waists: [{ date: "x", waistCm: 86 }] })).restore, null);
});

test("Baseline's CSV export imports into an empty log as the same weigh-ins and notes", async () => {
  const log = normalizeState({ entries: [
    { date: "2026-01-01", weight: 85, note: null },
    { date: "2026-01-02", weight: 84.91, note: "=HYPERLINK(\"http://evil.test\")" },
    { date: "2026-01-03", weight: 84.37, note: "-2 after a run, then 🙂" },
    { date: "2026-01-04", weight: 84.2, note: "says \"hi\", ok" }
  ] });
  for (const unit of ["kg", "lb", "st"]) {
    const file = await readImportFiles([new File([weighInsCsv(log, unit)], "baseline-weigh-ins-2026-11-24.csv")]);
    assert.equal(file.source, "baseline", unit);
    const result = resolve(file);
    assert.deepEqual(result.ask, { dateOrder: null, unit: null }, unit);
    // The CSV doesn't say where each weigh-in came from, so they take the import's source.
    assert.deepEqual(roundTrip(result.rows, normalizeState({})).entries, log.entries.map(entry => ({ ...entry, source: "baseline" })), unit);
  }
  // An export from when the average covered 14 days names its last column for that.
  const older = weighInsCsv(log, "lb").replace("average_10d_kg", "average_14d_kg");
  assert.ok(older.includes("average_14d_kg"));
  const file = await readImportFiles([new File([older], "baseline-weigh-ins-2026-11-20.csv")]);
  assert.equal(file.source, "baseline");
  assert.deepEqual(roundTrip(resolve(file).rows, normalizeState({})).entries, log.entries.map(entry => ({ ...entry, source: "baseline" })));
});

// Sends rows as the app does (importParts, then parseOp as the server checks
// them), and adds them to `log` as the store does: only on dates it doesn't have.
function roundTrip(rows, log) {
  let entries = [...log.entries];
  for (const part of importParts(rows, MAX_MERGE_ENTRIES)) {
    const change = parseOp({ op: "merge-import", batch: "0b6f3c1e-2a4d-4c3b-9e1f-7a8b9c0d1e2f", source: "baseline", entries: part }, NOW);
    assert.ok(change, "the server takes it");
    const have = new Set(entries.map(entry => entry.date));
    entries = [...entries, ...change.entries.filter(entry => !have.has(entry.date)).map(({ source, ...entry }) => source ? { ...entry, source } : entry)];
  }
  return normalizeState({ ...log, entries });
}

test("Apple Health's export streams through the scanner, keeping only weigh-ins", async () => {
  let progress = 0;
  const file = await readImportFile(await fileOf("apple-health-export.xml"), { onProgress: ({ read, total }) => { progress = read / total; } });
  assert.equal(file.source, "apple-health");
  assert.equal(progress, 1);
  assert.deepEqual(file.readings.map(reading => [reading.date, reading.weight, reading.unit]), [
    ["2026-01-05 07:30:00 -0800", "185.2", "lb"],
    ["2026-01-05 21:12:00 -0800", "186.9", "lb"],
    ["2026-01-06 23:40:00 -0800", "185.0", "lb"],
    ["2026-01-07 06:58:00 -0800", "184.6", "lb"],
    ["2026-01-09 07:05:00 +0100", "83.6", "kg"],
    ["2026-01-09 06:50:00 -0800", "184.1", "lb"],
    ["2026-01-10 07:00:00 -0800", "4410", "lb"]
  ], "no BMI, lean body mass or other record");
  const result = resolve(file);
  assert.deepEqual(result.ask, { dateOrder: null, unit: null });
  assert.deepEqual(rowsOf(result), [
    ["2026-01-05", lb(185.2), null],
    ["2026-01-06", lb(185), null],
    ["2026-01-07", lb(184.6), null],
    ["2026-01-09", lb(184.1), null]
  ]);
  assert.equal(result.unit, "lb");
  assert.equal(result.collapsed, 2);
  assert.deepEqual(result.rejected.map(row => [row.place, row.reason]), [["Record 7", "Weight outside 0.1–2,000 kg"]]);
});

test("a weigh-in cut off between two pieces of the stream is read once, wherever the cut falls", async () => {
  const text = (await fixture("apple-health-export.xml")).toString("utf8");
  const whole = appleHealthScanner();
  whole.push(text);
  const expected = whole.end();
  assert.equal(expected.length, 7);
  for (let cut = 1; cut < text.length; cut += 7) {
    const scanner = appleHealthScanner();
    scanner.push(text.slice(0, cut));
    scanner.push(text.slice(cut));
    assert.deepEqual(scanner.end(), expected, "cut at " + cut);
  }
  // In many small pieces too.
  const pieces = appleHealthScanner();
  for (let start = 0; start < text.length; start += 13) pieces.push(text.slice(start, start + 13));
  assert.deepEqual(pieces.end(), expected);
});

test("a large Apple Health export never holds more than a piece and a tag", async () => {
  const record = (index, value) => ' <Record type="HKQuantityTypeIdentifierHeartRate" sourceName="Watch" unit="count/min" startDate="2025-01-01 07:00:00 -0800" endDate="2025-01-01 07:00:00 -0800" value="' + value + '"/>\n' +
    (index % 50 ? "" : ' <Record type="HKQuantityTypeIdentifierBodyMass" sourceName="Scale" unit="kg" startDate="2025-' + String(1 + index % 12).padStart(2, "0") + "-" + String(1 + index % 28).padStart(2, "0") + ' 07:00:00 +0000" endDate="x" value="80.5"/>\n');
  const head = '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE HealthData [\n]>\n<HealthData locale="en_GB">\n';
  const body = Array.from({ length: 40_000 }, (_, index) => record(index, 60 + index % 40)).join("");
  const file = await readImportFile(new File([head, body, "</HealthData>\n"], "export.xml"));
  assert.equal(file.readings.length, 800);
  const dates = new Set(Array.from({ length: 800 }, (_, step) => step * 50).map(index => "2025-" + String(1 + index % 12).padStart(2, "0") + "-" + String(1 + index % 28).padStart(2, "0")));
  assert.deepEqual(resolve(file).rows.map(row => row.date), [...dates].sort());
});

// A zip of `files`, each { name, data, method = 8, flags = 0, stored }, laid
// out as PKWARE's APPNOTE.TXT has it: deflated (method 8) or stored as it is
// (0), with `stored` standing in for the bytes that would be written.
// `descriptor` puts the sizes after each file's bytes, as a zip written as a
// stream does; `zip64` writes every size and offset in ZIP64's extra fields
// and end records, as a zip over 4 GB has them; `comment` ends the zip.
const CRC_TABLE = Array.from({ length: 256 }, (_, byte) => {
  for (let bit = 0; bit < 8; bit++) byte = byte & 1 ? 0xedb88320 ^ byte >>> 1 : byte >>> 1;
  return byte >>> 0;
});
const crc32 = bytes => ~bytes.reduce((crc, byte) => CRC_TABLE[(crc ^ byte) & 0xff] ^ crc >>> 8, ~0) >>> 0;
const u16 = value => { const bytes = Buffer.alloc(2); bytes.writeUInt16LE(value); return bytes; };
const u32 = value => { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(value >>> 0); return bytes; };
const u64 = value => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(BigInt(value)); return bytes; };
function zipOf(files, { descriptor = false, zip64 = false, comment = "" } = {}) {
  const FULL = 0xffffffff;
  const out = [];
  const central = [];
  let offset = 0;
  const add = bytes => { out.push(bytes); offset += bytes.length; };
  for (const { name, data, method = 8, flags = 0, stored } of files) {
    const raw = Buffer.from(data);
    const packed = stored ? Buffer.from(stored) : method === 8 ? deflateRawSync(raw) : raw;
    const crc = crc32(raw);
    const nameBytes = Buffer.from(name);
    const bits = flags | 0x800 | (descriptor ? 8 : 0);
    const at = offset;
    const localExtra = zip64 ? Buffer.concat([u16(1), u16(16), u64(descriptor ? 0 : raw.length), u64(descriptor ? 0 : packed.length)]) : Buffer.alloc(0);
    add(Buffer.concat([
      u32(0x04034b50), u16(zip64 ? 45 : 20), u16(bits), u16(method), u16(0), u16(0x5c2a),
      u32(descriptor ? 0 : crc), u32(zip64 ? FULL : descriptor ? 0 : packed.length), u32(zip64 ? FULL : descriptor ? 0 : raw.length),
      u16(nameBytes.length), u16(localExtra.length), nameBytes, localExtra
    ]));
    add(packed);
    if (descriptor) add(Buffer.concat([u32(0x08074b50), u32(crc), ...zip64 ? [u64(packed.length), u64(raw.length)] : [u32(packed.length), u32(raw.length)]]));
    const extra = zip64 ? Buffer.concat([u16(1), u16(24), u64(raw.length), u64(packed.length), u64(at)]) : Buffer.alloc(0);
    central.push(Buffer.concat([
      u32(0x02014b50), u16(0x031e), u16(zip64 ? 45 : 20), u16(bits), u16(method), u16(0), u16(0x5c2a), u32(crc),
      u32(zip64 ? FULL : packed.length), u32(zip64 ? FULL : raw.length), u16(nameBytes.length), u16(extra.length), u16(0),
      u16(0), u16(0), u32(0), u32(zip64 ? FULL : at), nameBytes, extra
    ]));
  }
  const directoryAt = offset;
  const directory = Buffer.concat(central);
  add(directory);
  if (zip64) {
    const record = offset;
    add(Buffer.concat([u32(0x06064b50), u64(44), u16(0x031e), u16(45), u32(0), u32(0), u64(files.length), u64(files.length), u64(directory.length), u64(directoryAt)]));
    add(Buffer.concat([u32(0x07064b50), u32(0), u64(record), u32(1)]));
  }
  const commentBytes = Buffer.from(comment);
  add(Buffer.concat([
    u32(0x06054b50), u16(0), u16(0), u16(zip64 ? 0xffff : files.length), u16(zip64 ? 0xffff : files.length),
    u32(zip64 ? FULL : directory.length), u32(zip64 ? FULL : directoryAt), u16(commentBytes.length), commentBytes
  ]));
  return Buffer.concat(out);
}

const healthReadings = async () => {
  const scanner = appleHealthScanner();
  scanner.push((await fixture("apple-health-export.xml")).toString("utf8"));
  return scanner.end();
};

test("Apple Health's export.zip is read as Health makes it, with no need to unzip it first", async () => {
  // Made with Info-ZIP's zip -r from a folder laid out as Health's export is:
  // apple_health_export/ with export.xml, export_cda.xml and workout-routes/.
  let progress = 0;
  const file = await readImportFile(await fileOf("apple-health-export.zip"), { onProgress: ({ read, total }) => { progress = read / total; } });
  assert.equal(file.source, "apple-health");
  assert.equal(progress, 1);
  assert.deepEqual(file.readings, await healthReadings(), "the same weigh-ins as the export.xml inside it");
  assert.equal(resolve(file).rows.length, 4);
});

test("a zip written as a stream, with ZIP64, stored without compression or with a comment reads the same", async () => {
  const xml = await fixture("apple-health-export.xml");
  const expected = await healthReadings();
  const layout = method => [
    { name: "apple_health_export/", data: "", method: 0 },
    { name: "apple_health_export/export_cda.xml", data: '<?xml version="1.0"?>\n<ClinicalDocument xmlns="urn:hl7-org:v3"/>\n' },
    { name: "apple_health_export/export.xml", data: xml, method },
    { name: "apple_health_export/workout-routes/route_2026-01-07_6.30am.gpx", data: '<gpx version="1.1"/>\n' }
  ];
  for (const [label, files, options] of [
    ["deflated", layout(8), {}],
    ["as a stream", layout(8), { descriptor: true }],
    ["ZIP64", layout(8), { zip64: true }],
    ["ZIP64 as a stream", layout(8), { zip64: true, descriptor: true }],
    ["stored", layout(0), {}],
    ["with a comment", layout(8), { comment: "PK\u0005\u0006 looks like an end record, but isn't one" }]
  ]) {
    const file = await readImportFile(new File([zipOf(files, options)], "export.zip"));
    assert.deepEqual(file.readings, expected, label);
  }
  // A zip is known by its first bytes as well as its name.
  assert.deepEqual((await readImportFile(new File([zipOf(layout(8))], "download"))).readings, expected);
});

test("in a zip, Health's export can have another name, but never the clinical file's or a Mac's copy", async () => {
  // Health names the files in the phone's language, so the largest XML file
  // beside the clinical one is the export.
  const xml = await fixture("apple-health-export.xml");
  const zip = zipOf([
    { name: "__MACOSX/apple_health_export/._Exporteren.xml", data: "x".repeat(20_000) },
    { name: "apple_health_export/._Exporteren.xml", data: "x".repeat(20_000) },
    { name: "apple_health_export/Exporteren_cda.xml", data: '<?xml version="1.0"?>\n<ClinicalDocument xmlns="urn:hl7-org:v3">' + " ".repeat(20_000) + "</ClinicalDocument>" },
    { name: "apple_health_export/clinical-records/large.xml", data: "x".repeat(20_000) },
    { name: "apple_health_export/Exporteren.xml", data: xml },
    { name: "apple_health_export/notes.xml", data: '<?xml version="1.0"?>\n<notes/>' }
  ]);
  assert.deepEqual((await readImportFile(new File([zip], "export.zip"))).readings, await healthReadings());
  // export.xml by name comes first, however large the others are.
  const named = zipOf([{ name: "big.xml", data: "<a>" + " ".repeat(20_000) + "</a>" }, { name: "export.xml", data: xml }]);
  assert.deepEqual((await readImportFile(new File([named], "Export.ZIP"))).readings, await healthReadings());
});

test("a large export.zip is inflated a piece at a time, with progress through the zip", async () => {
  // Times and heart rates that vary, so the zip doesn't shrink to almost nothing.
  let seed = 1;
  const next = limit => (seed = seed * 48271 % 2147483647) % limit;
  const time = () => [24, 60, 60].map(limit => String(next(limit)).padStart(2, "0")).join(":");
  const record = index => ' <Record type="HKQuantityTypeIdentifierHeartRate" sourceName="Watch" unit="count/min" startDate="2025-01-01 ' + time() + ' -0800" endDate="2025-01-01 07:00:00 -0800" value="' + next(10_000) / 100 + '"/>\n' +
    (index % 50 ? "" : ' <Record type="HKQuantityTypeIdentifierBodyMass" sourceName="Scale" unit="kg" startDate="2025-' + String(1 + index % 12).padStart(2, "0") + "-" + String(1 + index % 28).padStart(2, "0") + ' 07:00:00 +0000" endDate="x" value="80.5"/>\n');
  const xml = '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE HealthData [\n]>\n<HealthData locale="en_GB">\n' + Array.from({ length: 60_000 }, (_, index) => record(index)).join("") + "</HealthData>\n";
  const zip = zipOf([{ name: "apple_health_export/export.xml", data: xml }], { descriptor: true });
  // Node hands over a Blob in one piece, so read it in pieces of 16 KB, as a browser reads a file from disk.
  const { stream } = Blob.prototype;
  Blob.prototype.stream = function () {
    let at = 0;
    return new ReadableStream({
      pull: async controller => at < this.size ? controller.enqueue(new Uint8Array(await this.slice(at, at += 16_384).arrayBuffer())) : controller.close()
    });
  };
  const seen = [];
  let file;
  try {
    file = await readImportFile(new File([zip], "export.zip"), { onProgress: ({ read, total }) => seen.push(read / total) });
  } finally {
    Blob.prototype.stream = stream;
  }
  assert.equal(file.readings.length, 1200);
  assert.ok(seen.length > 3, zip.length + " bytes read in " + seen.length + " steps");
  assert.ok(seen.every((share, index) => share > 0 && share <= 1 && (!index || share > seen[index - 1])), "progress counts the zip's bytes, not the XML's: " + seen.join(", "));
  assert.equal(seen.at(-1), 1);
});

test("zips Baseline can't read say what to do instead", async () => {
  const xml = await fixture("apple-health-export.xml");
  const message = async (bytes, name = "export.zip") => {
    try { await readImportFile(new File([bytes], name)); } catch (error) { return error instanceof ImportError ? error.message : "not an ImportError: " + error; }
    return "read";
  };
  const damaged = "This zip file is incomplete or damaged. Export it again, then choose the new one.";
  const whole = zipOf([{ name: "apple_health_export/export.xml", data: xml }]);
  assert.equal(await message(whole.subarray(0, 300)), damaged, "a download cut short");
  assert.equal(await message(whole.subarray(0, whole.length - 30)), damaged, "the end cut off");
  assert.equal(await message(new Uint8Array([0x50, 0x4b, 3, 4, 0, 0]), "data.bin"), damaged);
  assert.equal(await message(zipOf([{ name: "apple_health_export/export.xml", data: xml, stored: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 250]) }])), damaged, "bytes that don't inflate");
  assert.equal(await message(new Uint8Array(0)), "This file is empty.");
  assert.equal(await message(zipOf([{ name: "Takeout/Fitbit/Global Export Data/weight-2026-01-01.json", data: "[]" }]), "takeout-20260110.zip"),
    "Unzip takeout-20260110.zip first, then choose the file with your weigh-ins inside it.");
  assert.equal(await message(zipOf([])), "Unzip export.zip first, then choose the file with your weigh-ins inside it.");
  assert.equal(await message(zipOf([{ name: "apple_health_export/export.xml", data: '<?xml version="1.0"?>\n<gpx version="1.1"/>' }])),
    "This zip doesn’t hold an Apple Health export. Choose the export.zip that Health makes, or the export.xml inside it.");
  const packed = "Baseline can’t open how this zip is packed. Instead, unzip export.zip first, then choose the export.xml inside it.";
  assert.equal(await message(zipOf([{ name: "apple_health_export/export.xml", data: xml, method: 12, stored: "BZh9" }])), packed, "bzip2");
  assert.equal(await message(zipOf([{ name: "apple_health_export/export.xml", data: xml, flags: 1 }])), packed, "a password");
  // A browser that can't inflate a zip says how to do without it.
  const { DecompressionStream } = globalThis;
  globalThis.DecompressionStream = class { constructor(format) { throw new TypeError("Unsupported format " + format); } };
  try {
    assert.equal(await message(whole), "This browser can’t open zip files. Instead, unzip export.zip first, then choose the export.xml inside it.");
    assert.deepEqual((await readImportFile(new File([zipOf([{ name: "apple_health_export/export.xml", data: xml, method: 0 }])], "export.zip"))).readings, await healthReadings(), "a stored file needs no inflating");
  } finally {
    globalThis.DecompressionStream = DecompressionStream;
  }
});

test("files Baseline can't read say what to do instead", async () => {
  const message = async (parts, name) => {
    try { await readImportFiles([new File(parts, name)]); } catch (error) { return error instanceof ImportError ? error.message : "not an ImportError: " + error; }
    return "read";
  };
  assert.equal(await message(['<?xml version="1.0"?>\n<ClinicalDocument xmlns="urn:hl7-org:v3">'], "export_cda.xml"), "This is export_cda.xml. Choose export.xml, which is in the same folder.");
  assert.equal(await message(['<?xml version="1.0"?>\n<gpx version="1.1">'], "run.xml"), "Baseline can’t read this XML file. It reads Apple Health’s export.xml.");
  assert.equal(await message(['{"hello": "world"}'], "x.json"), "Baseline can’t read this JSON file. It reads Baseline’s own export, and Fitbit’s weight files from Google Takeout.");
  assert.equal(await message(['{"format": "baseline-export", "version": 2, "entries": []}'], "x.json"), "This export comes from a newer version of Baseline. Reload Baseline, then try again.");
  assert.equal(await message(["{not json"], "x.json"), "This file isn’t valid JSON, so Baseline can’t read it.");
  assert.equal(await message(["Name,Calories\nToast,90\n"], "food.csv"), "Baseline couldn’t find a date column and a weight column in this file. Check that its first line names them, such as “Date” and “Weight”.");
  assert.equal(await message([""], "empty.csv"), "This file is empty.");
  assert.equal(await message([new Uint8Array([1, 2, 0, 4, 5])], "photo.csv"), "Baseline can’t read this file. Choose a CSV, a JSON export or Apple Health’s export.");
  assert.equal(await message(["Date,Weight\n2026-01-05,84.5\n"], "a.csv").then(() => readImportFiles([new File(["Date,Weight\n"], "a.csv"), new File(["[]"], "weight-2026-01-01.json")]).catch(error => error.message)),
    "These files come from different apps. Choose files from one app at a time.");
});

const utf16 = (text, bigEndian = false) => new Uint8Array([bigEndian ? [0xfe, 0xff] : [0xff, 0xfe], ...[...text].map(char => {
  const code = char.charCodeAt(0);
  return bigEndian ? [code >> 8, code & 255] : [code & 255, code >> 8];
})].flat());

test("Excel's Unicode Text, UTF-16 with a BOM and tab separated, reads like any CSV", async () => {
  const text = "Date\tWeight (kg)\tNote\n2026-01-05\t84,5\tşeker\n2026-01-06\t84,2\t\n";
  for (const bigEndian of [false, true]) {
    const file = await readImportFiles([new File([utf16(text, bigEndian)], "weights.txt")]);
    assert.deepEqual(file.warnings, [], bigEndian ? "big endian" : "little endian");
    assert.deepEqual(rowsOf(resolve(file)), [["2026-01-05", 84.5, "şeker"], ["2026-01-06", 84.2, null]], bigEndian ? "big endian" : "little endian");
  }
});

test("a CSV that isn't UTF-8 is read in the code page Excel uses for the browser's language, with a warning", async () => {
  const bytes = new Uint8Array([...new TextEncoder().encode("Date,Weight (kg),Note\n2026-01-05,84.5,"), 0xfe, 0x65, 0x6b, 0x65, 0x72, 0x0a]);
  const turkish = await readImportFiles([new File([bytes], "weights.csv")], { language: "tr-TR" });
  assert.deepEqual(rowsOf(resolve(turkish)), [["2026-01-05", 84.5, "şeker"]]);
  assert.deepEqual(turkish.warnings, ["This file isn’t saved as UTF-8, so its notes were read as Windows-1254 (Turkish). Check them in the preview before importing."]);
  const english = await readImportFile(new File([bytes], "weights.csv"), { language: "en-US" });
  assert.equal(english.readings[0].note, "þeker");
  assert.deepEqual(english.warnings, ["This file isn’t saved as UTF-8, so its notes were read as Windows-1252 (Western European). Check them in the preview before importing."]);
  // Each language's code page.
  const languages = ["tr", "ru-RU", "uk", "bg", "sr", "sr-Cyrl-RS", "sr-Latn-RS", "pl", "cs", "sk", "hu", "hr", "sl", "ro-RO", "el", "de-DE", "en", "trv", ""];
  assert.deepEqual(Object.fromEntries(languages.map(language => [language, legacyCodePage(language).encoding])), {
    tr: "windows-1254", "ru-RU": "windows-1251", uk: "windows-1251", bg: "windows-1251", sr: "windows-1251", "sr-Cyrl-RS": "windows-1251", "sr-Latn-RS": "windows-1250",
    pl: "windows-1250", cs: "windows-1250", sk: "windows-1250", hu: "windows-1250", hr: "windows-1250", sl: "windows-1250", "ro-RO": "windows-1250",
    el: "windows-1253", "de-DE": "windows-1252", en: "windows-1252", trv: "windows-1252", "": "windows-1252"
  });
});

test("a UTF-8 CSV, with or without a BOM, reads as it always has, and a binary file is still refused", async () => {
  const text = "Date,Weight (kg),Note\n2026-01-05,84.5,şeker 🍬\n";
  for (const parts of [[text], [new Uint8Array([0xef, 0xbb, 0xbf]), text]]) {
    const file = await readImportFile(new File(parts, "weights.csv"), { language: "tr" });
    assert.deepEqual(file.warnings, []);
    assert.equal(file.readings[0].note, "şeker 🍬");
  }
  const refused = { message: "Baseline can’t read this file. Choose a CSV, a JSON export or Apple Health’s export." };
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);
  await assert.rejects(readImportFile(new File([png], "photo.csv"), { language: "tr" }), refused);
  await assert.rejects(readImportFile(new File([utf16("Date\tWeight\n2026-01-05\t\u0000\n")], "odd.txt")), refused);
});

test("Fitbit's monthly files import together, with the dates' order and the unit worked out", async () => {
  const file = await readImportFiles([await fileOf("fitbit-weight-2026-01-01.json"), await fileOf("fitbit-weight-2026-02-01.json")]);
  assert.equal(file.source, "fitbit");
  assert.deepEqual(file.names, ["fitbit-weight-2026-01-01.json", "fitbit-weight-2026-02-01.json"]);
  assert.equal(file.readings[3].place, "fitbit-weight-2026-02-01.json, weigh-in 1");
  const result = resolve(file);
  assert.equal(result.ask.dateOrder, null, "01/14/26 settles it");
  assert.deepEqual(result.ask.unit, { guess: "lb", answer: null });
  assert.deepEqual(rowsOf(result), [["2026-01-05", lb(185.2), null], ["2026-01-06", lb(184.8), null], ["2026-01-14", lb(184), null], ["2026-02-02", lb(183.6), null]]);
  assert.deepEqual(rowsOf(resolve(file, { unit: "kg" }))[0], ["2026-01-05", 185.2, null]);
  // An empty month is still Fitbit's.
  assert.equal(readJson("[]", "weight-2026-03-01.json").source, "fitbit");
});

// A Fitbit weight file as Takeout writes one, from the fields that differ.
const fitbitJson = items => JSON.stringify(items.map((item, index) => ({ logId: 1767600000000 + index, weight: 185.2, bmi: 27.33, time: "07:30:00", source: "API", ...item })));

test("Fitbit's weigh-ins without a weight are turned down, and a weight written as text, an ISO date and extra fields still read", () => {
  const file = readJson(fitbitJson([
    { date: "01/05/26", weight: null }, { date: "01/06/26", weight: undefined }, { date: "01/14/26", weight: "184.2" }, { date: "2026-01-15", weight: 183.6, fat: 22.4 }
  ]), "weight-2026-01-01.json");
  const result = resolve(file, { unit: "lb" });
  assert.deepEqual(result.rejected, [
    { place: "Weigh-in 1", date: "01/05/26 07:30:00", weight: "", reason: "No weight" },
    { place: "Weigh-in 2", date: "01/06/26 07:30:00", weight: "", reason: "No weight" }
  ]);
  assert.deepEqual(rowsOf(result), [["2026-01-14", lb(184.2), null], ["2026-01-15", lb(183.6), null]]);
  assert.equal(result.ask.dateOrder, null, "01/14/26 settles it");
});

test("Fitbit's weigh-ins on one day keep the earliest by time, and files across a year end import in order", () => {
  const day = resolve(readJson(fitbitJson([
    { date: "01/15/26", time: "21:05:00", weight: 186.1 }, { date: "01/15/26", time: "06:50:00", weight: 184.4 }, { date: "01/16/26", weight: 184.2 }
  ]), "weight-2026-01-01.json"), { unit: "lb" });
  assert.deepEqual(rowsOf(day), [["2026-01-15", lb(184.4), null], ["2026-01-16", lb(184.2), null]], "06:50 comes first, though it's listed second");
  assert.equal(day.collapsed, 1);
  assert.deepEqual(day.warnings, ["1 date has more than one weigh-in. Baseline keeps the earliest of each day and leaves out the other one."]);
  // December's last weigh-in and January's first sit a month apart read month first, so nothing is asked.
  const yearEnd = resolve(readJson(fitbitJson([{ date: "12/01/25", weight: 186 }, { date: "01/02/26", weight: 185 }]), "export.json"), { unit: "lb" });
  assert.equal(yearEnd.ask.dateOrder, null);
  assert.deepEqual(rowsOf(yearEnd), [["2025-12-01", lb(186), null], ["2026-01-02", lb(185), null]]);
});

test("a Fitbit file's name settles a date that reads two ways, but never one the dates settle themselves", async () => {
  const lone = [{ date: "03/04/26", weight: 180 }];
  const named = resolve(readJson(fitbitJson(lone), "weight-2026-03-01.json"), { unit: "lb" });
  assert.equal(named.ask.dateOrder, null, "March's file holds March 4th");
  assert.deepEqual(rowsOf(named), [["2026-03-04", lb(180), null]]);
  // Written day first, March's file still says which number is the month.
  assert.deepEqual(rowsOf(resolve(readJson(fitbitJson([{ date: "04/03/26", weight: 180 }]), "Weight-2026-03-01.JSON"), { unit: "lb" })), [["2026-03-04", lb(180), null]]);
  // Without the name, Baseline asks, as it always has.
  const unnamed = resolve(readJson(fitbitJson(lone), "export.json"), { unit: "lb" });
  assert.equal(unnamed.ask.dateOrder.text, "Is 03/04/26 the 3rd of April or March 4th?");
  assert.equal(unnamed.ready, false);
  // A day over 12 settles the order itself, so the name gives way: 03/04/26 is the 3rd of April here.
  const settled = resolve(readJson(fitbitJson([...lone, { date: "20/04/26", weight: 181 }]), "weight-2026-03-01.json"), { unit: "lb" });
  assert.equal(settled.ask.dateOrder, null);
  assert.deepEqual(settled.rows.map(row => row.date), ["2026-04-03", "2026-04-20"]);
  const longYears = resolve(readJson(fitbitJson([{ date: "03/04/2026", weight: 180 }, { date: "20/04/2026", weight: 181 }]), "weight-2026-03-01.json"), { unit: "lb" });
  assert.equal(longYears.ask.dateOrder, null);
  assert.deepEqual(longYears.rows.map(row => row.date), ["2026-04-03", "2026-04-20"]);
  // A date the name doesn't settle, as neither of its numbers is March, still asks, about that date.
  const unsettled = resolve(readJson(fitbitJson([...lone, { date: "05/06/26", weight: 181 }]), "weight-2026-03-01.json"), { unit: "lb" });
  assert.equal(unsettled.ask.dateOrder.text, "Is 05/06/26 the 5th of June or May 6th?");
  // A name that would put a date after today settles nothing, so 12/03/26 in December's file is asked about, never read as March 26th, 2012.
  const december = resolve(readJson(fitbitJson([{ date: "12/03/26", weight: 180 }]), "weight-2026-12-01.json"), { unit: "lb" });
  assert.equal(december.ask.dateOrder.text, "Is 12/03/26 the 12th of March or December 3rd?");
  assert.equal(december.ready, false);
  // Dates the name reads in both orders settle nothing either.
  const both = resolve(readJson(fitbitJson([...lone, { date: "04/03/26", weight: 181 }]), "weight-2026-03-01.json"), { unit: "lb" });
  assert.equal(both.ask.dateOrder.text, "Is 03/04/26 the 3rd of April or March 4th?");
  // Short dates that sit closest year first stay year first, whatever the name's month.
  const yearFirst = resolve(readJson(fitbitJson([{ date: "03/04/05", weight: 180 }, { date: "03/04/06", weight: 181 }]), "weight-2003-04-01.json"), { unit: "lb" });
  assert.deepEqual(yearFirst.rows.map(row => row.date), ["2003-04-05", "2003-04-06"]);
  // Each of several files is settled by its own name.
  const files = resolve(await readImportFiles([
    new File([fitbitJson([{ date: "04/05/26", weight: 179 }])], "weight-2026-04-01.json"), new File([fitbitJson(lone)], "weight-2026-03-01.json")
  ]), { unit: "lb" });
  assert.equal(files.ask.dateOrder, null);
  assert.deepEqual(files.rows.map(row => row.date), ["2026-03-04", "2026-04-05"]);
});

// TrendWeight's columns come from apps/web/src/lib/download/csv-export.ts in
// github.com/ervwalter/trendweight; Libra's from libra-app.eu/support/csv.
test("TrendWeight's computed download leaves out the days it filled in", async () => {
  const file = await readImportFiles([await fileOf("trendweight-computed-2026-01-10.csv")]);
  assert.equal(file.source, "trendweight");
  const result = resolve(file);
  assert.deepEqual(result.rows.map(row => row.date), ["2026-01-05", "2026-01-07", "2026-01-09"]);
  assert.deepEqual(result.ask.unit, { guess: "lb", answer: null }, "the file doesn't name its unit");
  assert.deepEqual(result.warnings, ["2 days TrendWeight filled in between weigh-ins are left out."]);
  assert.deepEqual(result.rejected, []);
});

test("TrendWeight's readings download keeps each day's earliest reading", async () => {
  const result = resolve(await readImportFiles([await fileOf("trendweight-manual-2026-01-10.csv")]));
  assert.equal(result.source, "trendweight");
  assert.deepEqual(rowsOf(result), [["2026-01-05", 84, null], ["2026-01-06", 83.9, null], ["2026-01-07", 83.7, null]]);
  assert.equal(result.ask.unit.guess, "kg");
});

test("Libra's CSV takes its unit from its #Units line, its notes from its log column, and its UTC times to the device's day", async () => {
  const file = await readImportFiles([await fileOf("libra-weights.csv")]);
  assert.equal(file.source, "libra");
  const result = resolve(file);
  assert.deepEqual(result.ask, { dateOrder: null, unit: null });
  assert.deepEqual(rowsOf(result), [["2026-01-05", lb(185.2), null], ["2026-01-06", lb(184.8), "after travel"], ["2026-01-07", lb(184.6), null]]);
  assert.equal(result.collapsed, 1);
  // In Tokyo the same readings fall a day later, and 00:41 is that day's earliest.
  assert.deepEqual(rowsOf(resolve(file, { timeZone: "Asia/Tokyo" })), [["2026-01-06", lb(185.2), null], ["2026-01-07", lb(184.8), "after travel"]]);
});

const TRENDWEIGHT_COMPUTED_HEADER = "Date,Actual Weight,Weight Is Interpolated,Trend Weight,Actual Fat %,Fat Is Interpolated,Trend Fat %\n";
const TRENDWEIGHT_READINGS_HEADER = "Date,Time,Weight,Body Fat %\n";

test("TrendWeight's computed download turns down a weigh-in day without a weight", () => {
  const result = resolve(readCsv(TRENDWEIGHT_COMPUTED_HEADER + "2026-01-05,84.0,No,84.0,,No,\n2026-01-06,,No,83.9,,No,\n2026-01-07,83.6,Yes,83.8,,No,\n2026-01-08,83.4,No,83.7,,No,\n"));
  assert.equal(result.source, "trendweight");
  assert.deepEqual(result.rejected, [{ place: "Row 3", date: "2026-01-06", weight: "", reason: "No weight" }]);
  assert.deepEqual(rowsOf(result), [["2026-01-05", 84, null], ["2026-01-08", 83.4, null]]);
  assert.deepEqual(result.warnings, ["1 day TrendWeight filled in between weigh-ins is left out."]);
});

test("TrendWeight's readings download with US dates and 12-hour times asks the dates' order and keeps each day's earliest time", () => {
  const file = readCsv(TRENDWEIGHT_READINGS_HEADER + "1/5/2026,9:15 PM,85.1,\n1/5/2026,7:00 AM,84.0,22.1\n1/6/2026,6:45 AM,83.8,\n");
  assert.equal(file.source, "trendweight");
  const asked = resolve(file);
  assert.equal(asked.ask.dateOrder.text, "Is 1/5/2026 the 1st of May or January 5th?");
  assert.deepEqual(asked.rows, []);
  const answered = resolve(file, { dateOrder: "month-first", unit: "kg" });
  assert.deepEqual(rowsOf(answered), [["2026-01-05", 84, null], ["2026-01-06", 83.8, null]], "7:00 AM comes before 9:15 PM, though it's listed second");
  assert.equal(answered.collapsed, 1);
  // Only all four columns are TrendWeight's: a Date, Time and Weight file is any CSV.
  assert.equal(readCsv("Date,Time,Weight\n2026-01-05,07:00,84.0\n").source, "csv");
  assert.equal(readCsv("Date,Weight,Body Fat %\n2026-01-05,84.0,22.1\n").source, "csv");
});

const LIBRA_HEADER = "#date;weight;weight trend;body fat;body fat trend;muscle mass;muscle mass trend;log";

test("Libra's CSV in kg reads decimal commas, quoted notes with a semicolon, and turns down a note without a weight", () => {
  const file = readCsv(["#Version: 6", "#Units: kg", "", LIBRA_HEADER,
    "2026-01-05T15:30:00.000Z;84,2;84,2;;;;;",
    "2026-01-06T15:30:00.000Z;;84,2;;;;;skipped",
    '2026-01-07T15:30:00.000Z;83,9;84,1;;;;;"dinner; late"'].join("\n") + "\n");
  assert.equal(file.source, "libra");
  const result = resolve(file);
  assert.deepEqual(result.ask, { dateOrder: null, unit: null });
  assert.deepEqual(rowsOf(result), [["2026-01-05", 84.2, null], ["2026-01-07", 83.9, "dinner; late"]]);
  assert.deepEqual(result.rejected, [{ place: "Row 6", date: "2026-01-06T15:30:00.000Z", weight: "", reason: "No weight" }]);
});

test("Libra's CSV without a #Units line asks the unit, an older header without muscle mass still has its log, and CRLF lines read", () => {
  const older = readCsv("#Version: 5\n\n#date;weight;weight trend;body fat;body fat trend;log\n2026-01-05T15:30:00.000Z;84.2;84.2;;;new scale\n");
  assert.equal(older.source, "libra");
  const result = resolve(older);
  assert.deepEqual(result.ask.unit, { guess: "kg", answer: null });
  assert.deepEqual(rowsOf(result), [["2026-01-05", 84.2, "new scale"]]);
  const crlf = readCsv(["#Version: 6", "#Units: lbs", "", LIBRA_HEADER, "2026-01-05T15:30:00.000Z;185.2;185.2;;;;;after run", ""].join("\r\n"));
  assert.equal(crlf.source, "libra");
  const pounds = resolve(crlf);
  assert.equal(pounds.ask.unit, null, "#Units: lbs names it");
  assert.deepEqual(rowsOf(pounds), [["2026-01-05", lb(185.2), "after run"]]);
});

test("the preview sorts weigh-ins into new dates, the same weight, and a different weight the log keeps", () => {
  const rows = [
    { date: "2026-01-04", weightKg: 84.0, note: null },
    { date: "2026-01-05", weightKg: 84.55, note: null },
    { date: "2026-01-06", weightKg: 84.46, note: null },
    { date: "2026-01-07", weightKg: 90, note: "x" }
  ];
  const entries = [{ date: "2026-01-05", weight: 84.5 }, { date: "2026-01-06", weight: 84.4 }, { date: "2026-01-07", weight: 84.3 }, { date: "2026-01-08", weight: 84 }];
  const preview = previewImport(rows, entries);
  assert.deepEqual(preview.fresh.map(row => row.date), ["2026-01-04"]);
  assert.deepEqual(preview.same.map(row => row.date), ["2026-01-05"], "0.05 kg apart is the same");
  assert.deepEqual(preview.different.map(row => [row.date, row.logKg]), [["2026-01-06", 84.4], ["2026-01-07", 84.3]]);
  assert.deepEqual([preview.from, preview.to], ["2026-01-04", "2026-01-07"]);
  // What's imported is what the preview counts, and no weigh-in in the log changes.
  const log = normalizeState({ entries: entries.map(entry => ({ ...entry, note: "mine" })) });
  const after = roundTrip(preview.fresh, log);
  assert.equal(after.entries.length, log.entries.length + preview.fresh.length);
  for (const entry of log.entries) assert.deepEqual(after.entries.find(other => other.date === entry.date), entry);
});

test("an import goes in parts of at most 5,000 weigh-ins, each with a note or source only if it has one", () => {
  const day = index => new Date(Date.UTC(1980, 0, 1 + index)).toISOString().slice(0, 10);
  const rows = Array.from({ length: 12_001 }, (_, index) => ({ date: day(index), weightKg: 80, note: index ? null : "first" }));
  const parts = importParts(rows, MAX_MERGE_ENTRIES);
  assert.deepEqual(parts.map(part => part.length), [5000, 5000, 2001]);
  assert.deepEqual(parts[0].slice(0, 2), [{ date: day(0), weight: 80, note: "first" }, { date: day(1), weight: 80 }]);
  for (const part of parts) assert.ok(parseOp({ op: "merge-import", batch: "0b6f3c1e-2a4d-4c3b-9e1f-7a8b9c0d1e2f", source: "csv", entries: part }, NOW));
  assert.deepEqual(importParts([{ date: day(0), weightKg: 80, note: null, source: null }], 10), [[{ date: day(0), weight: 80, source: null }]]);
});

test("saving an imported weigh-in at the same weight keeps its source, and a new weight drops it", () => {
  const log = normalizeState({ entries: [{ date: "2026-01-05", weight: 84.5, note: null, source: "apple-health" }] });
  assert.equal(saveWeight(log, "2026-01-05", 84.5, "a note").entries[0].source, "apple-health");
  assert.equal(saveWeight(log, "2026-01-05", 84.6).entries[0].source, undefined);
  assert.equal(normalizeState({ entries: [{ date: "2026-01-05", weight: 84.5, source: "Not Valid" }] }).entries[0].source, undefined);
});

// Past goals as Baseline's export writes them (see exportJson), and as the log holds them.
const PAST_A = { id: "goal-a", weight: 84, startDate: "2026-06-01", startWeight: 88, rate: null, milestones: 10, stay: null, stayRange: null, endDate: "2026-09-01" };
const PAST_B = { id: "goal-b", weight: 80, startDate: "2026-09-01", startWeight: 84, rate: .3, milestones: 4, stay: "around", stayRange: 1.5, endDate: "2026-11-01" };
const exportedPast = ({ id, weight, startDate, startWeight, rate, milestones, stay, stayRange, endDate }) =>
  ({ id, weightKg: weight, startDate, startWeightKg: startWeight, rateKgPerWeek: rate, milestones, stay, stayRangeKg: stayRange, endDate });
const pastExport = (pastGoals, fields = {}) => new File([JSON.stringify({
  format: "baseline-export", version: 1, entries: [{ date: "2026-11-02", weightKg: 84.5, note: null, source: null }], ...fields, ...pastGoals !== undefined && { pastGoals }
})], "baseline-export.json");

test("Baseline's JSON export restores its past goals, oldest first, with a rate from before the cap kept", async () => {
  // 2.5 kg a week from 84 kg is over today's cap of 1.26, but within the storage bound.
  const legacy = { ...PAST_B, rate: 2.5 };
  assert.equal(parseOp({ op: "set-goal", goal: legacy }, NOW), null, "a new goal can't have the rate");
  const file = await readImportFiles([pastExport([exportedPast(legacy), exportedPast(PAST_A)])]);
  assert.deepEqual(file.restore.pastGoals, [PAST_A, legacy]);
  assert.deepEqual(file.warnings, []);
  const result = resolve(file);
  assert.deepEqual(result.restore.pastGoals, [PAST_A, legacy]);
  assert.deepEqual(result.rows.map(row => row.date), ["2026-11-02"], "the weigh-ins still import");
  // As the app sends them, the server takes them, rate and all.
  const batch = "0b6f3c1e-2a4d-4c3b-9e1f-7a8b9c0d1e2f";
  const fresh = pastGoalRestore(result.restore, normalizeState({})).fresh;
  assert.deepEqual(parseOp(JSON.parse(JSON.stringify({ op: "merge-past-goals", batch, source: "baseline", pastGoals: pastGoalImport(fresh) })), NOW).pastGoals, [PAST_A, legacy]);
  // Past goals alone are something to restore.
  assert.ok(result.restore);
  assert.equal(result.restore.goal, null);
});

test("a file without past goals, or with none, imports as before", async () => {
  for (const pastGoals of [undefined, [], null, "goals", { 0: exportedPast(PAST_A) }]) {
    const file = await readImportFiles([pastExport(pastGoals)]);
    assert.equal(file.restore, null, JSON.stringify(pastGoals));
    assert.deepEqual(file.warnings, [], JSON.stringify(pastGoals));
    assert.equal(resolve(file).restore, null);
  }
  // With a height, the restore has no past goals.
  assert.deepEqual((await readImportFiles([pastExport(undefined, { heightCm: 170 })])).restore.pastGoals, []);
});

test("a past goal Baseline can't save is left out with one warning that counts them, and the others still restore", async () => {
  const good = exportedPast(PAST_A);
  for (const wrong of [
    { id: undefined }, { id: "" }, { id: "x".repeat(65) }, { id: "has space" }, { id: 5 },
    { endDate: undefined }, { endDate: "2026-02-30" }, { endDate: "2026-05-31" }, { weightKg: 0 }, { startWeightKg: "88" }, { startDate: "June" },
    { milestones: 0 }, { milestones: 21 }, { rateKgPerWeek: 5.5 }, { rateKgPerWeek: 0 }, { stay: "near" }, { stay: "at", stayRangeKg: 1 },
    { stay: "beyond", weightKg: 88 }
  ]) {
    const file = await readImportFiles([pastExport([good, { ...exportedPast(PAST_B), ...wrong }])]);
    assert.deepEqual(file.restore.pastGoals, [PAST_A], JSON.stringify(wrong));
    assert.deepEqual(file.warnings, ["1 past goal in the file isn’t one Baseline can save, so it isn’t restored."], JSON.stringify(wrong));
  }
  const two = await readImportFiles([pastExport([null, "goal", good])]);
  assert.deepEqual(two.restore.pastGoals, [PAST_A]);
  assert.deepEqual(two.warnings, ["2 past goals in the file aren’t ones Baseline can save, so they aren’t restored."]);
  // The same id twice keeps the first.
  const twice = await readImportFiles([pastExport([good, { ...exportedPast(PAST_B), id: "goal-a" }])]);
  assert.deepEqual(twice.restore.pastGoals, [PAST_A]);
  assert.deepEqual(twice.warnings, ["1 past goal in the file isn’t one Baseline can save, so it isn’t restored."]);
  // A past goal can end on the day it starts.
  const day = { ...PAST_A, endDate: PAST_A.startDate };
  assert.deepEqual((await readImportFiles([pastExport([exportedPast(day)])])).restore.pastGoals, [day]);
});

test("a past goal that ends after today is left out with a warning", async () => {
  const later = { ...PAST_B, id: "goal-c", startDate: "2026-11-01", endDate: "2026-11-25" };
  const result = resolve(await readImportFiles([pastExport([exportedPast(PAST_A), exportedPast(later)])]));
  assert.deepEqual(result.restore.pastGoals, [PAST_A]);
  assert.deepEqual(result.warnings, ["1 past goal ends after today, so it isn’t restored."]);
  const both = resolve(await readImportFiles([pastExport([exportedPast(later), exportedPast({ ...later, id: "goal-d", startDate: "2026-11-25", endDate: "2026-11-30" })])]));
  assert.equal(both.restore, null, "nothing left to restore");
  assert.deepEqual(both.warnings, ["2 past goals end after today, so they aren’t restored."]);
  // One ending today stays.
  assert.equal(resolve(await readImportFiles([pastExport([exportedPast({ ...later, endDate: TODAY })])])).restore.pastGoals.length, 1);
});

test("past goals the log has are kept, and ones that would break the order of its goals are left out", () => {
  const restore = { pastGoals: [PAST_A, PAST_B], goal: null };
  // Into an empty log, both go in: B starts the day A ends, a shared handover day.
  assert.deepEqual(pastGoalRestore(restore, normalizeState({})), { fresh: [PAST_A, PAST_B], kept: [], overlapping: [] });
  // A past goal whose id the log has stays as the log has it.
  const own = normalizeState({ pastGoals: [{ ...PAST_A, weight: 83 }] });
  assert.deepEqual(pastGoalRestore(restore, own), { fresh: [PAST_B], kept: [PAST_A], overlapping: [] });
  // One overlapping a past goal of the log's is left out.
  const other = normalizeState({ pastGoals: [{ ...PAST_A, id: "mine", startDate: "2026-08-01", endDate: "2026-09-15" }] });
  assert.deepEqual(pastGoalRestore(restore, other), { fresh: [], kept: [], overlapping: [PAST_A, PAST_B] });
  // The log's goal: a past goal must end by the day it starts.
  const goal = { weight: 75, startDate: "2026-10-01", startWeight: 82, rate: null, milestones: 5 };
  assert.deepEqual(pastGoalRestore(restore, normalizeState({ goal })), { fresh: [PAST_A], kept: [], overlapping: [PAST_B] });
  assert.deepEqual(pastGoalRestore(restore, normalizeState({ goal: { ...goal, startDate: "2026-11-01" } })).fresh, [PAST_A, PAST_B], "ending the day it starts is fine");
  // Without a goal in the log, the goal the import restores counts instead.
  assert.deepEqual(pastGoalRestore({ ...restore, goal }, normalizeState({})).overlapping, [PAST_B]);
  assert.deepEqual(pastGoalRestore({ ...restore, goal }, normalizeState({ goal: { ...goal, startDate: "2026-12-01" } })).overlapping, [], "the log's goal wins");
  // The file's own past goals keep apart too: the first goes in, a later overlapping one doesn't.
  const clash = { ...PAST_B, id: "goal-c", startDate: "2026-08-01" };
  assert.deepEqual(pastGoalRestore({ pastGoals: [PAST_A, clash] }, normalizeState({})), { fresh: [PAST_A], kept: [], overlapping: [clash] });
  // Single-day goals on the handover day run in order.
  const single = { ...PAST_A, id: "goal-s", startDate: "2026-09-01", endDate: "2026-09-01" };
  assert.deepEqual(pastGoalRestore({ pastGoals: [PAST_A, single, PAST_B] }, normalizeState({})).fresh, [PAST_A, single, PAST_B]);
  assert.deepEqual(pastGoalRestore(null, normalizeState({})), { fresh: [], kept: [], overlapping: [] });
  assert.equal(overlapWarning([]), null);
  assert.equal(overlapWarning([PAST_A]), "1 past goal in the file would overlap another goal, so it isn’t restored.");
  assert.equal(overlapWarning([PAST_A, PAST_B]), "2 past goals in the file would overlap other goals, so they aren’t restored.");
  // What the app sends is just the stored fields.
  assert.deepEqual(pastGoalImport([{ ...PAST_A, extra: 1 }]), [PAST_A]);
  assert.ok(MAX_MERGE_PAST_GOALS >= 1);
});

test("past goals are restored only from one export at a time", async () => {
  const file = await readImportFiles([pastExport([exportedPast(PAST_A)]), pastExport([exportedPast(PAST_B)])]);
  assert.equal(file.restore, null);
  assert.deepEqual(file.warnings, ["A height, a goal, waist measurements and past goals are restored only from one export at a time. To restore them, import one file on its own."]);
});
