// What the goal's views under the average say: its progress, the note about
// fast loss and the forecast of when it's reached. app.mjs works out the log's
// figures and writes the page (showProgress, showCaution, showForecast); every
// decision and string comes from here. Nothing here reads the page, storage or
// the app's state: each function is handed the unit, today's date and the
// figures, so each branch is tested in Node.
import { FAST_LOSS_DAYS, FORECAST_MAX_DAYS, KG_PER_LB, OVERALL_MIN_DAYS, RATE_DAYS, dateOf, dayOf, forecastGoal, formatAmount, formatWeight, fromTenths, goalReachedOn, maxGoalRate, prettyDate, toTenths } from "./model.mjs";
import { duration } from "./words.mjs";

// A date as the overview writes it: without the year in this year.
const shortDate = (date, today) => date.slice(0, 4) === today.slice(0, 4) ? prettyDate(date) : prettyDate(date, "full");

// Up to two decimals, as the target rate is entered, and at least one.
const rateFormat = new Intl.NumberFormat("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 2 });
// Rates are in kg a week, and show in kg, or in pounds for stones too.
const rateNumber = (perWeek, unit) => rateFormat.format(Math.abs(unit === "kg" ? perWeek : perWeek / KG_PER_LB));
const rateUnit = unit => unit === "kg" ? "kg" : "lb";

// "−0.5 kg/wk", "+1.1 lb/wk", or "0.0 kg/wk" without a change.
export function signedRate(perWeek, unit) {
  return (perWeek < 0 ? "−" : perWeek > 0 ? "+" : "") + rateNumber(perWeek, unit) + " " + rateUnit(unit) + "/wk";
}

// How close to the goal counts as holding at it, for a goal to stay at:
// 0.5 kg, or 1 lb for pounds and for stones, in tenths of the unit shown.
export const HOLD_TENTHS = { kg: 5, lb: 10, st: 10 };

// What the goal's views say once it's been reached, for progressView and
// forecastView: the goal's choice of what happens then, as { stay, stayRange },
// once it has a choice and its 10-day average (`readings`, from calculateTrend)
// has reached it since its start (goalReachedOn in model.mjs). Otherwise null,
// and the views say what they did before the choice existed.
export function holdingOf(goal, readings, unit) {
  if (!goal?.stay || goalReachedOn(goal, readings, unit) === null) return null;
  return { stay: goal.stay, stayRange: goal.stayRange };
}

// The note once a goal has been reached (`holding`, see holdingOf), from where
// the average is against the choice, in tenths of the unit shown, with the
// bounds inside. `off` is the average less the goal in those tenths and `sign`
// the goal's direction, 0 for a goal to stay at its start weight, which can't
// stay past it and so is held at it.
function holdingNote({ stay, stayRange }, off, sign, goal, unit, line) {
  const amount = tenths => formatAmount(fromTenths(tenths, unit), unit);
  const side = off > 0 ? " above" : " below";
  const of = " of " + formatWeight(goal, unit);
  if (stay === "around") {
    const range = toTenths(stayRange, unit);
    if (Math.abs(off) <= range) return line("Within " + formatAmount(stayRange, unit) + " of your goal", of);
    return line(amount(Math.abs(off) - range) + side + " your range", " around " + formatWeight(goal, unit));
  }
  if (stay === "beyond" && sign) {
    if (!off) return line("At your goal", of);
    if (off * sign > 0) return line((sign < 0 ? "Below" : "Above") + " your goal", of);
    return line(amount(Math.abs(off)) + side + " your goal", of);
  }
  if (Math.abs(off) <= HOLD_TENTHS[unit]) return line("Holding at your goal", of);
  return line(amount(Math.abs(off)) + side + " your goal", of);
}

// The progress line under the average, from `shown` (see goalProgress in
// model.mjs): whether it shows, the track's fill and milestone ticks as
// fractions of its width, or null when the track is hidden, whether the note
// is waiting on a weigh-in, and the note: plain `text`, or a bold `lead`
// followed by quieter `rest`, after `prefix`, "As of Nov 19 · " when `since`
// (the last weigh-in, when it isn't today) is set. Once a goal with a choice
// has been reached (`holding`, see holdingOf), the track goes and the note
// says where the average is against that choice.
export function progressView(shown, { unit, since, today, holding = null }) {
  if (!shown) return { shown: false };
  const weight = kg => formatWeight(kg, unit);
  const amount = kg => formatAmount(kg, unit);
  const { current, direction } = shown;
  if (current === null) {
    return { shown: true, track: null, pending: true, note: { text: "Log a weigh-in to see your progress toward " + weight(shown.goal) + "." } };
  }
  const line = (lead, rest = "") => ({ lead, rest, prefix: since ? "As of " + shortDate(since, today) + " · " : "" });
  if (holding) {
    const off = toTenths(current, unit) - toTenths(shown.goal, unit);
    const sign = direction === "lose" ? -1 : direction === "gain" ? 1 : 0;
    return { shown: true, track: null, pending: false, note: holdingNote(holding, off, sign, shown.goal, unit, line) };
  }
  if (direction === "maintain") {
    const off = shown.difference;
    return {
      shown: true, track: null, pending: false,
      note: off === 0 ? line("At your goal", " of " + weight(shown.goal)) : line(amount(off) + (off > 0 ? " above" : " below"), " your goal of " + weight(shown.goal))
    };
  }
  const count = shown.milestones.length;
  // A tick at each milestone but the last, which is the goal at the end of the
  // track, at the milestone's own share of the distance in tenths of the unit,
  // as the fill is: its weight is rounded to those tenths, so on a short goal
  // that isn't index / count, and the fill reaches the tick just as the
  // milestone counts as reached.
  const start = toTenths(shown.start, unit);
  const total = toTenths(shown.goal, unit) - start;
  const track = { fill: shown.overall, ticks: shown.milestones.slice(0, -1).map(milestone => (toTenths(milestone.weight, unit) - start) / total) };
  const losing = direction === "lose";
  if (shown.reached) {
    const past = Math.abs(shown.difference);
    return { shown: true, track, pending: false, note: line("Goal reached", past ? " · " + amount(past) + (losing ? " below " : " above ") + weight(shown.goal) : "") };
  }
  const details = [];
  if (shown.behindStart) details.push(amount(shown.behindStart) + (losing ? " above" : " below") + " where you started");
  else {
    // The next milestone by its weight too, which is what the scale will read,
    // kept on one line: "9 st 9.0 lb" shouldn't wrap before its "lb".
    if (shown.next.index < count) details.push(amount(shown.next.toGo) + " to milestone " + shown.next.index + " of " + count + ", at " + weight(shown.next.weight).replaceAll(" ", " "));
    details.push(Math.floor(shown.overall * 100) + "% of the way");
  }
  return { shown: true, track, pending: false, note: line(amount(shown.toGo) + " to go", details.map(text => " · " + text).join("")) };
}

// The note about fast loss under the progress (see fastLossCaution in model.mjs).
export function fastLossText(goal, unit) {
  return "Your weight has come down faster than " + formatAmount(maxGoalRate(goal.startWeight), unit) + " a week for " + FAST_LOSS_DAYS / 7 +
    " weeks. Loss this fast raises the risk of gallstones, so it’s worth mentioning to your doctor if you haven’t already.";
}

// When the rate since the goal's start shows, while it doesn't yet: from
// OVERALL_MIN_DAYS after the start, counted to the last weigh-in. After a break
// that date can be today or past, and then it shows after the next weigh-in.
function overallPending(goal, today) {
  const from = dateOf(dayOf(goal.startDate) + OVERALL_MIN_DAYS);
  return "Your rate since you started shows " + (from <= today ? "after your next weigh-in." : "from " + shortDate(from, today) + ".");
}

// When a row of the forecast is due. `soon` adds how long until then, as for
// the next milestone: "Nov 26 · in 2 days".
export function expected(row, soon, today) {
  if (!row.date) return "Over " + FORECAST_MAX_DAYS / 365 + " years";
  if (!row.days) return "Any day now";
  return shortDate(row.date, today) + (soon ? " · " + (row.days === 1 ? "tomorrow" : "in " + duration(row.days)) : "");
}

// The forecast of when the goal is reached, which shows only while there is
// distance left to cover. Handed the goal, its `progress` (goalProgress), the
// rate the user picked (`source`, null to pick one from the goal), the weekly
// trend (`weeklyRate`, rateAsOf), the rate since the start (`overall`,
// overallRate), the last weigh-in's date, which the rates and dates run from,
// and `pending`, the line said while the weekly trend waits on weigh-ins.
// Returns the three rates' labels, the rate that's checked, the lead (a
// button to add a target rate, plain `text`, or `before` a bold `strong` date
// and `after`), whether the table shows, and its rows, or null to leave them.
// It stays closed once a goal with a choice has been reached (`holding`, see
// holdingOf), even when the average has since moved back from it.
export function forecastView({ goal, progress, source, weeklyRate, overall, lastDate, today, unit, pending, holding = null }) {
  if (holding || !progress?.next || progress.direction === "maintain") return { open: false };
  const weight = kg => formatWeight(kg, unit);
  const checked = source ?? (goal.rate ? "committed" : "current");
  const sign = progress.direction === "lose" ? -1 : 1;
  // The weekly trend forecasts only while it's moving, in either direction.
  const moving = weeklyRate?.state === "moving";
  // The rate since the start shows as 0.0 for a slow change too, so it says
  // there's no change only when the average, as shown, is still the start
  // weight, and otherwise that it's moved too slowly to show.
  const unchanged = toTenths(progress.current, unit) === toTenths(progress.start, unit);
  const tenth = "0.1 " + rateUnit(unit);
  const rates = {
    committed: { text: goal.rate ? signedRate(sign * goal.rate, unit) : "Not set", empty: !goal.rate },
    current: { text: !weeklyRate ? "Not yet" : moving ? signedRate(weeklyRate.perWeek, unit) : weeklyRate.state === "steady" ? "Steady" : "Not clear yet", empty: !moving },
    overall: { text: overall === null ? "Not yet" : overall ? signedRate(overall, unit) : unchanged ? "No change" : "Under " + tenth + "/wk", empty: !overall }
  };
  const view = { open: true, checked, rates, overallName: "Since " + shortDate(goal.startDate, today), table: false, rows: null };

  const away = "away from your goal, so there’s no date to forecast.";
  const perWeek = { committed: goal.rate && sign * goal.rate, current: moving ? weeklyRate.perWeek : null, overall }[checked];
  const rows = forecastGoal(progress, perWeek, lastDate, today);
  view.table = Boolean(rows) && rows.length >= 2;
  if (!rows) {
    if (checked === "committed") view.lead = { button: "Add a target rate", after: " to forecast from the pace you’re aiming for." };
    else if (checked === "current") {
      view.lead = {
        text: !weeklyRate ? pending
          : weeklyRate.state === "unclear" ? "Your weekly trend isn’t clear yet, so there’s no date to forecast."
          : weeklyRate.state === "steady" ? "Your weight is steady, so there’s no date to forecast."
          : "Your weight is going " + (weeklyRate.perWeek > 0 ? "up" : "down") + " over the last " + RATE_DAYS / 7 + " weeks, " + away
      };
    } else {
      view.lead = {
        text: overall === null ? overallPending(goal, today)
          : !overall ? "Your 10-day average " + (unchanged ? "hasn’t changed" : "has moved less than " + tenth + " a week") + " since " + shortDate(goal.startDate, today) + ", so there’s no date to forecast."
          : "Your 10-day average is " + (overall > 0 ? "higher" : "lower") + " than when you started, " + away
      };
    }
    return view;
  }
  const last = rows.at(-1);
  const pace = "At " + rateNumber(perWeek, unit) + " " + rateUnit(unit) + " a week, ";
  if (!last.date) view.lead = { text: pace + weight(progress.goal) + " is more than " + FORECAST_MAX_DAYS / 365 + " years away." };
  else if (!last.days) view.lead = { text: pace + "you’d reach " + weight(progress.goal) + " any day now." };
  else view.lead = { before: pace + "you’d reach " + weight(progress.goal) + " around ", strong: shortDate(last.date, today), after: ", in " + duration(last.days) + "." };
  const count = progress.milestones.length;
  // The first row is the next milestone. The goal's time to go is in the lead.
  view.rows = rows.map((row, i) => ({ label: row.index === count ? "Goal" : row.index + " of " + count, weightKg: row.weight, due: expected(row, i === 0, today) }));
  return view;
}
