import { CONSENT_VERSION } from "../../dist/model.mjs";
import { TODAY } from "./fixtures.mjs";

// The made-up log the install screenshots show (see screenshots.mjs). It is
// generated, never anyone's data, and the same on every run: the noise comes
// from a seeded generator, not Math.random.
//
// About 90 days of weigh-ins in kg up to today, nearly daily with a few days
// skipped, losing about 0.45 kg a week under day-to-day swings of a few
// hundred grams. With a height, two waist measurements and a loss goal with
// milestones and a target rate, the overview shows a moving weekly trend with
// its likely range, goal progress with the next milestone, BMI, body fat and
// the forecast.

const DAY = 86_400_000;
const SEED = 20261214;
const DAYS = 90;
const START_KG = 94.2;
const LOSS_PER_WEEK = 0.45;
// The typical day-to-day swing, in kg, around the underlying weight.
const NOISE_KG = 0.35;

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

const dateBefore = days => new Date(Date.parse(TODAY) - days * DAY).toISOString().slice(0, 10);
const round = (value, step) => Math.round(value / step) * step;

export function syntheticLog() {
  const random = seeded(SEED);
  // A swing that is roughly normal, the sum of three uniform draws.
  const swing = () => (random() + random() + random() - 1.5) * NOISE_KG * 2;
  const entries = [];
  for (let i = DAYS; i >= 0; i--) {
    const skipped = random() < 0.08;
    // The first weigh-in and today's are always there, so the log spans the
    // whole 90 days and the overview is up to date.
    if (skipped && i !== DAYS && i !== 0) continue;
    const underlying = START_KG - (LOSS_PER_WEEK / 7) * (DAYS - i);
    entries.push({ date: dateBefore(i), weight: Number(round(underlying + swing(), 0.1).toFixed(1)) });
  }
  const first = entries[0];
  return {
    started: true,
    consent: { version: CONSENT_VERSION, at: dateBefore(DAYS) + "T08:00:00Z" },
    units: { weight: "kg", height: "cm" },
    height: 180,
    sex: "male",
    waists: [
      { date: dateBefore(84), waist: 101.5 },
      { date: dateBefore(7), waist: 97 }
    ],
    goal: { weight: 85, startDate: first.date, startWeight: first.weight, rate: 0.5, milestones: 4 },
    entries
  };
}
