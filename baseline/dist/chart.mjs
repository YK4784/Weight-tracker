import { KG_PER_LB, THIN_COUNT, dateOf, dayOf, formatAmount, formatRange, formatWaist, formatWeight, oneDecimal, prettyDate, spokenRange, spokenWaist, spokenWeight, weightParts } from "./model.mjs";

const NS = "http://www.w3.org/2000/svg";

// Colors live in styles.css (by class), so the chart follows light and dark
// mode. The printed summary's chart (fillPrintSummary in app.mjs) draws with it too.
export function svg(name, attributes = {}, content) {
  const node = document.createElementNS(NS, name);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
  if (content !== undefined) node.textContent = content;
  return node;
}

export const coord = value => Math.round(value * 100) / 100;

// Roughly how wide a label is: digits at `digit` px, a point at `point` px,
// and letters and spaces (as in "9 st 12") at 4.5 px.
export const textWidth = (text, digit, point = digit) => [...text].reduce((sum, char) => sum + (char === "." ? point : /\d/.test(char) ? digit : 4.5), 0);

// The y-axis range: every plotted average and weigh-in, and the goal (null for
// none) so its line stays on screen, with some room above and below, at least
// `minPad`. The grid step is a round number, or the one of `steps` nearest a
// quarter of the range.
export function yDomain(points, goal = null, steps = null, minPad = .25) {
  let low = goal ?? Infinity;
  let high = goal ?? -Infinity;
  for (const point of points) {
    low = Math.min(low, point.average, point.weight ?? Infinity);
    high = Math.max(high, point.average, point.weight ?? -Infinity);
  }
  const pad = Math.max(minPad, (high - low) * .11);
  const bottom = Math.max(0, low - pad);
  const top = high + pad;
  const target = (top - bottom) / 4;
  if (steps) return { bottom, top, step: steps.reduce((best, n) => Math.abs(Math.log(n / target)) < Math.abs(Math.log(best / target)) ? n : best) };
  const power = 10 ** Math.floor(Math.log10(target));
  const factors = [1, 2, 2.5, 5, 10];
  const step = factors.reduce((best, n) => Math.abs(n - target / power) < Math.abs(best - target / power) ? n : best) * power;
  return { bottom, top, step };
}

// The band of a goal to stay around (`stay` "around", see normalizeGoal in
// model.mjs): from its `stayRange` below the goal to as far above it, as
// { low, high } in kg. Null for a goal to stay at or past, one without a
// choice, and no goal, which draw no band.
export function goalRange(goal) {
  if (goal?.stay !== "around" || !Number.isFinite(goal.weight) || !(goal.stayRange > 0)) return null;
  return { low: goal.weight - goal.stayRange, high: goal.weight + goal.stayRange };
}

// What a chart's accessible name says about a goal's band after the goal:
// ", staying within 1.0 kg of it", in kg, or in pounds for pounds and stones,
// as the overview's "Within 1.0 kg of your goal". "" without a band.
export function goalRangeWords(goal, unit = "kg") {
  return goalRange(goal) ? ", staying within " + formatAmount(goal.stayRange, unit) + " of it" : "";
}

// The shortest the current goal's line gets, in px, so a goal started on the
// chart's last day still shows a line before its label.
export const GOAL_MIN_PX = 24;

// Which goals the weight chart and the printed chart draw, and over which
// days, from `goals`: every goal of the log, oldest first, as goalsOf in
// model.mjs returns them (past goals with their inclusive `endDate`, then the
// current one, which has none). `start` and `end` are the plot's first and
// last days, and `bottom` and `top` its y-axis range in the unit `scale`
// turns kg into, worked out without the past goals. All in days and kg; the
// caller maps them to px (see goalLineStart). Returns:
// - `current`: the current goal as { goal, weight, band, from, to }, or null
//   without one. It runs to `end`, from `start`, or from the handover, the
//   newest past goal's end date, when that falls after `start`. Its band (see
//   goalRange), or null, covers the same days.
// - `past`: the past goals drawn, as { goal, weight, from, to }, oldest first,
//   each from its start date or `start` through its end date or `end`, so it
//   meets the next goal on the handover day. One with no width left in the
//   plot is left out, and so is one outside `bottom` to `top`, so a past goal
//   never widens the axis. Past goals have no band and no label.
export function goalSegments(goals, { start, end, bottom = -Infinity, top = Infinity, scale = 1 }) {
  const valid = (goals ?? []).filter(goal => Number.isFinite(goal?.weight));
  const current = valid.findLast(goal => typeof goal.endDate !== "string") ?? null;
  const ended = valid.filter(goal => typeof goal.endDate === "string");
  const handover = ended.reduce((latest, goal) => Math.max(latest, dayOf(goal.endDate)), -Infinity);
  const inside = weight => weight * scale >= bottom - 1e-9 && weight * scale <= top + 1e-9;
  const past = [];
  for (const goal of ended) {
    const from = typeof goal.startDate === "string" ? Math.max(start, dayOf(goal.startDate)) : start;
    const to = Math.min(end, dayOf(goal.endDate));
    if (to > from && inside(goal.weight)) past.push({ goal, weight: goal.weight, from, to });
  }
  return {
    current: current && { goal: current, weight: current.weight, band: goalRange(current), from: Math.min(end, Math.max(start, handover)), to: end },
    past
  };
}

// Where the current goal's line starts, in px, from its `from` day (see
// goalSegments): the plot's `left` edge without a handover in the plot, as
// before there were past goals, and otherwise the handover's `x`, but at least
// GOAL_MIN_PX before the plot's `right` edge, so a goal started on the last
// day still shows.
export function goalLineStart(from, start, x, left, right) {
  return from > start ? Math.min(x(from), right - GOAL_MIN_PX) : left;
}

// A past goal's own dates, for an accessible name: "Jun 1 through Nov 20,
// 2026", or "Dec 1, 2025 through Jan 20, 2026" across a new year.
export function goalDates(goal) {
  return prettyDate(goal.startDate, goal.startDate.slice(0, 4) === goal.endDate.slice(0, 4) ? "short" : "full") + " through " + prettyDate(goal.endDate, "full");
}

// Grid steps in pounds for stones: whole pounds, then half a stone and stones.
export const STONE_STEPS = [0.5, 1, 2, 7, 14, 28, 70, 140];

// A grid label in pounds, written as stones and pounds: "9 st 10", "10 st".
export function stoneTick(pounds) {
  const stones = Math.floor((pounds + 1e-9) / 14);
  const rest = Number((pounds - stones * 14).toFixed(2));
  return stones + " st" + (rest ? " " + rest : "");
}

// The value printed beside a line: "61.8", or "9 st 9.8" for stones.
export function lineLabel(kg, unit) {
  const parts = weightParts(kg, unit);
  return parts.length > 1 ? parts[0].join(" ") + " " + parts[1][0] : parts[0][0];
}

