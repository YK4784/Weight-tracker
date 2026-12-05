import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { FAST_LOSS_DAYS, FORECAST_MAX_DAYS, KG_PER_LB, OVERALL_MIN_DAYS, RATE_DAYS, dateOf, dayOf, forecastGoal, formatAmount, formatWeight, fromTenths, goalProgress, maxGoalRate, normalizeGoal, overallRate, prettyDate, toTenths } from "../dist/model.mjs";
import { duration } from "../dist/words.mjs";
import { HOLD_TENTHS, expected, fastLossText, forecastView, holdingOf, progressView, signedRate } from "../dist/goal.mjs";

// The goal's views under the average: what progressView, fastLossText and
// forecastView in goal.mjs say for each state of a goal, in each weight unit.
// Every figure is worked out here with model.mjs, as app.mjs works it out.

const UNITS = ["kg", "lb", "st"];
const TODAY = "2026-12-01";
const MINUS = "−";
const NBSP = " ";
const shiftDays = (date, days) => dateOf(dayOf(date) + days);
// A date as the overview writes it: without the year in this year.
const short = date => date.slice(0, 4) === TODAY.slice(0, 4) ? prettyDate(date) : prettyDate(date, "full");
// A rate's figure in `unit`, to at most two decimals: 0.5 kg a week is "1.1" lb.
const rateFormat = new Intl.NumberFormat("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 2 });
const rateFigure = (perWeek, unit) => rateFormat.format(Math.abs(unit === "kg" ? perWeek : perWeek / KG_PER_LB));
const rateName = unit => unit === "kg" ? "kg" : "lb";

// Goals from 80 kg: losing to 70 kg, gaining to 90 kg, and keeping 70 kg.
const LOSE = normalizeGoal({ weight: 70, startWeight: 80, startDate: "2026-10-01", rate: 0.5 });
const GAIN = normalizeGoal({ weight: 90, startWeight: 80, startDate: "2026-10-01", rate: 0.25 });
const KEEP = normalizeGoal({ weight: 70, startWeight: 70, startDate: "2026-10-01" });
const NO_RATE = { ...LOSE, rate: null };

test("goal.mjs reads only its arguments and model.mjs and words.mjs, never the page", async () => {
  const source = await readFile(new URL("../dist/goal.mjs", import.meta.url), "utf8");
  const code = source.replace(/^\s*\/\/.*$/gm, "");
  assert.deepEqual([...code.matchAll(/^import\b[^;]*?\bfrom\s+"([^"]+)"/gm)].map(match => match[1]), ["./model.mjs", "./words.mjs"]);
  // Names of app.mjs's state, outside the words and not as properties such as weeklyRate.state.
  assert.doesNotMatch(code.replace(/"(?:[^"\\]|\\.)*"/g, '""'), /(?<![.\w])(document|window|navigator|localStorage|sessionStorage|location|state|status|trend|rateSource|account)\b|\$\(/);
});

test("signedRate gives a weekly rate with its sign, in kg or in pounds for lb and st", () => {
  for (const unit of UNITS) {
    assert.equal(signedRate(-0.5, unit), MINUS + rateFigure(0.5, unit) + " " + rateName(unit) + "/wk");
    assert.equal(signedRate(0.25, unit), "+" + rateFigure(0.25, unit) + " " + rateName(unit) + "/wk");
    assert.equal(signedRate(0, unit), rateFigure(0, unit) + " " + rateName(unit) + "/wk");
  }
  assert.equal(signedRate(-0.5, "kg"), MINUS + "0.5 kg/wk");
  assert.equal(signedRate(0.25, "kg"), "+0.25 kg/wk");
  assert.equal(signedRate(-0.5, "lb"), MINUS + "1.1 lb/wk");
  assert.equal(signedRate(-0.5, "st"), MINUS + "1.1 lb/wk");
});

test("expected gives when a forecast row is due, with how long until then for the next milestone", () => {
  const due = shiftDays(TODAY, 5);
  assert.equal(expected({ date: null, days: FORECAST_MAX_DAYS + 1 }, true, TODAY), "Over " + FORECAST_MAX_DAYS / 365 + " years");
  assert.equal(expected({ date: TODAY, days: 0 }, true, TODAY), "Any day now");
  assert.equal(expected({ date: TODAY, days: 0 }, false, TODAY), "Any day now");
  assert.equal(expected({ date: shiftDays(TODAY, 1), days: 1 }, true, TODAY), short(shiftDays(TODAY, 1)) + " · tomorrow");
  assert.equal(expected({ date: due, days: 5 }, true, TODAY), short(due) + " · in " + duration(5));
  assert.equal(expected({ date: due, days: 5 }, false, TODAY), short(due));
  assert.equal(expected({ date: shiftDays(TODAY, 40), days: 40 }, true, TODAY), short(shiftDays(TODAY, 40)) + " · in " + duration(40));
  // Next year's dates carry the year.
  const later = shiftDays(TODAY, 60);
  assert.notEqual(later.slice(0, 4), TODAY.slice(0, 4));
  assert.equal(expected({ date: later, days: 60 }, false, TODAY), prettyDate(later, "full"));
  assert.equal(expected({ date: TODAY, days: 3 }, false, "2025-06-01"), prettyDate(TODAY, "full"));
});

test("progressView shows nothing without a goal", () => {
  assert.deepEqual(progressView(null, { unit: "kg", since: null, today: TODAY }), { shown: false });
});

test("progressView waits on a weigh-in before it measures, without the track or the date", () => {
  for (const unit of UNITS) {
    for (const goal of [LOSE, GAIN, KEEP]) {
      const shown = goalProgress(goal, null, unit);
      const view = progressView(shown, { unit, since: "2026-11-19", today: TODAY });
      assert.deepEqual(view, { shown: true, track: null, pending: true, note: { text: "Log a weigh-in to see your progress toward " + formatWeight(shown.goal, unit) + "." } });
    }
  }
});

test("progressView says how far a goal to keep is, without the track", () => {
  for (const unit of UNITS) {
    const at = progressView(goalProgress(KEEP, 70, unit), { unit, since: null, today: TODAY });
    assert.deepEqual(at, { shown: true, track: null, pending: false, note: { lead: "At your goal", rest: " of " + formatWeight(70, unit), prefix: "" } });

    const aboveProgress = goalProgress(KEEP, 71.2, unit);
    assert.ok(aboveProgress.difference > 0);
    const above = progressView(aboveProgress, { unit, since: null, today: TODAY });
    assert.equal(above.track, null);
    assert.equal(above.pending, false);
    assert.deepEqual(above.note, { lead: formatAmount(aboveProgress.difference, unit) + " above", rest: " your goal of " + formatWeight(70, unit), prefix: "" });

    // The smallest step off the goal shown, 0.1 of the unit, counts.
    const justAbove = goalProgress(KEEP, 70 + (unit === "kg" ? 0.1 : 0.1 * KG_PER_LB), unit);
    assert.equal(progressView(justAbove, { unit, since: null, today: TODAY }).note.lead, formatAmount(justAbove.difference, unit) + " above");
    assert.equal(progressView(justAbove, { unit, since: null, today: TODAY }).note.lead, "0.1 " + (unit === "kg" ? "kg" : "lb") + " above");

    const belowProgress = goalProgress(KEEP, 68.6, unit);
    assert.ok(belowProgress.difference < 0);
    const below = progressView(belowProgress, { unit, since: null, today: TODAY });
    assert.deepEqual(below.note, { lead: formatAmount(belowProgress.difference, unit) + " below", rest: " your goal of " + formatWeight(70, unit), prefix: "" });
  }
});

test("progressView starts the note with the last weigh-in's date when it isn't today", () => {
  for (const unit of UNITS) {
    const keep = progressView(goalProgress(KEEP, 70, unit), { unit, since: "2026-11-19", today: TODAY });
    assert.equal(keep.note.prefix, "As of " + prettyDate("2026-11-19") + " · ");
    assert.equal(keep.note.prefix, "As of Nov 19 · ");
    const lose = progressView(goalProgress(LOSE, 76, unit), { unit, since: "2025-12-28", today: TODAY });
    assert.equal(lose.note.prefix, "As of " + prettyDate("2025-12-28", "full") + " · ");
    const reached = progressView(goalProgress(LOSE, 69, unit), { unit, since: "2026-11-30", today: TODAY });
    assert.equal(reached.note.prefix, "As of Nov 30 · ");
    assert.equal(progressView(goalProgress(LOSE, 76, unit), { unit, since: null, today: TODAY }).note.prefix, "");
  }
});

// The track's ticks: one at each milestone but the last, at its own share of
// the way in tenths of the unit, in order and inside the track.
const tickAt = (shown, milestone, unit) => (toTenths(milestone.weight, unit) - toTenths(shown.start, unit)) / (toTenths(shown.goal, unit) - toTenths(shown.start, unit));
function checkTrack(view, shown, unit) {
  const count = shown.milestones.length;
  assert.equal(view.track.fill, shown.overall);
  assert.deepEqual(view.track.ticks, shown.milestones.slice(0, -1).map(milestone => tickAt(shown, milestone, unit)));
  assert.equal(view.track.ticks.length, count - 1);
  assert.ok(view.track.ticks.every((at, i) => at > 0 && at < 1 && (!i || at > view.track.ticks[i - 1])));
  // Within half a tenth of the unit of where index / count would put it.
  const total = Math.abs(toTenths(shown.goal, unit) - toTenths(shown.start, unit));
  view.track.ticks.forEach((at, i) => assert.ok(Math.abs(at - (i + 1) / count) <= 0.5 / total + 1e-12));
}

test("progressView says a goal is reached, and by how much past it", () => {
  for (const unit of UNITS) {
    for (const [goal, average, past] of [[LOSE, 70, null], [LOSE, 68.5, " below "], [GAIN, 90, null], [GAIN, 91.5, " above "]]) {
      const shown = goalProgress(goal, average, unit);
      assert.ok(shown.reached);
      const view = progressView(shown, { unit, since: null, today: TODAY });
      assert.equal(view.shown, true);
      assert.equal(view.pending, false);
      checkTrack(view, shown, unit);
      assert.equal(view.track.fill, 1);
      assert.deepEqual(view.note, {
        lead: "Goal reached",
        rest: past ? " · " + formatAmount(Math.abs(shown.difference), unit) + past + formatWeight(shown.goal, unit) : "",
        prefix: ""
      });
    }
  }
});

test("progressView says how far the average is behind where the goal started", () => {
  for (const unit of UNITS) {
    for (const [goal, average, side] of [[LOSE, 81.3, " above"], [GAIN, 78.7, " below"]]) {
      const shown = goalProgress(goal, average, unit);
      assert.ok(shown.behindStart > 0);
      const view = progressView(shown, { unit, since: null, today: TODAY });
      checkTrack(view, shown, unit);
      assert.equal(view.track.fill, 0);
      assert.deepEqual(view.note, {
        lead: formatAmount(shown.toGo, unit) + " to go",
        rest: " · " + formatAmount(shown.behindStart, unit) + side + " where you started",
        prefix: ""
      });
    }
  }
});

test("progressView says how far to the next milestone and the goal, and the share of the way", () => {
  for (const unit of UNITS) {
    for (const [goal, average] of [[LOSE, 76.4], [GAIN, 83.6], [LOSE, 79.95]]) {
      const shown = goalProgress(goal, average, unit);
      const count = shown.milestones.length;
      assert.ok(!shown.reached && !shown.behindStart && shown.next.index < count);
      const view = progressView(shown, { unit, since: null, today: TODAY });
      checkTrack(view, shown, unit);
      const at = formatWeight(shown.next.weight, unit);
      assert.deepEqual(view.note, {
        lead: formatAmount(shown.toGo, unit) + " to go",
        rest: " · " + formatAmount(shown.next.toGo, unit) + " to milestone " + shown.next.index + " of " + count + ", at " + at.replaceAll(" ", NBSP) +
          " · " + Math.floor(shown.overall * 100) + "% of the way",
        prefix: ""
      });
      // The next milestone's weight doesn't wrap: "9 st 9.0 lb" keeps its spaces.
      assert.ok(!view.note.rest.split(", at ")[1].split(" · ")[0].includes(" "));
    }
  }
  // 76.4 kg is 36% of the way from 80 to 70 kg, past milestone 3 at 77.0 kg,
  // so the next is milestone 4 at 76.0 kg, 0.4 kg away.
  const shown = goalProgress(LOSE, 76.4, "kg");
  assert.equal(progressView(shown, { unit: "kg", since: null, today: TODAY }).note.rest, " · 0.4 kg to milestone 4 of 10, at 76.0" + NBSP + "kg · 36% of the way");
});

test("progressView leaves out the next milestone when it's the goal", () => {
  for (const unit of UNITS) {
    for (const [goal, average] of [[LOSE, 70.6], [GAIN, 89.4]]) {
      const shown = goalProgress(goal, average, unit);
      assert.equal(shown.next.index, shown.milestones.length);
      const view = progressView(shown, { unit, since: null, today: TODAY });
      checkTrack(view, shown, unit);
      assert.deepEqual(view.note, { lead: formatAmount(shown.toGo, unit) + " to go", rest: " · " + Math.floor(shown.overall * 100) + "% of the way", prefix: "" });
    }
  }
});

test("progressView puts each tick at its milestone, so the fill reaches it as the milestone is reached", () => {
  // 1.5 kg in 10 milestones: each rounds to 0.1 kg, so milestone 1 is at
  // 79.9 kg, 0.1 kg or 7% of the way, not at 10%, and milestone 2 at 79.7 kg, 20%.
  const short = normalizeGoal({ weight: 78.5, startWeight: 80, startDate: "2026-10-01" });
  const shown = goalProgress(short, 80, "kg");
  assert.equal(shown.milestones.length, 10);
  assert.deepEqual(shown.milestones.slice(0, 3).map(milestone => milestone.weight), [79.9, 79.7, 79.6]);
  const view = progressView(shown, { unit: "kg", since: null, today: TODAY });
  assert.deepEqual(view.track.ticks, [1, 3, 4, 6, 7, 9, 10, 12, 13].map(tenths => tenths / 15));
  assert.notDeepEqual(view.track.ticks, [1, 2, 3, 4, 5, 6, 7, 8, 9].map(index => index / 10));
  for (const unit of UNITS) {
    for (const goal of [short, LOSE, GAIN, normalizeGoal({ weight: 81.3, startWeight: 80, startDate: "2026-10-01", milestones: 7 })]) {
      const sign = goal.weight < goal.startWeight ? -1 : 1;
      const start = toTenths(goal.startWeight, unit);
      const total = Math.abs(toTenths(goal.weight, unit) - start);
      // Every average as shown along the way: the fill is past a tick
      // exactly when that milestone counts as reached.
      for (let done = 0; done < total; done++) {
        const progress = goalProgress(goal, fromTenths(start + sign * done, unit), unit);
        const { track } = progressView(progress, { unit, since: null, today: TODAY });
        checkTrack({ track }, progress, unit);
        assert.equal(track.ticks.filter(at => track.fill >= at).length, Math.min(progress.completed, track.ticks.length), unit + " " + goal.weight + " at " + done);
      }
    }
  }
  // Where index / count and the rounded weights agree, the ticks are as before.
  const even = progressView(goalProgress(LOSE, 76.4, "kg"), { unit: "kg", since: null, today: TODAY });
  assert.deepEqual(even.track.ticks, [1, 2, 3, 4, 5, 6, 7, 8, 9].map(index => index / 10));
});

test("progressView's ticks follow a goal with fewer milestones", () => {
  const goal = normalizeGoal({ weight: 79, startWeight: 80, startDate: "2026-10-01", milestones: 4 });
  const shown = goalProgress(goal, 79.6, "kg");
  const view = progressView(shown, { unit: "kg", since: null, today: TODAY });
  // 1 kg in 4: milestones at 79.8, 79.5 and 79.3 kg, rounded from 79.75 and
  // 79.25, so the ticks sit at 20%, 50% and 70%, where those weights are.
  assert.deepEqual(shown.milestones.map(milestone => milestone.weight), [79.8, 79.5, 79.3, 79]);
  assert.deepEqual(view.track.ticks, [0.2, 0.5, 0.7]);
  assert.equal(view.track.fill, shown.overall);
});

// Once a goal with a choice has been reached: the views as holdingOf sets them.
const AT = { stay: "at", stayRange: null };
const AROUND = { stay: "around", stayRange: 1 };
const BEYOND = { stay: "beyond", stayRange: null };
// The weight `tenths` tenths of `unit` from `kg`, as shown.
const offBy = (kg, tenths, unit) => fromTenths(toTenths(kg, unit) + tenths, unit);
const held = (goal, average, unit, holding, since = null) => progressView(goalProgress(goal, average, unit), { unit, since, today: TODAY, holding });
const note = (lead, rest) => ({ lead, rest, prefix: "" });

test("holdingOf applies only to a goal with a choice that its average has reached since the start", () => {
  const reading = (date, average) => ({ date, average });
  const back = [reading("2026-10-01", 80), reading("2026-11-01", 69.8), reading("2026-11-20", 71.2)];
  for (const unit of UNITS) {
    assert.equal(holdingOf(null, back, unit), null);
    assert.equal(holdingOf({ ...LOSE, stay: null }, back, unit), null);
    assert.equal(holdingOf({ ...LOSE, stay: "at" }, back.slice(0, 1), unit), null);
    // Reached and then drifted back still holds.
    assert.deepEqual(holdingOf({ ...LOSE, stay: "at" }, back, unit), AT);
    assert.deepEqual(holdingOf(normalizeGoal({ ...LOSE, stay: "around", stayRange: 1.5 }), back, unit), { stay: "around", stayRange: 1.5 });
    assert.deepEqual(holdingOf({ ...LOSE, stay: "beyond" }, back, unit), BEYOND);
    // Reached only before the goal's start.
    assert.equal(holdingOf({ ...LOSE, startDate: "2026-11-10", stay: "at" }, back, unit), null);
    // A goal to stay at its start weight holds from its start.
    assert.deepEqual(holdingOf({ ...KEEP, stay: "at" }, [], unit), AT);
  }
});

test("progressView without a choice, or before the goal is reached, says what it did before", () => {
  for (const unit of UNITS) {
    for (const [goal, average] of [[LOSE, 76.4], [LOSE, 70.3], [LOSE, 69], [GAIN, 85], [KEEP, 71.2]]) {
      const shown = goalProgress(goal, average, unit);
      assert.deepEqual(progressView(shown, { unit, since: "2026-11-19", today: TODAY, holding: null }), progressView(shown, { unit, since: "2026-11-19", today: TODAY }));
    }
  }
  assert.equal(progressView(goalProgress(LOSE, 70.3, "kg"), { unit: "kg", since: null, today: TODAY, holding: null }).note.lead, "0.3 kg to go");
});

test("progressView, once a goal is reached, still waits on a weigh-in before it measures", () => {
  for (const unit of UNITS) {
    const view = held(LOSE, null, unit, AT);
    assert.equal(view.pending, true);
    assert.equal(view.note.text, "Log a weigh-in to see your progress toward " + formatWeight(70, unit) + ".");
  }
});

test("progressView holds at a goal to stay at within 0.5 kg, or 1 lb, without the track", () => {
  assert.deepEqual(held(LOSE, 70.5, "kg", AT), { shown: true, track: null, pending: false, note: note("Holding at your goal", " of 70.0 kg") });
  assert.deepEqual(held(LOSE, 69.5, "kg", AT).note, note("Holding at your goal", " of 70.0 kg"));
  assert.deepEqual(held(LOSE, 70.7, "kg", AT).note, note("0.7 kg above your goal", " of 70.0 kg"));
  assert.deepEqual(held(LOSE, 69.4, "kg", AT).note, note("0.6 kg below your goal", " of 70.0 kg"));
  // 70.4 kg shows as 155.2 lb, 0.9 lb over the goal's 154.3 lb, and 70.5 kg as 155.4 lb.
  assert.deepEqual(held(LOSE, 70.4, "lb", AT).note, note("Holding at your goal", " of 154.3 lb"));
  assert.deepEqual(held(LOSE, 70.5, "lb", AT).note, note("1.1 lb above your goal", " of 154.3 lb"));
  assert.deepEqual(held(LOSE, 70.5, "st", AT).note, note("1.1 lb above your goal", " of 11 st 0.3 lb"));
  for (const unit of UNITS) {
    const edge = HOLD_TENTHS[unit];
    assert.equal(edge, unit === "kg" ? 5 : 10);
    for (const goal of [LOSE, GAIN, KEEP]) {
      const target = goal.weight;
      const of = " of " + formatWeight(target, unit);
      const view = held(goal, offBy(target, edge, unit), unit, AT);
      assert.equal(view.track, null);
      assert.equal(view.pending, false);
      assert.deepEqual(view.note, note("Holding at your goal", of));
      assert.deepEqual(held(goal, offBy(target, -edge, unit), unit, AT).note, note("Holding at your goal", of));
      assert.deepEqual(held(goal, target, unit, AT).note, note("Holding at your goal", of));
      assert.deepEqual(held(goal, offBy(target, edge + 1, unit), unit, AT).note, note(formatAmount(fromTenths(edge + 1, unit), unit) + " above your goal", of));
      assert.deepEqual(held(goal, offBy(target, -edge - 1, unit), unit, AT).note, note(formatAmount(fromTenths(edge + 1, unit), unit) + " below your goal", of));
    }
  }
});

test("progressView holds a goal to stay around within its range, and says how far outside it", () => {
  assert.deepEqual(held(LOSE, 71, "kg", AROUND), { shown: true, track: null, pending: false, note: note("Within 1.0 kg of your goal", " of 70.0 kg") });
  assert.deepEqual(held(LOSE, 69, "kg", AROUND).note, note("Within 1.0 kg of your goal", " of 70.0 kg"));
  assert.deepEqual(held(LOSE, 71.6, "kg", AROUND).note, note("0.6 kg above your range", " around 70.0 kg"));
  assert.deepEqual(held(LOSE, 68.7, "kg", AROUND).note, note("0.3 kg below your range", " around 70.0 kg"));
  // The default range for pounds and stones, 0.91 kg, is 2.0 lb.
  const pounds = { stay: "around", stayRange: 0.91 };
  assert.deepEqual(held(LOSE, offBy(70, 20, "lb"), "lb", pounds).note, note("Within 2.0 lb of your goal", " of 154.3 lb"));
  assert.deepEqual(held(LOSE, offBy(70, 21, "lb"), "lb", pounds).note, note("0.1 lb above your range", " around 154.3 lb"));
  assert.deepEqual(held(LOSE, offBy(70, -25, "st"), "st", pounds).note, note("0.5 lb below your range", " around 11 st 0.3 lb"));
  for (const unit of UNITS) {
    const range = toTenths(AROUND.stayRange, unit);
    for (const goal of [LOSE, GAIN, KEEP]) {
      const target = goal.weight;
      const within = note("Within " + formatAmount(AROUND.stayRange, unit) + " of your goal", " of " + formatWeight(target, unit));
      assert.deepEqual(held(goal, offBy(target, range, unit), unit, AROUND).note, within);
      assert.deepEqual(held(goal, offBy(target, -range, unit), unit, AROUND).note, within);
      assert.deepEqual(held(goal, target, unit, AROUND).note, within);
      assert.deepEqual(held(goal, offBy(target, range + 3, unit), unit, AROUND).note, note(formatAmount(fromTenths(3, unit), unit) + " above your range", " around " + formatWeight(target, unit)));
      assert.deepEqual(held(goal, offBy(target, -range - 1, unit), unit, AROUND).note, note(formatAmount(fromTenths(1, unit), unit) + " below your range", " around " + formatWeight(target, unit)));
      assert.equal(held(goal, offBy(target, range + 3, unit), unit, AROUND).track, null);
    }
  }
});

test("progressView holds a goal to stay past at or past it, and says how far back it is", () => {
  assert.deepEqual(held(LOSE, 70, "kg", BEYOND), { shown: true, track: null, pending: false, note: note("At your goal", " of 70.0 kg") });
  assert.deepEqual(held(LOSE, 66.2, "kg", BEYOND).note, note("Below your goal", " of 70.0 kg"));
  assert.deepEqual(held(LOSE, 70.4, "kg", BEYOND).note, note("0.4 kg above your goal", " of 70.0 kg"));
  // A gain goal mirrors it.
  assert.deepEqual(held(GAIN, 90, "kg", BEYOND).note, note("At your goal", " of 90.0 kg"));
  assert.deepEqual(held(GAIN, 92, "kg", BEYOND).note, note("Above your goal", " of 90.0 kg"));
  assert.deepEqual(held(GAIN, 89.6, "kg", BEYOND).note, note("0.4 kg below your goal", " of 90.0 kg"));
  for (const unit of UNITS) {
    for (const [goal, sign, past] of [[LOSE, -1, "Below your goal"], [GAIN, 1, "Above your goal"]]) {
      const of = " of " + formatWeight(goal.weight, unit);
      assert.deepEqual(held(goal, goal.weight, unit, BEYOND).note, note("At your goal", of));
      assert.deepEqual(held(goal, offBy(goal.weight, sign, unit), unit, BEYOND).note, note(past, of));
      const back = held(goal, offBy(goal.weight, -sign, unit), unit, BEYOND);
      assert.equal(back.track, null);
      assert.deepEqual(back.note, note(formatAmount(fromTenths(1, unit), unit) + (sign < 0 ? " above" : " below") + " your goal", of));
      // Even a long way back, it measures from the goal, without "to go".
      assert.deepEqual(held(goal, offBy(goal.weight, -sign * 40, unit), unit, BEYOND).note, note(formatAmount(fromTenths(40, unit), unit) + (sign < 0 ? " above" : " below") + " your goal", of));
    }
  }
  // A goal whose weights differ as stored but show as one weight holds at it.
  const close = normalizeGoal({ weight: 70, startWeight: 70.02, startDate: "2026-10-01", stay: "beyond" });
  assert.equal(close.stay, "beyond");
  assert.equal(goalProgress(close, 70.6, "kg").direction, "maintain");
  assert.deepEqual(held(close, 70.6, "kg", BEYOND).note, note("0.6 kg above your goal", " of 70.0 kg"));
  assert.deepEqual(held(close, 70.3, "kg", BEYOND).note, note("Holding at your goal", " of 70.0 kg"));
});

test("progressView words a goal to keep by its choice in place of how far off it is", () => {
  assert.deepEqual(held(KEEP, 70.3, "kg", AT).note, note("Holding at your goal", " of 70.0 kg"));
  assert.deepEqual(held(KEEP, 71.2, "kg", AT).note, note("1.2 kg above your goal", " of 70.0 kg"));
  assert.deepEqual(held(KEEP, 70.8, "kg", AROUND).note, note("Within 1.0 kg of your goal", " of 70.0 kg"));
  assert.deepEqual(held(KEEP, 68.6, "kg", AROUND).note, note("0.4 kg below your range", " around 70.0 kg"));
  // Without a choice, as before.
  assert.deepEqual(held(KEEP, 71.2, "kg", null).note, note("1.2 kg above", " your goal of 70.0 kg"));
});

test("progressView starts a held goal's note with the last weigh-in's date when it isn't today", () => {
  for (const unit of UNITS) {
    for (const holding of [AT, AROUND, BEYOND]) {
      assert.equal(held(LOSE, 70.9, unit, holding, "2026-11-19").note.prefix, "As of Nov 19 · ");
      assert.equal(held(LOSE, 70.9, unit, holding, "2025-12-28").note.prefix, "As of " + prettyDate("2025-12-28", "full") + " · ");
      assert.equal(held(LOSE, 70.9, unit, holding).note.prefix, "");
    }
  }
});

test("fastLossText names the goal's cap in the unit and the weeks it has held", () => {
  for (const unit of UNITS) {
    for (const startWeight of [80, 140]) {
      const goal = { ...LOSE, startWeight };
      assert.equal(fastLossText(goal, unit), "Your weight has come down faster than " + formatAmount(maxGoalRate(startWeight), unit) + " a week for " + FAST_LOSS_DAYS / 7 +
        " weeks. Loss this fast raises the risk of gallstones, so it’s worth mentioning to your doctor if you haven’t already.");
    }
  }
  assert.match(fastLossText(LOSE, "kg"), /faster than 1\.2 kg a week for 3 weeks\./);
  assert.match(fastLossText({ ...LOSE, startWeight: 140 }, "lb"), /faster than 3\.3 lb a week/);
});

// The arguments forecastView takes, for a loss goal part-way, with the last
// weigh-in today, in `unit`.
function forecastOf(unit, extra = {}) {
  const goal = extra.goal ?? LOSE;
  return {
    goal, progress: goalProgress(goal, extra.average ?? 76.4, unit), source: null,
    weeklyRate: null, overall: null, lastDate: TODAY, today: TODAY, unit, pending: "Your weekly trend shows after 5 weigh-ins over 2 weeks.",
    ...extra
  };
}
const MOVING_DOWN = { state: "moving", perWeek: -0.4 };
const MOVING_UP = { state: "moving", perWeek: 0.3 };

test("forecastView is closed without a goal, for a goal to keep, once reached and before a weigh-in", () => {
  for (const unit of UNITS) {
    assert.deepEqual(forecastView(forecastOf(unit, { goal: null, progress: null })), { open: false });
    assert.deepEqual(forecastView(forecastOf(unit, { goal: KEEP, progress: goalProgress(KEEP, 71, unit) })), { open: false });
    assert.deepEqual(forecastView(forecastOf(unit, { progress: goalProgress(LOSE, 69, unit) })), { open: false });
    assert.deepEqual(forecastView(forecastOf(unit, { progress: goalProgress(LOSE, null, unit) })), { open: false });
    assert.equal(forecastView(forecastOf(unit)).open, true);
  }
});

test("forecastView is closed once a goal with a choice has been reached, even back from it", () => {
  for (const unit of UNITS) {
    for (const holding of [AT, AROUND, BEYOND]) {
      for (const average of [76.4, 70.3, 69]) {
        assert.deepEqual(forecastView(forecastOf(unit, { average, holding, weeklyRate: MOVING_DOWN, overall: -0.4 })), { open: false });
      }
    }
    // Without a choice it opens as before.
    const open = forecastView(forecastOf(unit, { weeklyRate: MOVING_DOWN, overall: -0.4 }));
    assert.equal(open.open, true);
    assert.deepEqual(forecastView(forecastOf(unit, { weeklyRate: MOVING_DOWN, overall: -0.4, holding: null })), open);
  }
});

test("forecastView picks the target rate, or without one the weekly trend, unless a rate was picked", () => {
  for (const unit of UNITS) {
    assert.equal(forecastView(forecastOf(unit)).checked, "committed");
    assert.equal(forecastView(forecastOf(unit, { goal: NO_RATE })).checked, "current");
    for (const source of ["committed", "current", "overall"]) {
      assert.equal(forecastView(forecastOf(unit, { source })).checked, source);
      assert.equal(forecastView(forecastOf(unit, { goal: NO_RATE, source })).checked, source);
    }
  }
});

test("forecastView labels the three rates, signed toward the goal, and marks the empty ones", () => {
  for (const unit of UNITS) {
    const lose = forecastView(forecastOf(unit, { weeklyRate: MOVING_DOWN, overall: -0.3 }));
    assert.deepEqual(lose.rates, {
      committed: { text: signedRate(-LOSE.rate, unit), empty: false },
      current: { text: signedRate(-0.4, unit), empty: false },
      overall: { text: signedRate(-0.3, unit), empty: false }
    });
    assert.ok(lose.rates.committed.text.startsWith(MINUS));
    assert.equal(lose.overallName, "Since " + prettyDate(LOSE.startDate));

    const gain = forecastView(forecastOf(unit, { goal: GAIN, average: 83.6, weeklyRate: MOVING_UP, overall: 0.2 }));
    assert.deepEqual(gain.rates.committed, { text: signedRate(GAIN.rate, unit), empty: false });
    assert.ok(gain.rates.committed.text.startsWith("+"));

    const none = forecastView(forecastOf(unit, { goal: NO_RATE }));
    assert.deepEqual(none.rates, {
      committed: { text: "Not set", empty: true },
      current: { text: "Not yet", empty: true },
      overall: { text: "Not yet", empty: true }
    });
    assert.deepEqual(forecastView(forecastOf(unit, { weeklyRate: { state: "steady", perWeek: 0 } })).rates.current, { text: "Steady", empty: true });
    assert.deepEqual(forecastView(forecastOf(unit, { weeklyRate: { state: "unclear", perWeek: -0.2 } })).rates.current, { text: "Not clear yet", empty: true });
    assert.deepEqual(forecastView(forecastOf(unit, { average: 80, overall: 0 })).rates.overall, { text: "No change", empty: true });
    // A rate moving away from the goal still shows, with its sign.
    assert.deepEqual(forecastView(forecastOf(unit, { weeklyRate: MOVING_UP, overall: 0.2 })).rates.current, { text: signedRate(0.3, unit), empty: false });
    assert.deepEqual(forecastView(forecastOf(unit, { overall: 0.2 })).rates.overall, { text: signedRate(0.2, unit), empty: false });
  }
  // A start date in another year carries the year.
  const older = { ...LOSE, startDate: "2025-11-20" };
  assert.equal(forecastView(forecastOf("kg", { goal: older })).overallName, "Since " + prettyDate("2025-11-20", "full"));
});

test("forecastView says a slow change since the start is too small to forecast from, not that there's none", () => {
  // The rate passed as 0 stands for one that shows as 0.0 while the average,
  // as shown, has moved. A gain goal's slow gain, and a slow change away from
  // the goal, read the same.
  for (const unit of UNITS) {
    const per = unit === "kg" ? "kg" : "lb";
    const slow = "Your 10-day average has moved less than 0.1 " + per + " a week since " + short(LOSE.startDate) + ", so there’s no date to forecast.";
    const still = "Your 10-day average hasn’t changed since " + short(LOSE.startDate) + ", so there’s no date to forecast.";
    for (const [goal, average] of [[LOSE, 79.4], [LOSE, 80.6], [GAIN, 80.6], [GAIN, 79.4]]) {
      const view = forecastView(forecastOf(unit, { goal, average, source: "overall", overall: 0 }));
      assert.deepEqual(view.rates.overall, { text: "Under 0.1 " + per + "/wk", empty: true }, unit + " " + average);
      assert.deepEqual(view.lead, { text: slow }, unit + " " + average);
      assert.ok(!/No change|hasn’t changed/.test(view.rates.overall.text + view.lead.text));
    }
    // An average that, as shown, is still the start weight hasn't changed,
    // though it isn't exactly the start weight.
    for (const average of [80, 80.01, 80.02]) {
      assert.equal(toTenths(average, unit), toTenths(LOSE.startWeight, unit));
      const view = forecastView(forecastOf(unit, { average, source: "overall", overall: 0 }));
      assert.deepEqual(view.rates.overall, { text: "No change", empty: true }, unit + " " + average);
      assert.deepEqual(view.lead, { text: still }, unit + " " + average);
    }
    // From overallRate itself: 0.15 kg in the 61 days from Oct 1 to the last
    // weigh-in today is about 0.02 kg (0.04 lb) a week, which shows as 0.0,
    // while the average shows 0.1 kg (0.4 lb) off the start.
    for (const [goal, average] of [[LOSE, 79.85], [GAIN, 80.15]]) {
      const overall = overallRate(goal, average, TODAY, unit);
      assert.equal(overall, 0, unit + " " + average);
      assert.notEqual(toTenths(average, unit), toTenths(goal.startWeight, unit));
      const view = forecastView(forecastOf(unit, { goal, average, source: "overall", overall }));
      assert.deepEqual(view.rates.overall, { text: "Under 0.1 " + per + "/wk", empty: true }, unit + " " + average);
      assert.deepEqual(view.lead, { text: slow }, unit + " " + average);
    }
    // One tenth of the unit off the start, as shown, is a change.
    const tenthOff = forecastView(forecastOf(unit, { average: fromTenths(toTenths(80, unit) - 1, unit), source: "overall", overall: 0 }));
    assert.deepEqual(tenthOff.lead, { text: slow });
  }
});

test("forecastView offers to add a target rate when the goal has none", () => {
  for (const unit of UNITS) {
    const view = forecastView(forecastOf(unit, { goal: NO_RATE, source: "committed", weeklyRate: MOVING_DOWN }));
    assert.deepEqual(view.lead, { button: "Add a target rate", after: " to forecast from the pace you’re aiming for." });
    assert.equal(view.table, false);
    assert.equal(view.rows, null);
  }
});

test("forecastView says why the weekly trend gives no date", () => {
  for (const unit of UNITS) {
    const pending = forecastOf(unit, { source: "current" });
    assert.deepEqual(forecastView(pending).lead, { text: pending.pending });
    assert.deepEqual(forecastView(forecastOf(unit, { source: "current", weeklyRate: { state: "unclear", perWeek: -0.2 } })).lead,
      { text: "Your weekly trend isn’t clear yet, so there’s no date to forecast." });
    assert.deepEqual(forecastView(forecastOf(unit, { source: "current", weeklyRate: { state: "steady", perWeek: 0 } })).lead,
      { text: "Your weight is steady, so there’s no date to forecast." });
    const away = forecastView(forecastOf(unit, { source: "current", weeklyRate: MOVING_UP }));
    assert.deepEqual(away.lead, { text: "Your weight is going up over the last " + RATE_DAYS / 7 + " weeks, away from your goal, so there’s no date to forecast." });
    assert.equal(away.table, false);
    assert.equal(away.rows, null);
    const gainAway = forecastView(forecastOf(unit, { goal: GAIN, average: 83.6, source: "current", weeklyRate: MOVING_DOWN }));
    assert.deepEqual(gainAway.lead, { text: "Your weight is going down over the last " + RATE_DAYS / 7 + " weeks, away from your goal, so there’s no date to forecast." });
  }
});

test("forecastView says why the rate since the start gives no date", () => {
  for (const unit of UNITS) {
    // A goal started 6 days ago, with the last weigh-in today.
    const recent = { ...LOSE, startDate: shiftDays(TODAY, -6) };
    const early = forecastView(forecastOf(unit, { goal: recent, source: "overall" }));
    assert.deepEqual(early.lead, { text: "Your rate since you started shows from " + short(shiftDays(recent.startDate, OVERALL_MIN_DAYS)) + "." });
    assert.deepEqual(forecastView(forecastOf(unit, { average: 80, source: "overall", overall: 0 })).lead,
      { text: "Your 10-day average hasn’t changed since " + short(LOSE.startDate) + ", so there’s no date to forecast." });
    assert.deepEqual(forecastView(forecastOf(unit, { source: "overall", overall: 0.2 })).lead,
      { text: "Your 10-day average is higher than when you started, away from your goal, so there’s no date to forecast." });
    assert.deepEqual(forecastView(forecastOf(unit, { goal: GAIN, average: 83.6, source: "overall", overall: -0.2 })).lead,
      { text: "Your 10-day average is lower than when you started, away from your goal, so there’s no date to forecast." });
  }
  assert.deepEqual(forecastView(forecastOf("kg", { goal: { ...LOSE, startDate: "2026-11-25" }, source: "overall" })).lead, { text: "Your rate since you started shows from Dec 9." });
});

test("forecastView never names a day that has come as when the rate since the start shows", () => {
  // The 14 days run to the last weigh-in, so after a break the day they end
  // can be today or past, and the rate then shows after the next weigh-in.
  const after = { text: "Your rate since you started shows after your next weigh-in." };
  for (const unit of UNITS) {
    for (const days of [1, 5, 13]) {
      // Started `days` before today, with the last weigh-in today.
      const goal = { ...LOSE, startDate: shiftDays(TODAY, -days) };
      const from = shiftDays(goal.startDate, OVERALL_MIN_DAYS);
      assert.ok(from > TODAY);
      assert.deepEqual(forecastView(forecastOf(unit, { goal, source: "overall" })).lead, { text: "Your rate since you started shows from " + short(from) + "." });
    }
    for (const days of [14, 15, 20]) {
      // Started `days` before today, with the last weigh-in under 14 days
      // after the start: the day has come with no weigh-in since.
      const goal = { ...LOSE, startDate: shiftDays(TODAY, -days) };
      const lastDate = shiftDays(goal.startDate, OVERALL_MIN_DAYS - 1);
      const view = forecastView(forecastOf(unit, { goal, source: "overall", lastDate }));
      assert.deepEqual(view.lead, after, unit + " " + days);
      assert.equal(view.rates.overall.text, "Not yet");
    }
    // Without an average there's no forecast at all, so no day is named.
    for (const startDate of [shiftDays(TODAY, -20), shiftDays(TODAY, -3)]) {
      const goal = { ...LOSE, startDate };
      assert.deepEqual(forecastView(forecastOf(unit, { goal, progress: goalProgress(goal, null, unit), source: "overall", overall: null })), { open: false });
    }
  }
});

// What forecastView should say for a forecast from `perWeek`, worked out with forecastGoal.
function forecastRows(args, perWeek) {
  const rows = forecastGoal(args.progress, perWeek, args.lastDate, args.today);
  const count = args.progress.milestones.length;
  return rows.map((row, i) => ({ label: row.index === count ? "Goal" : row.index + " of " + count, weightKg: row.weight, due: expected(row, i === 0, args.today) }));
}

test("forecastView forecasts from each rate, with a date and how long until the goal", () => {
  for (const unit of UNITS) {
    for (const [source, perWeek, extra] of [
      ["committed", -LOSE.rate, {}],
      ["current", -0.4, { weeklyRate: MOVING_DOWN }],
      ["overall", -0.3, { overall: -0.3 }],
      ["current", -0.4, { weeklyRate: MOVING_DOWN, lastDate: shiftDays(TODAY, -3) }]
    ]) {
      const args = forecastOf(unit, { source, ...extra });
      const view = forecastView(args);
      const rows = forecastGoal(args.progress, perWeek, args.lastDate, TODAY);
      const last = rows.at(-1);
      assert.ok(last.date && last.days > 0);
      assert.equal(view.table, true);
      assert.deepEqual(view.rows, forecastRows(args, perWeek));
      assert.deepEqual(view.lead, {
        before: "At " + rateFigure(perWeek, unit) + " " + rateName(unit) + " a week, you’d reach " + formatWeight(args.progress.goal, unit) + " around ",
        strong: short(last.date),
        after: ", in " + duration(last.days) + "."
      });
      // The first row is the next milestone, with how long until it; the last is the goal.
      assert.equal(view.rows[0].label, args.progress.next.index + " of " + args.progress.milestones.length);
      assert.match(view.rows[0].due, / · in /);
      assert.equal(view.rows.at(-1).label, "Goal");
      assert.doesNotMatch(view.rows.at(-1).due, / · /);
    }
  }
  // 76.4 kg to 70 kg at 0.5 kg a week: the goal is 90 days away, Mar 1.
  const view = forecastView(forecastOf("kg"));
  assert.deepEqual(view.lead, { before: "At 0.5 kg a week, you’d reach 70.0 kg around ", strong: "Mar 1, 2027", after: ", in " + duration(90) + "." });
  assert.equal(view.rows.length, 7);
});

test("forecastView shows the table from two rows, the next milestone and the goal", () => {
  for (const unit of UNITS) {
    // Past milestone 8 at 72 kg, so 9 and the goal are left.
    const args = forecastOf(unit, { average: 71.6 });
    const view = forecastView(args);
    assert.equal(args.progress.next.index, args.progress.milestones.length - 1);
    assert.equal(view.rows.length, 2);
    assert.equal(view.table, true);
    assert.deepEqual(view.rows, forecastRows(args, -LOSE.rate));
  }
});

test("forecastView says when the goal is more than five years away", () => {
  for (const unit of UNITS) {
    const args = forecastOf(unit, { source: "overall", overall: -0.01 });
    const view = forecastView(args);
    assert.equal(forecastGoal(args.progress, -0.01, TODAY, TODAY).at(-1).date, null);
    assert.deepEqual(view.lead, { text: "At " + rateFigure(-0.01, unit) + " " + rateName(unit) + " a week, " + formatWeight(args.progress.goal, unit) + " is more than " + FORECAST_MAX_DAYS / 365 + " years away." });
    assert.equal(view.rows.at(-1).due, "Over " + FORECAST_MAX_DAYS / 365 + " years");
    assert.deepEqual(view.rows, forecastRows(args, -0.01));
  }
});

test("forecastView says any day now when the line has already reached the goal", () => {
  for (const unit of UNITS) {
    // The last weigh-in was 5 days ago, at 70.6 kg, falling 1.5 kg a week.
    const args = forecastOf(unit, { average: 70.6, source: "current", weeklyRate: { state: "moving", perWeek: -1.5 }, lastDate: shiftDays(TODAY, -5) });
    const view = forecastView(args);
    assert.deepEqual(view.lead, { text: "At " + rateFigure(-1.5, unit) + " " + rateName(unit) + " a week, you’d reach " + formatWeight(args.progress.goal, unit) + " any day now." });
    // One row, the goal, so no table.
    assert.deepEqual(view.rows, [{ label: "Goal", weightKg: args.progress.goal, due: "Any day now" }]);
    assert.equal(view.table, false);
  }
});

test("forecastView's next milestone can be due tomorrow", () => {
  for (const unit of UNITS) {
    // Just short of milestone 4 at 76 kg, falling 1 kg a week: a day away.
    const args = forecastOf(unit, { average: 76.15, source: "current", weeklyRate: { state: "moving", perWeek: -1 } });
    const view = forecastView(args);
    const rows = forecastGoal(args.progress, -1, TODAY, TODAY);
    assert.equal(rows[0].days, 1);
    assert.equal(view.rows[0].due, short(shiftDays(TODAY, 1)) + " · tomorrow");
    assert.deepEqual(view.rows, forecastRows(args, -1));
  }
});
