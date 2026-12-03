import { dateOf, dayOf } from "../dist/model.mjs";

// A made-up log for comparing the monthly and weekly summaries against fixed
// output: about 16 months of weigh-ins from 2025-08-04 up to 2026-12-01, on
// most days, with breaks of a few days to two months, losing and then
// regaining under day-to-day swings. The noise comes from a seeded generator,
// so it's the same on every run.

// mulberry32: a small seeded generator of numbers in [0, 1).
function seeded(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const SEEDED_TODAY = "2026-12-01";
export const SEEDED_GOAL = { weight: 82, startDate: "2025-08-04", startWeight: 92, rate: 0.5, milestones: 5 };

export function seededLog(seed = 20261203) {
  const random = seeded(seed);
  const entries = [];
  const start = dayOf("2025-08-04");
  const end = dayOf(SEEDED_TODAY);
  for (let day = start; day <= end;) {
    const roll = random();
    // Mostly daily, sometimes a few days off, now and then weeks away.
    if (roll < 0.006) { day += 15 + Math.floor(random() * 45); continue; }
    if (roll < 0.15) { day += 2 + Math.floor(random() * 4); continue; }
    const t = day - start;
    // Down about 0.4 kg a week for a year, then back up slowly.
    const underlying = t < 365 ? 92 - t * 0.4 / 7 : 92 - 365 * 0.4 / 7 + (t - 365) * 0.15 / 7;
    const swing = (random() + random() + random() - 1.5) * 0.7;
    entries.push({ date: dateOf(day), weight: Math.round((underlying + swing) * 10) / 10 });
    day++;
  }
  return entries;
}
