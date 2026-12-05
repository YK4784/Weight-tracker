# Deploying and operating Baseline

How to set up a Baseline deployment on Vercel, with Clerk for sign-in and Neon for the database, and how to run it once it's live. The [README](../README.md) has the overview and the local setup.

## Set up sign-in

Baseline uses [Clerk](https://clerk.com) for accounts, with email and Google sign-in. The sign-in screen comes from Clerk's prebuilt components, loaded from your Clerk app's Frontend API, so the page itself needs no build step.

1. Create an application in the [Clerk Dashboard](https://dashboard.clerk.com). Turn on **Email** and **Google** as sign-in options.
2. Open **API keys** and copy the **Publishable key**. It starts with `pk_test_`.
3. Paste it into `baseline/dist/config.mjs`:

   ```js
   export const CLERK_PUBLISHABLE_KEY = "pk_test_…";
   ```

The publishable key is meant for browser code and is safe to commit. Never put a secret key (`sk_…`) in this repository.

A development instance (`pk_test_`) works on `localhost` and on Vercel preview URLs, and its Google sign-in runs on Clerk's shared credentials. Baseline still uses one. A production instance (`pk_live_`) needs a domain you own, because Clerk does not issue production instances for `*.vercel.app`, and its own Google OAuth client. [Move to a Clerk production instance](#move-to-a-clerk-production-instance) has the steps.

The key names the Frontend API host that Clerk's scripts load from. Two other places name that host, and must change with the key:
- the `preconnect` link in `baseline/dist/index.html`, which opens a connection to the host before any script asks for it, so sign-in loads sooner;
- `script-src` and `connect-src` in the Content Security Policy in `vercel.json` (see [Security headers](#security-headers)).

`npm test` fails until all three match. Baseline turns Clerk's telemetry off (`telemetry: false` in `auth.mjs`). A development instance would otherwise report which of Clerk's components the page uses to `clerk-telemetry.com`.

## Move to a Clerk production instance

Do this before Baseline has users who'd mind signing up again. Clerk's own guides are the [production deployment guide](https://clerk.com/docs/guides/development/deployment/production) and the [Google setup](https://clerk.com/docs/guides/configure/auth-strategies/social-connections/google). Below, `baseline.example.com` stands for your domain.

1. **Add the domain to Vercel.** In the project's **Settings → Domains**, add `baseline.example.com` and follow Vercel's DNS instructions. Sign-in will work only on this domain, not on `*.vercel.app`.
2. **Create the production instance.** In the [Clerk Dashboard](https://dashboard.clerk.com), switch from **Development** to **Production** at the top and create the production instance. Clone the development instance's settings, which copies settings but no users. Give it `baseline.example.com` as the application domain.
3. **Add Clerk's DNS records.** The production instance's **Domains** page lists CNAME records: `clerk.baseline.example.com` for the Frontend API, `accounts.baseline.example.com` for the account portal, and the email records (`clkmail`, `clk._domainkey` and `clk2._domainkey`). Add each at your DNS provider. If that's Cloudflare, leave the records unproxied (DNS only). Wait until Clerk shows them verified and its certificates are issued.
4. **Make a Google OAuth client.** In the [Google Cloud Console](https://console.cloud.google.com), create a project for Baseline and open **Google Auth Platform**:
   - **Branding:** the app name Baseline, a support email (`[contact email address]`), the home page `https://baseline.example.com` and the privacy policy `https://baseline.example.com/health-data-privacy.html`.
   - **Audience:** External.
   - **Data access:** only `openid`, `.../auth/userinfo.email` and `.../auth/userinfo.profile`. Baseline needs nothing more. These are Google's non-sensitive scopes, so the app shouldn't need Google's verification review.
   - **Clients:** create a **Web application** client. Add `https://baseline.example.com` under **Authorized JavaScript origins**. Under **Authorized redirect URIs**, add the redirect URI that Clerk shows in the production instance's **SSO connections → Google**, once you choose **Use custom credentials**. It looks like `https://clerk.baseline.example.com/v1/oauth_callback`.
   - Paste the client ID and client secret into that Clerk page. Never put the secret in this repository.
   - Back on **Audience**, publish the app, so that anyone can sign in rather than only test users.
5. **Check the production instance's settings.** Email and Google should be the sign-in options, as in development. Turn on the setting that lets users delete their own accounts, or **Delete my account** stays hidden (see [Your data](behavior.md#your-data)).
6. **Swap the key.** Copy the production **Publishable key** (`pk_live_…`) from **API keys**, then:
   - replace `CLERK_PUBLISHABLE_KEY` in `baseline/dist/config.mjs`;
   - change the `preconnect` link in `baseline/dist/index.html` to `https://clerk.baseline.example.com`;
   - in `vercel.json`, replace `https://enabling-duck-7464.clerk.accounts.dev` in `script-src` and `connect-src` with `https://clerk.baseline.example.com`;
   - run `npm test`, which fails until all three agree and names the host it expects;
   - if `CLERK_PUBLISHABLE_KEY` is set in Vercel's environment variables, where it overrides the key on the server, change it to the new key or delete it.
7. **Make sure nothing is waiting on a device.** On every device that has used Baseline, check that the "Saved on this device" line has gone. After the switch nobody is signed in, and Baseline deletes a device's waiting changes when it finds nobody signed in.
8. **Push.** Pushing to `main` deploys the switch. Everyone is signed out, and signs up again on the production instance.
9. **Move each person's data** to their new account, as below.

After the switch, a production key signs in only on `baseline.example.com`. To sign in on `npm start`'s `127.0.0.1`, put the development key in `config.mjs` for the session and don't commit it. The server reads the same file.

### Move the development accounts' data

Each Clerk instance has its own user IDs, and every row in the database is keyed by one. After the switch, people's logs are still there, under their development IDs, and their new accounts start empty. Baseline doesn't move them by itself. The plan is to pair each development ID with the production ID that has the same email address, and then move the rows in one transaction:

1. **Before you push,** open the development instance's **Users** in the Clerk Dashboard and note each user's ID (`user_…`) and email address. This list holds email addresses, so keep it to yourself and out of the repository.
2. **Ask each person to sign up again** on the production instance with the same email address, or with the same Google account. They see the consent step and an empty log. Ask them not to log anything until their data has moved.
3. **Pair the IDs.** In the production instance's **Users**, find each person's new ID. Pair a development ID with a production ID only when the two have the same verified email address.
4. **Move the rows.** In the Neon console, open the **SQL Editor** on the production branch and database. Put the pairs in the `INSERT` and run the whole script as the owner role, the user in `DATABASE_URL`, which row-level security doesn't bind. `SELECT current_user;` shows which role the editor uses.

   ```sql
   BEGIN;

   CREATE TEMP TABLE moves (old_id text PRIMARY KEY, new_id text NOT NULL UNIQUE) ON COMMIT DROP;
   INSERT INTO moves (old_id, new_id) VALUES
     ('user_DEVELOPMENT_ID_1', 'user_PRODUCTION_ID_1'),
     ('user_DEVELOPMENT_ID_2', 'user_PRODUCTION_ID_2');

   -- Stops, and moves nothing, if a new account has already saved weigh-ins or waists.
   DO $$
   BEGIN
     IF EXISTS (SELECT 1 FROM moves m
                WHERE EXISTS (SELECT 1 FROM weigh_ins w WHERE w.user_id = m.new_id)
                   OR EXISTS (SELECT 1 FROM waist_measurements w WHERE w.user_id = m.new_id)) THEN
       RAISE EXCEPTION 'A new account already has weigh-ins or waists. Nothing was moved.';
     END IF;
   END $$;

   -- A new account that has only agreed to the policy, or turned reminders on,
   -- takes the old account's profile and devices instead.
   DELETE FROM profiles p USING moves m
     WHERE p.user_id = m.new_id AND EXISTS (SELECT 1 FROM profiles o WHERE o.user_id = m.old_id);
   DELETE FROM push_subscriptions s USING moves m WHERE s.user_id = m.new_id;

   UPDATE profiles p SET user_id = m.new_id FROM moves m WHERE p.user_id = m.old_id;
   UPDATE weigh_ins w SET user_id = m.new_id FROM moves m WHERE w.user_id = m.old_id;
   UPDATE waist_measurements w SET user_id = m.new_id FROM moves m WHERE w.user_id = m.old_id;
   UPDATE push_subscriptions s SET user_id = m.new_id FROM moves m WHERE s.user_id = m.old_id;
   -- Past goals keep their ids, so each stays the snapshot it was.
   UPDATE past_goals g SET user_id = m.new_id FROM moves m WHERE g.user_id = m.old_id;

   -- Should be 0: no row left under a development ID.
   SELECT count(*) AS left_behind FROM (
     SELECT user_id FROM profiles UNION ALL SELECT user_id FROM weigh_ins
     UNION ALL SELECT user_id FROM waist_measurements UNION ALL SELECT user_id FROM push_subscriptions
     UNION ALL SELECT user_id FROM past_goals
   ) AS t WHERE user_id IN (SELECT old_id FROM moves);

   COMMIT;
   ```

5. **Tell each person to reload.** Their log, settings, agreement and reminder devices are back, under the new account.

If the script stops because a new account already has weigh-ins, decide with that person which entries to keep, delete the others in the app or in the database, and run it again for them. If something looks wrong afterwards, restore the database to a moment before the script in the Neon console, within the 6-hour history window, and delete the backup branch the restore leaves (see [breach-runbook.md](breach-runbook.md)). Then delete the development instance's users in the Clerk Dashboard, once everyone's data has moved, or keep the instance for local work.

## Set up the database

Logs are saved in Postgres from [Neon](https://vercel.com/marketplace/neon), which is the Postgres option in Vercel's **Storage** tab. Create one from the repository root with the [Vercel CLI](https://vercel.com/docs/cli), after `vercel link`:

```sh
vercel integration add neon --billing-plan free_v3 --meta region=iad1 --meta auth=false
```

This connects the database to the project and adds `DATABASE_URL` to its environment variables. The API creates its tables on its first request, so there is no migration to run.

The API lives in `api/log.mjs`, with its code in `server/`. It accepts only requests carrying a Clerk session token. It checks that token against the signing keys your Clerk app publishes, so it needs no Clerk secret key.

### Limit the app to each user's rows

Every query in `server/store.mjs` names the signed-in user in its `WHERE` clause. Row-level security is a second lock behind it, in the database itself:
- `server/schema.mjs` turns on row-level security on all six tables, with one policy each, `own_rows`. It shows and accepts only the rows whose `user_id` equals the setting `app.user_id`, and no rows without it.
- `run` in `store.mjs` makes `SELECT set_config('app.user_id', …, true)` the first statement of every request's transaction. `true` keeps it to that transaction.
- So a query that forgot its `WHERE` clause still reads and writes only the signed-in user's rows.

The policies bind every role except the one that owns the tables. So the app's requests need a role of their own, `baseline_app`, which owns nothing and can only read and write rows. The owner, in `DATABASE_URL`, still creates and updates the tables on a cold start and runs the hourly reminder job, which reads every account's reminder. Each change a cold start makes to the tables checks the database's catalog first and runs only when something is missing, so on a database that's up to date it locks no table and never holds up requests. A cold start that has something to add takes an advisory lock first, which requests never wait for, so two that add the same column or index take turns instead of deadlocking. One with nothing to add takes no lock at all. Requests use the role in `DATABASE_URL_APP`. Until that's set, they run as the owner, as before, and only the `WHERE` clauses keep users apart.

Moving a device from one account to another, which turning reminders on does, needs the other account's row. `release_device`, a function in `schema.mjs` that runs as the owner, deletes that one row by its endpoint before the new account adds it.

To turn it on:

1. **Make a password** for the role, and keep it out of the repository:

   ```sh
   node -e 'console.log(require("node:crypto").randomBytes(24).toString("base64url"))'
   ```

   Neon wants about 60 bits of entropy. This has 192. If Neon turns it down, for example for a character repeated three times in a row, run it again.
2. **Create the role with SQL.** In the Neon console, open the **SQL Editor** on the production branch and the `neondb` database. Don't use the console's **Roles** page: roles made there join `neon_superuser`, which bypasses row-level security. First check that the editor runs as the owner, the user in `DATABASE_URL` (normally `neondb_owner`):

   ```sql
   SELECT current_user;
   ```

   Then run this, with your password in place of the placeholder:

   ```sql
   CREATE ROLE baseline_app LOGIN PASSWORD 'paste-the-password-here' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
   GRANT CONNECT ON DATABASE neondb TO baseline_app;
   GRANT USAGE ON SCHEMA public TO baseline_app;
   GRANT SELECT, INSERT, UPDATE, DELETE ON profiles, weigh_ins, waist_measurements, push_subscriptions, import_batches, past_goals TO baseline_app;
   -- Tables the owner creates later get the same grants.
   ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO baseline_app;
   ```

3. **Check the role.** This should return `false` in every column:

   ```sql
   SELECT rolsuper, rolbypassrls, rolcreaterole, pg_has_role('baseline_app', 'neon_superuser', 'MEMBER') AS neon_superuser
   FROM pg_roles WHERE rolname = 'baseline_app';
   ```

4. **Check it on a branch first,** as the next section says, if you'd like to see it work before production does.
5. **Add `DATABASE_URL_APP` in Vercel.** It's `DATABASE_URL` with the user and password swapped: `postgresql://baseline_app:<password>@<the same host as DATABASE_URL>/neondb?sslmode=require`. In the project's **Settings → Environment Variables**, add it for **Production** only and mark it **Sensitive**. Preview deployments can use a database branch of their own, and the app refuses to start with a `DATABASE_URL_APP` that points at a different database from `DATABASE_URL`. Then redeploy the latest production deployment.
6. **Check the app.** Log a weigh-in, edit and delete it, and turn reminders on. Then look at the function logs of `/api/log` in Vercel. `SetupError APP_DATABASE_MISMATCH` means the variable points at another database. `NeonDbError 42501` means a grant is missing.

To turn it off, delete `DATABASE_URL_APP` and redeploy. The policies stay, and the owner isn't bound by them. If the role's password may have leaked, set a new one with `ALTER ROLE baseline_app PASSWORD '…'`, update the variable and redeploy.

### Check row-level security on a branch

`server/tests/rls.test.mjs` proves the policies against a real Neon database. It runs as part of `npm test` when `TEST_DATABASE_URL` is set, and is skipped otherwise. It shows that `app.user_id` lasts for every statement of one HTTP transaction and no longer, that a query without a `WHERE` clause returns only the signed-in user's rows, that each kind of change works as a role that owns nothing, that a device moves between accounts, that the reminder job still finds and claims an account, that a run no push service accepted the reminder in releases its claim without undoing a later one, and that a device the push service keeps turning down is forgotten. It makes its own role, `baseline_rls_test`, with the same grants as `baseline_app`, and drops it at the end.

Never point it at the production database: it adds and deletes rows. It refuses the database named in `.env.local` or the environment. Use a schema-only branch, which has the tables and none of the data:

1. In the Neon console, open **Branches → New branch**. Choose `main` as the parent, choose **Schema only**, and keep **Automatically delete branch after** at 1 hour.
2. Open **Connect** for the new branch, with the `neondb` database and the owner role, and copy the connection string.
3. Run:

   ```sh
   TEST_DATABASE_URL='postgresql://…' npm test
   ```

To test a role you made yourself on the branch, such as `baseline_app`, also set `TEST_DATABASE_URL_APP` to its connection string. The test then uses it and creates no role.

Without a Neon branch, run it against a disposable Postgres in Docker instead. `docker-compose.rls.yml` starts Postgres 17 behind [local-neon-http-proxy](https://github.com/TimoWilhelm/local-neon-http-proxy), which takes the app's HTTP queries as Neon's endpoint does. When `TEST_DATABASE_URL`'s host is `db.localtest.me`, the test sends its queries to that proxy on `127.0.0.1:4444`, or the port in `NEON_LOCAL_PROXY_PORT`. `npm run test:rls` doesn't start Docker itself:

```sh
docker compose -f docker-compose.rls.yml up -d
npm run test:rls
docker compose -f docker-compose.rls.yml down -v
```

CI runs it this way on every push and pull request, in the **Row-level security tests** job. There `RLS_TESTS_REQUIRED=1` makes a missing `TEST_DATABASE_URL` fail the run instead of skipping the tests.

## Set up reminders

Reminders are web push notifications signed with a VAPID key pair. The public key is `PUSH_PUBLIC_KEY` in `baseline/dist/config.mjs`, and it is safe to commit. The private key must stay secret:

1. In the Vercel dashboard, open the project's **Settings → Environment Variables** and add `VAPID_PRIVATE_KEY` for Production, then redeploy.
2. Push services can contact the sender through a subject. It defaults to `https://` and the project's production domain, from Vercel's `VERCEL_PROJECT_PRODUCTION_URL`. That variable needs **Automatically expose System Environment Variables**, which is on by default. To use a different URL or a `mailto:` address, set `VAPID_SUBJECT`.

`vercel.json` runs `api/remind.mjs` every hour with [Vercel Schedules](https://vercel.com/docs/schedules), which is in beta. On the Hobby plan each run starts up to 15 minutes after the hour, and an hourly schedule uses about 730 of the plan's 5,000 runs a month. The schedule makes the function private, so it has no public URL and needs no secret. Schedules run on production deployments. The run's counts appear in the function's logs.

To replace the key pair, run the following command, then put the public key in `config.mjs` and the private key in `VAPID_PRIVATE_KEY`. Devices that turned reminders on with the old key need to turn them on again.

```sh
node -e 'const k = require("node:crypto").generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "jwk" }); console.log("PUSH_PUBLIC_KEY=" + Buffer.concat([Buffer.from([4]), Buffer.from(k.x, "base64url"), Buffer.from(k.y, "base64url")]).toString("base64url") + "\nVAPID_PRIVATE_KEY=" + k.d)'
```

## Security headers

`vercel.json` gives every response, pages and API alike, these headers:

- **`Content-Security-Policy-Report-Only`:** the Content Security Policy, which says where the page may load code and connect to. It's report-only for now: browsers allow everything and report what the policy would block.
- **`Strict-Transport-Security: max-age=63072000; includeSubDomains`:** browsers use only HTTPS for two years. Vercel already sends `max-age=63072000; includeSubDomains; preload` on `*.vercel.app`, and `max-age=63072000` without subdomains on a custom domain. This adds `includeSubDomains` on your domain, so every subdomain of it must serve HTTPS, as Clerk's do.
- **`X-Content-Type-Options: nosniff`:** files are used only as the type they're served as.
- **`Referrer-Policy: strict-origin-when-cross-origin`:** other sites see only Baseline's origin, never a page's path.
- **`Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()`:** no page can ask for these.
- **`X-Frame-Options: DENY`:** no other site can show Baseline in a frame, along with the policy's `frame-ancestors 'none'`.

The policy lets in Baseline's own files and Clerk, and nothing else, following [Clerk's CSP guide](https://clerk.com/docs/guides/secure/best-practices/csp-headers):

| Directive | Sources | Why |
|---|---|---|
| `default-src` | `'self'` | Anything not listed below: only Baseline's own files. |
| `script-src` | `'self'`, the Frontend API host, `https://challenges.cloudflare.com`, `https://*.protect.clerk.com` | Baseline's modules, Clerk's scripts, Cloudflare's bot check on sign-up, and Clerk's fraud protection, which loads a script from `cdn.protect.clerk.com`. No inline scripts and no `eval`. |
| `connect-src` | `'self'`, the Frontend API host, `https://*.protect.clerk.com:*` | `/api/log`, Clerk's API, and the fraud protection's checks, which use ports other than 443. |
| `img-src` | `'self'`, `https://img.clerk.com`, `data:` | Baseline's icons, and Clerk's logos and avatars. |
| `style-src` | `'self'`, `'unsafe-inline'` | Clerk's components add their styles as the page runs. |
| `frame-src` | `https://challenges.cloudflare.com`, `https://*.protect.clerk.com` | The bot check's frame. |
| `worker-src` | `'self'`, `blob:` | The service worker. |
| `font-src` | `'self'` | Geist and Fraunces. |
| `object-src`, `base-uri`, `frame-ancestors` | `'none'` | No plugins, no `<base>` tag, and no framing. |
| `form-action` | `'self'` | Forms post only to Baseline. |
| `report-uri` | `/api/csp-report` | Where browsers send reports. |

The Frontend API host comes from the publishable key, so it changes with the key (see [Set up sign-in](#set-up-sign-in)), and `npm test` checks that it matches.

**Reports.** `api/csp-report.mjs` logs each report as one line, such as `CSP violation: script-src-elem blocked cdn.example.com`: the directive and the host, never the page's address or the rest of the URL. Find them in the Vercel dashboard under **Logs**, filtered to `/api/csp-report`. Browser extensions that inject scripts or styles cause some reports that mean nothing about Baseline.

**Trying it locally.** `npm start` sends the same headers as `vercel.json`. `npm start -- --enforce-csp` sends the policy as `Content-Security-Policy`, so the browser blocks what it would report. Check the browser's console for "Content Security Policy" while you sign in, sign up, sign in with Google, open the avatar menu and **Manage account**, turn reminders on, and sign out.

**When to enforce it.** Switch the policy on once:
1. Baseline runs on the Clerk production instance, with the policy naming its host. The host changes in the switch, so enforce after it, not before.
2. A week or so of reports on the production domain shows nothing but extensions.
3. The local check above passes with `--enforce-csp`.

To switch it on, rename `Content-Security-Policy-Report-Only` to `Content-Security-Policy` in `vercel.json` and push. `npm test` accepts either. To go back, rename it back.

## Rate limit

`/api/log` has no rate limit of its own. A counter in the function wouldn't work, because Vercel runs many copies of a function that share no memory, and each would count only its own requests. Vercel's firewall counts at its edge instead. WAF rate limiting is on every plan: Hobby allows one rate-limit rule per project, and Pro allows 40. To add the rule:

1. In the Vercel dashboard, open the project and choose **Firewall**, then **Configure** at the top right, then **+ New Rule**.
2. Name it, for example, "API rate limit".
3. Under **If**, choose **Request Path**, **Equals**, `/api/log`.
4. Under **Then**, choose **Rate Limit**, and continue past the pricing note. Hobby includes 1,000,000 allowed requests.
5. Choose **Fixed Window**, a window of 60 seconds, a limit of 120 requests and the **IP Address** key.
6. Choose **Log** as the action at first, then **Save Rule**, **Review Changes** and **Publish**.
7. After a week of logs without real users being caught, edit the rule's action to **Too Many Requests (429)** and publish again.

One person uses a few requests a minute, so 120 leaves room for several people behind one address and for a device sending a backlog of changes. Keep the rule on `/api/log` alone. On Hobby it's the only rate-limit rule, and covering `/api/csp-report` too would let a page full of reports hold back the same address's saves. Counters are kept per region.

The app treats a 429 as a failure that may pass, never as a refusal. A change waiting on the device stays there and is sent again a minute later. A change you're waiting on is undone, with **Try again**, as for any other failed save. Clerk limits sign-in attempts on its side.

## Logs

The server's log lines in Vercel never hold a weight, a note, an email address, a user ID or a push endpoint:
- An error is logged by `logError` in `server/log.mjs` as `[a1b2c3d4] POST /api/log save-weight failed: NeonDbError 23514`: a short request ID, what failed, the error's kind and its code. That's a Postgres SQLSTATE or a Node.js code, never the message, which for a database error can include the row being saved. A problem with the setup, such as a missing environment variable, is a `SetupError` with a code that says which, such as `NO_DATABASE_URL` or `NO_VAPID_PRIVATE_KEY`. A database error caused by the change's own data, a SQLSTATE in class 22 or a `23502` or `23514`, is logged the same way and answers 422, so the app drops the change rather than sending it again. Every other error answers 500, including a deadlock (`40P01`), a serialization failure (`40001`) and a lost connection, which the app tries again. When Clerk's signing keys can't be fetched to check a session token (Clerk unreachable, a timeout, or a bad answer), `/api/log` answers 503 with `Retry-After: 30` and logs `GET /api/log sign-in check failed: KeysUnavailable ERR_JWKS_TIMEOUT` (or the cause's code, such as `ECONNREFUSED` or `ERR_JOSE_GENERIC` for a non-200 answer). The app tries again; only a bad or missing token answers 401.
- The hourly reminder run logs its counts (`due`, `sent`, `gone` for ended subscriptions, `failed`, `retry` for accounts whose claim was released because no push service accepted the reminder, so a later run in the catch-up window may try again if a device is left, and `dropped` for devices forgotten after repeated refusals), and a reminder that couldn't be sent logs the push service's status or the error's kind.
- `/api/csp-report` logs a report's directive and blocked host.

`npm test` checks that a constraint error's detail never reaches the log. Vercel's own request log, which the server doesn't write, records each request's path, status and IP address.

## Offline use

The service worker in `baseline/dist/sw.js` keeps a copy of the app's own files: the page, its modules and styles, the font, the icons and the manifest. They're listed in `SHELL` at the top of the file. Each file comes from the network first, and the answer replaces the copy, so a deploy reaches the next load that has a connection. The copy is used when the network fails, returns an error or takes more than 3 seconds. A page that opened from the copy gets its modules from the copy too, so it never mixes versions. The worker never handles `/api/` requests, other sites such as Clerk, or anything but `GET`.

When you add a file to `baseline/dist/`, add it to `SHELL`, or to the list of files left out on purpose in `baseline/tests/worker.test.mjs`, as the manifest's screenshots are. `npm test` fails until you do. When `SHELL` changes, bump the version in the cache's name, `CACHE` in `sw.js`, so the new worker starts a fresh cache and deletes the old one. Edits to a listed file need no bump.

Clerk's scripts load from its servers on every start, through a redirect that browsers can't cache, so sign-in can't load offline. Baseline shows the copy of the log kept on the device instead, and loads sign-in when the connection returns.