// A range printed beside a line: "84.1–86.0", or "13 st 3.2 – 13 st 7.1" for
// stones, spaced as formatRange spaces it. A range that shows as one weight is
// that weight.
function rangeLabel(low, high, unit) {
  const from = lineLabel(low, unit);
  const to = lineLabel(high, unit);
  if (from === to) return to;
  return from + (unit === "st" ? " – " : "–") + to;
}

// What the chart says about `point`, one of the days of `forecast` (see
// forecastTrend in model.mjs), in `unit`. It follows the weekly trend's state,
// as the forecast's words under the chart do. A moving trend gives the
// forecast average, with its likely range. A trend that is steady or isn't
// clear yet gives only the likely range, since one figure would claim more
// than the weigh-ins support. Returns:
// - `label`: the value beside the forecast's open dot.
// - `figure` and `caption`: the tooltip's bold figure and the words after it,
//   and `detail`, the line under them. A range in stones fills the line, so
//   its words go under it.
// - `spoken`: the day for a screen reader, after its date.
// - `summary`: the forecast through that day, for the chart's accessible name.
export function forecastWording(forecast, point, unit = "kg") {
  const through = "Forecast through " + prettyDate(point.date, "full");
  const likely = spokenRange(point.low, point.high, unit);
  if (forecast.state === "moving") {
    return {
      label: lineLabel(point.average, unit),
      figure: formatWeight(point.average, unit),
      caption: "forecast average",
      detail: "Likely " + formatRange(point.low, point.high, unit),
      spoken: "Forecast 10-day average " + spokenWeight(point.average, unit) + ", likely " + likely + ".",
      summary: through + " if your weekly trend holds: about " + spokenWeight(point.average, unit) + ", likely " + likely + "."
    };
  }
  return {
    label: rangeLabel(point.low, point.high, unit),
    figure: formatRange(point.low, point.high, unit),
    caption: "",
    detail: "Likely forecast average",
    spoken: "Forecast 10-day average likely " + likely + ".",
    summary: through + ": " + (forecast.state === "steady" ? "your weight is steady" : "your weekly trend isn’t clear yet") + ", so your average would likely be " + likely + "."
  };
}

// Where to put a label centered at `y` so it stays `gap` away from another label
// centered at `avoid`: on its own side of it if that fits within [min, max],
// otherwise on the other side.
export function separateLabel(y, avoid, gap, min, max) {
  if (Math.abs(y - avoid) >= gap) return y;
  const side = y >= avoid ? 1 : -1;
  const preferred = avoid + side * gap;
  return preferred >= min && preferred <= max ? preferred : avoid - side * gap;
}

// The first day the trend chart shows for `range` ("14", "30", "90", "365" or "all")
// on `today`: as far back as the range goes, but not before the first average.
export function rangeStart(trend, range, today) {
  const end = dayOf(today);
  const firstDay = trend.days[0]?.day ?? end;
  return range === "all" ? firstDay : Math.max(firstDay, end - Number(range) + 1);
}

// The pieces to draw the 10-day average's line in, from its points in order of
// day (see calculateTrend in model.mjs). A day without an average breaks the
// line, so each run of days is drawn on its own. Within a run, the line is thin
// (dashed and lighter) between days whose average rests on fewer than
// THIN_COUNT weigh-ins, and after the run's last weigh-in, where it holds that
// weigh-in's average. Returns [{ thin, points }]: neighbouring pieces of a run
// share a point, so the line stays joined, and a run of one day is a piece of
// one point.
export function lineParts(points) {
  const runs = [];
  for (const point of points) {
    const run = runs.at(-1);
    if (run && run.at(-1).day === point.day - 1) run.push(point);
    else runs.push([point]);
  }
  const parts = [];
  for (const run of runs) {
    const lastReading = run.findLastIndex(point => point.weight !== null);
    const thin = run.map((point, i) => point.count < THIN_COUNT || i > lastReading);
    const pieces = [{ thin: thin[0], points: [run[0]] }];
    for (let i = 1; i < run.length; i++) {
      const piece = pieces.at(-1);
      const segment = thin[i - 1] || thin[i];
      if (piece.points.length === 1) piece.thin = segment;
      if (piece.thin === segment) piece.points.push(run[i]);
      else pieces.push({ thin: segment, points: [run[i - 1], run[i]] });
    }
    parts.push(...pieces);
  }
  return parts;
}

// The index of the first of `points` (in order of day) on or after `day`, or
// their length when none is.
function firstFrom(points, day) {
  let low = 0;
  let high = points.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (points[middle].day < day) low = middle + 1;
    else high = middle;
  }
  return low;
}

// The small chart on each card of the monthly and the yearly summary, in the
// user units of a fixed viewBox, which the page scales to the card.
export const SPARK_SIZE = { width: 180, height: 44 };
// The least a card's scale spans, in kg, so a month or a year that barely
// moves draws flat rather than steep. It's the same weight in every unit.
export const SPARK_MIN_SPAN = 1.5;
// Room around the plot for the line's ends and the end dot.
const SPARK_PAD = { top: 5, right: 5, bottom: 5, left: 3 };

