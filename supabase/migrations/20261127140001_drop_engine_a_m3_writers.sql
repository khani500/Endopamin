-- 20261127140001_drop_engine_a_m3_writers.sql
-- Draft v4 for Codex re-review. MANUAL ROLLBACK of 20261127140000. Never run as
-- a follow-on of the forward file. Clipboard method, SQL Editor, as postgres.
--
-- Restores the exact pre-M3 state from the ('M3','applied') ledger row:
--   * the 11-argument replace_user_plans_atomic and finish_strength_workout,
--     from their stored pg_get_functiondef text, with the stored owner and
--     ACL (grantee, privilege, grant option, grantor);
--   * the workout_plans SELECT policy without the Engine A filter;
--   * service_role UPDATE on engine_a_attempts and INSERT on
--     engine_a_schedule_offers;
--   and drops every function M3 created.
-- Postconditions: the routine baseline equals the M1 ledger baseline
-- exactly (body, arguments, return type, language, volatility, SECURITY
-- DEFINER, SET clauses, owner, ACL with grantor); the catalog of the 11
-- tables M3 recorded equals the recorded catalog exactly; the M2 check set
-- passes again (the only tolerated finding is plan provenance on
-- plan_source = 'current' rows, which are M2-valid and stay; see below).
--
-- REFUSES (guards run with every writer fenced until COMMIT) while:
--   the latest ledger state is not M1-M3 applied (M4/M5 must be dropped
--   first); Engine A control is not off with admission disabled; any
--   Engine A plan, Engine A log, schedule revision, schedule offer or v2
--   personal record exists; any attempt is admitted or in_progress_unknown.
-- DATA KEPT: plans saved with plan_source 'current' keep their provenance
-- (valid under M2; the M2 rollback states what it does with them); terminal
-- attempt rows stay (the M1 rollback drops the table). Counts are recorded.
--
-- LOCK ORDER: the ledger first (waited for), then every other lock NOWAIT,
-- covering every table whose rows this file reads (profiles is read by the
-- M2 check set).

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';
SET LOCAL search_path = pg_catalog, public;

LOCK TABLE public.engine_a_migration_events IN EXCLUSIVE MODE;
LOCK TABLE public.workout_plans IN ACCESS EXCLUSIVE MODE NOWAIT;
LOCK TABLE public.engine_a_attempts, public.engine_a_schedule_offers
  IN SHARE ROW EXCLUSIVE MODE NOWAIT;
LOCK TABLE public.workout_logs, public.engine_a_schedule_revisions,
           public.exercise_personal_records, public.engine_a_control,
           public.profiles
  IN SHARE MODE NOWAIT;

CREATE TEMP TABLE _m3_drop_counts ON COMMIT DROP AS
SELECT (SELECT count(*) FROM public.workout_plans WHERE plan_source = 'engine_a') AS engine_a_plans,
       (SELECT count(*) FROM public.workout_logs WHERE content_revision IS NOT NULL) AS engine_a_logs,
       (SELECT count(*) FROM public.engine_a_schedule_revisions) AS schedule_revisions,
       (SELECT count(*) FROM public.engine_a_schedule_offers) AS schedule_offers,
       (SELECT count(*) FROM public.exercise_personal_records) AS v2_personal_records,
       (SELECT count(*) FROM public.engine_a_attempts WHERE state IN ('admitted', 'in_progress_unknown')) AS open_attempts,
       (SELECT count(*) FROM public.engine_a_attempts) AS attempts_kept,
       (SELECT count(*) FROM public.workout_plans WHERE plan_source = 'current') AS current_plans_kept;

DO $mig$
DECLARE
  v  text;
  c  record;
BEGIN
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'precondition failed: run as postgres, not %', current_user;
  END IF;
  SELECT string_agg(step || ':' || action, ',' ORDER BY step COLLATE "C") INTO v
    FROM (SELECT DISTINCT ON (step) step, action FROM public.engine_a_migration_events
           ORDER BY step, id DESC) x;
  IF coalesce(v IN ('M1:applied,M2:applied,M3:applied',
                    'M1:applied,M2:applied,M3:applied,M4:dropped',
                    'M1:applied,M2:applied,M3:applied,M4:dropped,M5:dropped',
                    'M1:applied,M2:applied,M3:applied,M4:dropped,M6:dropped',
                    'M1:applied,M2:applied,M3:applied,M4:dropped,M5:dropped,M6:dropped'), false) IS NOT TRUE THEN
    RAISE EXCEPTION 'precondition failed: latest ledger state is [%], expected M1-M3 applied and M4/M5 not applied', v;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.engine_a_control WHERE id = 1 AND state = 'off' AND NOT admission_enabled) THEN
    RAISE EXCEPTION 'precondition failed: Engine A control is not off with admission disabled';
  END IF;
  SELECT * INTO c FROM _m3_drop_counts;
  IF c.engine_a_plans <> 0 OR c.engine_a_logs <> 0 OR c.schedule_revisions <> 0
     OR c.schedule_offers <> 0 OR c.v2_personal_records <> 0 OR c.open_attempts <> 0 THEN
    RAISE EXCEPTION 'precondition failed: Engine A data exists (plans %, logs %, schedule revisions %, offers %, v2 PRs %, open attempts %)',
      c.engine_a_plans, c.engine_a_logs, c.schedule_revisions, c.schedule_offers, c.v2_personal_records, c.open_attempts;
  END IF;
