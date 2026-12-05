# Baseline

Baseline is a weight journal built around a 10-day moving average. Weight swings by a kilo or more from one day to the next, so Baseline shows the average first and the day's weigh-in second. Around that it adds a weekly trend with an honest error range, goals with milestones and a forecast, a body fat estimate from a waist measurement, and a reminder on days without a weigh-in.

It's an installable web app that works offline and keeps one log in sync across your devices.

![The Baseline overview on a computer: the 10-day average, the weekly trend, progress toward a goal, the log form and the recent changes, from a made-up log](baseline/dist/screenshots/overview-wide.webp)

## Features

- **A daily log** in kilograms, pounds, or stones and pounds, with a note per day. If a weight looks mistyped, Baseline asks before saving it and names the likely cause: a unit mix-up or a slipped decimal point.
- **Finding notes** in the weight log: search them, ignoring case and accents, or list only the weigh-ins with a note.
- **A chart** of every weigh-in and the 10-day average over 14 days, 30 days, 90 days, a year or all time, with weekends shaded and notes marked. You can read it by pointer, touch or keyboard.
- **A weekly trend** with a likely range. It says whether your weight is moving, steady, or not clear yet.
- **Goals** split into milestones, with a forecast date for each one. The target rate is capped at a safe pace. **Start a new goal** keeps the old one in your history, so earlier summaries still show the milestones it reached, and the weight chart and the printed chart draw it over its own dates.
- **A chart forecast** that carries the average forward at the current trend, with an 80% band.
- **A monthly summary** with each month's start, end, change, trend, lowest weigh-in and milestones, and a small chart of its 10-day average with each goal's line over its own dates, past goals included.
- **A weekly summary** of each Monday-to-Sunday week, with the same figures.
- **A yearly summary** of each calendar year: its start, end, change, lowest weigh-in and milestones, and a small chart of its 10-day average with each goal's line over its own dates, past goals included.
- **Body fat** from a waist measurement, by the U.S. Army's one-site tape formula, plus BMI from your height.
- **Reminders** by push notification at an hour you choose, only on days you haven't weighed in.
- **Offline use.** Changes made without a connection wait on the device and sync in order later.
- **Import** from Apple Health (`export.zip` as it is), Fitbit via Google Takeout, TrendWeight, Libra, Baseline's own exports, or any CSV. You see a preview first, and you can undo the import afterwards.
- **Export** to CSV for a spreadsheet, or to JSON with everything in the log.
- **A printable summary** on one page, of the average with a chart of its last 90 days, trend, changes, goal and last six months, built on the device to print or save as a PDF.
- **Privacy.** You agree before anything is saved. There's no analytics and there are no trackers. You can delete your data or your whole account from the app.

## How the numbers work

Everything below is calculated in the browser by `baseline/dist/model.mjs` from the stored weigh-ins. No derived figure is stored. [docs/behavior.md](docs/behavior.md) covers every screen and figure in full.

**The 10-day average.** On a day with a weigh-in, the average is the mean of that day's weigh-in and those from the 9 days before. A day without a weigh-in keeps the last weigh-in's average for up to 9 days, so the line holds flat through a gap instead of drifting, and then it breaks. The line is dashed where it rests on fewer than 4 weigh-ins and after the last weigh-in. Every figure taken from it is as of the last weigh-in, so nothing changes until you weigh in again.

**The weekly trend.** This is the slope of a straight line fitted through the last 21 days of weigh-ins. Unlike the average, it doesn't trail a falling weight by four or five days. It needs 8 weigh-ins spread over at least 14 days. Its likely range is the slope plus or minus two standard errors. That error counts the noise on days *k* apart as correlated by 0.4<sup>*k*</sup>, because a heavy day tends to follow a heavy day. From the range, the trend is one of:

- **moving**, when the whole range is on one side of zero
- **steady**, when the whole range is within 0.15 kg a week either way
- **not clear yet**, otherwise

**The forecast.** On request, a dotted line carries the average forward at the weekly trend for up to 12 weeks. If the trend holds, the average should land inside the band around it 8 times in 10. In simulated logs, the band held the real average 79–83% of the time.

