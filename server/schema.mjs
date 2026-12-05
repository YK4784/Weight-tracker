// Every change below waits for this first, inside the branch that makes it, so
// cold starts that have something to add take turns. Two that both found a
// column and an index missing on one table could otherwise each take a lock
// the other then waits for (the index's ShareLock, then the column's
// AccessExclusiveLock) and deadlock. It's the transaction's, so it ends when
// the schema commits or fails, and a cold start with nothing to add never
// takes it. The number is any, as long as nothing else on the database uses it.
const TAKE_TURNS = "PERFORM pg_advisory_xact_lock(4108201901)";

// Makes a table, written as CREATE TABLE IF NOT EXISTS, only while there's no
// relation of its name in the schema it would go in.
const createTable = definition => `DO $$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = '${/^CREATE TABLE IF NOT EXISTS (\w+)/.exec(definition)[1]}'
                     AND relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = current_schema())) THEN
      ${TAKE_TURNS};
      ${definition};
    END IF;
  END $$`;

// Adds `columns` to `table`, each a column definition as ADD COLUMN takes it,
// but only while one of them is missing. ADD COLUMN IF NOT EXISTS takes the
// table's AccessExclusiveLock before it finds the column is there, and holds
// it until the cold start commits, so every request on the table would queue
// behind it. A cold start that found a column missing while another was adding
// it waits its turn, then skips what the other added.
const addColumns = (table, ...columns) => `DO $$
  BEGIN
    IF EXISTS (SELECT 1 FROM unnest(ARRAY[${columns.map(column => `'${column.split(" ")[0]}'`).join(", ")}]) AS wanted(name)
               WHERE NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('${table}') AND attname = wanted.name AND NOT attisdropped)) THEN
      ${TAKE_TURNS};
      ALTER TABLE ${table}
        ${columns.map(column => "ADD COLUMN IF NOT EXISTS " + column).join(",\n        ")};
    END IF;
  END $$`;

// Makes the index `name` on `table`, only while it's missing: CREATE INDEX IF
// NOT EXISTS takes the table's ShareLock, which blocks every write to it, even
// when the index is there. It looks in the table's own schema, where the index
// goes, so a relation of that name in another schema can't stand in for it.
// An index another cold start has just made is left as it is, and that error
// is ignored.
const createIndex = (name, table, columns) => `DO $$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = '${name}'
                     AND relnamespace = (SELECT relnamespace FROM pg_class WHERE oid = to_regclass('${table}'))) THEN
      ${TAKE_TURNS};
      CREATE INDEX IF NOT EXISTS ${name} ON ${table} (${columns});
    END IF;
  EXCEPTION WHEN duplicate_table OR unique_violation THEN NULL;
  END $$`;