// What a month's or a year's card draws: the 10-day average across the
// period, from `days` (calculateTrend's, in order of day, through today or
// later) and the period's `first` and `through` dates (see monthlyReports and
// yearlyReports in model.mjs). The rest says "month", and a year's chart is
// drawn the same way, a day to every point: a year's 366 or so points are
// light enough to draw whole. Null when there's no line to draw: no weigh-in
// in the month, or fewer than 2 days to plot.
// - Across: the day before `first`, where the month's start average stands
//   (31 December before a year), through `through` (today for the month or
//   year in progress), so late starts and gaps sit where they fell.
// - The line starts from the average carried in from the month before when
//   there is one, as the card's `start` does, and ends on the month's last
//   weigh-in, the card's `end`, with a dot. It breaks and dashes as lineParts
//   says, as on the main chart: `pieces` as { thin, d }, and `points`, a run of
//   one day, as { thin, cx, cy }. No weigh-ins, notes, weekends or forecast.
// - Up: the card's own averages, at least SPARK_MIN_SPAN kg tall. It's all in
//   kg, so the shape is the same in every unit.
// - The `goals` passed in are every goal of the log, oldest first, as goalsOf
//   in model.mjs returns them: past goals with their inclusive `endDate`, then
//   the current one, which has none. (`goal`, one goal or null, is the same as
//   `goals` of that goal alone.) The view's `goals` has a dashed line for each
//   goal drawn, as { x1, x2, y }, only over its own dates: from its start date,
//   or the day before `first`, through its end date, or the plot's right edge
//   for the current goal. So a month before a goal has none of it, and where
//   one goal hands over to the next, on the next one's start date, their lines
//   meet there. A goal with no width left in the period draws nothing and
//   leaves the scale alone: a past one, or the current one when it starts on
//   `through`.
//   Each is drawn only when it's near enough to keep the line legible: within
//   the larger of SPARK_MIN_SPAN or the month's own spread of its lowest or
//   highest average, each goal measured on its own, and only the goals drawn
//   widen the scale. A goal to stay around adds its band (see goalRange) over
//   the same days, cut to the plot, to `ranges` as { x, y, width, height }.
//   Both lists are empty without a goal to draw.
export function sparklineView(days, { first, through, goal = null, goals = goal ? [goal] : [] }) {
  const firstDay = dayOf(first);
  const lastDay = dayOf(through);
  const before = firstDay - 1;
  const shown = [];
  for (let i = firstFrom(days, before); i < days.length && days[i].day <= lastDay; i++) shown.push(days[i]);
  const lastReading = shown.findLastIndex(point => point.weight !== null && point.day >= firstDay);
  if (lastReading < 0) return null;
  const line = shown.slice(0, lastReading + 1);
  if (line.length < 2) return null;

  let low = Infinity;
  let high = -Infinity;
  for (const point of line) {
    low = Math.min(low, point.average);
    high = Math.max(high, point.average);
  }
  // Each goal over its own days in the period, as [goal, from, to] in days,
  // when it's near enough. The current goal (no `endDate`) runs to the right
  // edge; like a past goal, it needs some width there to count.
  const near = Math.max(SPARK_MIN_SPAN, high - low);
  const drawn = [];
  for (const item of goals) {
    if (!Number.isFinite(item?.weight) || typeof item.startDate !== "string" || item.startDate > through) continue;
    const past = typeof item.endDate === "string";
    const from = Math.max(before, dayOf(item.startDate));
    const to = past ? Math.min(lastDay, dayOf(item.endDate)) : lastDay;
    if (to <= from) continue;
    if (Math.max(0, low - item.weight, item.weight - high) <= near) drawn.push([item, from, to]);
  }
  for (const [item] of drawn) {
    low = Math.min(low, item.weight);
    high = Math.max(high, item.weight);
  }
  if (high - low < SPARK_MIN_SPAN) {
    const middle = (low + high) / 2;
    low = middle - SPARK_MIN_SPAN / 2;
    high = middle + SPARK_MIN_SPAN / 2;
  }

  const { width, height } = SPARK_SIZE;
  const left = SPARK_PAD.left;
  const right = width - SPARK_PAD.right;
  const ceiling = SPARK_PAD.top;
  const floor = height - SPARK_PAD.bottom;
  const x = day => left + (day - before) / (lastDay - before) * (right - left);
  const y = kg => floor - (kg - low) / (high - low) * (floor - ceiling);

  const pieces = [];
  const points = [];
  for (const part of lineParts(line)) {
    if (part.points.length === 1) points.push({ thin: part.thin, cx: coord(x(part.points[0].day)), cy: coord(y(part.points[0].average)) });
    else pieces.push({ thin: part.thin, d: part.points.map((point, i) => (i ? "L" : "M") + coord(x(point.day)) + " " + coord(y(point.average))).join(" ") });
  }
  const last = line.at(-1);
  const goalLines = [];
  const ranges = [];
  for (const [item, from, to] of drawn) {
    const x1 = coord(x(from));
    const x2 = coord(x(to));
    goalLines.push({ x1, x2, y: coord(y(item.weight)) });
    const band = goalRange(item);
    if (band) {
      const bandTop = coord(Math.max(ceiling, y(band.high)));
      ranges.push({ x: x1, y: bandTop, width: coord(x2 - x1), height: coord(Math.min(floor, y(band.low)) - bandTop) });
    }
  }
  return {
    viewBox: "0 0 " + width + " " + height,
    pieces,
    points,
    end: { cx: coord(x(last.day)), cy: coord(y(last.average)) },
    goals: goalLines,
    ranges,
    low,
    high
  };
}

// A date in a sentence about `on`, another date: "Nov 20", or "Nov 20, 2025"
// in an earlier year.
const dateBeside = (date, on) => prettyDate(date, date.slice(0, 4) === on.slice(0, 4) ? "short" : "full");

// The index of the point whose `day` is nearest `day`, which can fall between
// two days, or -1 when there are no points. `points` are in order of day, and
// a tie goes to the earlier point.
export function nearestIndex(points, day) {
  if (!points.length) return -1;
  let low = 0;
  let high = points.length - 1;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (points[middle].day < day) low = middle + 1;
    else high = middle;
  }
  // `low` is the first point on or after `day`, or the last point.
  return low > 0 && day - points[low - 1].day <= points[low].day - day ? low - 1 : low;
}

// Marks for days, such as days with a note: short ticks in the strip between
// the plot and the date labels, `MARK_TOP` px below the plot.
const MARK_TOP = 3;
const MARK_LENGTH = 6;
// A tap from `MARK_ABOVE` px above the bottom of the plot to `MARK_REACH` px
// below it picks the nearest mark first, so a finger finds one.
const MARK_ABOVE = 4;
const MARK_REACH = MARK_TOP + MARK_LENGTH + 8;

// A mark for each of `days` (numbers), with `className` for its color.
function dayMarks(days, x, floor, className) {
  return days.map(day => {
    const xx = coord(x(day));
    return svg("line", { class: className, x1: xx, x2: xx, y1: floor + MARK_TOP, y2: floor + MARK_TOP + MARK_LENGTH });
  });
}

// How far from a point, in px, a pointer can be and still pick it, at least:
// a little for a mouse, a fingertip's error for touch and pens.
const reachOf = pointerType => pointerType === "mouse" ? 8 : 20;

// Days count from 1970-01-01, a Thursday. The day of the week of `day`, from 0
// for Sunday to 6 for Saturday.
export const weekdayOf = day => ((day + 4) % 7 + 7) % 7;
const WEEKDAY_LETTERS = "SMTWTFS";
// 1970-01-05, the first Monday, which thinned weekly dates count from.
const FIRST_MONDAY = 4;

// The weekends from `start` to `end` (days), as [first, last] day pairs: a
// Saturday and its Sunday, or only one of them at either end.
export function weekends(start, end) {
  const spans = [];
  for (let saturday = start - (weekdayOf(start) + 1) % 7; saturday <= end; saturday += 7) {
    const first = Math.max(start, saturday);
    const last = Math.min(end, saturday + 1);
    if (first <= last) spans.push([first, last]);
  }
  return spans;
}

// Spans up to this many days get their dates by week, and longer ones by month.
const WEEK_DATES_DAYS = 62;
// How many months apart the dates of a longer span can be: from every month,
// through 6 and 12 (once a year), to once a decade.
const MONTH_STEPS = [1, 2, 3, 6, 12, 24, 60, 120];