**Goals.** A goal has a goal weight, a start date and a start weight, and is split into milestones (10 by default). Progress is measured on the average, so one light day doesn't count. A target rate is capped at 1.5 kg a week or 1.5% of the start weight a week, whichever is lower, because the risk of gallstones rises steeply with faster loss. Each milestone's date can come from the target rate, from the last three weeks, or from the change since the start date. A goal also stores what happens once it's reached: stay at it, stay within a range of it, or stay below it (above, for a gain goal). Once the average has reached the goal, the overview and the printed summary say where it is against that choice, such as "Holding at your goal of 70.0 kg" or "0.6 kg above your range around 70.0 kg", in place of how far there is to go, and leave out the bar and the forecast. A goal to stay around it also shows its range on the weight chart and the printed chart, as a light band from the bottom of the range to the top, behind the goal's dashed line. **Start a new goal** keeps the goal you had as a past goal, ending the day the new one starts, so the monthly, weekly and yearly summaries and the printout still credit its milestones within its own dates; **Undo** puts it back exactly. Editing or removing a goal keeps no history. Goals changed before this history existed can't be recovered. Importing a JSON export restores its past goals, merged by ID, and leaves out any that would overlap your goals; **Undo import** removes them again.

**Body fat.** This uses the formula in Army Directive 2023-11 (equations in ALARACT 046/2023): a waist measured at the navel, and the 10-day average on the day it was measured.

**Checking a weigh-in.** Baseline compares each weigh-in with the average of the 9 days before it. If there are fewer than two weigh-ins in those days, it uses the nearest weigh-in before it. A weigh-in more than 5% away gets a question before it's saved. The threshold rises by one point for each week the reference has aged, and past 180 days nothing is asked.

## How it's built

