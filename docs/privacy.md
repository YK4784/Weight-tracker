# Privacy

Baseline's privacy pages and documents:

- **The health data privacy policy,** `baseline/dist/health-data-privacy.html`, served at `/health-data-privacy.html`. It's Baseline's consumer health data privacy policy, on a page of its own. It's linked from the sign-in screen, under the note about the log, and from the consent step, Your data and the bottom of every page of the app. The service worker keeps it, so it opens offline too.
- **Your data,** at `#your-data` in the app. It's a one-page summary of the policy, as [Your data](behavior.md#your-data) describes.
- **[processors.md](processors.md):** each service that receives users' data, what it gets, where, and its data processing agreement, with the known gaps.
- **[breach-runbook.md](breach-runbook.md):** what to do if data may have leaked. It covers rotating the keys, working out whose data was exposed, and the deadlines for telling people.

All three are drafts and need a lawyer's review before Baseline relies on them. They name no person or business: `[name of the person or business responsible for Baseline]` and `[contact email address]` are placeholders to fill in. The policy shows a "Draft" notice at the top until it has been reviewed.

## Agreeing to the policy

After sign-in, before anything is saved, Baseline shows a consent step in place of the log. It says what Baseline stores and links the policy. It has an unticked box, "I agree to Baseline storing my health data as described", and **Continue**, which works only once the box is ticked.
- Agreeing sends the `consent` op with the policy's version, `CONSENT_VERSION` in `model.mjs`, which is the policy's date.
- The server stores the version in `profiles.consent_version`, and the time it received the agreement in `profiles.consented_at`.
- Agreeing again to the same version keeps the first time.
- An agreement made offline waits on the device ahead of other changes, and the log shows at once.

Accounts made before this, existing logs included, see the same step on their next visit. Their log stays as it is, and nothing new is saved until they agree. Someone who doesn't agree can still sign out, delete their account, or download or delete their log, all from the step.

The server enforces the agreement too:
- Every change except agreeing and the ones that only remove data needs it. The exceptions are `delete-weight`, `delete-waist`, `clear-goal`, `clear-reminder`, `delete-data` and `delete-account` (`OPS_WITHOUT_CONSENT` in `server/ops.mjs`). An op added later needs the agreement unless it's added to that list.
- The check runs first in the same transaction as the change: `require_consent_locked`, a Postgres function in `server/schema.mjs`. It holds the profile row, so a deletion on another device can't slip in between.
- Without the current version, the change is turned down with a 403, "Agree to the health data policy first.", and nothing changes.
- Reading the log never needs the agreement.

The app keeps a change the server turned down that way on the device, and shows the consent step until the user agrees. A log saved in the browser before accounts moves in only after the agreement.

Deleting the data withdraws the agreement, since the profile is deleted with everything else. **Withdraw**, in Your data, opens that same deletion.

**To change the policy:**
1. Edit `health-data-privacy.html`.
2. If the change is one people must agree to again, set `CONSENT_VERSION` and the date in the page's `<time id="policy-version">` to the new date. `npm test` fails until they match.
3. Deploy. Everyone then sees the consent step again, which says the policy has changed since they agreed.

Baseline sets no cookies of its own and no tracking cookies, so it has no cookie banner. The cookies Clerk sets keep people signed in.

## What each promise rests on

The policy and Your data make these promises. Each line says what makes it true. Where something outside the code makes it true, the line says so, and it needs checking when that changes.

