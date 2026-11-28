-- 20261127140000_engine_a_m3_writers.sql
-- Draft v4 for Codex re-review (v1: 8, v2: 4, v3: 3 blockers; all
-- applied, see README_M3.md). UNEXECUTED on any Supabase database. Do not
-- supabase db push. Apply by hand in the SQL Editor (clipboard method).
-- Pre-apply check: PRECHECK_engine_a_m3.sql (read-only, every row PASS).
-- Post-apply check: VERIFY_engine_a_m3.sql (read-only, one row PASS).
-- Reverse: 20261127140001_drop_engine_a_m3_writers.sql (manual only).
--
-- Design: SIGNOFF2_1D_DB_DESIGN_v2.md section 5 row M3 (2.5, 2.7, 2.8,
-- 2.10-2.14), the carry-forwards in Registry OPEN_ITEMS "2026-11-27 (c)"
-- (M1) and "(d)" (M2), and Codex M2 condition 2. Notes: m3_draft/README_M3.md.
-- Engine A stays off. admission_enabled stays false. No release exists, so no
-- Engine A save can commit after this file (every engine_a route attempt
-- refuses RELEASE_MISMATCH / ADMISSION_UNAVAILABLE).
--
-- WHAT CHANGES
--   public.replace_user_plans_atomic: the 11-argument function is DROPPED and
--     recreated in the same transaction with a 12th argument
--     p_route_decision_id uuid DEFAULT NULL and two extra result columns
--     (outcome_code, outcome_detail). Same name, same owner, same ACL (copied
--     entry by entry from the old function). With a NULL decision and
--     admission_enabled false it runs the legacy body unchanged (null
--     provenance, same errors, same writes); 'setup_change' is a new accepted
--     operation. A named-argument call without the new argument (the live
--     api/replace-plans.js) resolves to it through the default.
--   public.finish_strength_workout: CREATE OR REPLACE with the legacy body
--     plus two refusals (an Engine A plan id; a replay of an Engine A log).
--   New functions (owner postgres, pinned search_path):
--     helpers  engine_a_canonical_json, engine_a_content_revision,
--              engine_a_placement_problem, engine_a_plan_v2_problem,
--              engine_a_finish_sets_problem, engine_a_current_request_digest
--              (also EXECUTE for service_role: the endpoint computes the
--              decision digest with it)
--     gate     engine_a_plan_save_gate (design 2.7 plan_save_gate),
--              engine_a_record_refusal
--     writers  engine_a_save_current_decision, engine_a_save_plan,
--              engine_a_finalize_attempt, engine_a_schedule_lock,
--              engine_a_schedule_apply, engine_a_schedule_offer,
--              engine_a_schedule_confirm, engine_a_schedule_save,
--              finish_engine_a_workout
--     checks   engine_a_m3_problems
--   public.workout_plans policy "Users can read own workout plans":
--     USING gains AND (plan_source IS DISTINCT FROM 'engine_a') (design 2.8).
--   Grants: REVOKE UPDATE on engine_a_attempts and INSERT on
--     engine_a_schedule_offers from service_role (those transitions now go
--     only through the RPCs above). EXECUTE: service_role on the save,
--     finalize and schedule RPCs; authenticated on finish_engine_a_workout.
--   Ledger: one row ('M3','applied') holding the full pre-M3 definition,
--     owner and ACL of the two replaced routines, and the pre-M3 catalog of
--     the tables M3 touches, which the M3 rollback restores exactly.
--
-- EXPLICIT EFFECTS ON EXISTING OBJECTS (all asserted before COMMIT)
--   * No table, column, constraint, index or trigger changes. No row of any
--     existing table is written. The only data write is the ledger row.
--   * workout_plans is held in ACCESS EXCLUSIVE mode (ALTER POLICY needs it),
--     engine_a_attempts and engine_a_schedule_offers in SHARE ROW EXCLUSIVE,
--     and profiles, workout_logs, nutrition_plans,
--     engine_a_schedule_revisions, exercise_personal_records and
--     engine_a_control in SHARE, until COMMIT. App reads of workout_plans and
--     app writes of the SHARE tables wait for the rest of the transaction
--     (well under a second). Run at a quiet time.
--   * Calls of replace_user_plans_atomic that start after COMMIT run the
--     wrapper. PostgREST is told to reload its schema cache at COMMIT.
--
-- LOCK ORDER: the ledger first (the M1 contract; the only lock this file
-- waits for), then everything else with NOWAIT. If any session holds a
-- conflicting lock, the file fails at once with "could not obtain lock" and
-- changes nothing; run it again.
--
-- RUNTIME LOCK ORDER (every writer below): L1 auth.users row FOR UPDATE,
-- L2 engine_a_control row FOR SHARE, L3 profiles row FOR UPDATE, L4 the
-- owner's active workout_plans row(s) (or the addressed plan row) FOR UPDATE,
-- L5 user_entitlements row FOR SHARE, L6 the attempt or offer row FOR UPDATE.
-- A writer may skip levels but never takes them out of order.
--
-- ATOMIC. One transaction. NOT IDEMPOTENT ON PURPOSE.

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';
SET LOCAL search_path = pg_catalog, public;

LOCK TABLE public.engine_a_migration_events IN EXCLUSIVE MODE;
LOCK TABLE public.workout_plans IN ACCESS EXCLUSIVE MODE NOWAIT;
LOCK TABLE public.engine_a_attempts, public.engine_a_schedule_offers
  IN SHARE ROW EXCLUSIVE MODE NOWAIT;
-- Every other table whose rows this file reads (the M2 check set included),
-- in SHARE mode: writers are fenced, so the before/after comparisons are
-- exact, and no later read can wait.
LOCK TABLE public.profiles, public.workout_logs, public.nutrition_plans,
           public.engine_a_schedule_revisions, public.exercise_personal_records,
           public.engine_a_control
  IN SHARE MODE NOWAIT;

-- ---------------------------------------------------------------------------
-- 1. PRESENT STATE, FAIL CLOSED.
-- ---------------------------------------------------------------------------
DO $mig$
DECLARE
  v text;
BEGIN
  IF current_setting('server_version_num')::int < 150000 THEN
    RAISE EXCEPTION 'precondition failed: PostgreSQL 15 or later required';
  END IF;
  IF current_setting('server_encoding') <> 'UTF8' THEN
    RAISE EXCEPTION 'precondition failed: server_encoding is not UTF8';
  END IF;
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'precondition failed: run as postgres, not %', current_user;
  END IF;

  -- Ledger, by each step's latest action: M1 and M2 applied, M3-M5 not.
  SELECT string_agg(step || ':' || action, ',' ORDER BY step COLLATE "C") INTO v
    FROM (SELECT DISTINCT ON (step) step, action
            FROM public.engine_a_migration_events ORDER BY step, id DESC) x;
  IF v IS DISTINCT FROM 'M1:applied,M2:applied'
     AND v IS DISTINCT FROM 'M1:applied,M2:applied,M3:dropped' THEN
    RAISE EXCEPTION 'precondition failed: latest ledger state is [%], expected M1 and M2 applied, M3-M5 not applied', v;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.engine_a_control
                  WHERE id = 1 AND state = 'off' AND NOT admission_enabled) THEN
    RAISE EXCEPTION 'precondition failed: Engine A control is not off with admission disabled';
  END IF;

  -- M2 exactly as installed, and the routines exactly at the M1 baseline.
  -- The one tolerated finding (also tolerated by the M3 rollback): plan
  -- provenance on plan_source 'current' rows, which a dropped M3 leaves and
  -- which are valid under M2.
  SELECT string_agg(p, '; ' ORDER BY p COLLATE "C") INTO v
    FROM public.engine_a_m2_problems() p
   WHERE NOT (p = 'a plan or log row carries provenance or identity before M3'
              AND NOT EXISTS (SELECT 1 FROM public.workout_plans
                               WHERE plan_source IS DISTINCT FROM 'current'
                                 AND num_nonnulls(plan_source, plan_schema_version, content_revision,
                                       schedule_revision, release_id, manifest_sha256, eligibility_id,
                                       planning_revision, planning_field_digests, attempt_digest) <> 0)
              AND NOT EXISTS (SELECT 1 FROM public.workout_logs
                               WHERE num_nonnulls(content_revision, schedule_revision, session_index) <> 0));
  IF v IS NOT NULL THEN
    RAISE EXCEPTION 'precondition failed: M2 check set: %', v;
  END IF;

  -- The two bodies this file replaces, pinned (sha256 of prosrc).
  IF (SELECT encode(sha256(convert_to(p.prosrc, 'UTF8')), 'hex') FROM pg_proc p
       WHERE p.oid = to_regprocedure('public.replace_user_plans_atomic(uuid, uuid, text, text, date, integer, date, jsonb, jsonb, text, text)'))
     IS DISTINCT FROM '84d639ad0f9b3fe0e7836508dee7a7e9d9a5ebf51d65652b579637a82a04f0cb'
     OR (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace
          AND proname = 'replace_user_plans_atomic') <> 1 THEN
    RAISE EXCEPTION 'precondition failed: replace_user_plans_atomic is not the single pinned 11-argument body';
  END IF;
  IF (SELECT encode(sha256(convert_to(p.prosrc, 'UTF8')), 'hex') FROM pg_proc p
       WHERE p.oid = to_regprocedure('public.finish_strength_workout(uuid, timestamptz, text, integer, jsonb, uuid, smallint)'))
     IS DISTINCT FROM '6eba32efab52a2104d3a23217bad4abd480518ac7ba43d4c883441e2652b05eb'
     OR (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace
          AND proname = 'finish_strength_workout') <> 1 THEN
    RAISE EXCEPTION 'precondition failed: finish_strength_workout is not the single pinned body';
  END IF;

  -- M3 objects absent.
  IF EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace
              AND proname IN ('engine_a_canonical_json','engine_a_content_revision',
                'engine_a_placement_problem','engine_a_plan_v2_problem',
                'engine_a_finish_sets_problem','engine_a_plan_save_gate',
                'engine_a_save_current_decision','engine_a_save_plan',
                'engine_a_finalize_attempt','engine_a_schedule_offer',
                'engine_a_schedule_confirm','engine_a_schedule_save',
                'finish_engine_a_workout','engine_a_m3_problems','engine_a_record_refusal',
                'engine_a_schedule_lock','engine_a_schedule_apply','engine_a_current_request_digest','engine_a_writer_locks','engine_a_attempt_id_used')) THEN
    RAISE EXCEPTION 'precondition failed: an M3 function already exists';
  END IF;

  -- The one workout_plans policy, as installed.
  IF (SELECT string_agg(p.polname || ':' || p.polcmd::text || ':' || pg_get_expr(p.polqual, p.polrelid)
                        || ':' || coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '-'), ';')
        FROM pg_policy p WHERE p.polrelid = 'public.workout_plans'::regclass)
     IS DISTINCT FROM 'Users can read own workout plans:r:(auth.uid() = user_id):-' THEN
    RAISE EXCEPTION 'precondition failed: workout_plans policies differ from the expected single SELECT policy';
  END IF;

  -- Effective privileges on the four Engine A tables are exactly M1's (every
  -- table privilege, MAINTAIN on PostgreSQL 17+, column grants included).
  SELECT (SELECT string_agg(r.rl || ' ' || r.pr || ' on ' || r.tbl, ', ')
     FROM (VALUES ('public.engine_a_attempts'), ('public.engine_a_schedule_offers'),
                  ('public.engine_a_schedule_revisions'), ('public.exercise_personal_records')) t(tbl)
          CROSS JOIN (VALUES ('anon'), ('authenticated'), ('service_role')) ro(rl)
          CROSS JOIN (SELECT unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']
                                    || CASE WHEN current_setting('server_version_num')::int >= 170000
                                            THEN ARRAY['MAINTAIN'] ELSE ARRAY[]::text[] END)) pv(pr)
          CROSS JOIN LATERAL (SELECT t.tbl, ro.rl, pv.pr) r
    WHERE (CASE WHEN ((r.rl = 'service_role' AND r.pr = 'SELECT')
                      OR (r.rl = 'service_role' AND r.pr IN ('INSERT', 'UPDATE') AND r.tbl = 'public.engine_a_attempts')
                      OR (r.rl = 'service_role' AND r.pr = 'INSERT' AND r.tbl = 'public.engine_a_schedule_offers')
                      OR (r.rl = 'authenticated' AND r.pr = 'SELECT' AND r.tbl = 'public.exercise_personal_records'))
                THEN NOT has_table_privilege(r.rl, r.tbl, r.pr)
                WHEN r.pr IN ('SELECT','INSERT','UPDATE','REFERENCES')
                THEN has_any_column_privilege(r.rl, r.tbl, r.pr)
                ELSE has_table_privilege(r.rl, r.tbl, r.pr) END)) INTO v;
  IF v IS NOT NULL THEN
    RAISE EXCEPTION 'precondition failed: effective privileges on Engine A tables differ from M1 (%)', v;
  END IF;
  -- The grants this file revokes are present, and there is no column-level
  -- grant on either table (a column grant would survive the table revoke).
  IF NOT has_table_privilege('service_role', 'public.engine_a_attempts', 'UPDATE')
     OR NOT has_table_privilege('service_role', 'public.engine_a_schedule_offers', 'INSERT')
     OR EXISTS (SELECT 1 FROM pg_attribute a
                 WHERE a.attrelid IN ('public.engine_a_attempts'::regclass, 'public.engine_a_schedule_offers'::regclass)
                   AND a.attnum > 0 AND a.attacl IS NOT NULL) THEN
    RAISE EXCEPTION 'precondition failed: service_role grants on engine_a_attempts / engine_a_schedule_offers differ from M1, or a column grant exists';
  END IF;

  -- Objects the writers depend on, with the shapes they use.
  SELECT string_agg(x.t || '.' || x.c, ', ') INTO v
    FROM (VALUES ('user_entitlements','user_id','uuid'), ('user_entitlements','active','boolean'),
                 ('user_entitlements','access_expires_at','timestamp with time zone'),
                 ('user_entitlements','last_synced_at','timestamp with time zone'),
                 ('nutrition_plans','id','uuid'), ('nutrition_plans','user_id','uuid'),
                 ('nutrition_plans','plan_data','jsonb'), ('nutrition_plans','is_active','boolean'),
                 ('nutrition_plans','client_attempt_id','uuid'),
                 ('profiles','first_plan_at','timestamp with time zone'),
                 ('profiles','last_plan_adjustment_at','timestamp with time zone'),
                 ('weekly_snapshots','week_start','date')) x(t, c, typ)
    LEFT JOIN pg_attribute a ON a.attrelid = to_regclass('public.' || x.t)
                            AND a.attname = x.c AND NOT a.attisdropped
   WHERE format_type(a.atttypid, a.atttypmod) IS DISTINCT FROM x.typ;
  IF v IS NOT NULL THEN
    RAISE EXCEPTION 'precondition failed: dependency columns missing or of another type (%)', v;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = 'public.user_entitlements'::regclass
                  AND a.attname = 'last_synced_at' AND a.attnotnull)
     OR to_regclass('public.workout_logs_user_attempt_uniq') IS NULL
     OR to_regclass('public.workout_plans_user_attempt_uniq') IS NULL
     OR to_regclass('public.workout_plans_one_active_per_user') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'weekly_snapshots_user_id_week_start_key') THEN
    RAISE EXCEPTION 'precondition failed: a unique key the writers rely on is missing';
  END IF;

  -- No Engine A data and no open attempt (terminal attempt rows left by a
  -- dropped M3 are allowed).
  IF EXISTS (SELECT 1 FROM public.engine_a_attempts WHERE state IN ('admitted', 'in_progress_unknown'))
     OR EXISTS (SELECT 1 FROM public.engine_a_schedule_revisions)
     OR EXISTS (SELECT 1 FROM public.engine_a_schedule_offers)
     OR EXISTS (SELECT 1 FROM public.exercise_personal_records) THEN
    RAISE EXCEPTION 'precondition failed: Engine A data or an open attempt exists';
  END IF;
END
$mig$;

-- ---------------------------------------------------------------------------
-- 2. SNAPSHOTS BEFORE ANY CHANGE.
-- ---------------------------------------------------------------------------
CREATE TEMP TABLE _m3_catalog_before ON COMMIT DROP AS
SELECT t.name, public.engine_a_table_catalog(('public.' || t.name)::regclass) AS cat
  FROM (VALUES ('workout_plans'), ('engine_a_attempts'), ('engine_a_schedule_offers'),
               ('profiles'), ('workout_logs'), ('nutrition_plans'), ('user_entitlements'),
               ('weekly_snapshots'), ('engine_a_schedule_revisions'),
               ('exercise_personal_records'), ('engine_a_control')) t(name);

-- Full definitions, owners and ACLs of the two routines replaced below.
CREATE TEMP TABLE _m3_routines_before ON COMMIT DROP AS
SELECT p.proname::text AS name,
       p.oid::regprocedure::text AS sig,
       pg_get_functiondef(p.oid) AS definition,
       p.proowner::regrole::text AS owner,
       (SELECT coalesce(jsonb_agg(x.e ORDER BY x.e::text COLLATE "C"), '[]'::jsonb)
          FROM (SELECT jsonb_build_array(CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END,
                                         a.privilege_type, a.is_grantable, a.grantor::regrole::text) AS e
                  FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a) x) AS acl
  FROM pg_proc p
 WHERE p.pronamespace = 'public'::regnamespace
   AND p.proname IN ('replace_user_plans_atomic', 'finish_strength_workout');

CREATE TEMP TABLE _m3_rows_before ON COMMIT DROP AS
SELECT (SELECT count(*) FROM public.workout_plans) AS plans,
       (SELECT count(*) FROM public.workout_logs) AS logs,
       (SELECT count(*) FROM public.nutrition_plans) AS nutrition,
       (SELECT count(*) FROM public.profiles) AS profiles,
       (SELECT md5(string_agg(to_jsonb(w)::text, '|' ORDER BY w.id)) FROM public.workout_plans w) AS plans_md5;

-- ---------------------------------------------------------------------------
-- 3. HELPERS. Read no table. Owner-only (called inside the SECURITY DEFINER
--    writers, which run as postgres). Declared STABLE, not IMMUTABLE: they
--    use to_json and jsonpath, which are not immutable built-ins.
-- ---------------------------------------------------------------------------

-- Canonical encoding of freeze v2 E3: object keys sorted recursively in byte
-- order (COLLATE "C" on a UTF8 database), array order kept, no whitespace,
-- strings escaped as JSON.stringify does (to_json(text)), integers only (no
-- exponent, no fraction, no -0, within the JS safe range), null kept.
-- Raises on a non-integer number, so a NULL result is impossible for a
-- non-NULL input.
CREATE FUNCTION public.engine_a_canonical_json(p jsonb)
RETURNS text
LANGUAGE plpgsql STABLE STRICT
SET search_path = pg_catalog
AS $fn$
DECLARE
  t text := jsonb_typeof(p);
  r text;