// The dates along the bottom of a chart from `start` to `end` (days), at most
// `maxTicks` of them, as { by, ticks: [{ day, label }] }. Up to two months go
// `by` "weeks": Mondays, labelled "Nov 16". Longer spans go by "months": the
// 1st, labelled "Nov", or "Jan 2027" for a January, or by "years": January 1,
// labelled "2027". Thinned dates keep to the calendar, every other Monday
// counted from a fixed one, or months that divide by the step (Jan, Apr, Jul
// and Oct for every 3), so they stay put as the range moves day by day. A short
// span without a Monday goes `by` "days", with its first and last days.
export function calendarTicks(start, end, maxTicks) {
  const most = Math.max(1, maxTicks);
  if (end - start <= WEEK_DATES_DAYS) {
    const mondays = [];
    for (let day = start + (8 - weekdayOf(start)) % 7; day <= end; day += 7) mondays.push(day);
    if (!mondays.length) {
      return { by: "days", ticks: (end > start ? [start, end] : [start]).map(day => ({ day, label: prettyDate(dateOf(day)) })) };
    }
    let picked = mondays;
    for (let every = 2; picked.length > most; every *= 2) {
      picked = mondays.filter(day => (day - FIRST_MONDAY) / 7 % every === 0);
      if (!picked.length) picked = mondays.slice(0, 1);
    }
    return { by: "weeks", ticks: picked.map(day => ({ day, label: prettyDate(dateOf(day)) })) };
  }
  // Each month by its count from year 0, so January is a multiple of 12.
  const [year, month] = dateOf(start).split("-").map(Number);
  const firsts = [];
  for (let index = year * 12 + month - 1; ; index++) {
    const date = Math.floor(index / 12) + "-" + String(index % 12 + 1).padStart(2, "0") + "-01";
    const day = dayOf(date);
    if (day > end) break;
    if (day >= start) firsts.push({ index, day, date });
  }
  let step = MONTH_STEPS[0];
  let picked = firsts;
  for (step of MONTH_STEPS) {
    picked = firsts.filter(first => first.index % step === 0);
    if (picked.length && picked.length <= most) break;
  }
  if (!picked.length) picked = firsts.slice(0, 1);
  const years = step >= 12;
  return {
    by: years ? "years" : "months",
    ticks: picked.map(({ index, day, date }) => ({
      day,
      label: years ? date.slice(0, 4) : prettyDate(date, index % 12 === 0 ? "monthYear" : "monthShort")
    }))
  };
}

// How many dates fit along a plot `plotWidth` px wide: one every 64 px or so,
// which clears the widest label, "Jan 2027", and no more than 8.
export const maxTicksFor = plotWidth => Math.min(8, Math.max(2, Math.floor(plotWidth / 64) + 1));

// Date labels, centred under their days at `y` px but kept inside the chart's
// `width`, with a faint gridline up through the plot from each. The first and
// last days of a short span (`by` "days") get no gridline.
function dateLabels(fragment, { by, ticks }, axes, width, y) {
  const { x, ceiling, floor } = axes;
  for (const { day, label } of ticks) {
    const xx = x(day);
    if (by !== "days") fragment.append(svg("line", { class: "grid-v", x1: coord(xx) + .5, x2: coord(xx) + .5, y1: ceiling - 8, y2: floor }));
    // About 7 px a character at the labels' size.
    const half = label.length * 3.6;
    fragment.append(svg("text", { x: coord(Math.max(half, Math.min(width - half, xx))), y, "text-anchor": "middle" }, label));
  }
}

// Weekends are shaded while each day is at least this many px wide.
const WEEKEND_MIN_PX = 4;
// Each day gets its weekday's initial, with the dates under them, on spans up
// to this many days while each day is at least `LETTER_MIN_PX` px wide.
const LETTER_DAYS = 21;
const LETTER_MIN_PX = 12;
// The lines from weigh-ins to the average show while weigh-ins are, at the
// median, at least this many px apart.
const STEM_MIN_PX = 5;

// Whether there's room for a line from each weigh-in to the average: whether
// the median gap between weigh-ins on `days` (in order) is `STEM_MIN_PX` px or
// more, at `dayWidth` px a day. So daily weigh-ins get them on short ranges,
// and weekly ones on longer ranges too.
export function roomForStems(days, dayWidth) {
  if (days.length < 2) return true;
  const gaps = days.slice(1).map((day, i) => day - days[i]).sort((a, b) => a - b);
  return gaps[Math.floor((gaps.length - 1) / 2)] * dayWidth >= STEM_MIN_PX;
}

// What both charts share: an SVG in a wrapper that redraws when it resizes, and
// a tooltip for one point at a time, picked with a pointer or the arrow keys.
// Subclasses draw, set `points`, `axes` (with `start` and `end` days) and
// `cursor`, pick the point under a pointer, and show a point's tooltip.
//
// A mouse inspects as it hovers, and the tooltip goes when it leaves. A finger
// or a pen inspects where it goes down and as it drags sideways, and the
// tooltip stays after it lifts, until a tap elsewhere. The wrapper's
// `touch-action: pan-y` leaves vertical swipes to scroll the page: the browser
// then cancels the pointer, and the tooltip stays as it was.
class Chart {
  // `cover` is an element fixed over the bottom of the screen, such as the log
  // bar on a phone, that the tooltip keeps clear of.
  constructor(ids) {
    this.wrap = document.getElementById(ids.wrap);
    this.canvas = document.getElementById(ids.canvas);
    this.tooltip = document.getElementById(ids.tooltip);
    this.empty = document.getElementById(ids.empty);
    this.announce = document.getElementById(ids.announce);
    this.cover = ids.cover ? document.getElementById(ids.cover) : null;
    this.points = [];
    this.active = null;
    this.drag = null; // The id of the finger or pen moving through the points, while it's down.
    this.wrap.addEventListener("pointerdown", event => {
      if (!event.isPrimary) return;
      if (event.pointerType !== "mouse") {
        this.drag = event.pointerId;
        // The drag stays with the chart when the finger strays off it.
        this.wrap.setPointerCapture(event.pointerId);
      }
      this.inspectPointer(event, false);
    });
    this.wrap.addEventListener("pointermove", event => {
      if (!event.isPrimary) return;
      if (event.pointerId === this.drag) this.inspectPointer(event, true);
      else if (event.pointerType !== "touch") this.inspectPointer(event, false);
    });
    for (const type of ["pointerup", "pointercancel"]) {
      this.wrap.addEventListener(type, event => {
        if (event.pointerId === this.drag) this.drag = null;
      });
    }
    // Touch and pen pointers leave as they lift, so only a mouse hides it.
    this.wrap.addEventListener("pointerleave", event => {
      if (event.pointerType === "mouse") this.hideTooltip();
    });
    this.wrap.addEventListener("blur", () => this.hideTooltip());
    // A tooltip that stays as the page scrolls keeps clear of the cover.
    addEventListener("scroll", () => {
      if (this.placed && !this.tooltip.hidden) this.placeTooltip(...this.placed);
    }, { passive: true });
    this.wrap.addEventListener("keydown", event => this.inspectKey(event));
    document.addEventListener("pointerdown", event => {
      if (!this.wrap.contains(event.target)) this.hideTooltip();
    });
    this.resize = new ResizeObserver(() => this.draw());
    this.resize.observe(this.wrap);
  }