END
$mig$;

CREATE TEMP TABLE _m3_ev ON COMMIT DROP AS
SELECT e.evidence FROM public.engine_a_migration_events e
 WHERE e.step = 'M3' AND e.action = 'applied' ORDER BY e.id DESC LIMIT 1;

-- 1. Drop every function M3 created (all overloads), and the wrapper.
DO $mig$
DECLARE
  f regprocedure;
BEGIN
  FOR f IN SELECT p.oid::regprocedure FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace
              AND (p.proname IN (SELECT jsonb_array_elements_text(evidence -> 'functions') FROM _m3_ev)
                   OR p.proname = 'replace_user_plans_atomic') LOOP
    EXECUTE format('DROP FUNCTION %s', f);
  END LOOP;
END
$mig$;

-- 2. Recreate both routines from their stored definitions; restore owner and
--    ACL entry by entry.
DO $mig$
DECLARE
  r  record;
  e  jsonb;
  f  regprocedure;
  a  record;
BEGIN
  FOR r IN SELECT x.key AS sig, x.value AS v FROM _m3_ev, jsonb_each(evidence -> 'routines_before') x LOOP
    EXECUTE r.v ->> 'definition';
    f := to_regprocedure('public.' || r.sig);
    IF f IS NULL THEN
      RAISE EXCEPTION 'rollback failed: % was not recreated', r.sig;
    END IF;
    EXECUTE format('ALTER FUNCTION %s OWNER TO %I', f, r.v ->> 'owner');
    FOR a IN SELECT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(x.grantee::regrole::text) END AS g,
                    x.privilege_type
               FROM pg_proc p, aclexplode(p.proacl) x
              WHERE p.oid = f AND x.grantee <> p.proowner LOOP
      EXECUTE format('REVOKE %s ON FUNCTION %s FROM %s', a.privilege_type, f, a.g);
    END LOOP;
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    FOR e IN SELECT y FROM jsonb_array_elements(r.v -> 'acl') y LOOP
      IF (e ->> 0) <> (r.v ->> 'owner') THEN
        EXECUTE format('GRANT %s ON FUNCTION %s TO %s%s', e ->> 1, f,
                       CASE WHEN e ->> 0 = 'PUBLIC' THEN 'PUBLIC' ELSE quote_ident(e ->> 0) END,
                       CASE WHEN (e ->> 2)::boolean THEN ' WITH GRANT OPTION' ELSE '' END);
      END IF;
    END LOOP;
  END LOOP;
END
$mig$;

-- 3. Policy and grants back.
ALTER POLICY "Users can read own workout plans" ON public.workout_plans
  USING (auth.uid() = user_id);
GRANT UPDATE ON TABLE public.engine_a_attempts TO service_role;
GRANT INSERT ON TABLE public.engine_a_schedule_offers TO service_role;

-- 4. Ledger, then postconditions (the M2 check set reads the latest M3
--    action, so it runs after this row).
INSERT INTO public.engine_a_migration_events (step, action, evidence)
SELECT 'M3', 'dropped', to_jsonb(c) FROM _m3_drop_counts c;

DO $mig$
DECLARE
  v   text;
  t   text;
  k   text;
  b   jsonb;
  a   jsonb;
BEGIN
  IF public.engine_a_routine_baseline()
     IS DISTINCT FROM (SELECT evidence -> 'routines' FROM public.engine_a_migration_events
                        WHERE step = 'M1' AND action = 'applied') THEN
    RAISE EXCEPTION 'postcondition failed: routines differ from the M1 baseline';
  END IF;
  FOR t IN SELECT jsonb_object_keys(evidence -> 'catalog_before') FROM _m3_ev LOOP
    b := (SELECT evidence -> 'catalog_before' -> t FROM _m3_ev);
    a := public.engine_a_table_catalog(('public.' || t)::regclass);
    FOREACH k IN ARRAY ARRAY['owner','rls','force_rls','acl','columns','constraints','indexes',
                             'triggers','internal_triggers','policies'] LOOP
      IF a -> k IS DISTINCT FROM b -> k THEN
        RAISE EXCEPTION 'postcondition failed: %.% differs from the pre-M3 catalog', t, k;
      END IF;
    END LOOP;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
              AND p.proname IN (SELECT jsonb_array_elements_text(evidence -> 'functions') FROM _m3_ev)) THEN
    RAISE EXCEPTION 'postcondition failed: an M3 function remains';
  END IF;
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
    RAISE EXCEPTION 'postcondition failed: M2 check set: %', v;
  END IF;
END
$mig$;

NOTIFY pgrst, 'reload schema';

COMMIT;