| Promise | What makes it true |
|---|---|
| Nothing is saved before you agree | `showState` in `app.mjs` shows the consent step until `hasConsent`, and the server's `require_consent_locked` turns down every change in `needsConsent` (`server/ops.mjs`, `server/store.mjs`). Tests: `server/tests/api.test.mjs`. |
| No analytics, ads or trackers, and the only outside code is Clerk's sign-in | `index.html` loads only Baseline's own `theme.js` and `app.mjs`, and the policy page only `theme.js`. `auth.mjs` loads scripts only from the Frontend API host in `config.mjs`, with Clerk's telemetry off. The app fetches only `/api/log`. Tests: `baseline/tests/page.test.mjs`. Clerk's sign-up can add Cloudflare's bot check, which the texts mention, and Clerk's fraud protection loads from `*.protect.clerk.com`. The Content Security Policy in `vercel.json` allows no other host (`baseline/tests/headers.test.mjs`), but it only reports until it's switched on (see [Security headers](deployment.md#security-headers)). |
| Never sold or used for ads, and shared only with the services named | No code sends data anywhere but `/api/log`, as above. The server sends only the fixed reminder text to push services. The rest is a promise about conduct. |
| No cookies of its own | No code sets `document.cookie` (`page.test.mjs`). Clerk's cookies are Clerk's. |
| No location | No code uses `geolocation` (`page.test.mjs`). The time zone comes from `Intl` and is sent only with a reminder (`set-reminder`). The first-run screen reads the browser's language, such as `en-US`, on the device to pick a unit, and only the units chosen are saved (`defaultUnits` in `model.mjs`). IP addresses at Vercel and Clerk are mentioned. |
| What's collected | The columns in `server/schema.mjs`, and Clerk's account data. |
| Averages, BMI, body fat and forecasts aren't stored | They're calculated in `model.mjs` on each render, and `schema.mjs` has no column for them. |
| The formula's sex is asked for only when logging a waist | The Formula choice is in the waist dialog. `save-waist` is the only op that sets `profiles.sex`. |
| None of the log goes to Clerk | `app.mjs` and `auth.mjs` never write to the Clerk user. Comments in both say they never must. See `docs/processors.md`. |
| Push services can't read a reminder | `encrypt` in `server/push.mjs` (RFC 8291), and the fixed `MESSAGE` in `server/reminders.mjs`. Tests: `server/tests/push.test.mjs`. |
| The server logs only the kind of an error, never your data | `logError` in `server/log.mjs`, used by `server/api.mjs` and `api/remind.mjs`; `sendReminders` in `server/reminders.mjs`; `server/csp.mjs`. See [Logs](deployment.md#logs). Tests: `server/tests/api.test.mjs`, `server/tests/reminders.test.mjs`, `server/tests/csp.test.mjs`. Any new `console` call on the server must keep to it. |
| Vercel keeps logs for up to a day | The Vercel plan: 1 hour on Hobby, 1 day on Pro. It isn't code; check the plan. |
| The server is in the United States | `vercel.json` sets no regions, so functions run in Vercel's default, `iad1`. Check the project's settings. |
| The database is in the United States, encrypted on disk | The setup command's `region=iad1`, and Neon's DPA. Check the Neon console. |
| Deleted data stays in Neon's restore history for up to 6 hours | The Neon Free plan's history window. Check it in the Neon console, and change the texts if the plan changes. |
| Baseline makes no other backups | No backup code exists. Check that the Neon project has no manual snapshot. |
| A restore's backup branch goes within 7 days | A promise to keep by hand (`docs/breach-runbook.md`). |
| Download has everything but the account and push addresses | `exportJson` in `export.mjs`. Tests: `baseline/tests/export.test.mjs`. |
| An imported file is read on your device, and only its weigh-ins are sent, with, from Baseline's own export, its waist measurements, height, goal, body fat formula and past goals | `readImportFiles` in `importers.mjs` runs in `import-worker.mjs`, in the browser. `importParts` sends each weigh-in's date, weight, note and source. From Baseline's own export, `waistImportParts` sends each waist's date and size and the body fat formula, `restoreChanges` the height and goal, and `pastGoalImport` each past goal's ID, goal fields and end date. Nothing else from the file is sent. Tests: `baseline/tests/importers.test.mjs`. |
| Past goals are kept only when you start a new goal or import them from your own export, and go with Delete my data, Delete my account or Undo import | `replace-goal` and an import of your own export (`merge-past-goals`, under the import's batch, which **Undo import** deletes) are the only ops that write `past_goals`, and editing (`set-goal`) or removing (`clear-goal`) a goal never does (`server/store.mjs`). `deleteRows` deletes them, and row-level security covers the table. Tests: `server/tests/api.test.mjs`, `server/tests/rls.test.mjs`. |
| Deleting takes effect on the server at once | `delete-data` and `delete-account` in `server/store.mjs` run in one transaction, and the app waits for the answer. |
| Withdrawing deletes the log, and nothing new is saved until you agree again | **Withdraw** opens the `delete-data` dialog. `deleteRows` removes the profile and its agreement, and `require_consent_locked` refuses changes until a new one. |
| The device's copy, and what the page shows, go when you sign out or delete | `clearLogCache` and `clearDeviceData` in `account.mjs`. `closeLog` in `app.mjs` also puts every view, dialog and field back as the page opened (`keepBlankPage`), however the session ends and when another account signs in. A `#log` link opened while signed out waits in that tab's `sessionStorage` until sign-in, and `closeLog` in `app.mjs` removes it on sign-out (`forgetLogLink`). A session that ends without Baseline's Sign out removes the copy but keeps the account's changes waiting to sync (`showSignedOut` in `app.mjs`; `markSignOut` tells other tabs a Sign out was deliberate), and the sign-in page shows only their count, with Discard them; the next account to sign in removes anyone else's (`clearOutbox` with `except`, in `openLog`). Tests: `baseline/tests/account.test.mjs`, "a session that ends …" in `baseline/tests/browser/account.spec.mjs` and `baseline/tests/browser/tabs.spec.mjs`, and `baseline/tests/browser/signed-out-page.spec.mjs`. |
| The server reads and writes only your own log | Every query in `server/store.mjs` is limited to the `user_id` from the session token that `server/auth.mjs` verifies. Once `DATABASE_URL_APP` is set, row-level security in `server/schema.mjs` holds each request to that user's rows too (see [Limit the app to each user's rows](deployment.md#limit-the-app-to-each-users-rows)). Until then it rests on the queries alone. Tests: `server/tests/api.test.mjs`, and `server/tests/rls.test.mjs` on a branch. |
| Encrypted connections | Vercel serves only HTTPS, and `Strict-Transport-Security` in `vercel.json` keeps browsers on it. |
| Reminder devices are kept until reminders are turned off | `clear-reminder` and `removeDevices` in `server/store.mjs`. |
| Unused accounts aren't deleted | No code deletes them. |
| Changes to the policy ask again | `CONSENT_VERSION` and `hasConsent`. `page.test.mjs` checks that the policy's date matches. |
| Answers to requests within one month, and appeals | A promise to keep by hand, at the contact address. |