  inspectKey(event) {
    if (!this.points.length) return;
    const lastIndex = this.points.length - 1;
    // With nothing selected, either arrow starts on the latest point, or on
    // today when the points go on past it.
    const step = delta => this.active === null ? this.home ?? lastIndex : Math.max(0, Math.min(lastIndex, this.active + delta));
    const keys = { ArrowLeft: step(-1), ArrowRight: step(1), Home: 0, End: lastIndex };
    if (event.key === "Escape") return this.hideTooltip();
    if (!Object.hasOwn(keys, event.key)) return;
    event.preventDefault();
    this.showTooltip(keys[event.key], true);
  }

  // The day, with a fraction, at `xx` px across the chart.
  dayAt(xx) {
    const { left, right, start, end } = this.axes;
    return start + (xx - left) / (right - left) * (end - start);
  }

  // Shows the point under a pointer, or hides the tooltip when there's none.
  // A drag keeps the last point when there's none, so it never flickers off.
  inspectPointer(event, dragging) {
    if (!this.points.length) return;
    const bounds = this.wrap.getBoundingClientRect();
    const index = this.pointAt(event.clientX - bounds.left, event.clientY - bounds.top, dragging, reachOf(event.pointerType));
    if (index >= 0) this.showTooltip(index, false);
    else if (!dragging) this.hideTooltip();
  }

  // Beside the point at `xx`, on whichever side has room, centered on `yy`.
  placeTooltip(xx, yy) {
    this.placed = [xx, yy];
    this.tooltip.hidden = false;
    const tipWidth = this.tooltip.offsetWidth;
    const tipHeight = this.tooltip.offsetHeight;
    this.tooltip.style.left = Math.max(0, Math.min(this.wrap.clientWidth - tipWidth, xx + tipWidth + 14 < this.wrap.clientWidth ? xx + 14 : xx - tipWidth - 14)) + "px";
    let top = Math.max(0, Math.min(this.axes.floor - tipHeight, yy - tipHeight / 2));
    // When the chart runs under the cover or off the bottom of the screen, the
    // tooltip moves up to stay in sight, over the legend if need be, but not
    // off the top of the screen.
    const screen = document.documentElement.clientHeight;
    const cover = this.cover?.getBoundingClientRect();
    const wrapTop = this.wrap.getBoundingClientRect().top;
    const bottom = (cover?.height ? Math.min(screen, cover.top) : screen) - 8 - wrapTop;
    if (top + tipHeight > bottom) top = Math.max(bottom - tipHeight, -wrapTop);
    this.tooltip.style.top = top + "px";
  }

  hideTooltip() {
    this.active = null;
    this.tooltip.hidden = true;
    this.cursor?.setAttribute("visibility", "hidden");
  }

  // Forgets what the chart plotted and empties it, as when the log closes,
  // until the next update. A resize meanwhile draws nothing.
  clear() {
    this.hideTooltip();
    this.canvas.replaceChildren();
    this.points = [];
    this.home = null;
    this.placed = null;
    this.cursor = null;
  }
}

export class TrendChart extends Chart {
  // `cover` is the id of an element the tooltip keeps clear of (see Chart).
  constructor({ cover } = {}) {
    super({ wrap: "chart-wrap", canvas: "trend-chart", tooltip: "chart-tooltip", empty: "chart-empty", announce: "chart-announce", cover });
    this.noteKey = document.getElementById("legend-note");
    this.weekendKey = document.getElementById("legend-weekend");
    // Null on a page from before the band, which a cached copy can still be.
    this.goalRangeKey = document.getElementById("legend-goal-range");
    this.pastGoalKey = document.getElementById("legend-past-goal");
    this.noted = []; // The points with a note, which have a mark under the plot.
  }

  clear() {
    super.clear();
    this.trend = null;
    this.goals = [];
    this.goal = null;
    this.goalBand = null;
    this.goalWords = "";
    this.forecast = null;
    this.noted = [];
  }

  // `goals` are every goal of the log, oldest first, as goalsOf in model.mjs
  // returns them, and each is drawn over its own days (see goalSegments). One
  // goal as normalizeGoal returns it, its weight in kg alone, or null are the
  // same as a list of that goal alone, or none. A goal to stay around gets its
  // band (see goalRange). The chart plots in `unit`, with stones on a scale of
  // pounds. `forecast` is the trend forecast from the last weigh-in
  // (forecastTrend in model.mjs), or null to show none.
  update(trend, range, today, goals = null, unit = "kg", forecast = null) {
    this.trend = trend;
    this.range = range;
    this.today = today;
    const list = Array.isArray(goals) ? goals : goals === null || goals === undefined ? [] : [typeof goals === "object" ? goals : { weight: goals }];
    this.goals = list.filter(goal => Number.isFinite(goal?.weight));
    const current = this.goals.findLast(goal => typeof goal.endDate !== "string") ?? null;
    this.goal = current ? current.weight : null;
    this.goalBand = goalRange(current);
    this.goalWords = this.goalBand ? goalRangeWords(current, unit) : "";
    this.unit = unit;
    this.forecast = forecast;
    this.draw();
  }