- **No build step.** The app is plain HTML, CSS and ES modules in `baseline/dist/`, deployed as they are. There's no framework, no bundler and no client-side package. Fonts and icons are served from the repository.
- **Sign-in** uses [Clerk](https://clerk.com), with email and Google. Clerk's prebuilt components load from the Clerk app's Frontend API. The server checks session tokens against Clerk's published signing keys with `jose`, so it holds no Clerk secret.
- **The API** is one Vercel function, `/api/log`. `GET` returns the signed-in user's whole log. `POST` applies one change, named by its `op` (such as `save-weight`, `set-goal` or `merge-import`, all listed in `server/ops.mjs`), and returns the updated log. It checks the Clerk session token against the signing keys Clerk publishes (`server/auth.mjs`): a missing or bad token answers 401, and if the keys can't be fetched it answers 503 with `Retry-After`, which the app retries rather than asking the user to sign in again. `api/remind.mjs` sends the hourly reminders on a Vercel schedule, and `api/csp-report.mjs` logs Content Security Policy reports.
- **The database** is Postgres on [Neon](https://neon.com), with six tables keyed by the Clerk user ID: `profiles`, `weigh_ins`, `waist_measurements`, `push_subscriptions`, `import_batches` and `past_goals`. The API creates them on a cold start, so there are no migrations. Every query names the user, and row-level security enforces the same limit in the database.
- **Reminders** are Web Push messages. `server/push.mjs` encrypts them (RFC 8291) and signs them (VAPID) itself, with no push library. The server's only runtime dependencies are `@neondatabase/serverless` and `jose`.
- **Offline**, the service worker (`baseline/dist/sw.js`) keeps the app's own files as one whole set from a single deploy. A page tries the network first and falls back to the copy after 3 seconds, then gets every file from wherever it came from, so it never runs a mix of two deploys. If the app still fails to start, `start.js` reloads the page once from the copy. Changes wait in an outbox in `localStorage` (`sync.mjs`) and go to the server one at a time, in order.

### Repository layout

```
api/                     Vercel functions: log.mjs, remind.mjs, csp-report.mjs
server/                  The API's code
  ops.mjs                  Each change the API accepts, and its checks
  store.mjs                Every query, per user, in one transaction per request
  schema.mjs               Tables, row-level security policies, Postgres functions
  auth.mjs                 Verifies Clerk session tokens
  push.mjs, reminders.mjs  Web Push and the hourly reminder run
  log.mjs, csp.mjs         Log lines that never carry a user's data
  tests/                   Server tests, including row-level security
baseline/
  dist/                  The app, deployed as is
    index.html             The page: Overview, Log, Settings and Your data
    app.mjs                Views, events and the sync loop
    model.mjs              Every calculation, and the checks on what's typed
    goal.mjs               What the goal's progress, forecast and fast-loss note say
    log-views.mjs          What the weight log table, its note search, and the monthly and weekly summaries show
    print.mjs              What the printed summary says
    chart.mjs              The weight and body fat charts, in SVG
    importers.mjs          Import formats, run off the page in import-worker.mjs
    export.mjs             CSV and JSON downloads
    request.mjs, sync.mjs  Requests to /api/log, and the outbox
    account.mjs            What's kept in the browser, and the install hint
    auth.mjs               Clerk
    config.mjs             Clerk's publishable key and the VAPID public key
    sw.js                  The service worker
    start.js               Reloads once from the worker's copy if the app doesn't start
    health-data-privacy.html  The health data privacy policy
  serve.mjs              Local server for the app and API, with vercel.json's headers
  tests/                 Node tests, and Playwright tests in browser/
docs/                    Deployment, behavior and privacy references, processors, breach runbook
vercel.json              Output directory, the reminder schedule, security headers
docker-compose.rls.yml   A disposable Postgres for the row-level security tests
```

## Running it locally

The app runs on Node.js 22 or later. The tests expect Node.js 24 or later, since the importer tests depend on how Node 24's streams read a zip. CI runs Node 24 and 26.

```sh
npm install
vercel link                  # once, to connect the Vercel project
vercel env pull .env.local   # writes DATABASE_URL
npm start
```

Open <http://127.0.0.1:4173/>. `npm start` runs `baseline/serve.mjs`. It serves `baseline/dist/`, runs `/api/log` and `/api/csp-report` in-process against the `DATABASE_URL` in `.env.local` (and `DATABASE_URL_APP` if it's set), and sends the same headers as `vercel.json`. It takes `--port` (or `PORT`) and `--host`. With `--enforce-csp`, it sends the Content Security Policy as blocking rather than report-only.

Sign-in uses the development Clerk key in `baseline/dist/config.mjs`, which works on `localhost` and `127.0.0.1`. Without a database, the page loads but can't fetch a log. The browser tests below need no database and no Clerk account. You can turn reminders on locally, but only the deployed schedule sends them.

## Tests

| Command | What it runs |
|---|---|
| `npm test` | Node's test runner over `baseline/tests/*.test.mjs` and `server/tests/*.test.mjs`. It finds the files itself, so a new `*.test.mjs` in either folder runs without being listed anywhere. It covers the calculations, the goal's wording, the importers and downloads, the request layer and the outbox, the API's checks and consent, push encryption, the reminder schedule, the security headers, the server's log lines, and the page, manifest and service worker's file list. Without `TEST_DATABASE_URL`, it needs no database. |
| `npm run test:browser` | Playwright in headless Chromium at desktop and phone sizes. A fake Clerk signs in, the real API runs over a log kept in memory, and the CSP is enforced, so no accounts, keys or database are needed. Run `npx playwright install chromium` once first. |
| `npm run test:rls` | Row-level security against a real Postgres, as described below. |
| `npm run lint` | ESLint's recommended rules over every script in the repo, with the globals of the place each file runs (see `eslint.config.mjs`). It catches an undefined name or an unused import on lines the tests don't reach. CI runs it as the Lint job. |
| `npm run screenshots` | Not a test. It remakes `baseline/dist/screenshots/`, the install dialog's screenshots, from a synthetic log with a fixed seed. |

The browser tests are in `baseline/tests/browser/`. Each file starts with a comment that says what it covers:

| Spec | Covers |
|---|---|
| `smoke` | A new account's consent step and first weigh-in, a month of weigh-ins on the overview, the phone's log bar, and every view loading without errors or CSP violations |
| `stateful` | A weigh-in saved offline and sent exactly once, the question about a mistyped weight, Undo after a delete, and a change the server keeps failing dropped only past the thresholds and after a read that works |
| `data` | Importing a CSV and Apple Health's `export.zip` (preview, merge and undo), `#log` links, and Delete my data |
| `account` | Delete my account, including when Clerk fails partway |
| `toast` | How long messages stay, on Playwright's clock |
| `a11y` | axe's WCAG 2.0–2.2 A and AA rules on every screen and dialog, in both themes, at phone and desktop widths, with no rule turned off |
| `keyboard` | Every dialog and chart from the keyboard alone, and where focus goes after a save, a delete or an Undo |
| `forecast` | The chart's forecast agreeing with the words under it, in kg, lb and stones |
| `overview` | The top of the overview and its body fat section: the 10-day average with its count, highest and lowest (as of an earlier weigh-in, and after a break), the weekly trend line and 30-day change, the change figures and the 10-day high and low, the latest weigh-in and BMI, the body fat fact, figures and waist table, logging a waist, and all of it in every unit |
| `goal` | Setting a goal, its progress, the cap on its target rate, the goal forecast and the note about fast loss, in every weight unit |
| `weekly` | The weekly summary: Monday-to-Sunday weeks with their figures and milestones, weeks across a new year, runs of weeks without weigh-ins, Show all, the Log's tabs from the keyboard, and every weight unit |
| `yearly` | The yearly summary: calendar years with their figures and milestones, each year's small chart with its goal line and band, a year without weigh-ins on one line, the Log's tabs from the keyboard, every weight unit, sign-out clearing it, and the chart's 1Y range with its dates and forecast |
| `print` | Print summary and the browser's own Print filling the printed summary and its chart, print media showing it alone in both themes, and it fitting one A4 or US Letter page |
| `shell` | The service worker: the app opening with no connection, old caches being cleared, and a page recovering once from the copy after a deploy whose modules don't fit together (the `offline-shell` project) |

**Row-level security.** `server/tests/rls.test.mjs` runs inside `npm test` only when `TEST_DATABASE_URL` is set, and is skipped otherwise. To run it against Postgres in Docker:

```sh
docker compose -f docker-compose.rls.yml up -d
npm run test:rls
docker compose -f docker-compose.rls.yml down -v
```

To run it against a schema-only Neon branch instead, see [Check row-level security on a branch](docs/deployment.md#check-row-level-security-on-a-branch). Never point it at the production database.

GitHub Actions (`.github/workflows/ci.yml`) runs all three suites on every push and pull request.

### Changes that touch more than one place

`npm test` fails until these match:

- **A new file in `baseline/dist/`** goes in `SHELL` in `sw.js`, or in the list of files left out on purpose in `baseline/tests/worker.test.mjs`.
- **A new Clerk key** changes the Frontend API host. It's named in three places: `config.mjs`, the `preconnect` link in `index.html`, and `script-src` and `connect-src` in `vercel.json`.
- **A policy change that people must agree to again** sets `CONSENT_VERSION` in `model.mjs` and the policy page's `<time id="policy-version">` to the same date.

No test checks these, so check them yourself:

- **When `SHELL` changes,** bump the version in `CACHE` at the top of `sw.js`. The new worker then starts a fresh cache and deletes the old one.
- **A new API op** needs the user's agreement to the policy unless it's added to `OPS_WITHOUT_CONSENT` in `server/ops.mjs`.
- **A new server log line** goes through `logError` in `server/log.mjs`. Log lines never include a weight, note, email address, user ID or push endpoint.
- **Every promise** on the Your data page and in the policy has to stay true to the code. [docs/privacy.md](docs/privacy.md) lists what backs each one.

## Deploying

Baseline runs on Vercel. `vercel.json` makes `baseline/dist` the output directory, so there's nothing to build, and pushing to `main` deploys. [docs/deployment.md](docs/deployment.md) has the full steps:

1. **[Sign-in](docs/deployment.md#set-up-sign-in).** Create a Clerk application with email and Google, and put its publishable key in `baseline/dist/config.mjs`.
2. **[Database](docs/deployment.md#set-up-the-database).** Run `vercel integration add neon` to connect a Neon database and add `DATABASE_URL`.
3. **[Row-level security](docs/deployment.md#limit-the-app-to-each-users-rows).** Create the `baseline_app` role in SQL and set `DATABASE_URL_APP`.
4. **[Reminders](docs/deployment.md#set-up-reminders).** Set `VAPID_PRIVATE_KEY`.
5. **[Rate limit](docs/deployment.md#rate-limit).** Add a Vercel firewall rule on `/api/log`.

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | The role that owns the tables. It creates them on a cold start and runs the reminder job. The Neon integration adds it. |
| `DATABASE_URL_APP` | The `baseline_app` role that every app request runs as, bound by row-level security. Set it for Production only, marked Sensitive. Without it, requests run as the owner. |
| `VAPID_PRIVATE_KEY` | The private half of the reminder key pair. The public half is `PUSH_PUBLIC_KEY` in `config.mjs`. |
| `VAPID_SUBJECT` | Optional. The contact address push services see. It defaults to `https://` and the production domain. |
| `CLERK_PUBLISHABLE_KEY` | Optional. Overrides the key in `config.mjs`, on the server only. |

Still to do before Baseline has real users:

- **[Move to a Clerk production instance](docs/deployment.md#move-to-a-clerk-production-instance).** This needs a domain you own. The guide includes the SQL that moves each account's data to its new user ID.
- **[Enforce the Content Security Policy](docs/deployment.md#security-headers).** It's report-only for now.
- **Get the privacy policy and the documents below reviewed by a lawyer.** Fill in their placeholders for the responsible party and contact address.

## Privacy

Baseline keeps the log in its own database, keyed by the Clerk user ID, with no email address or name. It asks people to agree to its health data policy before saving anything, and the server refuses changes until they do. It loads no analytics, ads or third-party scripts apart from Clerk's sign-in, and it sets no cookies of its own. From the Your data page, people can download everything, delete their data, or delete their account.

- [`baseline/dist/health-data-privacy.html`](baseline/dist/health-data-privacy.html) is the consumer health data privacy policy, served at `/health-data-privacy.html`.
- [docs/privacy.md](docs/privacy.md) covers how agreement works and what in the code backs each promise.
- [docs/processors.md](docs/processors.md) lists each service that receives users' data, and its agreement.
- [docs/breach-runbook.md](docs/breach-runbook.md) says what to do if data may have leaked.

All of these are drafts that haven't had legal review yet.
