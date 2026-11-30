import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { UNCLEAR_MARK, count, dashCell, daysAgo, devicesText, duration, escapeHtml, gapText, icon, lengthMessage, monthName, noted, percent, rateSign, signedPercent, unitNames, unitWords, zoneName } from "../dist/words.mjs";

const MINUS = "−";
// A month as monthlyReports gives it, as far as these helpers read it.
const month = (first, partial = false) => ({ first, partial });

test("words.mjs reads only its arguments and model.mjs, never the page", async () => {
  const source = await readFile(new URL("../dist/words.mjs", import.meta.url), "utf8");
  const code = source.replace(/^\s*\/\/.*$/gm, "");
  assert.deepEqual([...code.matchAll(/^import\b[^;]*?\bfrom\s+"([^"]+)"/gm)].map(match => match[1]), ["./model.mjs"]);
  assert.doesNotMatch(code, /\b(document|window|navigator|localStorage|sessionStorage|location|state|today)\b|\$\(/);
});

test("escapeHtml escapes each character that can end text or an attribute", () => {
  assert.equal(escapeHtml(`&<>"'`), "&#38;&#60;&#62;&#34;&#39;");
  assert.equal(escapeHtml(`<img src=x onerror="alert('hi')">`), "&#60;img src=x onerror=&#34;alert(&#39;hi&#39;)&#34;&#62;");
  assert.equal(escapeHtml("Felt good · 5 km"), "Felt good · 5 km");
});

test("the HTML snippets hide their marks from screen readers and say what they mean", () => {
  assert.match(icon("pencil"), /^<svg class="icon" aria-hidden="true"><use href="\.\/icons\.svg#pencil"><\/use><\/svg>$/);
  assert.match(dashCell("No trend yet"), /aria-hidden="true">—<\/span><span class="sr-only">No trend yet<\/span>$/);
  assert.match(UNCLEAR_MARK, /aria-hidden="true">~<\/span><span class="sr-only">[^<]+<\/span>$/);
});

test("rateSign gives a true minus for a loss, a plus for a gain and nothing for no change", () => {
  assert.equal(rateSign(-0.4), MINUS);
  assert.equal(rateSign(0), "");
  assert.equal(rateSign(0.4), "+");
});

test("percent shows one decimal, and signedPercent signs it with a true minus", () => {
  assert.equal(percent(24.3), "24.3%");
  assert.equal(percent(24), "24.0%");
  assert.equal(signedPercent(-1.2), MINUS + "1.2%");
  assert.equal(signedPercent(1.2), "+1.2%");
  assert.equal(signedPercent(0), "0.0%");
  assert.ok(!signedPercent(-1.2).includes("-"), "no hyphen-minus");
});

test("count pluralises and groups thousands", () => {
  assert.equal(count(1, "file"), "1 file");
  assert.equal(count(2, "file"), "2 files");
  assert.equal(count(0, "weigh-in"), "0 weigh-ins");
  assert.equal(count(12345, "weigh-in"), "12,345 weigh-ins");
  assert.equal(count(1, "date where your log has", "dates where your log has"), "1 date where your log has");
  assert.equal(count(3, "date where your log has", "dates where your log has"), "3 dates where your log has");
});

test("duration counts days up to 13, then weeks up to 62 days, then months", () => {
  assert.equal(duration(1), "1 day");
  assert.equal(duration(13), "13 days");
  assert.equal(duration(14), "about 2 weeks");
  assert.equal(duration(62), "about 9 weeks");
  assert.equal(duration(63), "about 2 months");
  assert.equal(duration(365), "about 12 months");
});

test("daysAgo names today and yesterday, and counts the days before", () => {
  assert.equal(daysAgo(0), "Today");
  assert.equal(daysAgo(1), "Yesterday");
  assert.equal(daysAgo(5), "5 days ago");
});

test("zoneName reads a time zone's city, and devicesText counts the other devices", () => {
  assert.equal(zoneName("America/New_York"), "New York");
  assert.equal(zoneName("America/Argentina/Buenos_Aires"), "Buenos Aires");
  assert.equal(zoneName("UTC"), "UTC");
  assert.equal(devicesText(1), "1 other device");
  assert.equal(devicesText(2), "2 other devices");
});

test("gapText names a run of months without weigh-ins, with the year once unless it changes", () => {
  const [sep, oct, nov] = [month("2026-09-01"), month("2026-10-01"), month("2026-11-01")];
  const now = month("2026-11-01", true);
  assert.equal(monthName(oct), "October 2026");
  // The month in progress, alone or after empty months.
  assert.equal(gapText([now], oct), "No weigh-ins yet in " + monthName(now) + ".");
  assert.equal(gapText([now, oct], sep), "No weigh-ins since " + monthName(sep) + ".");
  // Whole months.
  assert.equal(gapText([oct], sep), "No weigh-ins in October 2026.");
  assert.equal(gapText([oct, sep], month("2026-08-01")), "No weigh-ins in September and October 2026.");
  assert.equal(gapText([nov, oct, sep], month("2026-08-01")), "No weigh-ins from September to November 2026.");
  // Across a year, both ends have theirs.
  assert.equal(gapText([month("2027-01-01"), month("2026-12-01")], nov), "No weigh-ins in December 2026 and January 2027.");
  assert.equal(gapText([month("2027-02-01"), month("2027-01-01"), month("2026-12-01")], nov), "No weigh-ins from December 2026 to February 2027.");
});

test("each unit has a name, and lengthMessage follows the length unit picked", () => {
  for (const unit of ["kg", "lb", "st", "cm", "ft"]) assert.ok(unitNames[unit], unit);
  for (const unit of ["kg", "lb", "st", "mixed"]) assert.ok(unitWords[unit], unit);
  assert.match(lengthMessage("ft"), /inches/);
  assert.doesNotMatch(lengthMessage("cm"), /inches/);
  assert.match(lengthMessage("cm"), /centimeters/);
});

test("noted adds a weigh-in's note in quotes, and nothing without one", () => {
  assert.equal(noted({ note: "After the run" }), " · “After the run”");
  assert.equal(noted({ note: "" }), "");
  assert.equal(noted({}), "");
});