  draw() {
    const width = this.wrap.clientWidth;
    const height = this.wrap.clientHeight;
    if (!this.trend || !width || !height) return;
    this.hideTooltip();
    this.canvas.replaceChildren();
    this.canvas.setAttribute("viewBox", "0 0 " + width + " " + height);
    const today = dayOf(this.today);
    const start = rangeStart(this.trend, this.range, this.today);
    let points = this.trend.days.filter(point => point.day >= start && point.day <= today);
    // The forecast goes on from the last weigh-in, so it takes the place of
    // the days after it, which hold that weigh-in's average.
    const from = this.forecast ? dayOf(this.forecast.from) : null;
    const ahead = points.some(point => point.day === from && point.weight !== null) ? this.forecast.points : [];
    if (ahead.length) points = points.filter(point => point.day <= from);
    this.points = points;
    this.home = null;
    this.noted = points.filter(point => point.note);
    this.noteKey.hidden = !this.noted.length;
    this.weekendKey.hidden = true;
    // The goal's range shows in the legend while the chart has its band, as the goal does.
    if (this.goalRangeKey) this.goalRangeKey.hidden = !this.goalBand;
    if (this.pastGoalKey) this.pastGoalKey.hidden = true;
    this.empty.hidden = points.length > 0;
    this.wrap.tabIndex = points.length ? 0 : -1;
    if (!points.length) {
      this.empty.textContent = this.trend.readings.length ? "No trend data in this range. Choose All to see your history." : "Log your first weight to see your trend.";
      this.canvas.setAttribute("aria-label", this.empty.textContent);
      return;
    }

    // The line's end dot and value go on the last weigh-in, not on the days
    // after it, which only hold its average. Null when none is in range.
    const reading = points.findLast(point => point.weight !== null) ?? null;
    const end = ahead.at(-1)?.day ?? today;
    const compact = width < 480;
    const unit = this.unit;
    const stones = unit === "st";
    // The scale is in kg or pounds; `y` takes kg.
    const scale = unit === "kg" ? 1 : 1 / KG_PER_LB;
    const goal = this.goal;
    const goalBand = this.goalBand;
    // The forecast's band and the goal's band stay on screen too.
    const { bottom, top, step } = yDomain([
      ...points.map(p => ({ average: p.average * scale, weight: p.weight === null ? null : p.weight * scale })),
      ...ahead.map(p => ({ average: p.low * scale, weight: p.high * scale })),
      ...goalBand ? [{ average: goalBand.low * scale, weight: goalBand.high * scale }] : []
    ], goal === null ? null : goal * scale, stones ? STONE_STEPS : null);
    // The value at the end of the line: the last weigh-in's average, or with a
    // forecast, its last day's.
    // A forecast's value follows its weekly trend (see forecastWording).
    const labelled = ahead.at(-1) ?? reading;
    const endLabel = ahead.length ? forecastWording(this.forecast, labelled, unit).label : labelled ? lineLabel(labelled.average, unit) : "";
    const goalLabel = goal === null ? "" : lineLabel(goal, unit);
    const ticks = [];
    for (let tick = Math.ceil((bottom - 1e-8) / step) * step; tick <= top + 1e-8; tick += step) {
      ticks.push({ value: tick, label: stones ? stoneTick(tick) : String(Number(tick.toFixed(2))) });
    }
    const left = Math.max(compact ? 30 : 38, Math.max(...ticks.map(tick => textWidth(tick.label, 8, 3.5))) + 14);
    const right = width - (Math.max(textWidth(endLabel, 8.5), textWidth(goalLabel, 8.5)) + 18);
    const dayWidth = (right - left) / Math.max(1, end - start);
    // A short span gets a row of weekday initials over its dates, which takes
    // a little more room under the plot.
    const letters = end - start <= LETTER_DAYS && dayWidth >= LETTER_MIN_PX;
    const ceiling = 24;
    const floor = height - (letters ? 48 : 30);
    const x = day => start === end ? (left + right) / 2 : left + (day - start) / (end - start) * (right - left);
    const y = kg => floor - (kg * scale - bottom) / (top - bottom) * (floor - ceiling);
    this.axes = { start, end, left, right, ceiling, floor, x, y };
    // Each goal over its own days. Past goals within the axis the rest of the
    // chart needs are quieter hairlines, and the current goal's line and band
    // start at the handover from the last of them.
    const segments = goalSegments(this.goals, { start, end, bottom, top, scale });
    const goalX1 = segments.current ? coord(goalLineStart(segments.current.from, start, x, left, right)) : left;
    if (this.pastGoalKey) this.pastGoalKey.hidden = !segments.past.length;
    const fragment = document.createDocumentFragment();

    // Weekends are a faint wash under everything else, from the middle of
    // Friday to the middle of Monday, within the plot.
    if (dayWidth >= WEEKEND_MIN_PX) {
      for (const [first, last] of weekends(start, end)) {
        const shadeStart = Math.max(left, x(first - .5));
        const shadeEnd = Math.min(right, x(last + .5));
        fragment.append(svg("rect", { class: "weekend", x: coord(shadeStart), y: ceiling - 8, width: coord(shadeEnd - shadeStart), height: floor - ceiling + 8 }));
      }
      this.weekendKey.hidden = false;
    }

    // Stone labels name their own units.
    if (!stones) fragment.append(svg("text", { x: left - 12, y: 12, "text-anchor": "end" }, unit));
    for (const tick of ticks) {
      const yy = coord(y(tick.value / scale)) + .5;
      fragment.append(
        svg("line", { class: "grid", x1: left, x2: width, y1: yy, y2: yy }),
        svg("text", { x: left - 12, y: yy + 4, "text-anchor": "end" }, tick.label)
      );
    }
    const dates = calendarTicks(start, end, maxTicksFor(right - left));
    dateLabels(fragment, dates, this.axes, width, height - 6);
    if (letters) {
      for (let day = start; day <= end; day++) {
        fragment.append(svg("text", { class: "weekday", x: coord(x(day)), y: height - 26, "text-anchor": "middle" }, WEEKDAY_LETTERS[weekdayOf(day)]));
      }
    }
    fragment.append(...dayMarks(this.noted.map(p => p.day), x, floor, "note-mark"));

    // A goal to stay around has a quiet band over the goal's days, from the
    // bottom of its range to the top, under the forecast's band and the goal's line.
    if (goalBand) {
      const bandTop = coord(y(goalBand.high));
      fragment.append(svg("rect", { class: "goal-range", x: goalX1, y: bandTop, width: coord(right - goalX1), height: coord(coord(y(goalBand.low)) - bandTop) }));
    }

    // The forecast's likely range is a band under the data, from a
    // point at the last weigh-in's average to its widest on the last day. A
    // hairline marks the last weigh-in, where the forecast begins.
    if (ahead.length) {
      const fromX = coord(x(from)) + .5;
      const upper = ahead.map(p => "L" + coord(x(p.day)) + " " + coord(y(p.high)));
      const lower = ahead.map(p => "L" + coord(x(p.day)) + " " + coord(y(p.low))).reverse();
      fragment.append(
        svg("path", { class: "band", d: "M" + coord(x(from)) + " " + coord(y(reading.average)) + " " + upper.join(" ") + " " + lower.join(" ") + " Z" }),
        svg("line", { class: "today-line", x1: fromX, x2: fromX, y1: ceiling - 8, y2: floor }),
        // Over the forecast, or before it when a long history leaves it too narrow.
        width - fromX >= 62 ? svg("text", { class: "forecast-title", x: fromX + 6, y: 12 }, "Forecast")
          : svg("text", { class: "forecast-title", x: fromX - 6, y: 12, "text-anchor": "end" }, "Forecast")
      );
    }

    // Past goals are quieter dashed hairlines over their own days, without a
    // value, under the current goal's line.
    for (const segment of segments.past) {
      const pastY = coord(y(segment.weight)) + .5;
      fragment.append(svg("line", { class: "goal-past", x1: coord(x(segment.from)), x2: coord(x(segment.to)), y1: pastY, y2: pastY }));
    }
    // The goal is a dashed hairline under the data, ending with its value.
    if (goal !== null) {
      const goalY = coord(y(goal)) + .5;
      fragment.append(svg("line", { class: "goal", x1: goalX1, x2: coord(right), y1: goalY, y2: goalY }));
    }

    // Daily weigh-ins sit underneath; the average line is the figure. When
    // there's room, a thin line joins each to that day's average, so how far
    // a day strays from the average shows at a glance.
    const readings = points.filter(p => p.weight !== null);
    const count = readings.length;
    if (roomForStems(readings.map(p => p.day), dayWidth)) {
      for (const p of readings) {
        const xx = coord(x(p.day));
        fragment.append(svg("line", { class: "stem", x1: xx, x2: xx, y1: coord(y(p.average)), y2: coord(y(p.weight)) }));
      }
    }
    const radius = count > 160 ? 2.5 : compact ? 3.5 : 4;
    for (const p of points) {
      if (p.weight !== null) fragment.append(svg("circle", { class: "dot", cx: coord(x(p.day)), cy: coord(y(p.weight)), r: radius }));
    }

    // The line breaks where a day has no average, and is thin where it rests
    // on few weigh-ins or holds after the last one (see lineParts).
    const parts = lineParts(points);
    for (const part of parts) {
      if (part.points.length === 1) {
        const [p] = part.points;
        fragment.append(svg("circle", { class: part.thin ? "avg-single thin" : "avg-single", cx: coord(x(p.day)), cy: coord(y(p.average)), r: 3 }));
        continue;
      }
      const path = part.points.map((p, i) => (i ? "L" : "M") + coord(x(p.day)) + " " + coord(y(p.average))).join(" ");
      fragment.append(svg("path", { class: part.thin ? "avg-thin" : "avg", d: path }));
    }

    // The line's end dot sits on the last weigh-in. Its value goes beside it,
    // or above it when the line holds on past it, so the two don't cross.
    // A forecast is a dotted line on from the dot, ending in an open dot with
    // its value. The last weigh-in's value then goes unlabelled: it's the
    // figure at the top of the page.
    const held = !ahead.length && reading !== null && reading !== points.at(-1);
    let endY = null; // The middle of the end value's label.
    if (reading) {
      const lastX = x(reading.day);
      const lastY = y(reading.average);
      fragment.append(svg("circle", { class: "end-dot", cx: coord(lastX), cy: coord(lastY), r: 5 }));
      if (ahead.length) {
        const endX = x(labelled.day);
        endY = y(labelled.average);
        fragment.append(
          svg("path", { class: "forecast", d: "M" + coord(lastX) + " " + coord(lastY) + " L" + coord(endX) + " " + coord(endY) }),
          svg("circle", { class: "forecast-dot", cx: coord(endX), cy: coord(endY), r: 4 }),
          svg("text", { class: "forecast-label", x: coord(endX + 11), y: coord(endY + 5) }, endLabel)
        );
      } else {
        endY = held ? lastY - 14 : lastY;
        fragment.append(svg("text", { class: "end-label", x: coord(lastX + 11), y: coord(endY + 5) }, endLabel));
      }
    }
    if (goal !== null) {
      // Both labels sit at the right edge when the line reaches it, so keep them apart.
      const shared = endY !== null && x(labelled.day) > right - endLabel.length * 8.5;
      const labelY = shared ? separateLabel(y(goal), endY, 17, ceiling - 12, floor + 6) : y(goal);
      fragment.append(svg("text", { class: "goal-label", x: coord(right + 11), y: coord(labelY + 4) }, goalLabel));
    }
    this.cursor = svg("g", { visibility: "hidden", "pointer-events": "none" });
    fragment.append(this.cursor);
    this.canvas.append(fragment);
    // The forecast's days can be read like the others, after the last
    // weigh-in's. The arrow keys still start on today.
    if (ahead.length) {
      this.points = points.concat(ahead.map(p => ({ ...p, forecast: true })));
      this.home = nearestIndex(this.points, today);
    }
    const final = ahead.at(-1);
    this.canvas.setAttribute("aria-label", "Daily weights and 10-day moving averages, " + prettyDate(dateOf(start), "full") + " through " + prettyDate(this.today, "full") + "." +
      (reading ? " Last weigh-in " + prettyDate(reading.date, "full") + ", with a 10-day average of " + spokenWeight(reading.average, unit) + "." : "") +
      (parts.some(part => part.thin) ? " The line is dashed where it rests on fewer than " + THIN_COUNT + " weigh-ins, or holds the last weigh-in’s average after it." : "") +
      (final ? " " + forecastWording(this.forecast, final, unit).summary : "") +
      (goal === null ? "" : " Goal " + spokenWeight(goal, unit) + this.goalWords + ".") +
      segments.past.map(segment => " Earlier goal " + spokenWeight(segment.weight, unit) + ", " + goalDates(segment.goal) + ".").join("") +
      (this.noted.length ? " Days with notes are marked below the chart." : ""));
  }