BEGIN
  IF t = 'object' THEN
    SELECT '{' || coalesce(string_agg(to_json(e.key)::text || ':' || public.engine_a_canonical_json(e.value),
                                      ',' ORDER BY e.key COLLATE "C"), '') || '}'
      INTO r FROM jsonb_each(p) AS e;
  ELSIF t = 'array' THEN
    SELECT '[' || coalesce(string_agg(public.engine_a_canonical_json(e.v), ',' ORDER BY e.n), '') || ']'
      INTO r FROM jsonb_array_elements(p) WITH ORDINALITY AS e(v, n);
  ELSIF t = 'string' THEN
    r := to_json(p #>> '{}')::text;
  ELSIF t = 'number' THEN
    r := p::text;
    IF r !~ '^(0|-?[1-9][0-9]{0,15})$' OR abs(r::numeric) > 9007199254740991 THEN
      RAISE EXCEPTION 'engine_a_canonical_number: %', r;
    END IF;
  ELSE
    r := p::text;
  END IF;
  RETURN r;
END
$fn$;

-- contentRevision = sha256 of the canonical encoding of the sessions array
-- (freeze v2 A.1, E3), as lowercase hex.
CREATE FUNCTION public.engine_a_content_revision(p_sessions jsonb)
RETURNS text
LANGUAGE sql STABLE STRICT
SET search_path = pg_catalog
AS $fn$
  SELECT encode(sha256(public.engine_a_utf8(public.engine_a_canonical_json(p_sessions))), 'hex')
$fn$;

-- Placement (calendar + days) for a plan with p_n sessions. NULL = valid,
-- else the first problem. Weekday k is days[k] (0 = Monday ... 6 = Sunday).
-- Checks what the database relies on: exact keys and types, 7 named days in
-- order, training day set = calendar.weekdays (strictly ascending),
-- each session exactly once, rest days with a null sessionIndex. The
-- calendar search itself (conflicts, rotation, D-1a) is C6's.
CREATE FUNCTION public.engine_a_placement_problem(p_calendar jsonb, p_days jsonb, p_n integer)
RETURNS text
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  names text[] := ARRAY['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'];
  wd    smallint[];
  d     jsonb;
  k     integer;
  train smallint[] := ARRAY[]::smallint[];
  sess  integer[] := ARRAY[]::integer[];
BEGIN
  IF coalesce(p_n IS NULL OR p_n < 1 OR p_n > 7, true) THEN
    RETURN 'session count out of range';
  END IF;
  IF coalesce(jsonb_typeof(p_calendar) IS DISTINCT FROM 'object'
     OR (SELECT array_agg(x ORDER BY x COLLATE "C") FROM jsonb_object_keys(p_calendar) x)
        IS DISTINCT FROM ARRAY['conflicts','minimumConflicts','rotation','source','weekdays'], true) THEN
    RETURN 'calendar keys';
  END IF;
  IF coalesce(jsonb_typeof(p_calendar -> 'weekdays') IS DISTINCT FROM 'array'
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_calendar -> 'weekdays') x
                 WHERE jsonb_typeof(x) IS DISTINCT FROM 'number' OR x::text !~ '^[0-6]$'), true) THEN
    RETURN 'calendar.weekdays';
  END IF;
  wd := ARRAY(SELECT (x #>> '{}')::smallint
                FROM jsonb_array_elements(p_calendar -> 'weekdays') WITH ORDINALITY AS t(x, n) ORDER BY n);
  IF NOT coalesce(public.engine_a_valid_weekdays(wd), false)
     OR cardinality(wd) <> p_n
     OR wd IS DISTINCT FROM ARRAY(SELECT u FROM unnest(wd) u ORDER BY u) THEN
    RETURN 'calendar.weekdays invalid, unsorted or not one per session';
  END IF;
  IF coalesce(jsonb_typeof(p_calendar -> 'rotation') IS DISTINCT FROM 'number'
     OR (p_calendar ->> 'rotation') !~ '^[0-6]$'
     OR jsonb_typeof(p_calendar -> 'conflicts') IS DISTINCT FROM 'number'
     OR (p_calendar ->> 'conflicts') !~ '^[0-7]$'
     OR jsonb_typeof(p_calendar -> 'minimumConflicts') IS DISTINCT FROM 'number'
     OR (p_calendar ->> 'minimumConflicts') !~ '^[0-7]$'
     OR (p_calendar ->> 'conflicts')::int < (p_calendar ->> 'minimumConflicts')::int
     OR NOT coalesce((p_calendar -> 'source') = ANY (ARRAY['"default"','"user_alternative"','"user_kept"']::jsonb[]), false), true) THEN
    RETURN 'calendar rotation, conflicts or source';
  END IF;
  IF coalesce(jsonb_typeof(p_days) IS DISTINCT FROM 'array' OR jsonb_array_length(p_days) <> 7, true) THEN
    RETURN 'days must have 7 entries';
  END IF;
  FOR k IN 0..6 LOOP
    d := p_days -> k;
    IF coalesce(jsonb_typeof(d) IS DISTINCT FROM 'object'
       OR (SELECT array_agg(x ORDER BY x COLLATE "C") FROM jsonb_object_keys(d) x)
          IS DISTINCT FROM ARRAY['day','sessionIndex','type']
       OR (d -> 'day') IS DISTINCT FROM to_jsonb(names[k + 1]), true) THEN
      RETURN 'days[' || k || '] keys or name';
    END IF;
    IF (d -> 'type') = '"training"'::jsonb THEN
      IF coalesce(jsonb_typeof(d -> 'sessionIndex') IS DISTINCT FROM 'number'
         OR (d ->> 'sessionIndex') !~ '^[0-6]$' OR (d ->> 'sessionIndex')::int >= p_n, true) THEN
        RETURN 'days[' || k || '] training without a valid sessionIndex';
      END IF;
      train := train || k::smallint;
      sess := sess || (d ->> 'sessionIndex')::int;
    ELSIF (d -> 'type') = '"rest"'::jsonb THEN
      IF coalesce((d -> 'sessionIndex') IS DISTINCT FROM 'null'::jsonb, true) THEN
        RETURN 'days[' || k || '] rest with a sessionIndex';
      END IF;
    ELSE
      RETURN 'days[' || k || '] type';
    END IF;
  END LOOP;
  IF coalesce(train IS DISTINCT FROM wd, true) THEN
    RETURN 'training days differ from calendar.weekdays';
  END IF;
  IF coalesce((SELECT count(DISTINCT s) FROM unnest(sess) s) <> p_n OR cardinality(sess) <> p_n, true) THEN
    RETURN 'each session must appear exactly once';
  END IF;
  RETURN NULL;
END
$fn$;

-- plan_data v2 (freeze v2 A.1/A.2) as far as the database relies on it:
-- exact top-level keys; integer-only numbers (E3); version and source;
-- sessions with sessionIndex = position in the array; exercises with
-- position = position in the array, exerciseId, measure, a frozen counting
-- pair, sets, and exactly one of reps / durationSeconds matching measure;
-- placement; scheduleRevision = p_schedule_revision; contentRevision = the
-- recomputed hash of sessions. NULL = valid. The full contract check is C6's.
CREATE FUNCTION public.engine_a_plan_v2_problem(p jsonb, p_schedule_revision integer)
RETURNS text
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  n  integer;
  m  integer;
  i  integer;
  j  integer;
  s  jsonb;
  e  jsonb;
  pr jsonb;
  v  text;
BEGIN
  IF coalesce(jsonb_typeof(p) IS DISTINCT FROM 'object'
     OR (SELECT array_agg(x ORDER BY x COLLATE "C") FROM jsonb_object_keys(p) x)
        IS DISTINCT FROM ARRAY['calendar','contentRevision','days','planSchemaVersion',
                               'scheduleRevision','sessions','source'], true) THEN
    RETURN 'plan_data top-level keys';
  END IF;
  IF coalesce(EXISTS (SELECT 1 FROM jsonb_path_query(p, 'strict $.**') AS x
              WHERE jsonb_typeof(x) = 'number'
                AND (x::text !~ '^(0|-?[1-9][0-9]{0,15})$' OR abs(x::text::numeric) > 9007199254740991)), true) THEN
    RETURN 'plan_data has a non-integer number';
  END IF;
  IF coalesce((p -> 'planSchemaVersion') IS DISTINCT FROM '2'::jsonb
     OR (p -> 'source') IS DISTINCT FROM '"engine_a"'::jsonb, true) THEN
    RETURN 'planSchemaVersion or source';
  END IF;
  IF coalesce((p -> 'scheduleRevision') IS DISTINCT FROM to_jsonb(p_schedule_revision), true) THEN
    RETURN 'scheduleRevision';
  END IF;
  IF coalesce(jsonb_typeof(p -> 'sessions') IS DISTINCT FROM 'array', true) THEN
    RETURN 'sessions';
  END IF;
  n := jsonb_array_length(p -> 'sessions');
  IF coalesce(n < 1 OR n > 7, true) THEN
    RETURN 'sessions count';
  END IF;
  FOR i IN 0..n - 1 LOOP
    s := p -> 'sessions' -> i;
    IF coalesce(jsonb_typeof(s) IS DISTINCT FROM 'object'
       OR (s -> 'sessionIndex') IS DISTINCT FROM to_jsonb(i)
       OR jsonb_typeof(s -> 'exercises') IS DISTINCT FROM 'array', true) THEN
      RETURN 'sessions[' || i || '] sessionIndex or exercises';
    END IF;
    m := jsonb_array_length(s -> 'exercises');
    IF coalesce(m < 1 OR m > 30, true) THEN
      RETURN 'sessions[' || i || '] exercise count';
    END IF;
    FOR j IN 0..m - 1 LOOP
      e := s -> 'exercises' -> j;
      IF coalesce(jsonb_typeof(e) IS DISTINCT FROM 'object'
         OR (e -> 'position') IS DISTINCT FROM to_jsonb(j)
         OR jsonb_typeof(e -> 'exerciseId') IS DISTINCT FROM 'string'
         OR char_length(e ->> 'exerciseId') NOT BETWEEN 1 AND 100
         OR NOT coalesce((e -> 'measure') = ANY (ARRAY['"reps"','"duration"']::jsonb[]), false)
         OR NOT coalesce(jsonb_build_array(e -> 'laterality', e -> 'countBasis') = ANY (ARRAY[
              '["bilateral","not_applicable"]', '["unilateral","per_side"]',
              '["alternating","per_side"]', '["alternating","total"]']::jsonb[]), false)
         OR jsonb_typeof(e -> 'sets') IS DISTINCT FROM 'number'
         OR (e ->> 'sets') !~ '^([1-9]|1[0-9]|20)$', true) THEN
        RETURN 'sessions[' || i || '].exercises[' || j || '] identity, counting or sets';
      END IF;
      -- Exactly one of reps / durationSeconds, matching measure (A3).
      IF (e ->> 'measure') = 'reps' THEN
        pr := e -> 'reps';
        v := 'durationSeconds';
      ELSE
        pr := e -> 'durationSeconds';
        v := 'reps';
      END IF;
      IF coalesce((e -> v) IS DISTINCT FROM 'null'::jsonb
         OR jsonb_typeof(pr) IS DISTINCT FROM 'object'
         OR (SELECT array_agg(x ORDER BY x COLLATE "C") FROM jsonb_object_keys(pr) x)
            IS DISTINCT FROM ARRAY['max','min']
         OR jsonb_typeof(pr -> 'min') IS DISTINCT FROM 'number'
         OR jsonb_typeof(pr -> 'max') IS DISTINCT FROM 'number'
         OR (pr ->> 'min')::numeric < 1
         OR (pr ->> 'min')::numeric > (pr ->> 'max')::numeric
         OR (pr ->> 'max')::numeric > 3600, true) THEN
        RETURN 'sessions[' || i || '].exercises[' || j || '] reps / durationSeconds';
      END IF;
    END LOOP;
  END LOOP;
  v := public.engine_a_placement_problem(p -> 'calendar', p -> 'days', n);
  IF v IS NOT NULL THEN
    RETURN v;
  END IF;
  IF coalesce((p -> 'contentRevision') IS DISTINCT FROM to_jsonb(public.engine_a_content_revision(p -> 'sessions')), true) THEN
    RETURN 'contentRevision differs from the hash of sessions';
  END IF;
  RETURN NULL;
END
$fn$;

-- Typed finish sets for one session (freeze v2 M2-M5). NULL = valid.
-- Each set: {"position","exerciseId","setNumber","weightKg","weightEntered",
-- "values"}; each value: {"side","reps","performedSeconds","entered"}.
--   position/exerciseId: an exercise of this session (identity (position,
--     exerciseId)); setNumber 1..its prescribed sets; (position, setNumber)
--     unique.
--   sides: bilateral/not_applicable one 'both'; unilateral or alternating
--     per_side one or two of 'left','right' (complete only with both);
--     alternating/total one 'total'.
--   measure reps: reps 0..1000, performedSeconds null; duration: the reverse,
--     performedSeconds 0..3600.
--   entered / weightEntered booleans (prefilled = false); weightKg null or a
--     number 0..1000, weightEntered false when weightKg is null.
CREATE FUNCTION public.engine_a_finish_sets_problem(p_session jsonb, p_sets jsonb)
RETURNS text
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  st    jsonb;
  ex    jsonb;
  val   jsonb;
  k     integer;
  pos   integer;
  seen  text[] := ARRAY[]::text[];
  sides text[];
  pair  text;
BEGIN
  IF coalesce(jsonb_typeof(p_sets) IS DISTINCT FROM 'array'
     OR jsonb_array_length(p_sets) < 1 OR jsonb_array_length(p_sets) > 200, true) THEN
    RETURN 'sets must be an array of 1 to 200 sets';
  END IF;
  FOR k IN 0..jsonb_array_length(p_sets) - 1 LOOP
    st := p_sets -> k;
    IF coalesce(jsonb_typeof(st) IS DISTINCT FROM 'object'
       OR (SELECT array_agg(x ORDER BY x COLLATE "C") FROM jsonb_object_keys(st) x)
          IS DISTINCT FROM ARRAY['exerciseId','position','setNumber','values','weightEntered','weightKg']
       OR jsonb_typeof(st -> 'position') IS DISTINCT FROM 'number'
       OR (st ->> 'position') !~ '^(0|[1-9][0-9]?)$', true) THEN
      RETURN 'sets[' || k || '] keys or position';
    END IF;
    pos := (st ->> 'position')::int;
    ex := p_session -> 'exercises' -> pos;
    IF coalesce(ex IS NULL OR (ex -> 'exerciseId') IS DISTINCT FROM (st -> 'exerciseId')
       OR jsonb_typeof(st -> 'exerciseId') IS DISTINCT FROM 'string', true) THEN
      RETURN 'sets[' || k || '] (position, exerciseId) is not in this session';
    END IF;
    IF coalesce(jsonb_typeof(st -> 'setNumber') IS DISTINCT FROM 'number'
       OR (st ->> 'setNumber') !~ '^[1-9][0-9]?$'
       OR (st ->> 'setNumber')::int > (ex ->> 'sets')::int, true) THEN
      RETURN 'sets[' || k || '] setNumber';
    END IF;
    IF coalesce((pos || ':' || (st ->> 'setNumber')) = ANY (seen), true) THEN
      RETURN 'sets[' || k || '] duplicates (position, setNumber)';
    END IF;
    seen := seen || (pos || ':' || (st ->> 'setNumber'));
    IF coalesce(jsonb_typeof(st -> 'weightEntered') IS DISTINCT FROM 'boolean'
       OR NOT (jsonb_typeof(st -> 'weightKg') = 'null'
               OR (jsonb_typeof(st -> 'weightKg') = 'number'
                   AND (st ->> 'weightKg')::numeric BETWEEN 0 AND 1000))
       OR (jsonb_typeof(st -> 'weightKg') = 'null' AND (st -> 'weightEntered') = 'true'::jsonb), true) THEN
      RETURN 'sets[' || k || '] weightKg / weightEntered';
    END IF;
    IF coalesce(jsonb_typeof(st -> 'values') IS DISTINCT FROM 'array'
       OR jsonb_array_length(st -> 'values') NOT BETWEEN 1 AND 2, true) THEN
      RETURN 'sets[' || k || '] values';
    END IF;
    FOR val IN SELECT x FROM jsonb_array_elements(st -> 'values') x LOOP
      IF coalesce(jsonb_typeof(val) IS DISTINCT FROM 'object'
         OR (SELECT array_agg(x ORDER BY x COLLATE "C") FROM jsonb_object_keys(val) x)
            IS DISTINCT FROM ARRAY['entered','performedSeconds','reps','side']
         OR jsonb_typeof(val -> 'entered') IS DISTINCT FROM 'boolean', true) THEN
        RETURN 'sets[' || k || '] value keys';
      END IF;
      IF (ex ->> 'measure') = 'reps' THEN
        IF coalesce(jsonb_typeof(val -> 'reps') IS DISTINCT FROM 'number' OR (val ->> 'reps') !~ '^(0|[1-9][0-9]{0,2}|1000)$'
           OR jsonb_typeof(val -> 'performedSeconds') IS DISTINCT FROM 'null', true) THEN
          RETURN 'sets[' || k || '] reps value';
        END IF;
      ELSE
        IF coalesce(jsonb_typeof(val -> 'performedSeconds') IS DISTINCT FROM 'number'
           OR (val ->> 'performedSeconds') !~ '^(0|[1-9][0-9]{0,3})$'
           OR (val ->> 'performedSeconds')::int > 3600
           OR jsonb_typeof(val -> 'reps') IS DISTINCT FROM 'null', true) THEN
          RETURN 'sets[' || k || '] performedSeconds value';
        END IF;
      END IF;
    END LOOP;
    sides := ARRAY(SELECT x ->> 'side' FROM jsonb_array_elements(st -> 'values') x ORDER BY x ->> 'side' COLLATE "C");
    pair := (ex ->> 'laterality') || '/' || (ex ->> 'countBasis');
    IF NOT coalesce((CASE pair
                       WHEN 'bilateral/not_applicable' THEN sides = ARRAY['both']
                       WHEN 'alternating/total' THEN sides = ARRAY['total']
                       ELSE sides IN (ARRAY['left'], ARRAY['right'], ARRAY['left','right'])
                     END), false) THEN
      RETURN 'sets[' || k || '] sides do not match ' || pair;
    END IF;
  END LOOP;
  RETURN NULL;
END
$fn$;

-- Request digest of a current-route save (design 2.5 / freeze v2 T1): the
-- exact arguments the wrapper receives, as one jsonb value, hashed from its
-- text form (jsonb output is deterministic for equal values). The endpoint
-- obtains it by calling this function with the arguments it will send, and
-- stores it in the decision; the wrapper recomputes it from the call and the
-- gate requires equality before any write. It binds the client-built
-- workout, nutrition, fingerprint token and operation to the decision, and so
-- to the planning revision the decision carries (2C contract: the revision
-- the client generated from, checked against the profile).
CREATE FUNCTION public.engine_a_current_request_digest(
  p_operation                   text,
  p_workout_coach_id            text,
  p_workout_plan_type           text,
  p_workout_week_start          date,
  p_workout_week_number         integer,
  p_workout_activate_on         date,
  p_workout_plan_data           jsonb,
  p_nutrition_plan_data         jsonb,
  p_expected_safety_fingerprint text)
RETURNS text
LANGUAGE sql STABLE
SET search_path = pg_catalog, public
AS $fn$
  -- Each argument is encoded as [is SQL NULL, value], so SQL NULL (absent)
  -- and JSON null are different requests (Codex M3 v2 blocker 2).
  SELECT encode(sha256(public.engine_a_utf8(jsonb_build_object(
    'v', 2, 'route', 'current',
    'operation', jsonb_build_array(p_operation IS NULL, p_operation),
    'coachId', jsonb_build_array(p_workout_coach_id IS NULL, p_workout_coach_id),
    'planType', jsonb_build_array(p_workout_plan_type IS NULL, p_workout_plan_type),
    'weekStart', jsonb_build_array(p_workout_week_start IS NULL, p_workout_week_start),
    'weekNumber', jsonb_build_array(p_workout_week_number IS NULL, p_workout_week_number),
    'activateOn', jsonb_build_array(p_workout_activate_on IS NULL, p_workout_activate_on),
    'workoutPlanData', jsonb_build_array(p_workout_plan_data IS NULL, p_workout_plan_data),
    'nutritionPlanData', jsonb_build_array(p_nutrition_plan_data IS NULL, p_nutrition_plan_data),
    'expectedSafetyFingerprint', jsonb_build_array(p_expected_safety_fingerprint IS NULL,
                                                   p_expected_safety_fingerprint))::text)), 'hex')
$fn$;

-- L0 for every plan and log writer (the wrapper, both finishes, the Engine A
-- save, the finalizer and the schedule writes): the relation locks of every
-- public table any writer writes or row-locks, in one fixed order, taken
-- before any row lock. No writer requests a relation lock after a row lock,
-- so a queued ACCESS EXCLUSIVE (DDL) can never close a cycle between two
-- writers (Codex M3 v2 blocker 1). Both modes conflict only with SHARE and
-- stronger, i.e. with DDL; writers never block each other here.
CREATE FUNCTION public.engine_a_writer_locks()
RETURNS void
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  LOCK TABLE public.workout_plans, public.nutrition_plans, public.profiles,
             public.workout_logs, public.weekly_snapshots, public.engine_a_attempts,
             public.engine_a_schedule_revisions, public.engine_a_schedule_offers,
             public.exercise_personal_records
    IN ROW EXCLUSIVE MODE;
  LOCK TABLE public.engine_a_control, public.engine_a_releases, public.user_entitlements
    IN ROW SHARE MODE;
END
$fn$;

-- One attempt id, one write (decision 12): true when this owner already used
-- the id for a plan or nutrition row (either route), a route decision, a
-- schedule revision on one of the owner's plans, or a schedule offer.
CREATE FUNCTION public.engine_a_attempt_id_used(p_user_id uuid, p_attempt_id uuid)
RETURNS boolean
LANGUAGE sql STABLE
SET search_path = pg_catalog, public
AS $fn$
  SELECT EXISTS (SELECT 1 FROM public.workout_plans w
                  WHERE w.user_id = p_user_id AND w.client_attempt_id = p_attempt_id)
      OR EXISTS (SELECT 1 FROM public.nutrition_plans n
                  WHERE n.user_id = p_user_id AND n.client_attempt_id = p_attempt_id)
      OR EXISTS (SELECT 1 FROM public.engine_a_attempts a
                  WHERE a.user_id = p_user_id AND a.attempt_id = p_attempt_id)
      OR EXISTS (SELECT 1 FROM public.engine_a_schedule_revisions r
                   JOIN public.workout_plans w ON w.id = r.workout_plan_id
                  WHERE w.user_id = p_user_id AND r.attempt_id = p_attempt_id)
      OR EXISTS (SELECT 1 FROM public.engine_a_schedule_offers o
                  WHERE o.user_id = p_user_id AND o.attempt_id = p_attempt_id)
$fn$;

-- ---------------------------------------------------------------------------
-- 4. THE SHARED SAVE GATE (design 2.7 plan_save_gate, 2.10 steps 1-4, 2.14,
--    section 3). Called by both save writers, never by a client. It takes the
--    locks L1-L6 in order, then decides. It never writes; the caller writes
--    the typed refusal (o_write) or the plan.
--   o_state  'missing' (no attempt row) or the attempt's state.
--   o_code   NULL = go ahead (admitted) / replay allowed (committed);
--            otherwise the engine_a_code (or IN_PROGRESS) to return.
--   o_write  true = the caller records the refusal on the attempt
--            ('expired' for DEADLINE_EXCEEDED, else 'refused').
--   Checks for an admitted attempt, in order (the first failure wins):
--     request identity (route, operation, request digest; both writers pass
--       the digest they recompute from the call): ATTEMPT_CONFLICT, no write
--       (the attempt may belong to another request);
--     release (attempt release pair IS NOT DISTINCT FROM the active release
--       pair, the release row share-locked at L2; Engine A route also needs
--       admission_enabled, an active unretired release and an eligibility
--       id): RELEASE_MISMATCH / ADMISSION_UNAVAILABLE;
--     planning_revision: STALE_PROFILE; safety fingerprint: STALE_FINGERPRINT;
--     expected active plan id and revisions, or expected absence:
--       STALE_ACTIVE_PLAN;
--     workout ownership (T5): a current-route save over an active Engine A
--       plan needs a continuation whose changed fields equal the fields that
--       actually changed (per-field digests of the plan vs the profile,
--       restricted to the continuation family): ROUTE_DECISION_REQUIRED;
--     a plan or nutrition row already carrying the attempt id:
--       ATTEMPT_CONFLICT;
--     entitlement (L5): row missing or not effective at clock_timestamp()
--       (active and expiry NULL = lifetime or in the future):
--       SUBSCRIPTION_REQUIRED; active / access_expires_at (null-safe) /
--       last_synced_at differ from the attempt's evidence: STALE_ENTITLEMENT;
--     operation gate (the legacy predicates plus setup_change, classified
--       before the cooldown; over a plan with recorded digests it needs a
--       class 3 field change):
--       OPERATION_NOT_SUPPORTED / OPERATION_REFUSED (cooldown detail);
--     nutrition required for initial_setup and safety_regeneration:
--       NUTRITION_INVALID; the caller's payload check (p_payload_code);
--     deadline, last, after every lock wait: DEADLINE_EXCEEDED.
--   For a committed attempt (replay): request identity as above (no write),
--   then entitlement effective at clock_timestamp(), evaluated after L6
--   (T2): else
--   SUBSCRIPTION_REQUIRED, no write. Refused and expired attempts return
--   their stored outcome; in_progress_unknown returns IN_PROGRESS.
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.engine_a_plan_save_gate(
  p_user_id        uuid,
  p_attempt_id     uuid,
  p_route          text,
  p_operation      text,
  p_has_nutrition  boolean,
  p_request_digest text,
  p_payload_code   text,
  OUT o_state  text,
  OUT o_code   text,
  OUT o_detail text,
  OUT o_write  boolean)
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  c        public.engine_a_control%ROWTYPE;
  rel      public.engine_a_releases%ROWTYPE;
  pr       public.profiles%ROWTYPE;
  ap       public.workout_plans%ROWTYPE;
  n_active integer;
  ent      public.user_entitlements%ROWTYPE;
  ent_ok   boolean;
  att      public.engine_a_attempts%ROWTYPE;
  changed  text[];
  family   text[];
  next_at  timestamptz;
  has_rows boolean;
  status   text;
BEGIN
  o_write := false;

  -- L0. Every writer relation lock, before any row lock (also taken by the
  -- wrapper before its L1; a repeat is granted at once). No relation-level
  -- wait remains after the deadline check.
  PERFORM public.engine_a_writer_locks();

  -- L1. Owner row.
  PERFORM 1 FROM auth.users u WHERE u.id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'plan_owner_not_found' USING ERRCODE = '45404';
  END IF;
  -- L2. Control row, shared (a release or admission change waits for us).
  SELECT * INTO c FROM public.engine_a_control WHERE id = 1 FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'engine_a_control_missing' USING ERRCODE = '45417';
  END IF;
  -- L2 also holds the active release row, shared: a retirement (an UPDATE of
  -- that row, which the M1 guard allows without the control lock) waits for
  -- this save, and this save sees any retirement that committed first.
  SELECT * INTO rel FROM public.engine_a_releases r
   WHERE r.release_id = c.active_release_id FOR SHARE;
  -- L3. Profile row.
  SELECT * INTO pr FROM public.profiles p WHERE p.id = p_user_id FOR UPDATE;
  -- L4. The owner's active plan rows (at most one: unique index) and active
  --     nutrition rows.
  SELECT count(*) INTO n_active FROM (
    SELECT 1 FROM public.workout_plans w
     WHERE w.user_id = p_user_id AND w.is_active IS TRUE FOR UPDATE) x;
  SELECT * INTO ap FROM public.workout_plans w
   WHERE w.user_id = p_user_id AND w.is_active IS TRUE;
  -- L4 also covers the owner's active nutrition rows, which the caller
  -- archives: no lock wait remains after the deadline check.
  PERFORM 1 FROM public.nutrition_plans n
   WHERE n.user_id = p_user_id AND n.is_active IS TRUE FOR UPDATE;
  -- L5. Entitlement row, shared.
  SELECT * INTO ent FROM public.user_entitlements e WHERE e.user_id = p_user_id FOR SHARE;
  -- L6. The attempt row.
  SELECT * INTO att FROM public.engine_a_attempts a
   WHERE a.user_id = p_user_id AND a.attempt_id = p_attempt_id FOR UPDATE;
  IF NOT FOUND THEN
    o_state := 'missing';
    o_code := 'ROUTE_DECISION_REQUIRED';
    RETURN;
  END IF;
  o_state := att.state;
  -- Effective access, evaluated after the last lock wait (the row itself is
  -- share-locked; only time can change it). Null expiry = lifetime.
  ent_ok := ent.user_id IS NOT NULL AND ent.active IS TRUE
            AND (ent.access_expires_at IS NULL OR ent.access_expires_at > clock_timestamp());

  -- Request identity, every state: a different request never sees or
  -- changes this attempt.
  IF att.route IS DISTINCT FROM p_route OR att.operation IS DISTINCT FROM p_operation
     OR p_request_digest IS NULL OR att.request_digest IS DISTINCT FROM p_request_digest THEN
    o_code := 'ATTEMPT_CONFLICT';
    RETURN;
  END IF;

  IF att.state = 'committed' THEN
    IF NOT ent_ok THEN
      o_code := 'SUBSCRIPTION_REQUIRED';
    END IF;
    RETURN;
  ELSIF att.state IN ('refused', 'expired') THEN
    o_code := att.outcome_code;
    RETURN;
  ELSIF att.state = 'in_progress_unknown' THEN
    o_code := 'IN_PROGRESS';
    RETURN;
  END IF;

  -- From here the attempt is admitted; every refusal is recorded.
  o_write := true;

  IF (att.release_id, att.manifest_sha256) IS DISTINCT FROM (c.active_release_id, rel.manifest_sha256) THEN
    o_code := 'RELEASE_MISMATCH';
    RETURN;
  END IF;
  IF p_route = 'engine_a'
     AND (NOT c.admission_enabled OR c.active_release_id IS NULL
          OR rel.retired_at IS NOT NULL OR att.eligibility_id IS NULL) THEN
    o_code := 'ADMISSION_UNAVAILABLE';
    RETURN;
  END IF;

  IF pr.id IS NULL OR pr.planning_revision IS DISTINCT FROM att.planning_revision THEN
    o_code := 'STALE_PROFILE';
    RETURN;
  END IF;
  IF pr.safety_fingerprint IS DISTINCT FROM att.safety_fingerprint THEN
    o_code := 'STALE_FINGERPRINT';
    RETURN;
  END IF;

  IF (CASE WHEN att.expected_no_active_plan THEN n_active <> 0
           ELSE n_active <> 1
                OR ap.id IS DISTINCT FROM att.expected_active_plan_id
                OR ap.content_revision IS DISTINCT FROM att.expected_content_revision
                OR ap.schedule_revision IS DISTINCT FROM att.expected_schedule_revision END) THEN
    o_code := 'STALE_ACTIVE_PLAN';
    RETURN;
  END IF;

  -- Workout ownership (T5). An Engine A plan is replaced by the current path
  -- only through a verified continuation.
  IF p_route = 'current' AND ap.plan_source IS NOT DISTINCT FROM 'engine_a' THEN
    family := CASE att.continuation
                WHEN 'C4' THEN ARRAY['equipment','equipment_extras','experience','health_conditions','injuries']
                WHEN 'C6r' THEN ARRAY['days_per_week','goal','priority_muscle','session_duration']
              END;
    changed := ARRAY(SELECT k FROM jsonb_object_keys(pr.planning_field_digests) k
                      WHERE k = ANY (family)
                        AND (pr.planning_field_digests -> k) IS DISTINCT FROM (ap.planning_field_digests -> k)
                      ORDER BY k COLLATE "C");
    IF family IS NULL OR cardinality(changed) = 0
       OR changed IS DISTINCT FROM ARRAY(SELECT f FROM unnest(att.continuation_changed_fields) f
                                          ORDER BY f COLLATE "C") THEN
      o_code := 'ROUTE_DECISION_REQUIRED';
      RETURN;
    END IF;
  END IF;

  -- One attempt id, one write: no plan, nutrition row, schedule revision or
  -- schedule offer of this owner may already carry it (Codex M3 v2 blocker 3).
  IF EXISTS (SELECT 1 FROM public.workout_plans w
              WHERE w.user_id = p_user_id AND w.client_attempt_id = p_attempt_id)
     OR EXISTS (SELECT 1 FROM public.nutrition_plans n
                 WHERE n.user_id = p_user_id AND n.client_attempt_id = p_attempt_id)
     OR EXISTS (SELECT 1 FROM public.engine_a_schedule_revisions r
                  JOIN public.workout_plans w ON w.id = r.workout_plan_id
                 WHERE w.user_id = p_user_id AND r.attempt_id = p_attempt_id)
     OR EXISTS (SELECT 1 FROM public.engine_a_schedule_offers o
                 WHERE o.user_id = p_user_id AND o.attempt_id = p_attempt_id) THEN
    o_code := 'ATTEMPT_CONFLICT';
    RETURN;
  END IF;

  IF NOT ent_ok THEN
    o_code := 'SUBSCRIPTION_REQUIRED';
    RETURN;
  END IF;
  IF ent.active IS DISTINCT FROM att.entitlement_active
     OR ent.access_expires_at IS DISTINCT FROM att.entitlement_expires_at
     OR ent.last_synced_at IS DISTINCT FROM att.entitlement_synced_at THEN
    o_code := 'STALE_ENTITLEMENT';
    RETURN;
  END IF;

  -- Operation gate. The legacy predicates (S:20261002120000), unchanged,
  -- plus setup_change (class 3).
  IF p_route = 'engine_a' AND p_operation NOT IN ('initial_setup', 'safety_regeneration', 'setup_change') THEN
    o_code := 'OPERATION_NOT_SUPPORTED';
    RETURN;
  END IF;
  has_rows := EXISTS (SELECT 1 FROM public.workout_plans w WHERE w.user_id = p_user_id);
  IF p_operation = 'initial_setup' THEN
    IF pr.first_plan_at IS NOT NULL OR has_rows THEN
      o_code := 'OPERATION_REFUSED';
      RETURN;
    END IF;
  ELSIF p_operation IN ('feedback_adjustment', 'setup_change') THEN
    IF pr.first_plan_at IS NULL AND NOT has_rows THEN
      o_code := 'OPERATION_REFUSED';
      RETURN;
    END IF;
    -- Class 3 is classified before the cooldown, so an unsupported request
    -- is never told to wait. It needs an active plan whose fingerprint
    -- matches; over a recorded baseline one of the class 3 fields (goal,
    -- days_per_week, session_duration, priority_muscle) must differ (a
    -- missing baseline counts as different, freeze v2 C.1 class 3); a change
    -- of only location, age or gender is class 5: unsupported on an Engine A
    -- plan (ruling C8).
    IF p_operation = 'setup_change'
       AND (n_active <> 1 OR ap.safety_fingerprint IS DISTINCT FROM pr.safety_fingerprint
            OR (ap.planning_field_digests IS NOT NULL
                AND NOT EXISTS (SELECT 1 FROM unnest(ARRAY['days_per_week','goal','priority_muscle','session_duration']) k
                                 WHERE (pr.planning_field_digests -> k) IS DISTINCT FROM (ap.planning_field_digests -> k)))) THEN
      o_code := CASE WHEN ap.plan_source IS NOT DISTINCT FROM 'engine_a' THEN 'OPERATION_NOT_SUPPORTED'
                     ELSE 'OPERATION_REFUSED' END;
      RETURN;
    END IF;
    IF pr.last_plan_adjustment_at IS NOT NULL
       AND pr.last_plan_adjustment_at > now() - interval '7 days' THEN
      next_at := pr.last_plan_adjustment_at + interval '7 days';
      IF next_at > date_trunc('milliseconds', next_at) THEN
        next_at := date_trunc('milliseconds', next_at) + interval '1 millisecond';
      END IF;
      o_code := 'OPERATION_REFUSED';
      o_detail := to_char(next_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
      RETURN;
    END IF;
  ELSIF p_operation = 'safety_regeneration' THEN
    status := CASE
                WHEN pr.safety_fingerprint IS NULL THEN 'profile_unavailable'
                WHEN n_active = 0 THEN 'no_active_plan'
                WHEN n_active > 1 THEN 'invalid_multiple_active_plans'
                WHEN ap.safety_fingerprint IS NULL THEN 'unverified'
                WHEN ap.safety_fingerprint IS DISTINCT FROM pr.safety_fingerprint THEN 'stale'
                ELSE 'valid'
              END;
    IF status NOT IN ('stale', 'unverified', 'no_active_plan', 'invalid_multiple_active_plans') THEN
      o_code := 'OPERATION_REFUSED';
      RETURN;
    END IF;
  ELSE
    o_code := 'OPERATION_NOT_SUPPORTED';
    RETURN;
  END IF;

  IF p_operation IN ('initial_setup', 'safety_regeneration') AND NOT coalesce(p_has_nutrition, false) THEN
    o_code := 'NUTRITION_INVALID';
    RETURN;
  END IF;
  IF p_payload_code IS NOT NULL THEN
    o_code := p_payload_code;
    RETURN;
  END IF;

  -- Deadline: last, after every lock wait, immediately before the caller's
  -- first mutation.
  IF NOT (clock_timestamp() <= att.deadline_at) THEN
    o_code := 'DEADLINE_EXCEEDED';
    RETURN;
  END IF;

  o_write := false;
  RETURN;
END
$fn$;

-- Records a refusal decided by the gate on the (locked) attempt row.
CREATE FUNCTION public.engine_a_record_refusal(p_user_id uuid, p_attempt_id uuid, p_code text)
RETURNS void
LANGUAGE sql VOLATILE
SET search_path = pg_catalog, public
AS $fn$
  UPDATE public.engine_a_attempts
     SET state = CASE WHEN p_code = 'DEADLINE_EXCEEDED' THEN 'expired' ELSE 'refused' END,
         outcome_code = p_code,
         finished_at = clock_timestamp()
   WHERE user_id = p_user_id AND attempt_id = p_attempt_id AND state = 'admitted'
$fn$;

-- ---------------------------------------------------------------------------
-- 5. CURRENT-PATH SAVE WITH A ROUTE DECISION (design 2.7, 2.10). Called only
--    by the replace_user_plans_atomic wrapper when p_route_decision_id is set
--    (the wrapper already holds L1 and L2). The decision is the
--    engine_a_attempts row (owner, attempt id); its id must equal the plan's
--    client attempt id, so one decision authorizes exactly one save.
--    On success the plan records plan_source 'current' with the planning
--    digests read from the locked profile, which the gate has just proved
--    equal to the revision bound in the decision (Codex M2 condition 2: a
--    baseline is recorded only when its input is bound to the revision
--    rechecked under the lock). Refusals are typed rows, committed on the
--    attempt; nothing else is written.
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.engine_a_save_current_decision(
  p_user_id                     uuid,
  p_client_attempt_id           uuid,
  p_route_decision_id           uuid,
  p_workout_coach_id            text,
  p_workout_plan_type           text,
  p_workout_week_start          date,
  p_workout_week_number         integer,
  p_workout_activate_on         date,
  p_workout_plan_data           jsonb,
  p_nutrition_plan_data         jsonb,
  p_expected_safety_fingerprint text,
  p_operation                   text)
RETURNS TABLE (workout_plan_id uuid, nutrition_plan_id uuid, replayed boolean,
               outcome_code text, outcome_detail text)
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  g     record;
  att   public.engine_a_attempts%ROWTYPE;
  pr    public.profiles%ROWTYPE;
  v_wp  uuid;
  v_np  uuid;
  v_pay text;
  v_dig text;
BEGIN
  IF p_route_decision_id IS DISTINCT FROM p_client_attempt_id THEN
    RAISE EXCEPTION 'plan_route_decision_required' USING ERRCODE = '45417';
  END IF;
  IF p_nutrition_plan_data IS NOT NULL AND jsonb_typeof(p_nutrition_plan_data) IS DISTINCT FROM 'object' THEN
    v_pay := 'NUTRITION_INVALID';
  END IF;

  -- Request identity: the digest of exactly this call (it covers the
  -- workout, nutrition, token and operation), checked by the gate before any
  -- write, in every attempt state.
  v_dig := public.engine_a_current_request_digest(p_operation, p_workout_coach_id,
             p_workout_plan_type, p_workout_week_start, p_workout_week_number,
             p_workout_activate_on, p_workout_plan_data, p_nutrition_plan_data,
             p_expected_safety_fingerprint);
  SELECT * INTO g FROM public.engine_a_plan_save_gate(p_user_id, p_client_attempt_id, 'current', p_operation,
                                      p_nutrition_plan_data IS NOT NULL, v_dig, v_pay);
  IF g.o_state = 'missing' THEN
    RAISE EXCEPTION 'plan_route_decision_required' USING ERRCODE = '45417';
  END IF;
  SELECT * INTO att FROM public.engine_a_attempts a
   WHERE a.user_id = p_user_id AND a.attempt_id = p_client_attempt_id;

  IF g.o_code IS NOT NULL THEN
    IF g.o_write THEN
      PERFORM public.engine_a_record_refusal(p_user_id, p_client_attempt_id, g.o_code);
    END IF;
    RETURN QUERY SELECT NULL::uuid, NULL::uuid, false, g.o_code, g.o_detail;
    RETURN;
  END IF;

  -- The token must be the bound fingerprint (legacy 45413 semantics, typed).
  IF g.o_state = 'admitted' AND p_expected_safety_fingerprint IS DISTINCT FROM att.safety_fingerprint THEN
    PERFORM public.engine_a_record_refusal(p_user_id, p_client_attempt_id, 'STALE_FINGERPRINT');
    RETURN QUERY SELECT NULL::uuid, NULL::uuid, false, 'STALE_FINGERPRINT'::text, NULL::text;
    RETURN;
  END IF;

  IF g.o_state = 'committed' THEN
    -- Replay: the stored receipt, a pure read (the digest already matched).
    RETURN QUERY SELECT att.workout_plan_id, att.nutrition_plan_id, true, NULL::text, NULL::text;
    RETURN;
  END IF;

  -- Admitted, every check passed, deadline checked last by the gate.
  SELECT * INTO pr FROM public.profiles p WHERE p.id = p_user_id;

  UPDATE public.workout_plans SET is_active = false
   WHERE user_id = p_user_id AND is_active IS TRUE;

  INSERT INTO public.workout_plans
    (user_id, coach_id, plan_type, week_start, week_number, activate_on,
     plan_data, is_active, client_attempt_id, safety_fingerprint, operation,
     plan_source, planning_revision, planning_field_digests, attempt_digest)
  VALUES
    (p_user_id, p_workout_coach_id, p_workout_plan_type, p_workout_week_start,
     p_workout_week_number, p_workout_activate_on, p_workout_plan_data, true,
     p_client_attempt_id, pr.safety_fingerprint, p_operation,
     'current', pr.planning_revision, pr.planning_field_digests, att.request_digest)
  RETURNING id INTO v_wp;

  IF p_nutrition_plan_data IS NOT NULL THEN
    UPDATE public.nutrition_plans SET is_active = false
     WHERE user_id = p_user_id AND is_active IS TRUE;
    INSERT INTO public.nutrition_plans (user_id, plan_data, is_active, client_attempt_id)
    VALUES (p_user_id, p_nutrition_plan_data, true, p_client_attempt_id)
    RETURNING id INTO v_np;
  END IF;

  UPDATE public.profiles
     SET first_plan_at = COALESCE(first_plan_at, now()),
         last_plan_adjustment_at = CASE
           WHEN p_operation IN ('feedback_adjustment', 'setup_change') THEN now()
           ELSE last_plan_adjustment_at
         END
   WHERE id = p_user_id;

  UPDATE public.engine_a_attempts
     SET state = 'committed', workout_plan_id = v_wp, nutrition_plan_id = v_np,
         finished_at = clock_timestamp(),
         receipt = jsonb_build_object('attemptId', p_client_attempt_id, 'workoutPlanId', v_wp,
                                      'nutritionPlanId', v_np, 'contentRevision', NULL,
                                      'scheduleRevision', NULL)
   WHERE user_id = p_user_id AND attempt_id = p_client_attempt_id;

  RETURN QUERY SELECT v_wp, v_np, false, NULL::text, NULL::text;
END
$fn$;

-- ---------------------------------------------------------------------------
-- 6. ENGINE A SAVE (design 2.10, 2.11; freeze v2 T1-T5). service_role only.
--    The release, eligibility, planning revision, fingerprint, expected plan,
--    entitlement evidence and deadline all come from the admitted attempt;
--    the request carries only its digest, the operation and the payload.
--    contentRevision is recomputed here (canonical sessions hash) and must
--    equal the payload's. The initial schedule revision 1 is written from
--    the payload's calendar and days. Result:
--      outcome 'saved' (receipt, replayed) | 'refused' (code, detail) |
--      'attempt_conflict' | 'in_progress'.
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.engine_a_save_plan(
  p_user_id             uuid,
  p_attempt_id          uuid,
  p_request_digest      text,
  p_operation           text,
  p_coach_id            text,
  p_plan_type           text,
  p_week_start          date,
  p_week_number         integer,
  p_activate_on         date,
  p_plan_data           jsonb,
  p_nutrition_plan_data jsonb)
RETURNS TABLE (outcome text, code text, detail text, receipt jsonb, replayed boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  g     record;
  att   public.engine_a_attempts%ROWTYPE;
  pr    public.profiles%ROWTYPE;
  v_pay text;
  v_wp  uuid;
  v_np  uuid;
  v_rcp jsonb;
  v_wd  smallint[];
BEGIN
  IF p_user_id IS NULL OR p_attempt_id IS NULL OR p_operation IS NULL OR p_coach_id IS NULL THEN
    RAISE EXCEPTION 'engine_a_save_plan: owner, attempt, operation and coach are required' USING ERRCODE = '22004';
  END IF;
  IF p_request_digest IS NULL OR p_request_digest !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'engine_a_save_plan: request digest must be 64 lowercase hex' USING ERRCODE = '22023';
  END IF;

  -- Payload checks before any lock (pure); recorded by the gate in order.
  IF p_nutrition_plan_data IS NOT NULL AND jsonb_typeof(p_nutrition_plan_data) IS DISTINCT FROM 'object' THEN
    v_pay := 'NUTRITION_INVALID';
  ELSIF public.engine_a_plan_v2_problem(p_plan_data, 1) IS NOT NULL THEN
    v_pay := 'VALIDATOR_REFUSED';
  END IF;

  SELECT * INTO g FROM public.engine_a_plan_save_gate(p_user_id, p_attempt_id, 'engine_a', p_operation,
                                      p_nutrition_plan_data IS NOT NULL, p_request_digest, v_pay);
  IF g.o_state = 'missing' THEN
    RAISE EXCEPTION 'engine_a_save_plan: no route decision for this attempt' USING ERRCODE = '45417';
  END IF;
  IF g.o_code = 'ATTEMPT_CONFLICT' AND NOT g.o_write THEN
    RETURN QUERY SELECT 'attempt_conflict'::text, g.o_code, NULL::text, NULL::jsonb, false;
    RETURN;
  END IF;
  IF g.o_code = 'IN_PROGRESS' THEN
    RETURN QUERY SELECT 'in_progress'::text, NULL::text, NULL::text, NULL::jsonb, false;
    RETURN;
  END IF;
  IF g.o_code IS NOT NULL THEN
    IF g.o_write THEN
      PERFORM public.engine_a_record_refusal(p_user_id, p_attempt_id, g.o_code);
    END IF;
    RETURN QUERY SELECT 'refused'::text, g.o_code, g.o_detail, NULL::jsonb, false;
    RETURN;
  END IF;

  SELECT * INTO att FROM public.engine_a_attempts a
   WHERE a.user_id = p_user_id AND a.attempt_id = p_attempt_id;
  IF g.o_state = 'committed' THEN
    RETURN QUERY SELECT 'saved'::text, NULL::text, NULL::text, att.receipt, true;
    RETURN;
  END IF;

  SELECT * INTO pr FROM public.profiles p WHERE p.id = p_user_id;

  UPDATE public.workout_plans SET is_active = false
   WHERE user_id = p_user_id AND is_active IS TRUE;

  INSERT INTO public.workout_plans
    (user_id, coach_id, plan_type, week_start, week_number, activate_on,
     plan_data, is_active, client_attempt_id, safety_fingerprint, operation,
     plan_source, plan_schema_version, content_revision, schedule_revision,
     release_id, manifest_sha256, eligibility_id, planning_revision,
     planning_field_digests, attempt_digest)
  VALUES
    (p_user_id, p_coach_id, p_plan_type, p_week_start, p_week_number, p_activate_on,
     p_plan_data, true, p_attempt_id, pr.safety_fingerprint, p_operation,
     'engine_a', 2, p_plan_data ->> 'contentRevision', 1,
     att.release_id, att.manifest_sha256, att.eligibility_id, pr.planning_revision,
     pr.planning_field_digests, att.request_digest)
  RETURNING id INTO v_wp;

  v_wd := ARRAY(SELECT (x #>> '{}')::smallint
                  FROM jsonb_array_elements(p_plan_data -> 'calendar' -> 'weekdays') WITH ORDINALITY t(x, n)
                 ORDER BY n);
  INSERT INTO public.engine_a_schedule_revisions
    (workout_plan_id, schedule_revision, content_revision, weekdays, rotation, source,
     conflicts, minimum_conflicts, days, attempt_id, validation_sha256)
  VALUES
    (v_wp, 1, p_plan_data ->> 'contentRevision', v_wd,
     (p_plan_data -> 'calendar' ->> 'rotation')::int, p_plan_data -> 'calendar' ->> 'source',
     (p_plan_data -> 'calendar' ->> 'conflicts')::int,
     (p_plan_data -> 'calendar' ->> 'minimumConflicts')::int,
     p_plan_data -> 'days', p_attempt_id, NULL);

  IF p_nutrition_plan_data IS NOT NULL THEN
    UPDATE public.nutrition_plans SET is_active = false
     WHERE user_id = p_user_id AND is_active IS TRUE;
    INSERT INTO public.nutrition_plans (user_id, plan_data, is_active, client_attempt_id)
    VALUES (p_user_id, p_nutrition_plan_data, true, p_attempt_id)
    RETURNING id INTO v_np;
  END IF;

  UPDATE public.profiles
     SET first_plan_at = COALESCE(first_plan_at, now()),
         last_plan_adjustment_at = CASE
           WHEN p_operation = 'setup_change' THEN now()
           ELSE last_plan_adjustment_at
         END
   WHERE id = p_user_id;

  v_rcp := jsonb_build_object('attemptId', p_attempt_id, 'workoutPlanId', v_wp,
                              'nutritionPlanId', v_np,
                              'contentRevision', p_plan_data ->> 'contentRevision',
                              'scheduleRevision', 1);
  UPDATE public.engine_a_attempts
     SET state = 'committed', workout_plan_id = v_wp, nutrition_plan_id = v_np,
         finished_at = clock_timestamp(), receipt = v_rcp
   WHERE user_id = p_user_id AND attempt_id = p_attempt_id;

  RETURN QUERY SELECT 'saved'::text, NULL::text, NULL::text, v_rcp, false;
END
$fn$;

-- ---------------------------------------------------------------------------
-- 7. FINALIZER for a lost response (design 2.5; M1 carry-forward). Takes L1
--    then L6, so it runs only when no save of this owner is in flight (every
--    save holds L1 to COMMIT). An admitted attempt is fenced only after its
--    deadline (so the one transient retry, which keeps the original deadline,
--    is never cut off), and only after checking durable writes: a plan or
--    nutrition row carrying the attempt id fences it to in_progress_unknown
--    (never a confirmed no-write); otherwise it expires with
--    DEADLINE_EXCEEDED (confirmed no-write). Returns the resulting state.
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.engine_a_finalize_attempt(p_user_id uuid, p_attempt_id uuid)
RETURNS TABLE (state text, outcome_code text, receipt jsonb)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  att public.engine_a_attempts%ROWTYPE;
BEGIN
  IF p_user_id IS NULL OR p_attempt_id IS NULL THEN
    RAISE EXCEPTION 'engine_a_finalize_attempt: owner and attempt are required' USING ERRCODE = '22004';
  END IF;
  PERFORM public.engine_a_writer_locks();
  PERFORM 1 FROM auth.users u WHERE u.id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'plan_owner_not_found' USING ERRCODE = '45404';
  END IF;
  SELECT * INTO att FROM public.engine_a_attempts a
   WHERE a.user_id = p_user_id AND a.attempt_id = p_attempt_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'engine_a_finalize_attempt: no such attempt' USING ERRCODE = '45417';
  END IF;
  IF att.state = 'admitted' AND clock_timestamp() > att.deadline_at THEN
    IF EXISTS (SELECT 1 FROM public.workout_plans w
                WHERE w.user_id = p_user_id AND w.client_attempt_id = p_attempt_id)
       OR EXISTS (SELECT 1 FROM public.nutrition_plans n
                   WHERE n.user_id = p_user_id AND n.client_attempt_id = p_attempt_id) THEN
      UPDATE public.engine_a_attempts a SET state = 'in_progress_unknown'
       WHERE a.user_id = p_user_id AND a.attempt_id = p_attempt_id;
    ELSE
      PERFORM public.engine_a_record_refusal(p_user_id, p_attempt_id, 'DEADLINE_EXCEEDED');
    END IF;
    SELECT * INTO att FROM public.engine_a_attempts a
     WHERE a.user_id = p_user_id AND a.attempt_id = p_attempt_id;
  END IF;
  RETURN QUERY SELECT att.state, att.outcome_code::text, att.receipt;
END
$fn$;

-- ---------------------------------------------------------------------------
-- 8. SCHEDULE WRITES (design 2.11; freeze v2 B.1, A1, A7, C10). service_role
--    only. A schedule edit never changes sessions or contentRevision. Lock
--    order L1, L2, L3, L4 (the addressed plan row), L6 (the offer row).
--    Results: outcome 'schedule_offer' | 'schedule_saved' |
--    'schedule_unavailable' (stale, unusable or release cannot validate) |
--    'refused' (SCHEDULE_INVALID, SCHEDULE_OFFER_INVALID) |
--    'attempt_conflict'. Every non-saved outcome writes nothing.
-- ---------------------------------------------------------------------------

-- Locks L1-L4 for a schedule write and says whether the plan is usable:
-- owned, Engine A, active, fingerprint equal to the profile's, its release
-- the active unretired release, and (when given) the stated content and
-- schedule revisions. Returns NULL or the reason code.
CREATE FUNCTION public.engine_a_schedule_lock(
  p_user_id uuid, p_plan_id uuid, p_content_revision text, p_schedule_revision integer)
RETURNS text
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  c   public.engine_a_control%ROWTYPE;
  pr  public.profiles%ROWTYPE;
  ap  public.workout_plans%ROWTYPE;
  ret timestamptz;
BEGIN
  PERFORM public.engine_a_writer_locks();
  PERFORM 1 FROM auth.users u WHERE u.id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'plan_owner_not_found' USING ERRCODE = '45404';
  END IF;
  SELECT * INTO c FROM public.engine_a_control WHERE id = 1 FOR SHARE;
  -- L2 also holds the active release row, shared, so a retirement cannot
  -- interleave with this write.
  SELECT r.retired_at INTO ret FROM public.engine_a_releases r
   WHERE r.release_id = c.active_release_id FOR SHARE;
  SELECT * INTO pr FROM public.profiles p WHERE p.id = p_user_id FOR UPDATE;
  SELECT * INTO ap FROM public.workout_plans w
   WHERE w.id = p_plan_id AND w.user_id = p_user_id FOR UPDATE;
  IF NOT FOUND OR ap.plan_source IS DISTINCT FROM 'engine_a'
     OR ap.safety_fingerprint IS DISTINCT FROM pr.safety_fingerprint THEN
    RETURN 'PLAN_NOT_USABLE';
  END IF;
  IF ap.is_active IS NOT TRUE
     OR (p_content_revision IS NOT NULL AND ap.content_revision IS DISTINCT FROM p_content_revision)
     OR (p_schedule_revision IS NOT NULL AND ap.schedule_revision IS DISTINCT FROM p_schedule_revision) THEN
    RETURN 'STALE_ACTIVE_PLAN';
  END IF;
  IF ap.release_id IS DISTINCT FROM c.active_release_id OR c.active_release_id IS NULL OR ret IS NOT NULL THEN
    RETURN 'RELEASE_MISMATCH';
  END IF;
  RETURN NULL;
END
$fn$;

-- Applies an accepted placement to the (locked, usable) plan: inserts the
-- next schedule revision and updates plan_data placement and the plan's
-- schedule_revision by exactly 1. Returns the new revision, or NULL when the
-- placement or the resulting plan_data is invalid (nothing written).
CREATE FUNCTION public.engine_a_schedule_apply(
  p_plan_id uuid, p_calendar jsonb, p_days jsonb, p_attempt_id uuid, p_validation_sha256 text)
RETURNS integer
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  ap    public.workout_plans%ROWTYPE;
  nrev  integer;
  npd   jsonb;
BEGIN
  SELECT * INTO ap FROM public.workout_plans w WHERE w.id = p_plan_id;
  nrev := ap.schedule_revision + 1;
  npd := ap.plan_data || jsonb_build_object('calendar', p_calendar, 'days', p_days,
                                            'scheduleRevision', nrev);
  IF public.engine_a_plan_v2_problem(npd, nrev) IS NOT NULL
     OR (npd -> 'sessions') IS DISTINCT FROM (ap.plan_data -> 'sessions')
     OR (npd ->> 'contentRevision') IS DISTINCT FROM ap.content_revision THEN
    RETURN NULL;
  END IF;
  INSERT INTO public.engine_a_schedule_revisions
    (workout_plan_id, schedule_revision, content_revision, weekdays, rotation, source,
     conflicts, minimum_conflicts, days, attempt_id, validation_sha256)
  VALUES
    (p_plan_id, nrev, ap.content_revision,
     ARRAY(SELECT (x #>> '{}')::smallint FROM jsonb_array_elements(p_calendar -> 'weekdays') WITH ORDINALITY t(x, n) ORDER BY n),
     (p_calendar ->> 'rotation')::int, p_calendar ->> 'source',
     (p_calendar ->> 'conflicts')::int, (p_calendar ->> 'minimumConflicts')::int,
     p_days, p_attempt_id, p_validation_sha256);
  UPDATE public.workout_plans SET plan_data = npd, schedule_revision = nrev WHERE id = p_plan_id;
  RETURN nrev;
END
$fn$;

CREATE FUNCTION public.engine_a_schedule_offer(
  p_user_id           uuid,
  p_attempt_id        uuid,
  p_plan_id           uuid,
  p_content_revision  text,
  p_schedule_revision integer,
  p_requested         smallint[],
  p_offered           smallint[],
  p_expires_at        timestamptz)
RETURNS TABLE (outcome text, code text, offer_id uuid, schedule_revision integer, replayed boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_code text;
  o      public.engine_a_schedule_offers%ROWTYPE;
  n      integer;
  v_id   uuid;
BEGIN
  IF p_user_id IS NULL OR p_attempt_id IS NULL OR p_plan_id IS NULL OR p_content_revision IS NULL
     OR p_schedule_revision IS NULL OR p_requested IS NULL OR p_offered IS NULL OR p_expires_at IS NULL THEN
    RAISE EXCEPTION 'engine_a_schedule_offer: every argument is required' USING ERRCODE = '22004';
  END IF;
  v_code := public.engine_a_schedule_lock(p_user_id, p_plan_id, p_content_revision, p_schedule_revision);
  -- L6. Replay by (owner, attempt).
  SELECT * INTO o FROM public.engine_a_schedule_offers x
   WHERE x.user_id = p_user_id AND x.attempt_id = p_attempt_id FOR UPDATE;
  IF FOUND THEN
    IF o.workout_plan_id = p_plan_id AND o.content_revision = p_content_revision
       AND o.schedule_revision = p_schedule_revision AND o.requested = p_requested
       AND o.offered = p_offered THEN
      RETURN QUERY SELECT 'schedule_offer'::text, NULL::text, o.offer_id, o.schedule_revision, true;
    ELSE
      RETURN QUERY SELECT 'attempt_conflict'::text, 'ATTEMPT_CONFLICT'::text, NULL::uuid, NULL::integer, false;
    END IF;
    RETURN;
  END IF;
  -- One attempt id, one write: an id this owner already used anywhere (a
  -- plan or nutrition save on either route, a route decision, a schedule
  -- revision) cannot open an offer.
  IF public.engine_a_attempt_id_used(p_user_id, p_attempt_id) THEN
    RETURN QUERY SELECT 'attempt_conflict'::text, 'ATTEMPT_CONFLICT'::text, NULL::uuid, NULL::integer, false;
    RETURN;
  END IF;
  IF v_code IS NOT NULL THEN
    RETURN QUERY SELECT 'schedule_unavailable'::text, v_code, NULL::uuid, NULL::integer, false;
    RETURN;
  END IF;
  SELECT jsonb_array_length(w.plan_data -> 'sessions') INTO n FROM public.workout_plans w WHERE w.id = p_plan_id;
  IF NOT coalesce(public.engine_a_valid_weekdays(p_requested) AND public.engine_a_valid_weekdays(p_offered), false)
     OR cardinality(p_requested) <> n OR cardinality(p_offered) <> n
     OR p_requested IS DISTINCT FROM ARRAY(SELECT u FROM unnest(p_requested) u ORDER BY u)
     OR p_offered IS DISTINCT FROM ARRAY(SELECT u FROM unnest(p_offered) u ORDER BY u)
     OR p_requested = p_offered
     OR NOT (p_expires_at > clock_timestamp() AND p_expires_at <= clock_timestamp() + interval '1 hour') THEN
    RETURN QUERY SELECT 'refused'::text, 'SCHEDULE_INVALID'::text, NULL::uuid, NULL::integer, false;
    RETURN;
  END IF;
  INSERT INTO public.engine_a_schedule_offers
    (user_id, attempt_id, workout_plan_id, content_revision, schedule_revision,
     requested, offered, created_at, expires_at)
  VALUES (p_user_id, p_attempt_id, p_plan_id, p_content_revision, p_schedule_revision,
          p_requested, p_offered, clock_timestamp(), p_expires_at)
  RETURNING engine_a_schedule_offers.offer_id INTO v_id;
  RETURN QUERY SELECT 'schedule_offer'::text, NULL::text, v_id, p_schedule_revision, false;
END
$fn$;

-- Confirms a live offer: 'offered' takes the computed alternative (calendar
-- source user_alternative), 'requested' keeps the user's days (user_kept).
-- The endpoint has run C6 on the new placement; its result digest is stored.
CREATE FUNCTION public.engine_a_schedule_confirm(
  p_user_id           uuid,
  p_attempt_id        uuid,
  p_offer_id          uuid,
  p_choice            text,
  p_calendar          jsonb,
  p_days              jsonb,
  p_validation_sha256 text)
RETURNS TABLE (outcome text, code text, offer_id uuid, schedule_revision integer, replayed boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_plan uuid;
  v_code text;
  o      public.engine_a_schedule_offers%ROWTYPE;
  ap     public.workout_plans%ROWTYPE;
  chosen smallint[];
  nrev   integer;
BEGIN
  IF p_user_id IS NULL OR p_attempt_id IS NULL OR p_offer_id IS NULL OR p_choice IS NULL
     OR p_calendar IS NULL OR p_days IS NULL OR p_validation_sha256 IS NULL THEN
    RAISE EXCEPTION 'engine_a_schedule_confirm: every argument is required' USING ERRCODE = '22004';
  END IF;
  -- L0 before any table access (the offer lookup included): one fixed
  -- relation lock order for every writer (Codex M3 v3 blocker 1).
  PERFORM public.engine_a_writer_locks();
  -- Which plan to lock (an unlocked read; everything is rechecked under L6).
  SELECT x.workout_plan_id INTO v_plan FROM public.engine_a_schedule_offers x
   WHERE x.offer_id = p_offer_id AND x.user_id = p_user_id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'refused'::text, 'SCHEDULE_OFFER_INVALID'::text, NULL::uuid, NULL::integer, false;
    RETURN;
  END IF;
  v_code := public.engine_a_schedule_lock(p_user_id, v_plan, NULL, NULL);
  SELECT * INTO o FROM public.engine_a_schedule_offers x WHERE x.offer_id = p_offer_id FOR UPDATE;
  IF o.attempt_id IS DISTINCT FROM p_attempt_id THEN
    RETURN QUERY SELECT 'refused'::text, 'SCHEDULE_OFFER_INVALID'::text, NULL::uuid, NULL::integer, false;
    RETURN;
  END IF;
  chosen := CASE p_choice WHEN 'offered' THEN o.offered WHEN 'requested' THEN o.requested END;
  -- Replay of a consumed offer by the same attempt.
  IF o.consumed_at IS NOT NULL THEN
    SELECT r.schedule_revision INTO nrev FROM public.engine_a_schedule_revisions r
     WHERE r.workout_plan_id = o.workout_plan_id AND r.schedule_revision = o.schedule_revision + 1
       AND r.attempt_id = p_attempt_id AND r.weekdays = chosen AND r.days = p_days;
    IF FOUND THEN
      RETURN QUERY SELECT 'schedule_saved'::text, NULL::text, o.offer_id, nrev, true;
    ELSE
      RETURN QUERY SELECT 'attempt_conflict'::text, 'ATTEMPT_CONFLICT'::text, NULL::uuid, NULL::integer, false;
    END IF;
    RETURN;
  END IF;
  IF NOT (o.expires_at > clock_timestamp()) OR chosen IS NULL THEN
    RETURN QUERY SELECT 'refused'::text, 'SCHEDULE_OFFER_INVALID'::text, NULL::uuid, NULL::integer, false;
    RETURN;
  END IF;
  SELECT * INTO ap FROM public.workout_plans w WHERE w.id = o.workout_plan_id;
  IF v_code IS NOT NULL OR ap.content_revision IS DISTINCT FROM o.content_revision
     OR ap.schedule_revision IS DISTINCT FROM o.schedule_revision THEN
    RETURN QUERY SELECT 'schedule_unavailable'::text, coalesce(v_code, 'STALE_ACTIVE_PLAN'), NULL::uuid, NULL::integer, false;
    RETURN;
  END IF;
  IF p_validation_sha256 !~ '^[0-9a-f]{64}$'
     OR (p_calendar -> 'weekdays') IS DISTINCT FROM to_jsonb(chosen)
     OR (p_calendar -> 'source') IS DISTINCT FROM
        to_jsonb(CASE p_choice WHEN 'offered' THEN 'user_alternative' ELSE 'user_kept' END) THEN
    RETURN QUERY SELECT 'refused'::text, 'SCHEDULE_INVALID'::text, NULL::uuid, NULL::integer, false;
    RETURN;
  END IF;
  nrev := public.engine_a_schedule_apply(o.workout_plan_id, p_calendar, p_days, p_attempt_id, p_validation_sha256);
  IF nrev IS NULL THEN
    RETURN QUERY SELECT 'refused'::text, 'SCHEDULE_INVALID'::text, NULL::uuid, NULL::integer, false;
    RETURN;
  END IF;
  UPDATE public.engine_a_schedule_offers x SET consumed_at = clock_timestamp() WHERE x.offer_id = p_offer_id;
  RETURN QUERY SELECT 'schedule_saved'::text, NULL::text, o.offer_id, nrev, false;
END
$fn$;

-- Saves a user's placement directly when it already reaches the minimum
-- (calendar.conflicts = minimumConflicts), with no offer. Source must be a
-- user source, never 'default'.
CREATE FUNCTION public.engine_a_schedule_save(
  p_user_id           uuid,
  p_attempt_id        uuid,
  p_plan_id           uuid,
  p_content_revision  text,
  p_schedule_revision integer,
  p_calendar          jsonb,
  p_days              jsonb,
  p_validation_sha256 text)
RETURNS TABLE (outcome text, code text, offer_id uuid, schedule_revision integer, replayed boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_code text;
  r      public.engine_a_schedule_revisions%ROWTYPE;
  nrev   integer;
BEGIN
  IF p_user_id IS NULL OR p_attempt_id IS NULL OR p_plan_id IS NULL OR p_content_revision IS NULL
     OR p_schedule_revision IS NULL OR p_calendar IS NULL OR p_days IS NULL OR p_validation_sha256 IS NULL THEN
    RAISE EXCEPTION 'engine_a_schedule_save: every argument is required' USING ERRCODE = '22004';
  END IF;
  v_code := public.engine_a_schedule_lock(p_user_id, p_plan_id, p_content_revision, NULL);
  -- Replay, bound to the owner and the content: the revision this attempt
  -- wrote on one of this owner's plans. Any other use of the id (an offer,
  -- a plan save, another plan, other days) is a conflict.
  SELECT x.* INTO r FROM public.engine_a_schedule_revisions x
    JOIN public.workout_plans w ON w.id = x.workout_plan_id
   WHERE w.user_id = p_user_id AND x.attempt_id = p_attempt_id
   ORDER BY x.schedule_revision DESC LIMIT 1;
  IF FOUND OR EXISTS (SELECT 1 FROM public.engine_a_schedule_offers x
                       WHERE x.user_id = p_user_id AND x.attempt_id = p_attempt_id) THEN
    IF coalesce(r.workout_plan_id = p_plan_id AND r.schedule_revision >= 2
                AND r.content_revision = p_content_revision
                AND r.schedule_revision = p_schedule_revision + 1 AND r.days = p_days
                AND to_jsonb(r.weekdays) = (p_calendar -> 'weekdays')
                AND NOT EXISTS (SELECT 1 FROM public.engine_a_schedule_offers x
                                 WHERE x.user_id = p_user_id AND x.attempt_id = p_attempt_id), false) THEN
      RETURN QUERY SELECT 'schedule_saved'::text, NULL::text, NULL::uuid, r.schedule_revision, true;
    ELSE
      RETURN QUERY SELECT 'attempt_conflict'::text, 'ATTEMPT_CONFLICT'::text, NULL::uuid, NULL::integer, false;
    END IF;
    RETURN;
  END IF;
  -- Any other prior use of the id by this owner (a plan or nutrition save,
  -- a route decision) is a conflict (Codex M3 v3 blocker 2).
  IF public.engine_a_attempt_id_used(p_user_id, p_attempt_id) THEN
    RETURN QUERY SELECT 'attempt_conflict'::text, 'ATTEMPT_CONFLICT'::text, NULL::uuid, NULL::integer, false;
    RETURN;
  END IF;
  IF v_code IS NULL AND NOT EXISTS (SELECT 1 FROM public.workout_plans w
                                     WHERE w.id = p_plan_id AND w.schedule_revision = p_schedule_revision) THEN
    v_code := 'STALE_ACTIVE_PLAN';
  END IF;
  IF v_code IS NOT NULL THEN
    RETURN QUERY SELECT 'schedule_unavailable'::text, v_code, NULL::uuid, NULL::integer, false;
    RETURN;
  END IF;
  IF p_validation_sha256 !~ '^[0-9a-f]{64}$'
     OR (p_calendar -> 'conflicts') IS DISTINCT FROM (p_calendar -> 'minimumConflicts')
     OR (p_calendar -> 'source') IS NOT DISTINCT FROM '"default"'::jsonb THEN
    RETURN QUERY SELECT 'refused'::text, 'SCHEDULE_INVALID'::text, NULL::uuid, NULL::integer, false;
    RETURN;
  END IF;
  nrev := public.engine_a_schedule_apply(p_plan_id, p_calendar, p_days, p_attempt_id, p_validation_sha256);
  IF nrev IS NULL THEN
    RETURN QUERY SELECT 'refused'::text, 'SCHEDULE_INVALID'::text, NULL::uuid, NULL::integer, false;
    RETURN;
  END IF;
  RETURN QUERY SELECT 'schedule_saved'::text, NULL::text, NULL::uuid, nrev, false;
END
$fn$;

-- ---------------------------------------------------------------------------
-- 9. FINISH FOR ENGINE A PLANS (design 2.12, 2.13; freeze v2 M2-M6).
--    authenticated, owner from auth.uid(). Lock order L1 (auth.users), L3
--    (profiles). Identity is (plan, contentRevision, sessionIndex) plus the
--    scheduleRevision in force at start, which must be a stored revision of
--    that plan (historical allowed; the plan need not still be active).
--    Typed set identity (position, exerciseId) is validated on every call,
--    the replay included; a replay must match the stored identity and sets
--    exactly. XP, calories, duration, streak and the weekly snapshot follow
--    the legacy rules (finish_strength_workout), counting complete sets: a
--    per-side set is complete only with both sides. Personal records
--    (exercise_personal_records, key (user, exerciseId, measure)) use
--    entered values only: reps with an entered load > 0 compare
--    (weight_kg, reps) as the legacy rule does; duration compares seconds;
--    per-side sets use the weaker side. A row is written only when it beats
--    every stored row for the key; a stronger same-day result updates that
--    date's row.
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.finish_engine_a_workout(
  p_client_attempt_id uuid,
  p_finished_at       timestamptz,
  p_timezone          text,
  p_duration_seconds  integer,
  p_plan_id           uuid,
  p_content_revision  text,
  p_schedule_revision integer,
  p_session_index     smallint,
  p_sets              jsonb)
RETURNS TABLE (
  outcome           text,
  workout_log_id    uuid,
  workout_xp        integer,
  streak_xp         integer,
  xp_awarded        integer,
  sets_completed    integer,
  calories_burned   integer,
  duration_minutes  integer,
  streak_count      integer,
  last_active       date,
  dopa_xp           integer,
  dopa_level        integer,
  leveled_up        boolean,
  logged_at         timestamptz,
  personal_records  integer)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_user        uuid;
  v_local_date  date;
  v_week_start  date;
  v_profile     public.profiles%ROWTYPE;
  v_plan        public.workout_plans%ROWTYPE;
  v_session     jsonb;
  v_problem     text;
  v_existing    public.workout_logs%ROWTYPE;
  v_completed   integer;
  v_planned     integer;
  v_workout_xp  integer;
  v_streak_xp   integer;
  v_xp_awarded  integer;
  v_calories    integer;
  v_minutes     integer;
  v_new_streak  integer;
  v_last_active date;
  v_old_xp      integer;
  v_old_level   integer;
  v_new_xp      integer;
  v_new_level   integer;
  v_log_id      uuid;
  v_prs         integer := 0;
  c             record;
  best          record;
BEGIN
  v_user := auth.uid();
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'finish_engine_a_workout: unauthenticated' USING ERRCODE = '22023';
  END IF;
  IF p_client_attempt_id IS NULL OR p_finished_at IS NULL OR p_plan_id IS NULL
     OR p_content_revision IS NULL OR p_schedule_revision IS NULL OR p_session_index IS NULL THEN
    RAISE EXCEPTION 'finish_engine_a_workout: attempt, finish time and session identity are required'
      USING ERRCODE = '22023';
  END IF;
  IF p_duration_seconds IS NULL OR p_duration_seconds < 0 OR p_duration_seconds > 86400 THEN
    RAISE EXCEPTION 'finish_engine_a_workout: p_duration_seconds must be between 0 and 86400' USING ERRCODE = '22023';
  END IF;
  IF p_timezone IS NULL OR btrim(p_timezone) = ''
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names z WHERE z.name = p_timezone) THEN
    RAISE EXCEPTION 'finish_engine_a_workout: p_timezone is not a recognized IANA timezone' USING ERRCODE = '22023';
  END IF;
  v_local_date := (p_finished_at AT TIME ZONE p_timezone)::date;
  v_week_start := date_trunc('week', v_local_date)::date;

  -- L0, L1, L3.
  PERFORM public.engine_a_writer_locks();
  PERFORM 1 FROM auth.users u WHERE u.id = v_user FOR UPDATE;
  SELECT * INTO v_profile FROM public.profiles p WHERE p.id = v_user FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'finish_engine_a_workout: profile not found' USING ERRCODE = '22023';
  END IF;

  -- Ownership, content and the historical schedule revision.
  SELECT * INTO v_plan FROM public.workout_plans w WHERE w.id = p_plan_id AND w.user_id = v_user;
  IF NOT FOUND OR v_plan.plan_source IS DISTINCT FROM 'engine_a' THEN
    RAISE EXCEPTION 'finish_engine_a_workout: not an Engine A plan of this athlete' USING ERRCODE = '22023';
  END IF;
  IF v_plan.content_revision IS DISTINCT FROM p_content_revision THEN
    RAISE EXCEPTION 'finish_engine_a_workout: content revision mismatch' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.engine_a_schedule_revisions r
                  WHERE r.workout_plan_id = p_plan_id AND r.schedule_revision = p_schedule_revision
                    AND r.content_revision = p_content_revision) THEN
    RAISE EXCEPTION 'finish_engine_a_workout: unknown schedule revision' USING ERRCODE = '22023';
  END IF;
  v_session := v_plan.plan_data -> 'sessions' -> p_session_index;
  IF p_session_index < 0 OR v_session IS NULL THEN
    RAISE EXCEPTION 'finish_engine_a_workout: unknown session' USING ERRCODE = '22023';
  END IF;
  -- Typed set identity, on every call (replay included).
  v_problem := public.engine_a_finish_sets_problem(v_session, p_sets);
  IF v_problem IS NOT NULL THEN
    RAISE EXCEPTION 'finish_engine_a_workout: %', v_problem USING ERRCODE = '22023';
  END IF;

  -- Replay: the same attempt must be the same workout, exactly.
  SELECT * INTO v_existing FROM public.workout_logs l
   WHERE l.user_id = v_user AND l.client_attempt_id = p_client_attempt_id;
  IF FOUND THEN
    IF v_existing.plan_id IS DISTINCT FROM p_plan_id
       OR v_existing.content_revision IS DISTINCT FROM p_content_revision
       OR v_existing.schedule_revision IS DISTINCT FROM p_schedule_revision
       OR v_existing.session_index IS DISTINCT FROM p_session_index
       OR (v_existing.exercises -> 'sets') IS DISTINCT FROM p_sets
       OR v_existing.logged_at IS DISTINCT FROM p_finished_at THEN
      RAISE EXCEPTION 'finish_engine_a_workout: attempt_conflict' USING ERRCODE = '45409';
    END IF;
    RETURN QUERY SELECT 'replayed'::text, v_existing.id,
      coalesce((v_existing.exercises ->> 'xp_earned')::integer, 0),
      coalesce((v_existing.exercises ->> 'streak_xp')::integer, 0), 0,
      coalesce((v_existing.exercises ->> 'sets_completed')::integer, 0),
      coalesce(v_existing.calories_burned, 0), coalesce(v_existing.duration_minutes, 0),
      coalesce(v_profile.streak_count, 0), v_profile.last_active,
      coalesce(v_profile.dopa_xp, 0), coalesce(v_profile.dopa_level, 1), false,
      v_existing.logged_at, 0;
    RETURN;
  END IF;

  -- Amounts. Complete sets only; planned total from the stored session.
  SELECT count(*) FILTER (WHERE (e ->> 'countBasis') <> 'per_side' OR jsonb_array_length(s -> 'values') = 2)
    INTO v_completed
    FROM jsonb_array_elements(p_sets) s
    JOIN jsonb_array_elements(v_session -> 'exercises') e ON (e -> 'position') = (s -> 'position');
  SELECT sum((e ->> 'sets')::int) INTO v_planned FROM jsonb_array_elements(v_session -> 'exercises') e;

  v_workout_xp := v_completed * 10;
  IF v_planned > 0 AND v_completed >= v_planned THEN
    v_workout_xp := v_workout_xp + 50;
  END IF;
  v_calories := ROUND((p_duration_seconds::numeric / 60) * 7 + v_completed * 8)::integer;
  v_minutes := GREATEST(1, ROUND(p_duration_seconds::numeric / 60))::integer;

  v_last_active := v_profile.last_active;
  v_new_streak := COALESCE(v_profile.streak_count, 0);
  IF v_last_active IS NOT DISTINCT FROM v_local_date THEN
    v_streak_xp := 0;
  ELSIF v_last_active IS NOT DISTINCT FROM (v_local_date - 1) THEN
    v_new_streak := v_new_streak + 1;
    v_streak_xp := 50 + v_new_streak * 5;
    v_last_active := v_local_date;
  ELSE
    v_new_streak := 1;
    v_streak_xp := 50 + v_new_streak * 5;
    v_last_active := v_local_date;
  END IF;
  v_xp_awarded := v_workout_xp + v_streak_xp;
  v_old_xp := COALESCE(v_profile.dopa_xp, 0);
  v_old_level := COALESCE(v_profile.dopa_level, (FLOOR(v_old_xp::numeric / 500) + 1)::integer);
  v_new_xp := v_old_xp + v_xp_awarded;
  v_new_level := (FLOOR(v_new_xp::numeric / 500) + 1)::integer;

  INSERT INTO public.workout_logs
    (user_id, workout_type, duration_minutes, exercises, calories_burned, coach_feedback,
     logged_at, plan_id, day_index, client_attempt_id,
     content_revision, schedule_revision, session_index)
  VALUES
    (v_user, 'strength', v_minutes,
     jsonb_build_object('schema', 'engine_a_v1', 'sets', p_sets, 'sets_completed', v_completed,
                        'xp_earned', v_workout_xp, 'streak_xp', v_streak_xp,
                        'duration_seconds', p_duration_seconds, 'planned_total_sets', v_planned),
     v_calories, '+' || v_workout_xp::text || ' ENDO SCORE',
     p_finished_at, p_plan_id, NULL, p_client_attempt_id,
     p_content_revision, p_schedule_revision, p_session_index)
  RETURNING id INTO v_log_id;

  UPDATE public.profiles
     SET dopa_xp = v_new_xp, dopa_level = v_new_level,
         streak_count = v_new_streak, last_active = v_last_active
   WHERE id = v_user;

  INSERT INTO public.weekly_snapshots (id, user_id, week_start, xp_earned, streak_count, workouts_completed, created_at)
  VALUES (gen_random_uuid(), v_user, v_week_start, v_xp_awarded, v_new_streak, 1, now())
  ON CONFLICT (user_id, week_start) DO UPDATE SET
    xp_earned = COALESCE(public.weekly_snapshots.xp_earned, 0) + EXCLUDED.xp_earned,
    workouts_completed = COALESCE(public.weekly_snapshots.workouts_completed, 0) + EXCLUDED.workouts_completed,
    streak_count = EXCLUDED.streak_count;

  -- Personal records. One best candidate per (exerciseId, measure) from
  -- complete sets whose counted values were all entered.
  FOR c IN
    WITH sets AS (
      SELECT e ->> 'exerciseId' AS exercise_id, e ->> 'measure' AS measure,
             CASE WHEN (s -> 'weightEntered') = 'true'::jsonb THEN (s ->> 'weightKg')::numeric END AS weight_kg,
             (SELECT min((v ->> 'reps')::int) FROM jsonb_array_elements(s -> 'values') v) AS reps,
             (SELECT min((v ->> 'performedSeconds')::int) FROM jsonb_array_elements(s -> 'values') v) AS secs,
             (SELECT bool_and((v -> 'entered') = 'true'::jsonb) FROM jsonb_array_elements(s -> 'values') v) AS entered,
             ((e ->> 'countBasis') <> 'per_side' OR jsonb_array_length(s -> 'values') = 2) AS complete
        FROM jsonb_array_elements(p_sets) s
        JOIN jsonb_array_elements(v_session -> 'exercises') e ON (e -> 'position') = (s -> 'position')),
    elig AS (
      SELECT * FROM sets
       WHERE complete AND entered
         AND ((measure = 'reps' AND weight_kg > 0 AND reps > 0) OR (measure = 'duration' AND secs > 0)))
    SELECT DISTINCT ON (exercise_id, measure) exercise_id, measure, weight_kg, reps, secs
      FROM elig
     ORDER BY exercise_id, measure,
              (CASE WHEN measure = 'reps' THEN weight_kg END) DESC NULLS LAST,
              (CASE WHEN measure = 'reps' THEN reps ELSE secs END) DESC
  LOOP
    SELECT r.weight_kg, r.reps, r.seconds INTO best
      FROM public.exercise_personal_records r
     WHERE r.user_id = v_user AND r.exercise_id = c.exercise_id AND r.measure = c.measure
     ORDER BY (CASE WHEN c.measure = 'reps' THEN r.weight_kg END) DESC NULLS LAST,
              (CASE WHEN c.measure = 'reps' THEN r.reps ELSE r.seconds END) DESC
     LIMIT 1;
    IF NOT FOUND
       OR (c.measure = 'reps' AND (c.weight_kg > best.weight_kg
                                   OR (c.weight_kg = best.weight_kg AND c.reps > best.reps)))
       OR (c.measure = 'duration' AND c.secs > best.seconds) THEN
      INSERT INTO public.exercise_personal_records AS x
        (user_id, exercise_id, measure, weight_kg, reps, seconds, recorded_at, source_log_id)
      VALUES (v_user, c.exercise_id, c.measure,
              CASE WHEN c.measure = 'reps' THEN c.weight_kg END,
              CASE WHEN c.measure = 'reps' THEN c.reps END,
              CASE WHEN c.measure = 'duration' THEN c.secs END,
              v_local_date, v_log_id)
      ON CONFLICT (user_id, exercise_id, measure, recorded_at) DO UPDATE
        SET weight_kg = EXCLUDED.weight_kg, reps = EXCLUDED.reps, seconds = EXCLUDED.seconds,
            source_log_id = EXCLUDED.source_log_id
        WHERE (EXCLUDED.measure = 'reps' AND (EXCLUDED.weight_kg > x.weight_kg
                                              OR (EXCLUDED.weight_kg = x.weight_kg AND EXCLUDED.reps > x.reps)))
           OR (EXCLUDED.measure = 'duration' AND EXCLUDED.seconds > x.seconds);
      v_prs := v_prs + 1;
    END IF;
  END LOOP;

  RETURN QUERY SELECT 'created'::text, v_log_id, v_workout_xp, v_streak_xp, v_xp_awarded, v_completed,
    v_calories, v_minutes, v_new_streak, v_last_active, v_new_xp, v_new_level,
    v_new_level > v_old_level, p_finished_at, v_prs;
END
$fn$;

-- ---------------------------------------------------------------------------
-- 10. REPLACE THE LEGACY RPC IN PLACE (design 2.7): drop the 11-argument
--     signature and create the 12-argument wrapper with the same name, owner
--     and ACL, in this transaction.
-- ---------------------------------------------------------------------------
DROP FUNCTION public.replace_user_plans_atomic(uuid, uuid, text, text, date, integer, date, jsonb, jsonb, text, text);

CREATE FUNCTION public.replace_user_plans_atomic(
  p_user_id uuid,
  p_client_attempt_id uuid,
  p_workout_coach_id text,
  p_workout_plan_type text,
  p_workout_week_start date,
  p_workout_week_number integer,
  p_workout_activate_on date,
  p_workout_plan_data jsonb,
  p_nutrition_plan_data jsonb DEFAULT NULL,
  p_expected_safety_fingerprint text DEFAULT NULL,
  p_operation text DEFAULT NULL,
  p_route_decision_id uuid DEFAULT NULL)
RETURNS TABLE (workout_plan_id uuid, nutrition_plan_id uuid, replayed boolean,
               outcome_code text, outcome_detail text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $fnbody$
DECLARE
  v_workout_found   uuid;
  v_nutrition_found uuid;
  v_workout_new     uuid;
  v_nutrition_new   uuid;
  v_profile_safety_fingerprint text;
  v_plan_safety_fingerprint    text;
  v_first_plan_at              timestamptz;
  v_last_plan_adjustment_at    timestamptz;
  v_next_available_at          timestamptz;
  v_has_plan_rows              boolean;
  v_safety_status              text;
  v_safety_plan_id             uuid;
  v_admission                  boolean;
BEGIN
  -- The only two validations that live in the database. Shape validation is the
  -- endpoint's, before any call is made.
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'plan_owner_id_required' USING ERRCODE = '22004';
  END IF;

  IF p_client_attempt_id IS NULL THEN
    RAISE EXCEPTION 'plan_attempt_id_required' USING ERRCODE = '22004';
  END IF;

  -- The declared operation is the client's intent only; the gate below proves
  -- it. TEMPORARY legacy compatibility: NULL (app builds that do not send one)
  -- skips the gate. Close this path (operation mandatory) after the new app
  -- build ships and the minimum version is enforced.
  IF p_operation IS NULL
     OR p_operation NOT IN ('initial_setup', 'feedback_adjustment', 'safety_regeneration',
                            'setup_change') THEN
    RAISE EXCEPTION 'plan_operation_unknown' USING ERRCODE = '22023';
  END IF;

  IF p_expected_safety_fingerprint IS NULL
     OR p_expected_safety_fingerprint !~ '^v1:[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'plan_safety_fingerprint_invalid' USING ERRCODE = '45416';
  END IF;

  -- Per-user lock on auth.users, not profiles. The owner id reaches this
  -- function only from a verified token, so the row is guaranteed present by
  -- the authentication path. Reachable only because the definer is postgres:
  -- service_role has no SELECT on auth.users.
  -- ENGINE A M3: lock L0 first, the relation locks of every writer (one
  -- fixed order, before any row lock; the same list as
  -- engine_a_writer_locks(), inlined so that a call in flight during an M3
  -- rollback never references a dropped function).
  LOCK TABLE public.workout_plans, public.nutrition_plans, public.profiles,
             public.workout_logs, public.weekly_snapshots, public.engine_a_attempts,
             public.engine_a_schedule_revisions, public.engine_a_schedule_offers,
             public.exercise_personal_records
    IN ROW EXCLUSIVE MODE;
  LOCK TABLE public.engine_a_control, public.engine_a_releases, public.user_entitlements
    IN ROW SHARE MODE;

  PERFORM 1 FROM auth.users u WHERE u.id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'plan_owner_not_found' USING ERRCODE = '45404';
  END IF;

  -- ENGINE A M3 (design 2.7). Lock L2: the control row, shared, so an
  -- admission or release change waits for this save to finish.
  SELECT c.admission_enabled INTO v_admission
    FROM public.engine_a_control c WHERE c.id = 1 FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'engine_a_control_missing' USING ERRCODE = '45417';
  END IF;

  -- A route decision: the shared gate and typed outcomes.
  IF p_route_decision_id IS NOT NULL THEN
    RETURN QUERY SELECT * FROM public.engine_a_save_current_decision(
      p_user_id, p_client_attempt_id, p_route_decision_id, p_workout_coach_id,
      p_workout_plan_type, p_workout_week_start, p_workout_week_number,
      p_workout_activate_on, p_workout_plan_data, p_nutrition_plan_data,
      p_expected_safety_fingerprint, p_operation);
    RETURN;
  END IF;

  -- No decision: the bounded pre-activation compatibility period only, and
  -- never over an Engine A plan (T5). Below this point the body is the
  -- legacy body, with setup_change added and two NULL result columns.
  IF v_admission THEN
    RAISE EXCEPTION 'plan_route_decision_required' USING ERRCODE = '45417';
  END IF;
  IF EXISTS (SELECT 1 FROM public.workout_plans w
              WHERE w.user_id = p_user_id AND w.is_active IS TRUE
                AND w.plan_source IS NOT DISTINCT FROM 'engine_a') THEN
    RAISE EXCEPTION 'plan_route_decision_required' USING ERRCODE = '45417';
  END IF;
  -- A decision-backed attempt id is never claimed or replayed without its
  -- decision (legacy attempt ids have no engine_a_attempts row).
  IF EXISTS (SELECT 1 FROM public.engine_a_attempts a
              WHERE a.user_id = p_user_id AND a.attempt_id = p_client_attempt_id) THEN
    RAISE EXCEPTION 'plan_route_decision_required' USING ERRCODE = '45417';
  END IF;

  -- Read BOTH tables only after the lock is held.
  SELECT w.id INTO v_workout_found
    FROM public.workout_plans w
   WHERE w.user_id = p_user_id
     AND w.client_attempt_id = p_client_attempt_id;

  SELECT n.id INTO v_nutrition_found
    FROM public.nutrition_plans n
   WHERE n.user_id = p_user_id
     AND n.client_attempt_id = p_client_attempt_id;

  -- Impossible pairing: this function always writes workout first, so a
  -- nutrition row without one means the attempt id was used outside this path.
  IF v_workout_found IS NULL AND v_nutrition_found IS NOT NULL THEN
    RAISE EXCEPTION 'plan_attempt_orphan_nutrition' USING ERRCODE = '45410';
  END IF;

  IF v_workout_found IS NOT NULL THEN
    -- Shape must match the original execution, in both directions.
    IF (v_nutrition_found IS NOT NULL) <> (p_nutrition_plan_data IS NOT NULL) THEN
      RAISE EXCEPTION 'plan_attempt_shape_conflict' USING ERRCODE = '45409';
    END IF;

    -- Replay: a pure read. No archive, no insert.
    RETURN QUERY SELECT v_workout_found, v_nutrition_found, true, NULL::text, NULL::text;
    RETURN;
  END IF;

  -- Fresh only, under the auth.users lock, before any write. The replay path
  -- above never reads the fingerprint or the token.
  SELECT p.safety_fingerprint INTO v_profile_safety_fingerprint
    FROM public.profiles p
   WHERE p.id = p_user_id;

  IF v_profile_safety_fingerprint IS NULL THEN
    RAISE EXCEPTION 'plan_owner_safety_fingerprint_missing' USING ERRCODE = '45412';
  END IF;

  -- Optimistic concurrency token: the fingerprint of the profile the plan was
  -- generated from. A mismatch means the safety fields changed since; nothing
  -- has been written yet, so raising here leaves both plan tables untouched.
  IF p_expected_safety_fingerprint IS NOT NULL
     AND p_expected_safety_fingerprint IS DISTINCT FROM v_profile_safety_fingerprint THEN
    RAISE EXCEPTION 'plan_safety_profile_changed' USING ERRCODE = '45413';
  END IF;

  -- The plan stores the value READ from profiles, never the parameter.
  -- TEMPORARY legacy compatibility: a NULL token (app builds that do not send
  -- one) saves the plan with a NULL fingerprint, i.e. unverified. Close this
  -- path (token mandatory) after the new app build ships.
  IF p_expected_safety_fingerprint IS NULL THEN
    v_plan_safety_fingerprint := NULL;
  ELSE
    v_plan_safety_fingerprint := v_profile_safety_fingerprint;
  END IF;

  -- Operation gate. Fresh path only, under the lock, after 45412/45413 and
  -- before any write: a refusal raises with nothing written, so it never
  -- consumes the allowance. Server clock: now() is the transaction start.
  IF p_operation IS NOT NULL THEN
    SELECT p.first_plan_at, p.last_plan_adjustment_at
      INTO v_first_plan_at, v_last_plan_adjustment_at
      FROM public.profiles p
     WHERE p.id = p_user_id;

    v_has_plan_rows := EXISTS (
      SELECT 1 FROM public.workout_plans w WHERE w.user_id = p_user_id);

    IF p_operation = 'initial_setup' THEN
      IF v_first_plan_at IS NOT NULL OR v_has_plan_rows THEN
        RAISE EXCEPTION 'plan_operation_not_allowed' USING ERRCODE = '45415';
      END IF;

    ELSIF p_operation IN ('feedback_adjustment', 'setup_change') THEN
      IF v_first_plan_at IS NULL AND NOT v_has_plan_rows THEN
        RAISE EXCEPTION 'plan_operation_not_allowed' USING ERRCODE = '45415';
      END IF;

      -- setup_change (class 3, freeze v2 C.1), classified before the
      -- cooldown: an active plan whose fingerprint matches the profile and
      -- whose recorded class 3 inputs (goal, days_per_week,
      -- session_duration, priority_muscle) differ from it; a missing
      -- baseline counts as different.
      IF p_operation = 'setup_change' AND NOT EXISTS (
           SELECT 1 FROM public.workout_plans w JOIN public.profiles p ON p.id = w.user_id
            WHERE w.user_id = p_user_id AND w.is_active IS TRUE
              AND w.safety_fingerprint IS NOT DISTINCT FROM p.safety_fingerprint
              AND (w.planning_field_digests IS NULL
                   OR EXISTS (SELECT 1 FROM unnest(ARRAY['days_per_week', 'goal', 'priority_muscle',
                                                         'session_duration']) k
                               WHERE (p.planning_field_digests -> k)
                                     IS DISTINCT FROM (w.planning_field_digests -> k)))) THEN
        RAISE EXCEPTION 'plan_operation_not_allowed' USING ERRCODE = '45415';
      END IF;

      IF v_last_plan_adjustment_at IS NOT NULL
         AND v_last_plan_adjustment_at > now() - interval '7 days' THEN
        -- Rounded UP to the millisecond, so a retry at the reported time is
        -- never early.
        v_next_available_at := v_last_plan_adjustment_at + interval '7 days';
        IF v_next_available_at > date_trunc('milliseconds', v_next_available_at) THEN
          v_next_available_at := date_trunc('milliseconds', v_next_available_at)
                                 + interval '1 millisecond';
        END IF;
        RAISE EXCEPTION 'plan_adjustment_cooldown' USING
          ERRCODE = '45414',
          DETAIL = to_char(v_next_available_at AT TIME ZONE 'UTC',
                           'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
      END IF;

    ELSIF p_operation = 'safety_regeneration' THEN
      -- Without a token the new plan would be saved unverified, which would
      -- authorize another regeneration: refuse instead.
      IF p_expected_safety_fingerprint IS NULL THEN
        RAISE EXCEPTION 'plan_operation_not_allowed' USING ERRCODE = '45415';
      END IF;

      -- A COPY of get_active_plan_safety_status()'s query, keyed on the
      -- verified owner id. That function reads auth.uid(), which is NULL
      -- here (service_role), so it cannot be called. Only the caller CTE
      -- differs; the rest must stay identical to the gate function.
      WITH caller AS (
        SELECT p_user_id AS uid
      ),
      profile AS (
        SELECT p.safety_fingerprint
          FROM public.profiles p
          JOIN caller c ON p.id = c.uid
      ),
      active AS (
        SELECT w.id, w.safety_fingerprint
          FROM public.workout_plans w
          JOIN caller c ON w.user_id = c.uid
         WHERE w.is_active IS TRUE
      ),
      summary AS (
        SELECT (SELECT pr.safety_fingerprint FROM profile pr) AS profile_fp,
               (SELECT count(*) FROM active) AS n_active
      )
      SELECT
        CASE
          WHEN s.profile_fp IS NULL THEN 'profile_unavailable'
          WHEN s.n_active = 0 THEN 'no_active_plan'
          WHEN s.n_active > 1 THEN 'invalid_multiple_active_plans'
          WHEN a.safety_fingerprint IS NULL THEN 'unverified'
          WHEN a.safety_fingerprint IS DISTINCT FROM s.profile_fp THEN 'stale'
          ELSE 'valid'
        END AS status,
        CASE
          WHEN s.profile_fp IS NOT NULL AND s.n_active = 1 THEN a.id
        END AS plan_id
        FROM summary s
        LEFT JOIN active a ON s.n_active = 1
        INTO v_safety_status, v_safety_plan_id;

      IF v_safety_status IS NULL
         OR v_safety_status NOT IN ('stale', 'unverified', 'no_active_plan',
                                    'invalid_multiple_active_plans') THEN
        RAISE EXCEPTION 'plan_operation_not_allowed' USING ERRCODE = '45415';
      END IF;
    END IF;
  END IF;

  -- Fresh. Workout first, always. Only rows that are actually active are
  -- archived: false and NULL are left exactly as they are.
  UPDATE public.workout_plans
     SET is_active = false
   WHERE user_id = p_user_id
     AND is_active IS TRUE;

  INSERT INTO public.workout_plans
    (user_id, coach_id, plan_type, week_start, week_number, activate_on,
     plan_data, is_active, client_attempt_id, safety_fingerprint, operation)
  VALUES
    (p_user_id, p_workout_coach_id, p_workout_plan_type, p_workout_week_start,
     p_workout_week_number, p_workout_activate_on, p_workout_plan_data, true,
     p_client_attempt_id, v_plan_safety_fingerprint, p_operation)
  RETURNING id INTO v_workout_new;

  -- Absent nutrition is SQL NULL, and it leaves nutrition_plans untouched.
  IF p_nutrition_plan_data IS NOT NULL THEN
    UPDATE public.nutrition_plans
       SET is_active = false
     WHERE user_id = p_user_id
       AND is_active IS TRUE;

    INSERT INTO public.nutrition_plans
      (user_id, plan_data, is_active, client_attempt_id)
    VALUES
      (p_user_id, p_nutrition_plan_data, true, p_client_attempt_id)
    RETURNING id INTO v_nutrition_new;
  END IF;

  -- Anchors, on every fresh write, after both plan writes. first_plan_at is
  -- set once and never moved. Only a feedback_adjustment or a setup_change
  -- consumes the 7-day allowance; initial_setup and safety_regeneration
  -- never do.
  UPDATE public.profiles
     SET first_plan_at = COALESCE(first_plan_at, now()),
         last_plan_adjustment_at = CASE
           WHEN p_operation IN ('feedback_adjustment', 'setup_change') THEN now()
           ELSE last_plan_adjustment_at
         END
   WHERE id = p_user_id;

  RETURN QUERY SELECT v_workout_new, v_nutrition_new, false, NULL::text, NULL::text;
END;
$fnbody$;

-- ---------------------------------------------------------------------------
-- 11. LEGACY FINISH: same signature, owner and ACL (CREATE OR REPLACE keeps
--     them); the body is the pinned legacy body plus the two refusals.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.finish_strength_workout(
  p_client_attempt_id uuid,
  p_finished_at       timestamptz,
  p_timezone          text,
  p_duration_seconds  integer,
  p_sets              jsonb,
  p_plan_id           uuid DEFAULT NULL,
  p_day_index         smallint DEFAULT NULL
)
RETURNS TABLE (
  outcome           text,
  workout_log_id    uuid,
  workout_xp        integer,
  streak_xp         integer,
  xp_awarded        integer,
  sets_completed    integer,
  calories_burned   integer,
  duration_minutes  integer,
  streak_count      integer,
  last_active       date,
  dopa_xp           integer,
  dopa_level        integer,
  leveled_up        boolean,
  logged_at         timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  -- Who is calling. Taken from the JWT, never from a parameter.
  v_user uuid;

  -- The athlete's calendar day in the timezone they sent, derived from
  -- p_finished_at (the workout's end), not from "right now". A later retry
  -- with the same finish timestamp therefore lands on the same local date.
  v_local_date date;
  v_week_start date;

  -- Locked profile values. FOR UPDATE means a second finish for this athlete
  -- waits until this one finishes, so two sessions cannot overwrite XP.
  v_profile public.profiles%ROWTYPE;
  v_old_xp integer;
  v_old_level integer;
  v_new_xp integer;
  v_new_level integer;
  v_new_streak integer;
  v_last_active date;
  v_leveled_up boolean;

  -- Derived from p_sets / the owned plan. Never taken from the client as
  -- numbers (no client XP, no client calorie count, no client set count).
  v_sets_completed integer;
  v_planned_total integer := 0;
  v_workout_xp integer;
  v_streak_xp integer;
  v_xp_awarded integer;
  v_calories integer;
  v_duration_minutes integer;
  v_plan_data jsonb;
  v_day jsonb;
  v_ex jsonb;
  v_sets_text text;
  v_int_match text;
  v_this_sets integer;

  -- The log row we just inserted, or the one we found on replay.
  v_log_id uuid;
  v_existing public.workout_logs%ROWTYPE;
BEGIN
  -- ENGINE A M3: lock L0 first, before any other table access: the relation
  -- locks of every writer in one fixed order (the list of
  -- engine_a_writer_locks(), inlined so that a call in flight during an M3
  -- rollback never references a dropped function).
  LOCK TABLE public.workout_plans, public.nutrition_plans, public.profiles,
             public.workout_logs, public.weekly_snapshots, public.engine_a_attempts,
             public.engine_a_schedule_revisions, public.engine_a_schedule_offers,
             public.exercise_personal_records
    IN ROW EXCLUSIVE MODE;
  LOCK TABLE public.engine_a_control, public.engine_a_releases, public.user_entitlements
    IN ROW SHARE MODE;

  -- ------------------------------------------------------------------
  -- 1. Identity. auth.uid() reads the JWT. No JWT → not logged in.
  --    ERRCODE 22023 is PostgreSQL's "invalid_parameter_value".
  -- ------------------------------------------------------------------
  v_user := auth.uid();
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'finish_strength_workout: unauthenticated'
      USING ERRCODE = '22023';
  END IF;

  -- The attempt id is the replay key. The column is NOT NULL in the
  -- signature, but a client can still send an explicit JSON null.
  IF p_client_attempt_id IS NULL THEN
    RAISE EXCEPTION 'finish_strength_workout: missing_attempt_id'
      USING ERRCODE = '22023';
  END IF;

  -- ------------------------------------------------------------------
  -- 2. Validate the payload. Every failure uses 22023 and the same
  --    message prefix so the client can treat them as "save failed".
  -- ------------------------------------------------------------------
  IF p_sets IS NULL OR jsonb_typeof(p_sets) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'finish_strength_workout: p_sets must be a JSON array'
      USING ERRCODE = '22023';
  END IF;

  -- jsonb_array_length = how many elements are in the array.
  -- Zero sets is rejected. More than 100 sets is rejected.
  IF jsonb_array_length(p_sets) < 1 OR jsonb_array_length(p_sets) > 100 THEN
    RAISE EXCEPTION 'finish_strength_workout: p_sets length must be between 1 and 100'
      USING ERRCODE = '22023';
  END IF;

  IF p_finished_at IS NULL THEN
    RAISE EXCEPTION 'finish_strength_workout: p_finished_at is required'
      USING ERRCODE = '22023';
  END IF;

  IF p_duration_seconds IS NULL OR p_duration_seconds < 0 THEN
    RAISE EXCEPTION 'finish_strength_workout: p_duration_seconds must be >= 0'
      USING ERRCODE = '22023';
  END IF;

  -- pg_timezone_names is Postgres's list of real IANA zone names
  -- (e.g. America/Los_Angeles). An invented string is rejected here so
  -- AT TIME ZONE below cannot silently do the wrong thing.
  IF p_timezone IS NULL
     OR btrim(p_timezone) = ''
     OR NOT EXISTS (
       SELECT 1
       FROM pg_catalog.pg_timezone_names z
       WHERE z.name = p_timezone
     )
  THEN
    RAISE EXCEPTION 'finish_strength_workout: p_timezone is not a recognized IANA timezone'
      USING ERRCODE = '22023';
  END IF;

  -- ENGINE A M3 (design 2.12): an Engine A plan is finished only through
  -- finish_engine_a_workout. plan_source never changes after insert.
  IF p_plan_id IS NOT NULL AND EXISTS (
       SELECT 1 FROM public.workout_plans wp
        WHERE wp.id = p_plan_id AND wp.plan_source IS NOT DISTINCT FROM 'engine_a') THEN
    RAISE EXCEPTION 'finish_strength_workout: engine_a_plan_requires_finish_engine_a_workout'
      USING ERRCODE = '22023';
  END IF;

  -- ------------------------------------------------------------------
  -- 3. Local date and Monday week start, from the finish timestamp.
  --
  --    timestamptz AT TIME ZONE zone → the wall-clock timestamp in that
  --    zone (no timezone attached). Casting that to date is the athlete's
  --    local calendar day.
  --
  --    date_trunc('week', ...) in PostgreSQL uses the ISO week: the week
  --    starts on Monday. Casting back to date gives that Monday.
  -- ------------------------------------------------------------------
  v_local_date := (p_finished_at AT TIME ZONE p_timezone)::date;
  v_week_start := date_trunc('week', v_local_date)::date;

  -- ------------------------------------------------------------------
  -- 4. Lock the profile row. If this athlete has no profiles row, stop.
  -- ------------------------------------------------------------------
  SELECT *
    INTO v_profile
    FROM public.profiles
   WHERE id = v_user
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'finish_strength_workout: profile not found'
      USING ERRCODE = '22023';
  END IF;

  -- ------------------------------------------------------------------
  -- 5. Compute amounts. Do not write yet.
  -- ------------------------------------------------------------------
  v_sets_completed := jsonb_array_length(p_sets);

  -- Planned total sets for the completion bonus.
  -- Mirror of EndopaminMobile mapPlanDayToSession + parseSets:
  --   keep exercises whose name is non-empty AND sets !== '-'
  --   then sum parseSets(ex.sets)
  -- parseSets (workoutUtils.js):
  --   if sets == null || sets === '-' return 1
  --   n = parseInt(String(sets), 10)
  --   return Number.isFinite(n) && n > 0 ? n : 1
  -- A workout with no plan_id is accepted but earns no plan bonus.
  -- A plan_id that is not this athlete's plan also earns no bonus.
  IF p_plan_id IS NOT NULL AND p_day_index IS NOT NULL AND p_day_index >= 0 THEN
    SELECT wp.plan_data
      INTO v_plan_data
      FROM public.workout_plans wp
     WHERE wp.id = p_plan_id
       AND wp.user_id = v_user;

    IF FOUND THEN
      -- -> with an integer is "the Nth element of a JSON array" (0-based),
      -- the same index space as plan_data.days[p_day_index].
      v_day := v_plan_data -> 'days' -> p_day_index;

      IF v_day IS NOT NULL AND jsonb_typeof(v_day -> 'exercises') = 'array' THEN
        FOR v_ex IN
          SELECT value
            FROM jsonb_array_elements(v_day -> 'exercises')
        LOOP
          -- JS: ex.name must be truthy. Empty string / missing → skip.
          IF COALESCE(v_ex->>'name', '') = '' THEN
            CONTINUE;
          END IF;

          -- JS: filter drops rows whose sets is the placeholder '-'.
          IF v_ex->>'sets' = '-' THEN
            CONTINUE;
          END IF;

          -- parseSets. Missing / JSON null → 1 (the function's default).
          IF v_ex->'sets' IS NULL OR v_ex->'sets' = 'null'::jsonb THEN
            v_this_sets := 1;
          ELSE
            -- parseInt(String(sets), 10) reads a leading signed integer
            -- and stops at the first non-digit ('10 sets' → 10).
            v_sets_text := btrim(v_ex->>'sets');
            v_int_match := (regexp_match(v_sets_text, '^[+-]?[0-9]+'))[1];
            IF v_int_match IS NULL THEN
              v_this_sets := 1;
            ELSIF v_int_match::integer > 0 THEN
              v_this_sets := v_int_match::integer;
            ELSE
              v_this_sets := 1;
            END IF;
          END IF;

          v_planned_total := v_planned_total + v_this_sets;
        END LOOP;
      END IF;
    END IF;
  END IF;

  -- calcWorkoutXp (EndopaminMobile/src/lib/workoutUtils.js):
  --   const setXp = setsCompleted * 10;
  --   const bonus = totalSets > 0 && setsCompleted >= totalSets ? 50 : 0;
  --   return setXp + bonus;
  -- The 50 is added ONLY when there is a plan_id, that plan belongs to
  -- this user (already enforced by the SELECT above), the planned total
  -- is > 0, and the submitted set count meets that total.
  v_workout_xp := v_sets_completed * 10;
  IF p_plan_id IS NOT NULL
     AND v_planned_total > 0
     AND v_sets_completed >= v_planned_total
  THEN
    v_workout_xp := v_workout_xp + 50;
  END IF;

  -- estimateCalories (EndopaminMobile/src/lib/workoutUtils.js):
  --   export function estimateCalories(sessionSeconds, setsCompleted) {
  --     const minutes = sessionSeconds / 60;
  --     return Math.round(minutes * 7 + setsCompleted * 8);
  --   }
  -- numeric ROUND on a non-negative value matches JS Math.round
  -- (half away from zero / half up). We use numeric, not float8, so
  -- 90/60*7 is exactly 10.5 and does not drift in binary float.
  v_calories := ROUND(
    (p_duration_seconds::numeric / 60) * 7
    + v_sets_completed * 8
  )::integer;

  -- What the client stores on the log today
  -- (WorkoutSessionScreen.finishWorkout):
  --   Math.max(1, Math.round(sessionSeconds / 60))
  v_duration_minutes := GREATEST(
    1,
    ROUND(p_duration_seconds::numeric / 60)
  )::integer;

  -- Streak, from the athlete's LOCAL day (v_local_date above).
  --   last_active = today      → streak unchanged, streak_xp = 0
  --   last_active = yesterday  → streak + 1
  --   anything else (gap/null) → streak = 1
  -- streak_xp = 50 + new_streak * 5 only when the streak moved.
  -- Same formula as EndopaminMobile/src/hooks/useStreak.js:
  --   const xpGained = 50 + newStreak * 5;
  v_last_active := v_profile.last_active;
  v_new_streak := COALESCE(v_profile.streak_count, 0);

  IF v_last_active IS NOT DISTINCT FROM v_local_date THEN
    v_streak_xp := 0;
  ELSIF v_last_active IS NOT DISTINCT FROM (v_local_date - 1) THEN
    v_new_streak := v_new_streak + 1;
    v_streak_xp := 50 + v_new_streak * 5;
    v_last_active := v_local_date;
  ELSE
    v_new_streak := 1;
    v_streak_xp := 50 + v_new_streak * 5;
    v_last_active := v_local_date;
  END IF;

  v_xp_awarded := v_workout_xp + v_streak_xp;

  -- calcLevel (EndopaminMobile/src/lib/workoutUtils.js):
  --   export function calcLevel(xp) {
  --     return Math.floor(xp / 500) + 1;
  --   }
  -- useStreak.js uses the same arithmetic:
  --   const newLevel = Math.floor(newXP / 500) + 1;
  -- There is no discrepancy between the two client sites.
  v_old_xp := COALESCE(v_profile.dopa_xp, 0);
  v_old_level := COALESCE(
    v_profile.dopa_level,
    (FLOOR(v_old_xp::numeric / 500) + 1)::integer
  );
  v_new_xp := v_old_xp + v_xp_awarded;
  v_new_level := (FLOOR(v_new_xp::numeric / 500) + 1)::integer;
  v_leveled_up := v_new_level > v_old_level;

  -- ------------------------------------------------------------------
  -- 6. Insert the log (the grant record). ON CONFLICT DO NOTHING is
  --    "if this attempt was already saved, do not insert a second row".
  --    The WHERE clause is required because the unique index is partial:
  --    it only applies when client_attempt_id is not null.
  -- ------------------------------------------------------------------
  v_log_id := NULL;

  INSERT INTO public.workout_logs (
    user_id,
    workout_type,
    duration_minutes,
    exercises,
    calories_burned,
    coach_feedback,
    logged_at,
    plan_id,
    day_index,
    client_attempt_id
  ) VALUES (
    v_user,
    'strength',
    v_duration_minutes,
    jsonb_build_object(
      'sets', p_sets,
      'sets_completed', v_sets_completed,
      'xp_earned', v_workout_xp,
      'streak_xp', v_streak_xp,
      'duration_seconds', p_duration_seconds,
      'planned_total_sets', v_planned_total
    ),
    v_calories,
    -- Same string the client writes today.
    '+' || v_workout_xp::text || ' ENDO SCORE',
    p_finished_at,
    p_plan_id,
    p_day_index,
    p_client_attempt_id
  )
  ON CONFLICT (user_id, client_attempt_id)
    WHERE client_attempt_id IS NOT NULL
  DO NOTHING
  RETURNING id INTO v_log_id;

  -- ------------------------------------------------------------------
  -- 7. REPLAY: the insert created no row. This attempt was already saved.
  --    Return the stored result. Write nothing else. xp_awarded = 0.
  -- ------------------------------------------------------------------
  IF v_log_id IS NULL THEN
    SELECT *
      INTO STRICT v_existing
      FROM public.workout_logs
     WHERE user_id = v_user
       AND client_attempt_id = p_client_attempt_id;

    -- ENGINE A M3: an Engine A log is never replayed through this function.
    IF v_existing.content_revision IS NOT NULL THEN
      RAISE EXCEPTION 'finish_strength_workout: attempt_belongs_to_engine_a_log'
        USING ERRCODE = '22023';
    END IF;

    -- Re-read the locked profile so we return what is on the row now
    -- (the first-save transaction already applied rewards).
    SELECT *
      INTO v_profile
      FROM public.profiles
     WHERE id = v_user;

    outcome := 'replayed';
    workout_log_id := v_existing.id;
    workout_xp := COALESCE((v_existing.exercises->>'xp_earned')::integer, 0);
    streak_xp := COALESCE((v_existing.exercises->>'streak_xp')::integer, 0);
    xp_awarded := 0;
    sets_completed := COALESCE(
      (v_existing.exercises->>'sets_completed')::integer,
      CASE
        WHEN jsonb_typeof(v_existing.exercises -> 'sets') = 'array'
          THEN jsonb_array_length(v_existing.exercises -> 'sets')
        ELSE 0
      END
    );
    calories_burned := COALESCE(v_existing.calories_burned, 0);
    duration_minutes := COALESCE(v_existing.duration_minutes, 0);
    streak_count := COALESCE(v_profile.streak_count, 0);
    last_active := v_profile.last_active;
    dopa_xp := COALESCE(v_profile.dopa_xp, 0);
    dopa_level := COALESCE(v_profile.dopa_level, 1);
    leveled_up := false;
    logged_at := v_existing.logged_at;
    RETURN NEXT;
    RETURN;
  END IF;

  -- ------------------------------------------------------------------
  -- 8. CREATED: the log row is the grant record. Now apply rewards.
  --    If either write fails, the whole call rolls back — including the
  --    insert — so a retry can take the first-save path again.
  -- ------------------------------------------------------------------
  UPDATE public.profiles
     SET dopa_xp = v_new_xp,
         dopa_level = v_new_level,
         streak_count = v_new_streak,
         last_active = v_last_active
   WHERE id = v_user;

  -- ADD xp_earned and workouts_completed to any existing week row.
  -- REPLACE streak_count with the post-call streak.
  -- ON CONFLICT targets weekly_snapshots_user_id_week_start_key.
  INSERT INTO public.weekly_snapshots (
    id,
    user_id,
    week_start,
    xp_earned,
    streak_count,
    workouts_completed,
    created_at
  ) VALUES (
    gen_random_uuid(),
    v_user,
    v_week_start,
    v_xp_awarded,
    v_new_streak,
    1,
    now()
  )
  ON CONFLICT (user_id, week_start)
  DO UPDATE SET
    xp_earned = COALESCE(public.weekly_snapshots.xp_earned, 0)
                + EXCLUDED.xp_earned,
    workouts_completed = COALESCE(public.weekly_snapshots.workouts_completed, 0)
                         + EXCLUDED.workouts_completed,
    streak_count = EXCLUDED.streak_count;

  outcome := 'created';
  workout_log_id := v_log_id;
  workout_xp := v_workout_xp;
  streak_xp := v_streak_xp;
  xp_awarded := v_xp_awarded;
  sets_completed := v_sets_completed;
  calories_burned := v_calories;
  duration_minutes := v_duration_minutes;
  streak_count := v_new_streak;
  last_active := v_last_active;
  dopa_xp := v_new_xp;
  dopa_level := v_new_level;
  leveled_up := v_leveled_up;
  logged_at := p_finished_at;
  RETURN NEXT;
  RETURN;
END;
$function$;

-- ---------------------------------------------------------------------------
-- 12. OWNERS AND PRIVILEGES. The wrapper gets the old function's ACL entry by
--     entry (grantee, privilege, grant option); the result must equal it.
-- ---------------------------------------------------------------------------
DO $mig$
DECLARE
  f   regprocedure;
  e   jsonb;
  a   record;
  w   regprocedure := 'public.replace_user_plans_atomic(uuid, uuid, text, text, date, integer, date, jsonb, jsonb, text, text, uuid)'::regprocedure;
BEGIN
  FOR f IN SELECT p.oid::regprocedure FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace
              AND p.proname IN ('engine_a_canonical_json','engine_a_content_revision',
                'engine_a_placement_problem','engine_a_plan_v2_problem','engine_a_finish_sets_problem',
                'engine_a_plan_save_gate','engine_a_record_refusal','engine_a_save_current_decision',
                'engine_a_save_plan','engine_a_finalize_attempt','engine_a_schedule_lock',
                'engine_a_schedule_apply','engine_a_schedule_offer','engine_a_schedule_confirm',
                'engine_a_schedule_save','engine_a_current_request_digest','engine_a_writer_locks','engine_a_attempt_id_used','finish_engine_a_workout') LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO postgres', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', f);
  END LOOP;

  EXECUTE format('ALTER FUNCTION %s OWNER TO %s', w,
                 (SELECT owner FROM _m3_routines_before WHERE name = 'replace_user_plans_atomic'));
  -- Remove every non-owner entry the new function received (project default
  -- privileges included), then grant the old entries.
  FOR a IN SELECT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(x.grantee::regrole::text) END AS g,
                  x.privilege_type
             FROM pg_proc p, aclexplode(p.proacl) x
            WHERE p.oid = w AND x.grantee <> p.proowner LOOP
    EXECUTE format('REVOKE %s ON FUNCTION %s FROM %s', a.privilege_type, w, a.g);
  END LOOP;
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', w);
  FOR e IN SELECT x FROM _m3_routines_before b, jsonb_array_elements(b.acl) x
            WHERE b.name = 'replace_user_plans_atomic' LOOP
    IF (e ->> 0) <> (SELECT owner FROM _m3_routines_before WHERE name = 'replace_user_plans_atomic') THEN
      EXECUTE format('GRANT %s ON FUNCTION %s TO %s%s', e ->> 1, w,
                     CASE WHEN e ->> 0 = 'PUBLIC' THEN 'PUBLIC' ELSE quote_ident(e ->> 0) END,
                     CASE WHEN (e ->> 2)::boolean THEN ' WITH GRANT OPTION' ELSE '' END);
    END IF;
  END LOOP;
END
$mig$;

GRANT EXECUTE ON FUNCTION public.engine_a_save_plan(uuid, uuid, text, text, text, text, date, integer, date, jsonb, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.engine_a_finalize_attempt(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.engine_a_current_request_digest(text, text, text, date, integer, date, jsonb, jsonb, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.engine_a_schedule_offer(uuid, uuid, uuid, text, integer, smallint[], smallint[], timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.engine_a_schedule_confirm(uuid, uuid, uuid, text, jsonb, jsonb, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.engine_a_schedule_save(uuid, uuid, uuid, text, integer, jsonb, jsonb, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.finish_engine_a_workout(uuid, timestamptz, text, integer, uuid, text, integer, smallint, jsonb) TO authenticated;

-- Attempt transitions and offers now go only through the RPCs.
REVOKE UPDATE ON TABLE public.engine_a_attempts FROM service_role;
REVOKE INSERT ON TABLE public.engine_a_schedule_offers FROM service_role;

-- ---------------------------------------------------------------------------
-- 13. READ ISOLATION (design 2.8): an old client never sees an Engine A row.
-- ---------------------------------------------------------------------------
ALTER POLICY "Users can read own workout plans" ON public.workout_plans
  USING ((auth.uid() = user_id) AND (plan_source IS DISTINCT FROM 'engine_a'::text));

-- ---------------------------------------------------------------------------
-- 14. LEDGER. Same transaction as the change it certifies (M1 contract).
-- ---------------------------------------------------------------------------
INSERT INTO public.engine_a_migration_events (step, action, evidence)
SELECT 'M3', 'applied', jsonb_build_object(
  'routines_before', (SELECT jsonb_object_agg(sig, jsonb_build_object(
                         'name', name, 'definition', definition, 'owner', owner, 'acl', acl))
                        FROM _m3_routines_before),
  'catalog_before', (SELECT jsonb_object_agg(name, cat) FROM _m3_catalog_before),
  'functions', jsonb_build_array('engine_a_canonical_json','engine_a_content_revision',
    'engine_a_placement_problem','engine_a_plan_v2_problem','engine_a_finish_sets_problem',
    'engine_a_plan_save_gate','engine_a_record_refusal','engine_a_save_current_decision',
    'engine_a_save_plan','engine_a_finalize_attempt','engine_a_schedule_lock',
    'engine_a_schedule_apply','engine_a_schedule_offer','engine_a_schedule_confirm',
    'engine_a_schedule_save','engine_a_current_request_digest','engine_a_writer_locks','engine_a_attempt_id_used','finish_engine_a_workout','engine_a_m3_problems'));

-- ---------------------------------------------------------------------------
-- 15. CHECK SET (shared with VERIFY_engine_a_m3.sql). One row per problem,
--     none when M3 is installed exactly as intended. Read-only, owner-only,
--     pinned search_path. Valid from apply until activation: it allows
--     current-route plans and terminal attempts, and no Engine A data or
--     open attempt.
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.engine_a_m3_problems()
RETURNS SETOF text
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  ev       jsonb;
  m1       jsonb;
  b        jsonb;
  a        jsonb;
  t        text;
  k        text;
  r        record;
  role     text;
  fns      text[] := ARRAY['engine_a_canonical_json','engine_a_content_revision',
    'engine_a_placement_problem','engine_a_plan_v2_problem','engine_a_finish_sets_problem',
    'engine_a_plan_save_gate','engine_a_record_refusal','engine_a_save_current_decision',
    'engine_a_save_plan','engine_a_finalize_attempt','engine_a_schedule_lock',
    'engine_a_schedule_apply','engine_a_schedule_offer','engine_a_schedule_confirm',
    'engine_a_schedule_save','engine_a_current_request_digest','engine_a_writer_locks','engine_a_attempt_id_used','finish_engine_a_workout','engine_a_m3_problems'];
  definers text[] := ARRAY['engine_a_save_plan','engine_a_finalize_attempt','engine_a_schedule_offer',
    'engine_a_schedule_confirm','engine_a_schedule_save','finish_engine_a_workout'];
  svc      text[] := ARRAY['engine_a_save_plan','engine_a_finalize_attempt','engine_a_schedule_offer',
    'engine_a_schedule_confirm','engine_a_schedule_save','engine_a_current_request_digest'];
  want     jsonb;
  old_acl  jsonb;
BEGIN
  -- Ledger, by each step's latest action: M1, M2, M3 applied; M4, M5 not.
  SELECT e.evidence INTO ev FROM public.engine_a_migration_events e
   WHERE e.step = 'M3' ORDER BY e.id DESC LIMIT 1;
  IF (SELECT string_agg(step || ':' || action, ',' ORDER BY step COLLATE "C")
        FROM (SELECT DISTINCT ON (step) step, action FROM public.engine_a_migration_events
               ORDER BY step, id DESC) x) IS DISTINCT FROM 'M1:applied,M2:applied,M3:applied'
     OR ev IS NULL OR ev -> 'routines_before' IS NULL OR ev -> 'catalog_before' IS NULL THEN
    RETURN NEXT 'ledger: latest state is not M1-M3 applied with M3 evidence';
    RETURN;
  END IF;
  SELECT e.evidence -> 'routines' INTO m1 FROM public.engine_a_migration_events e
   WHERE e.step = 'M1' AND e.action = 'applied';

  -- Tables: unchanged except the three listed deltas.
  FOR t IN SELECT jsonb_object_keys(ev -> 'catalog_before') LOOP
    b := ev -> 'catalog_before' -> t;
    a := public.engine_a_table_catalog(('public.' || t)::regclass);
    IF t = 'engine_a_attempts' THEN
      b := jsonb_set(b, '{acl}', coalesce((SELECT jsonb_agg(x ORDER BY x::text COLLATE "C")
                                             FROM jsonb_array_elements(b -> 'acl') x
                                            WHERE NOT (x ->> 0 = 'service_role' AND x ->> 1 = 'UPDATE')), '[]'));
    ELSIF t = 'engine_a_schedule_offers' THEN
      b := jsonb_set(b, '{acl}', coalesce((SELECT jsonb_agg(x ORDER BY x::text COLLATE "C")
                                             FROM jsonb_array_elements(b -> 'acl') x
                                            WHERE NOT (x ->> 0 = 'service_role' AND x ->> 1 = 'INSERT')), '[]'));
    ELSIF t = 'workout_plans' THEN
      b := jsonb_set(b, '{policies,Users can read own workout plans,using}',
                     '"((auth.uid() = user_id) AND (plan_source IS DISTINCT FROM ''engine_a''::text))"');
    END IF;
    FOREACH k IN ARRAY ARRAY['owner','rls','force_rls','acl','columns','constraints','indexes',
                             'triggers','internal_triggers','policies'] LOOP
      IF a -> k IS DISTINCT FROM b -> k THEN
        RETURN NEXT t || ': ' || k || ' differs from the expected post-M3 catalog';
      END IF;
    END LOOP;
  END LOOP;
  IF (SELECT count(*) FROM jsonb_object_keys(ev -> 'catalog_before')) <> 11 THEN
    RETURN NEXT 'catalog_before does not cover the 11 tables';
  END IF;

  -- The read filter, exactly (catalog dependencies plus deparsed text under
  -- this function's pinned search_path).
  IF (SELECT count(*) FROM pg_policy p WHERE p.polrelid = 'public.workout_plans'::regclass) <> 1
     OR NOT EXISTS (SELECT 1 FROM pg_policy p
                     WHERE p.polrelid = 'public.workout_plans'::regclass
                       AND p.polname = 'Users can read own workout plans' AND p.polcmd = 'r'
                       AND p.polpermissive AND p.polroles = ARRAY[0::oid] AND p.polwithcheck IS NULL
                       AND pg_get_expr(p.polqual, p.polrelid)
                           = '((auth.uid() = user_id) AND (plan_source IS DISTINCT FROM ''engine_a''::text))'
                       AND EXISTS (SELECT 1 FROM pg_depend d JOIN pg_attribute att
                                      ON att.attrelid = d.refobjid AND att.attnum = d.refobjsubid
                                    WHERE d.classid = 'pg_policy'::regclass AND d.objid = p.oid
                                      AND d.refobjid = p.polrelid AND att.attname = 'plan_source')) THEN
    RETURN NEXT 'workout_plans read filter differs';
  END IF;

  -- M3 functions: inventory, owner, search_path, SECURITY DEFINER, ACL.
  IF (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
        AND p.proname = ANY (fns)) <> cardinality(fns) THEN
    RETURN NEXT 'M3 function inventory differs (missing or overloaded)';
  END IF;
  FOR r IN
    SELECT p.proname::text AS name, p.oid, p.proowner, p.proconfig, p.prosecdef,
           (SELECT coalesce(jsonb_agg(x.e ORDER BY x.e::text COLLATE "C"), '[]'::jsonb)
              FROM (SELECT jsonb_build_array(CASE WHEN ac.grantee = 0 THEN 'PUBLIC' ELSE ac.grantee::regrole::text END,
                                             ac.privilege_type, ac.is_grantable, ac.grantor::regrole::text) AS e
                      FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) ac) x) AS acl
      FROM pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace AND p.proname = ANY (fns)
  LOOP
    want := CASE
      WHEN r.name = ANY (svc) THEN '[["postgres", "EXECUTE", false, "postgres"], ["service_role", "EXECUTE", false, "postgres"]]'::jsonb
      WHEN r.name = 'finish_engine_a_workout' THEN '[["authenticated", "EXECUTE", false, "postgres"], ["postgres", "EXECUTE", false, "postgres"]]'::jsonb
      ELSE '[["postgres", "EXECUTE", false, "postgres"]]'::jsonb END;
    IF r.proowner <> 'postgres'::regrole OR r.acl IS DISTINCT FROM want
       OR r.prosecdef IS DISTINCT FROM (r.name = ANY (definers))
       OR r.proconfig IS DISTINCT FROM (CASE WHEN r.name IN ('engine_a_canonical_json', 'engine_a_content_revision')
                                             THEN ARRAY['search_path=pg_catalog']
                                             ELSE ARRAY['search_path=pg_catalog, public'] END) THEN
      RETURN NEXT 'M3 function owner, ACL, SECURITY DEFINER or search_path differs: ' || r.name;
    END IF;
    -- Effective EXECUTE (role membership and PUBLIC included).
    FOREACH role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
      IF has_function_privilege(role, r.oid, 'EXECUTE')
         <> ((role = 'service_role' AND r.name = ANY (svc))
             OR (role = 'authenticated' AND r.name = 'finish_engine_a_workout')) THEN
        RETURN NEXT 'effective EXECUTE differs: ' || role || ' on ' || r.name;
      END IF;
    END LOOP;
  END LOOP;

  -- The wrapper and the legacy finish: one overload each, owner, definer,
  -- search_path and ACL exactly as before M3.
  FOR r IN
    SELECT p.proname::text AS name, p.oid, p.oid::regprocedure::text AS sig, p.proowner::regrole::text AS owner,
           p.prosecdef, p.proconfig,
           (SELECT coalesce(jsonb_agg(x.e ORDER BY x.e::text COLLATE "C"), '[]'::jsonb)
              FROM (SELECT jsonb_build_array(CASE WHEN ac.grantee = 0 THEN 'PUBLIC' ELSE ac.grantee::regrole::text END,
                                             ac.privilege_type, ac.is_grantable, ac.grantor::regrole::text) AS e
                      FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) ac) x) AS acl
      FROM pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace
       AND p.proname IN ('replace_user_plans_atomic', 'finish_strength_workout')
  LOOP
    SELECT x.value INTO b FROM jsonb_each(ev -> 'routines_before') x WHERE x.value ->> 'name' = r.name;
    IF b IS NULL OR r.owner IS DISTINCT FROM b ->> 'owner' OR r.acl IS DISTINCT FROM b -> 'acl'
       OR NOT r.prosecdef
       OR r.proconfig IS DISTINCT FROM (CASE r.name WHEN 'replace_user_plans_atomic'
                                          THEN ARRAY['search_path=public, pg_temp']
                                          ELSE ARRAY['search_path=public'] END)
       OR r.sig IS DISTINCT FROM (CASE r.name
            WHEN 'replace_user_plans_atomic' THEN 'replace_user_plans_atomic(uuid,uuid,text,text,date,integer,date,jsonb,jsonb,text,text,uuid)'
            ELSE 'finish_strength_workout(uuid,timestamp with time zone,text,integer,jsonb,uuid,smallint)' END) THEN
      RETURN NEXT 'replaced routine differs in signature, owner, ACL, definer or search_path: ' || r.name;
    END IF;
  END LOOP;
  -- The live callers resolve by argument names and defaults: both exact.
  IF (SELECT pg_get_function_arguments(p.oid) || ' -> ' || pg_get_function_result(p.oid) FROM pg_proc p
       WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'replace_user_plans_atomic')
     IS DISTINCT FROM 'p_user_id uuid, p_client_attempt_id uuid, p_workout_coach_id text, p_workout_plan_type text, p_workout_week_start date, p_workout_week_number integer, p_workout_activate_on date, p_workout_plan_data jsonb, p_nutrition_plan_data jsonb DEFAULT NULL::jsonb, p_expected_safety_fingerprint text DEFAULT NULL::text, p_operation text DEFAULT NULL::text, p_route_decision_id uuid DEFAULT NULL::uuid -> TABLE(workout_plan_id uuid, nutrition_plan_id uuid, replayed boolean, outcome_code text, outcome_detail text)'
     OR (SELECT pg_get_function_arguments(p.oid) || ' -> ' || pg_get_function_result(p.oid) FROM pg_proc p
          WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'finish_strength_workout')
     IS DISTINCT FROM 'p_client_attempt_id uuid, p_finished_at timestamp with time zone, p_timezone text, p_duration_seconds integer, p_sets jsonb, p_plan_id uuid DEFAULT NULL::uuid, p_day_index smallint DEFAULT NULL::smallint -> TABLE(outcome text, workout_log_id uuid, workout_xp integer, streak_xp integer, xp_awarded integer, sets_completed integer, calories_burned integer, duration_minutes integer, streak_count integer, last_active date, dopa_xp integer, dopa_level integer, leveled_up boolean, logged_at timestamp with time zone)' THEN
    RETURN NEXT 'wrapper or legacy finish argument names, defaults or result differ';
  END IF;
  IF (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
        AND p.proname IN ('replace_user_plans_atomic', 'finish_strength_workout')) <> 2 THEN
    RETURN NEXT 'replace_user_plans_atomic / finish_strength_workout overload count differs';
  END IF;
  -- The routine M3 does not touch is still at its M1 baseline.
  IF (public.engine_a_routine_baseline() -> 'get_active_plan_safety_status()')
     IS DISTINCT FROM (m1 -> 'get_active_plan_safety_status()') THEN
    RETURN NEXT 'get_active_plan_safety_status differs from the M1 baseline';
  END IF;

  -- Effective privileges on the four Engine A tables the M3 writers own,
  -- for anon, authenticated and service_role, over every table privilege
  -- (MAINTAIN on PostgreSQL 17+); column-capable privileges also through any
  -- column grant (has_any_column_privilege). Expected: service_role SELECT
  -- everywhere and INSERT on attempts; authenticated SELECT on the v2 PRs
  -- (M1 select-own policy); nothing else.
  FOR r IN SELECT t.tbl, ro.rl, pv.pr
             FROM (VALUES ('public.engine_a_attempts'), ('public.engine_a_schedule_offers'),
                          ('public.engine_a_schedule_revisions'), ('public.exercise_personal_records')) t(tbl),
                  (VALUES ('anon'), ('authenticated'), ('service_role')) ro(rl),
                  (SELECT unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']
                                 || CASE WHEN current_setting('server_version_num')::int >= 170000
                                         THEN ARRAY['MAINTAIN'] ELSE ARRAY[]::text[] END)) pv(pr)
  LOOP
    -- An expected cell needs table-wide access (a column grant is not
    -- enough); a forbidden cell must have no access at all, column grants
    -- included (Codex M3 v3 blocker 3).
    IF (CASE WHEN ((r.rl = 'service_role' AND r.pr = 'SELECT')
                   OR (r.rl = 'service_role' AND r.pr = 'INSERT' AND r.tbl = 'public.engine_a_attempts')
                   OR (r.rl = 'authenticated' AND r.pr = 'SELECT' AND r.tbl = 'public.exercise_personal_records'))
             THEN NOT has_table_privilege(r.rl, r.tbl, r.pr)
             WHEN r.pr IN ('SELECT','INSERT','UPDATE','REFERENCES')
             THEN has_any_column_privilege(r.rl, r.tbl, r.pr)
             ELSE has_table_privilege(r.rl, r.tbl, r.pr) END) THEN
      RETURN NEXT 'effective privilege differs: ' || r.rl || ' ' || r.pr || ' on ' || r.tbl;
    END IF;
  END LOOP;

  -- State and data.
  IF NOT EXISTS (SELECT 1 FROM public.engine_a_control
                  WHERE id = 1 AND state = 'off' AND NOT admission_enabled) THEN
    RETURN NEXT 'Engine A control is not off with admission disabled';
  END IF;
  IF EXISTS (SELECT 1 FROM public.workout_plans WHERE plan_source IS DISTINCT FROM 'current' AND plan_source IS NOT NULL)
     OR EXISTS (SELECT 1 FROM public.workout_logs WHERE content_revision IS NOT NULL)
     OR EXISTS (SELECT 1 FROM public.engine_a_attempts WHERE state IN ('admitted', 'in_progress_unknown'))
     OR EXISTS (SELECT 1 FROM public.engine_a_schedule_revisions)
     OR EXISTS (SELECT 1 FROM public.engine_a_schedule_offers)
     OR EXISTS (SELECT 1 FROM public.exercise_personal_records) THEN
    RETURN NEXT 'Engine A data or an open attempt exists (expected none before activation)';
  END IF;
  RETURN;
END
$fn$;
ALTER FUNCTION public.engine_a_m3_problems() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.engine_a_m3_problems() FROM PUBLIC, anon, authenticated, service_role;

DO $mig$
DECLARE
  v text;
BEGIN
  SELECT string_agg(p, '; ' ORDER BY p COLLATE "C") INTO v FROM public.engine_a_m3_problems() AS p;
  IF v IS NOT NULL THEN
    RAISE EXCEPTION 'postcondition failed: %', v;
  END IF;
  -- No existing row changed.
  IF (SELECT plans FROM _m3_rows_before) <> (SELECT count(*) FROM public.workout_plans)
     OR (SELECT logs FROM _m3_rows_before) <> (SELECT count(*) FROM public.workout_logs)
     OR (SELECT nutrition FROM _m3_rows_before) <> (SELECT count(*) FROM public.nutrition_plans)
     OR (SELECT profiles FROM _m3_rows_before) <> (SELECT count(*) FROM public.profiles)
     OR (SELECT plans_md5 FROM _m3_rows_before) IS DISTINCT FROM
        (SELECT md5(string_agg(to_jsonb(w)::text, '|' ORDER BY w.id)) FROM public.workout_plans w) THEN
    RAISE EXCEPTION 'postcondition failed: an existing row changed';
  END IF;
  -- Ledger: exactly one new row, M3 applied.
  IF (SELECT step || ':' || action FROM public.engine_a_migration_events ORDER BY id DESC LIMIT 1)
     IS DISTINCT FROM 'M3:applied' THEN
    RAISE EXCEPTION 'postcondition failed: ledger';
  END IF;
END
$mig$;

NOTIFY pgrst, 'reload schema';

COMMIT;