// The database tables. The API applies these on each cold start, so every
// statement must be safe to run again against an existing database, and on a
// database that's up to date it must take no lock that blocks the app's reads
// or writes, nor wait for another cold start: each change checks the catalog
// first and runs, in turn, only when there's something to do (npm test checks
// every statement is such a block). Every table holds rows keyed by the Clerk
// user_id, and deleting an account or its data deletes them from each (see
// deleteRows in store.mjs).
export const schema = [
  createTable(`CREATE TABLE IF NOT EXISTS profiles (
    user_id text PRIMARY KEY,
    started boolean NOT NULL DEFAULT false,
    height_cm numeric(4, 1) CHECK (height_cm > 0 AND height_cm <= 400),
    updated_at timestamptz NOT NULL DEFAULT now()
  )`),
  // Weights are kg to 0.01, so a weight entered in pounds reads back as entered
  // (see roundWeight in model.mjs).
  createTable(`CREATE TABLE IF NOT EXISTS weigh_ins (
    user_id text NOT NULL,
    date date NOT NULL,
    weight_kg numeric(6, 2) NOT NULL CHECK (weight_kg > 0 AND weight_kg <= 2000),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, date)
  )`),
  // The goal (see normalizeGoal in model.mjs). The rate is optional. The other
  // columns are all set or all null. The rate's CHECK of 5 kg a week is the
  // storage bound (GOAL_STORED_MAX_RATE). The lower cap on a new goal depends on
  // its start weight and is checked in parseOp. A CHECK across both columns
  // would fail every later update to a profile that holds an older, faster
  // goal, including a change of units and the reminder run's reminded_on.
  addColumns("profiles",
    "goal_kg numeric(6, 2) CHECK (goal_kg > 0 AND goal_kg <= 2000)",
    "goal_start_date date",
    "goal_start_kg numeric(6, 2) CHECK (goal_start_kg > 0 AND goal_start_kg <= 2000)",
    "goal_rate_kg_week numeric(4, 3) CHECK (goal_rate_kg_week > 0 AND goal_rate_kg_week <= 5)",
    "goal_milestones smallint CHECK (goal_milestones BETWEEN 1 AND 20)"),
  // Databases made before weights were kept to 0.01 kg (and rates to 0.001 kg a
  // week) had one decimal fewer. Widening keeps every value. It only runs while
  // a column is still narrow, so later cold starts don't lock the tables.
  `DO $$
  DECLARE
    widen record;
  BEGIN
    FOR widen IN
      SELECT * FROM (VALUES ('weigh_ins', 'weight_kg', 'numeric(6, 2)', 2), ('profiles', 'goal_kg', 'numeric(6, 2)', 2),
                            ('profiles', 'goal_start_kg', 'numeric(6, 2)', 2), ('profiles', 'goal_rate_kg_week', 'numeric(4, 3)', 3)) AS t(tab, col, type, scale)
      WHERE EXISTS (SELECT 1 FROM information_schema.columns c WHERE c.table_schema = current_schema()
                      AND c.table_name = t.tab AND c.column_name = t.col AND c.numeric_scale < t.scale)
    LOOP
      ${TAKE_TURNS};
      EXECUTE format('ALTER TABLE %I ALTER COLUMN %I TYPE %s', widen.tab, widen.col, widen.type);
    END LOOP;
  END $$`,
  // What happens once the goal is reached (see GOAL_STAY_CHOICES in
  // model.mjs), and the range for "around" in kg to 0.01. Both null for a goal
  // saved before the choice existed, and for no goal. The range's CHECK is the
  // storage bound; set-goal in ops.mjs checks the 0.2 to 5 kg a goal can have.
  addColumns("profiles",
    "goal_stay text CHECK (goal_stay IN ('at', 'around', 'beyond'))",
    "goal_stay_range_kg numeric(4, 2) CHECK (goal_stay_range_kg > 0 AND goal_stay_range_kg <= 10)"),
  // An optional note on a weigh-in (see cleanNote in model.mjs). No note is
  // null, never "". char_length counts characters, as noteLength does.
  addColumns("weigh_ins",
    "note text CHECK (char_length(note) BETWEEN 1 AND 100)"),
  // The units the app shows (see normalizeUnits in model.mjs). "st" is stones
  // and pounds, and "ft" is feet and inches.
  addColumns("profiles",
    "weight_unit text NOT NULL DEFAULT 'kg' CHECK (weight_unit IN ('kg', 'lb', 'st'))",
    "height_unit text NOT NULL DEFAULT 'cm' CHECK (height_unit IN ('cm', 'ft'))"),
  // The daily reminder (see normalizeReminder in model.mjs): an hour in the
  // account's time zone, null when off. reminded_on is the local date of the
  // last reminder a push service accepted, or of one being sent right now (see
  // claimReminders in store.mjs), so a day never gets two.
  addColumns("profiles",
    "reminder_hour smallint CHECK (reminder_hour BETWEEN 0 AND 23)",
    "time_zone text CHECK (char_length(time_zone) BETWEEN 1 AND 64)",
    "reminded_on date"),
  // The devices that get reminders, one push subscription each (see
  // parseSubscription in push.mjs). A device belongs to the account that last
  // turned reminders on with it.
  createTable(`CREATE TABLE IF NOT EXISTS push_subscriptions (
    endpoint text PRIMARY KEY CHECK (char_length(endpoint) <= 2048),
    user_id text NOT NULL,
    p256dh text NOT NULL,
    auth text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  )`),
  createIndex("push_subscriptions_user_id", "push_subscriptions", "user_id"),
  // How many times the push service has turned the device down for good with
  // 400 or 403 since its last delivery, and when the first of them was (see
  // REFUSED in reminders.mjs). A delivery, or the device turning reminders on
  // again, sets them back to 0 and null; other failures leave them as they are.
  addColumns("push_subscriptions",
    "failed_count integer NOT NULL DEFAULT 0 CHECK (failed_count >= 0)",
    "failed_since timestamptz"),
  // Waist measurements at the navel for the body fat estimate (see bodyFat in
  // model.mjs), one a day at most. Centimeters to 0.01, so a waist entered in
  // inches reads back as entered (see roundWaist).
  createTable(`CREATE TABLE IF NOT EXISTS waist_measurements (
    user_id text NOT NULL,
    date date NOT NULL,
    waist_cm numeric(5, 2) NOT NULL CHECK (waist_cm >= 10 AND waist_cm <= 400),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, date)
  )`),
  // Which body fat formula applies. Null until the first waist is logged.
  addColumns("profiles",
    "sex text CHECK (sex IN ('male', 'female'))"),
  // Choices about what the app shows, such as hiding BMI, as one JSON object
  // (see PREFERENCE_KEYS in model.mjs). A key that isn't set takes its default,
  // so a new key needs no migration. Changes merge into it (see store.mjs).
  addColumns("profiles",
    "preferences jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(preferences) = 'object')"),
  // The version of the health data policy the account agreed to (see
  // CONSENT_VERSION in model.mjs) and when the server received the agreement.
  // Both null until the account agrees. Deleting the data deletes them too.
  addColumns("profiles",
    "consent_version text CHECK (char_length(consent_version) BETWEEN 1 AND 32)",
    "consented_at timestamptz"),
  // Imports from a file (see merge-import in store.mjs), one row each, so one
  // can be undone: its id, which the app makes, where it came from and when it
  // was made. Each weigh-in an import added names it in weigh_ins.import_batch,
  // until the weigh-in is saved again, which takes it out of the import.
  // weigh_ins.source says where a weigh-in came from (see IMPORT_SOURCES in
  // model.mjs); null means it was typed in Baseline.
  createTable(`CREATE TABLE IF NOT EXISTS import_batches (
    id text PRIMARY KEY CHECK (char_length(id) BETWEEN 1 AND 64),
    user_id text NOT NULL,
    source text NOT NULL CHECK (source ~ '^[a-z0-9][a-z0-9-]{0,31}$'),
    created_at timestamptz NOT NULL DEFAULT now()
  )`),
  createIndex("import_batches_user_id", "import_batches", "user_id"),
  addColumns("weigh_ins",
    "import_batch text CHECK (char_length(import_batch) BETWEEN 1 AND 64)",
    "source text CHECK (source ~ '^[a-z0-9][a-z0-9-]{0,31}$')"),
  // The import a waist measurement came from (see merge-waists in store.mjs),
  // as for weigh-ins: saving it again takes it out. Null for one saved in Baseline.
  addColumns("waist_measurements",
    "import_batch text CHECK (char_length(import_batch) BETWEEN 1 AND 64)"),
  // Goals the account has moved on from with "Start a new goal" (see
  // replace-goal in store.mjs), each kept whole, as the goal columns of
  // profiles held it, with the last day it was the goal (inclusive). The app
  // makes the id. What a goal reached is never stored: the app works it out
  // from the weigh-ins. The rate's CHECK is the storage bound, as on profiles,
  // so a goal saved before the cap on new goals' rates archives as it was.
  createTable(`CREATE TABLE IF NOT EXISTS past_goals (
    id text PRIMARY KEY CHECK (char_length(id) BETWEEN 1 AND 64),
    user_id text NOT NULL,
    goal_kg numeric(6, 2) NOT NULL CHECK (goal_kg > 0 AND goal_kg <= 2000),
    start_date date NOT NULL,
    start_kg numeric(6, 2) NOT NULL CHECK (start_kg > 0 AND start_kg <= 2000),
    rate_kg_week numeric(4, 3) CHECK (rate_kg_week > 0 AND rate_kg_week <= 5),
    milestones smallint CHECK (milestones BETWEEN 1 AND 20),
    stay text CHECK (stay IN ('at', 'around', 'beyond')),
    stay_range_kg numeric(4, 2) CHECK (stay_range_kg > 0 AND stay_range_kg <= 10),
    end_date date NOT NULL CHECK (end_date >= start_date),
    archived_at timestamptz NOT NULL DEFAULT now()
  )`),
  createIndex("past_goals_user_id", "past_goals", "user_id"),
  // The import a past goal came from (see merge-past-goals in store.mjs), as
  // for weigh-ins and waists. Null for one kept with "Start a new goal".
  addColumns("past_goals",
    "import_batch text CHECK (char_length(import_batch) BETWEEN 1 AND 64)"),
  // The first check of the agreement, which no longer runs: its FOR SHARE let
  // two changes for one account both hold the profile row and then deadlock
  // when each went on to update it. require_consent_locked below replaced it.
  // It stays, as it was, for a deployment still running the older code during
  // a rollout. It is created once and never replaced: a different check needs
  // a new name. Two cold starts that create it at once leave one copy, and
  // the other's error is ignored.
  `DO $$
  BEGIN
    CREATE FUNCTION require_consent(account text, version text) RETURNS void LANGUAGE plpgsql AS $body$
    BEGIN
      PERFORM 1 FROM profiles WHERE user_id = account AND consent_version = version FOR SHARE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Agree to the health data policy first.' USING ERRCODE = 'BL403';
      END IF;
    END
    $body$;
  EXCEPTION WHEN duplicate_function OR unique_violation THEN NULL;
  END $$`,
  // Runs first in the transaction of every change that saves data (see
  // needsConsent in ops.mjs), and fails it unless the account agreed to
  // `version`. FOR NO KEY UPDATE holds the profile row until the change
  // commits, in the mode the change's own update of that row needs, so a
  // second change for the same account waits its turn instead of
  // deadlocking. A deletion of the data, which also withdraws the agreement
  // and deletes the profile first (see deleteRows in store.mjs), waits for
  // the change too, and then deletes what it saved. Created once and never
  // replaced, like require_consent.
  `DO $$
  BEGIN
    CREATE FUNCTION require_consent_locked(account text, version text) RETURNS void LANGUAGE plpgsql AS $body$
    BEGIN
      PERFORM 1 FROM profiles WHERE user_id = account AND consent_version = version FOR NO KEY UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Agree to the health data policy first.' USING ERRCODE = 'BL403';
      END IF;
    END
    $body$;
  EXCEPTION WHEN duplicate_function OR unique_violation THEN NULL;
  END $$`,
  // Row-level security: a second lock behind the WHERE clauses in store.mjs.
  // Each table shows and accepts only the rows whose user_id is the request's
  // app.user_id, which store.mjs sets first in every request's transaction.
  // Without the setting, no rows at all. It binds every role but the tables'
  // owner, so the app's requests run as a role that owns nothing
  // (DATABASE_URL_APP), and the owner (DATABASE_URL) keeps creating tables and
  // running the reminder job, which reads across accounts. A new table keyed
  // by user_id must be added to this list (npm test checks). Each step runs
  // only when it's missing, and a policy another cold start has just created
  // is left as it is.
  `DO $$
  DECLARE
    tab text;
  BEGIN
    FOREACH tab IN ARRAY ARRAY['profiles', 'weigh_ins', 'waist_measurements', 'push_subscriptions', 'import_batches', 'past_goals'] LOOP
      IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = to_regclass(quote_ident(tab)) AND relrowsecurity) THEN
        ${TAKE_TURNS};
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tab);
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = current_schema() AND tablename = tab AND policyname = 'own_rows') THEN
        ${TAKE_TURNS};
        BEGIN
          EXECUTE format($policy$CREATE POLICY own_rows ON %I
            USING (user_id = current_setting('app.user_id', true))
            WITH CHECK (user_id = current_setting('app.user_id', true))$policy$, tab);
        EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
        END;
      END IF;
    END LOOP;
  END $$`,
  // A device moves to whichever account turns reminders on with it last (see
  // set-reminder in store.mjs). Under row-level security the account taking
  // it can't see the other account's row, so this deletes that row first, as
  // the owner. It touches only the one endpoint, and only while a request has
  // set app.user_id. Created once, like require_consent_locked, with the search path
  // fixed to this schema, as a function that runs as its owner should be.
  `DO $$
  BEGIN
    EXECUTE format($create$
      CREATE FUNCTION release_device(device text) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = %I, pg_temp AS $body$
        DELETE FROM push_subscriptions
        WHERE endpoint = device AND current_setting('app.user_id', true) <> '' AND user_id <> current_setting('app.user_id', true)
      $body$
    $create$, current_schema());
  EXCEPTION WHEN duplicate_function OR unique_violation THEN NULL;
  END $$`
];