  // The index of the point at (`xx`, `yy`) px, or -1 for none: the nearest day
  // with a point, if it's within `reach` px or half a day. At the bottom of the
  // plot and in the strip under it, the nearest mark comes first. A drag goes
  // by `xx` alone, to the nearest point however far, so it moves across gaps
  // in the line.
  pointAt(xx, yy, dragging, reach) {
    const { left, right, start, end, ceiling, floor, x } = this.axes;
    const day = this.dayAt(xx);
    if (dragging) return nearestIndex(this.points, day);
    if (xx < left - 5 || xx > right + 5 || yy < ceiling - 12 || yy > floor + MARK_REACH) return -1;
    const near = point => Math.abs(x(point.day) - xx) <= Math.max(reach, (right - left) / (end - start) / 2);
    const mark = yy > floor - MARK_ABOVE ? this.noted[nearestIndex(this.noted, day)] : null;
    if (mark && near(mark)) return this.points.indexOf(mark);
    const index = nearestIndex(this.points, day);
    return near(this.points[index]) ? index : -1;
  }

  showTooltip(index, announce) {
    const point = this.points[index];
    const { x, y, ceiling, floor } = this.axes;
    this.active = index;
    const xx = coord(x(point.day));
    this.cursor.replaceChildren(svg("line", { class: "crosshair", x1: xx + .5, x2: xx + .5, y1: ceiling - 8, y2: floor }));
    const heading = prettyDate(point.date, "full");
    if (point.forecast) {
      this.cursor.append(svg("circle", { class: "cursor-forecast", cx: xx, cy: coord(y(point.average)), r: 4.5 }));
      this.cursor.setAttribute("visibility", "visible");
      const words = forecastWording(this.forecast, point, this.unit);
      this.tooltip.innerHTML = "<strong>" + heading + "</strong>" +
        '<div class="tip-row"><i class="key-forecast"></i><b>' + words.figure + "</b>" + words.caption + "</div>" +
        '<div class="tip-detail">' + words.detail + "</div>";
      this.placeTooltip(xx, y(point.average));
      if (announce) this.announce.textContent = heading + ". " + words.spoken;
      return;
    }
    if (point.weight !== null) this.cursor.append(svg("circle", { class: "cursor-dot", cx: xx, cy: coord(y(point.weight)), r: 4.5 }));
    this.cursor.append(svg("circle", { class: "cursor-avg", cx: xx, cy: coord(y(point.average)), r: 5 }));
    this.cursor.setAttribute("visibility", "visible");
    const daily = point.weight === null ? null : formatWeight(point.weight, this.unit);
    const mean = formatWeight(point.average, this.unit);
    // A day without a weigh-in keeps the last weigh-in's average (see calculateTrend).
    const asOf = point.weight === null ? dateBeside(point.asOf, point.date) : null;
    this.tooltip.innerHTML = "<strong>" + heading + "</strong>" +
      '<div class="tip-row"><i class="key-line"></i><b>' + mean + "</b>10-day average</div>" +
      '<div class="tip-row"><i class="key-dot"></i>' + (daily ? "<b>" + daily + "</b>weigh-in" : "No weigh-in · average as of " + asOf) + "</div>";
    if (point.note) {
      const note = document.createElement("p");
      note.className = "tip-note";
      note.textContent = point.note;
      this.tooltip.append(note);
    }
    this.placeTooltip(xx, y(point.average));
    if (announce) {
      const weighIn = point.weight === null ? "No weigh-in, average as of " + asOf + "." : "Weigh-in " + spokenWeight(point.weight, this.unit) + ".";
      this.announce.textContent = heading + ". 10-day average " + spokenWeight(point.average, this.unit) + ". " + weighIn + (point.note ? " Note: " + point.note : "");
    }
  }
}

// Body fat from occasional waist measurements: a point for each estimate,
// joined by a line, from the first through today. It is drawn in ink, not the
// accent, so it stays quieter than the weight trend above it.
export class BodyFatChart extends Chart {
  // `cover` is the id of an element the tooltip keeps clear of (see Chart).
  constructor({ cover } = {}) {
    super({ wrap: "fat-chart-wrap", canvas: "fat-chart", tooltip: "fat-tooltip", empty: "fat-chart-empty", announce: "fat-announce", cover });
  }

  clear() {
    super.clear();
    this.estimates = null;
  }

  // `estimates` are points from bodyFatHistory with a body fat estimate.
  update(estimates, today, units) {
    this.estimates = estimates;
    this.today = today;
    this.units = units;
    this.draw();
  }

  draw() {
    const width = this.wrap.clientWidth;
    const height = this.wrap.clientHeight;
    if (!this.estimates || !width || !height) return;
    this.hideTooltip();
    this.canvas.replaceChildren();
    this.canvas.setAttribute("viewBox", "0 0 " + width + " " + height);
    this.points = this.estimates;
    this.empty.hidden = this.points.length > 0;
    this.wrap.tabIndex = this.points.length ? 0 : -1;
    if (!this.points.length) {
      this.empty.textContent = "Your body fat shows here once a waist measurement has a weigh-in in the 10 days up to it.";
      this.canvas.setAttribute("aria-label", this.empty.textContent);
      return;
    }

    const compact = width < 480;
    const first = this.points[0];
    const last = this.points.at(-1);
    const start = first.day;
    const end = Math.max(dayOf(this.today), last.day);
    // At least a point either side, so small changes don't look like big ones.
    const { bottom, top, step } = yDomain(this.points.map(p => ({ average: p.bodyFat, weight: null })), null, null, 1);
    const endLabel = oneDecimal(last.bodyFat) + "%";
    const ticks = [];
    for (let tick = Math.ceil((bottom - 1e-8) / step) * step; tick <= top + 1e-8; tick += step) ticks.push(String(Number(tick.toFixed(2))));
    const left = Math.max(compact ? 30 : 38, Math.max(...ticks.map(label => textWidth(label, 8, 3.5))) + 14);
    // The "%" is wider than the letters textWidth allows for.
    const right = width - (textWidth(endLabel, 8.5) + 24);
    const ceiling = 24;
    const floor = height - 30;
    const x = day => start === end ? (left + right) / 2 : left + (day - start) / (end - start) * (right - left);
    const y = percent => floor - (percent - bottom) / (top - bottom) * (floor - ceiling);
    this.axes = { start, end, left, right, ceiling, floor, x, y };
    const fragment = document.createDocumentFragment();

    fragment.append(svg("text", { x: left - 12, y: 12, "text-anchor": "end" }, "%"));
    for (const label of ticks) {
      const yy = coord(y(Number(label))) + .5;
      fragment.append(
        svg("line", { class: "grid", x1: left, x2: width, y1: yy, y2: yy }),
        svg("text", { x: left - 12, y: yy + 4, "text-anchor": "end" }, label)
      );
    }
    dateLabels(fragment, calendarTicks(start, end, maxTicksFor(right - left)), this.axes, width, height - 6);

    if (this.points.length > 1) {
      fragment.append(svg("path", { class: "fat-line", d: this.points.map((p, i) => (i ? "L" : "M") + coord(x(p.day)) + " " + coord(y(p.bodyFat))).join(" ") }));
    }
    for (const p of this.points.slice(0, -1)) fragment.append(svg("circle", { class: "fat-dot", cx: coord(x(p.day)), cy: coord(y(p.bodyFat)), r: compact ? 3.5 : 4 }));
    const lastX = x(last.day);
    const lastY = y(last.bodyFat);
    fragment.append(
      svg("circle", { class: "end-dot", cx: coord(lastX), cy: coord(lastY), r: 5 }),
      svg("text", { class: "end-label", x: coord(lastX + 11), y: coord(lastY + 5) }, endLabel)
    );
    this.cursor = svg("g", { visibility: "hidden", "pointer-events": "none" });
    fragment.append(this.cursor);
    this.canvas.append(fragment);
    const count = this.points.length;
    this.canvas.setAttribute("aria-label", "Body fat estimates from " + count + (count === 1 ? " waist measurement" : " waist measurements") + ", " +
      prettyDate(first.date, "full") + " through " + prettyDate(dateOf(end), "full") + ". Latest " + oneDecimal(last.bodyFat) + " percent on " + prettyDate(last.date, "full") + ".");
  }

  // Measurements are far apart, so a pointer on the plot picks the nearest one.
  pointAt(xx, yy, dragging) {
    const { left, right, ceiling, floor } = this.axes;
    if (!dragging && (xx < left - 12 || xx > right + 12 || yy < ceiling - 12 || yy > floor + 5)) return -1;
    return nearestIndex(this.points, this.dayAt(xx));
  }

  showTooltip(index, announce) {
    const point = this.points[index];
    const { x, y, ceiling, floor } = this.axes;
    this.active = index;
    const xx = coord(x(point.day));
    this.cursor.replaceChildren(
      svg("line", { class: "crosshair", x1: xx + .5, x2: xx + .5, y1: ceiling - 8, y2: floor }),
      svg("circle", { class: "cursor-dot", cx: xx, cy: coord(y(point.bodyFat)), r: 5 })
    );
    this.cursor.setAttribute("visibility", "visible");
    const heading = prettyDate(point.date, "full");
    const lengthUnit = this.units.height;
    this.tooltip.innerHTML = "<strong>" + heading + "</strong>" +
      '<div class="tip-row"><b>' + oneDecimal(point.bodyFat) + "%</b>body fat</div>" +
      '<div class="tip-row"><b>' + formatWaist(point.waist, lengthUnit) + "</b>waist</div>" +
      '<div class="tip-row"><b>' + formatWeight(point.weight, this.units.weight) + "</b>10-day average</div>";
    this.placeTooltip(xx, y(point.bodyFat));
    if (announce) {
      this.announce.textContent = heading + ". Body fat " + oneDecimal(point.bodyFat) + " percent. Waist " + spokenWaist(point.waist, lengthUnit) +
        ". 10-day average " + spokenWeight(point.weight, this.units.weight) + ".";
    }
  }
}
