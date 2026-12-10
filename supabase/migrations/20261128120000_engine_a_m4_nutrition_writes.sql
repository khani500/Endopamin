-- 20261128120000_engine_a_m4_nutrition_writes.sql
-- Draft v14 (v13 = Codex v1-v12 reviews resolved, applied 2026-11-28 and dropped
-- 2026-12-03; v14 adds the re-apply path, see CHANGES_v14.md and README_M4.md).
-- UNEXECUTED until reviewed by Codex and approved by the owner.
-- Do not supabase db push. Apply by hand in the SQL Editor (clipboard method).
-- Pre-apply check: PRECHECK_engine_a_m4.sql (read-only, PASS).
-- Post-apply check: VERIFY_engine_a_m4.sql (read-only, one row PASS).
-- Reverse: 20261128120001_drop_engine_a_m4_nutrition_writes.sql (manual only).
-- Runs only when the latest ledger state is exactly M1-M3 applied with M4
-- absent (first apply) or M4 dropped (re-apply, v14). On re-apply the current
-- nutrition_plans and profiles catalogs must equal the pre-M4 catalogs
-- recorded in the last M4 applied row, in every key.
--
-- Design: SIGNOFF2_1D_DB_DESIGN_v2.md section 2.15 and section 5 row M4.
--
-- WHAT CHANGES
--   REVOKE INSERT, UPDATE, DELETE ON public.nutrition_plans FROM authenticated.
--   REVOKE DELETE, TRUNCATE ON public.profiles FROM anon, authenticated
--   (account deletion moves fully to api/delete-account; profile reads and
--   edits keep their grants). Nothing else: owner SELECT for authenticated, the policy
--   "Users manage own nutrition plans", RLS flags, columns, constraints,
--   indexes, triggers and every other role's grants stay exactly as they are
--   (asserted against a catalog snapshot before COMMIT).
--   One ledger row ('M4','applied') holding the pre-M4 catalog of
--   nutrition_plans, which the M4 rollback restores exactly.
--
-- WRITE PATHS AFTERWARDS (checked before and after the change):
--   replace_user_plans_atomic (12-argument wrapper) and engine_a_save_plan,
--   SECURITY DEFINER, owner postgres, EXECUTE for service_role only; the
--   owner-only helper engine_a_save_current_decision runs inside them; and
--   api/delete-account (service_role DELETE). Mobile no longer deletes
--   nutrition_plans directly (Mobile b8ce2c5).
--
-- LOCKS: the ledger first (the only lock this file waits for), then
--   nutrition_plans and profiles ACCESS EXCLUSIVE NOWAIT (both change grants;
--   the checks deparse profiles' policies and foreign keys) and engine_a_control
--   SHARE NOWAIT, held until COMMIT. If any is busy the file fails at once with
--   "could not obtain lock" and changes nothing; run it again.
--   No table is rewritten; no row is changed except the ledger insert.

BEGIN;
SET TRANSACTION READ WRITE;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
SET LOCAL search_path = pg_catalog, public, pg_temp;

LOCK TABLE public.engine_a_migration_events IN EXCLUSIVE MODE;
LOCK TABLE public.nutrition_plans IN ACCESS EXCLUSIVE MODE NOWAIT;
LOCK TABLE public.profiles IN ACCESS EXCLUSIVE MODE NOWAIT;
LOCK TABLE public.engine_a_control IN SHARE MODE NOWAIT;

-- 1. PRECONDITIONS (the PRECHECK set).
DO $guard$
DECLARE
  v text;
BEGIN
  SELECT string_agg(p, '; ' ORDER BY p COLLATE "C") INTO v FROM (
  SELECT 'session: run as postgres on PostgreSQL >= 15 with UTF8'
   WHERE current_user <> 'postgres' OR current_setting('server_encoding') <> 'UTF8'
      OR current_setting('server_version_num')::int < 150000
  UNION ALL
  SELECT 'Engine A control is not off with admission disabled'
   WHERE NOT coalesce((SELECT state = 'off' AND admission_enabled IS FALSE
                         FROM public.engine_a_control WHERE id = 1), false)
  UNION ALL
  -- C1. Body pins, exact signature, single overload, owner, security mode,
  --     pinned search_path (engine_a_table_catalog is used by later checks).
  SELECT 'routine pin, signature, overload, owner, security mode or settings differ: ' || pin.name
    FROM (VALUES
    ('engine_a_table_catalog', 'regclass', 'e9427ea4dbb3ec0a0fc00c0548e25682a61b71fa1281a1eb819dd1c518944147', false, 'search_path=pg_catalog, public'),
    ('engine_a_save_current_decision', 'uuid,uuid,uuid,text,text,date,integer,date,jsonb,jsonb,text,text', 'fec404957c30b671ede2dfbe086a47241d84f1f449f732b30c953c27ae6d5ea0', false, 'search_path=pg_catalog, public'),
    ('engine_a_save_plan', 'uuid,uuid,text,text,text,text,date,integer,date,jsonb,jsonb', '8e905759faa5def101a38cf64d9516fef2b6149fc38b98e9ba9b169bacf0c9c8', true, 'search_path=pg_catalog, public'),
    ('replace_user_plans_atomic', 'uuid,uuid,text,text,date,integer,date,jsonb,jsonb,text,text,uuid', 'e51f0b0bf19fb3d834d9004f557b10aaf5a644c5d0d3b825fae4540591a9f11e', true, 'search_path=public, pg_temp'),
    ('finish_engine_a_workout', 'uuid,timestamp with time zone,text,integer,uuid,text,integer,smallint,jsonb', '0d2bc039ce9ba001488a9cdc472d0fab74030f3e9e5c5dea02bc8a0e5729172c', true, 'search_path=pg_catalog, public'),
    ('finish_strength_workout', 'uuid,timestamp with time zone,text,integer,jsonb,uuid,smallint', '7e4c67c631b34c16db73af82be0da00d857c743de3c8ed9fcc8fe7740195d20e', true, 'search_path=public')
  ) AS pin(name, args, sha, secdef, config)
   WHERE (SELECT count(*) FROM pg_proc f WHERE f.pronamespace = 'public'::regnamespace AND f.proname = pin.name) <> 1
      OR NOT coalesce((SELECT f.proowner = 'postgres'::regrole AND f.prosecdef = pin.secdef
                              AND f.proconfig = ARRAY[pin.config]
                              AND encode(sha256(convert_to(f.prosrc, 'UTF8')), 'hex') = pin.sha
                         FROM pg_proc f
                        WHERE f.oid = to_regprocedure('public.' || pin.name || '(' || pin.args || ')')), false)
  UNION ALL
  SELECT 'engine_a_table_catalog is not STABLE with search_path=pg_catalog, public'
   WHERE NOT coalesce((SELECT f.provolatile = 's' AND f.proconfig = ARRAY['search_path=pg_catalog, public']
                         FROM pg_proc f WHERE f.oid = to_regprocedure('public.engine_a_table_catalog(regclass)')), false)
  UNION ALL
  -- C2. Execution grants of every required entry point, by exact signature.
  SELECT 'EXECUTE grant, overload or settings differ: ' || ex.name
    FROM (VALUES
    ('engine_a_save_plan', 'uuid,uuid,text,text,text,text,date,integer,date,jsonb,jsonb', true, false, false, 'search_path=pg_catalog, public'),
    ('replace_user_plans_atomic', 'uuid,uuid,text,text,date,integer,date,jsonb,jsonb,text,text,uuid', true, false, false, 'search_path=public, pg_temp'),
    ('engine_a_finalize_attempt', 'uuid,uuid', true, false, false, 'search_path=pg_catalog, public'),
    ('engine_a_current_request_digest', 'text,text,text,date,integer,date,jsonb,jsonb,text', true, false, false, 'search_path=pg_catalog, public'),
    ('engine_a_schedule_offer', 'uuid,uuid,uuid,text,integer,smallint[],smallint[],timestamp with time zone', true, false, false, 'search_path=pg_catalog, public'),
    ('engine_a_schedule_confirm', 'uuid,uuid,uuid,text,jsonb,jsonb,text', true, false, false, 'search_path=pg_catalog, public'),
    ('engine_a_schedule_save', 'uuid,uuid,uuid,text,integer,jsonb,jsonb,text', true, false, false, 'search_path=pg_catalog, public'),
    ('finish_engine_a_workout', 'uuid,timestamp with time zone,text,integer,uuid,text,integer,smallint,jsonb', NULL, true, false, 'search_path=pg_catalog, public'),
    ('finish_strength_workout', 'uuid,timestamp with time zone,text,integer,jsonb,uuid,smallint', NULL, true, false, 'search_path=public')
  ) AS ex(name, args, svc, auth, anon, config)
   WHERE to_regprocedure('public.' || ex.name || '(' || ex.args || ')') IS NULL
      OR NOT coalesce((SELECT f.proconfig = ARRAY[ex.config] AND f.proowner = 'postgres'::regrole
                         FROM pg_proc f WHERE f.oid = to_regprocedure('public.' || ex.name || '(' || ex.args || ')')), false)
      OR (SELECT count(*) FROM pg_proc f WHERE f.pronamespace = 'public'::regnamespace AND f.proname = ex.name) <> 1
      OR (ex.svc IS NOT NULL AND has_function_privilege('service_role',
            to_regprocedure('public.' || ex.name || '(' || ex.args || ')'), 'EXECUTE') IS DISTINCT FROM ex.svc)
      OR has_function_privilege('authenticated',
            to_regprocedure('public.' || ex.name || '(' || ex.args || ')'), 'EXECUTE') IS DISTINCT FROM ex.auth
      OR has_function_privilege('anon',
            to_regprocedure('public.' || ex.name || '(' || ex.args || ')'), 'EXECUTE') IS DISTINCT FROM ex.anon
  UNION ALL
  SELECT 'owner-only helper has a grant beyond postgres: ' || f.proname
    FROM pg_proc f
   WHERE f.oid IN (to_regprocedure('public.engine_a_save_current_decision(uuid,uuid,uuid,text,text,date,integer,date,jsonb,jsonb,text,text)'),
                   to_regprocedure('public.engine_a_table_catalog(regclass)'))
     AND f.proacl::text IS DISTINCT FROM '{postgres=X/postgres}'
  UNION ALL
  SELECT 'schema public USAGE missing for ' || r
    FROM unnest(ARRAY['service_role', 'authenticated']) r
   WHERE NOT has_schema_privilege(r, 'public', 'USAGE')
  UNION ALL
  -- C2b. Row access of the server paths under RLS: service_role (account
  --      deletion, api reads) must bypass RLS; the writers run as the table
  --      owner postgres, which RLS does not restrict while FORCE RLS is off
  --      (checked in C7).
  SELECT 'service_role does not have BYPASSRLS (account deletion would delete zero rows under RLS)'
   WHERE NOT coalesce((SELECT rolbypassrls FROM pg_roles WHERE rolname = 'service_role'), false)
  UNION ALL
  -- C3. Direct writers by body text: exactly the three M3 writers.
  SELECT 'nutrition_plans writers by body are not exactly the three M3 writers'
   WHERE (SELECT string_agg(p.pronamespace::regnamespace::text || '.' || p.proname, ', '
                            ORDER BY p.pronamespace::regnamespace::text || '.' || p.proname COLLATE "C")
            FROM pg_proc p
           WHERE p.pronamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
             AND p.prosrc ~* '(insert[[:space:]]+into|update|delete[[:space:]]+from|truncate)[[:space:]]+(only[[:space:]]+)?(public[.])?"?nutrition_plans')
         IS DISTINCT FROM 'public.engine_a_save_current_decision, public.engine_a_save_plan, public.replace_user_plans_atomic'
  UNION ALL
  -- C4. Indirect paths recorded by the catalog: SQL-standard routine bodies
  --     (prosqlbody) and views or rules that reference nutrition_plans.
  SELECT 'a routine body, view or rule depends on nutrition_plans: '
         || CASE WHEN d.classid = 'pg_proc'::regclass THEN d.objid::regprocedure::text
                 ELSE (SELECT r.ev_class::regclass::text FROM pg_rewrite r WHERE r.oid = d.objid) END
    FROM pg_depend d
   WHERE d.refclassid = 'pg_class'::regclass AND d.refobjid = 'public.nutrition_plans'::regclass
     AND d.classid IN ('pg_proc'::regclass, 'pg_rewrite'::regclass)
  UNION ALL
  -- C5. Every SECURITY DEFINER routine (not a trigger function) that any
  --     client principal can execute is on the allowlist, whatever its
  --     owner. Client principals: anon, authenticated and every role
  --     reachable from them through any membership. A wrapper that calls a
  --     writer, directly or through another routine, must itself be such a
  --     routine, so execution through privileged routines is covered.
  SELECT 'client-callable SECURITY DEFINER routines are not exactly the allowlist: '
         || coalesce((SELECT string_agg(p.oid::regprocedure::text, ', ' ORDER BY p.oid::regprocedure::text COLLATE "C")
            FROM pg_proc p
           WHERE p.prosecdef
             AND p.prorettype NOT IN ('trigger'::regtype, 'event_trigger'::regtype)
             AND p.pronamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
             AND EXISTS (SELECT 1 FROM (WITH RECURSIVE reach(oid) AS (
                SELECT oid FROM pg_roles WHERE rolname IN ('anon', 'authenticated')
                UNION
                SELECT m.roleid FROM pg_auth_members m JOIN reach ON m.member = reach.oid)
              SELECT oid FROM reach) c WHERE has_function_privilege(c.oid, p.oid, 'EXECUTE'))), 'none')
   WHERE (SELECT string_agg(p.oid::regprocedure::text, ', ' ORDER BY p.oid::regprocedure::text COLLATE "C")
            FROM pg_proc p
           WHERE p.prosecdef
             AND p.prorettype NOT IN ('trigger'::regtype, 'event_trigger'::regtype)
             AND p.pronamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
             AND EXISTS (SELECT 1 FROM (WITH RECURSIVE reach(oid) AS (
                SELECT oid FROM pg_roles WHERE rolname IN ('anon', 'authenticated')
                UNION
                SELECT m.roleid FROM pg_auth_members m JOIN reach ON m.member = reach.oid)
              SELECT oid FROM reach) c WHERE has_function_privilege(c.oid, p.oid, 'EXECUTE'))) IS DISTINCT FROM 'finish_engine_a_workout(uuid,timestamp with time zone,text,integer,uuid,text,integer,smallint,jsonb), finish_strength_workout(uuid,timestamp with time zone,text,integer,jsonb,uuid,smallint)'
  UNION ALL
  -- C6. Roles reachable from the client session roles through any
  --     membership (SET ROLE or inheritance, any option) cannot write.
  SELECT 'a role reachable from anon or authenticated can write nutrition_plans or call a writer: ' || o.rolname
    FROM (WITH RECURSIVE reach(oid) AS (
            SELECT oid FROM pg_roles WHERE rolname IN ('anon', 'authenticated')
            UNION
            SELECT m.roleid FROM pg_auth_members m JOIN reach ON m.member = reach.oid)
          SELECT oid FROM reach) rr
    JOIN pg_roles o ON o.oid = rr.oid
   WHERE o.rolname NOT IN ('anon', 'authenticated')
     AND ((o.rolsuper
           OR has_table_privilege(o.oid, 'public.nutrition_plans', 'INSERT')
           OR has_table_privilege(o.oid, 'public.nutrition_plans', 'UPDATE')
           OR has_table_privilege(o.oid, 'public.nutrition_plans', 'DELETE')
           OR has_table_privilege(o.oid, 'public.nutrition_plans', 'TRUNCATE')
           OR has_any_column_privilege(o.oid, 'public.nutrition_plans', 'INSERT')
           OR has_any_column_privilege(o.oid, 'public.nutrition_plans', 'UPDATE')) OR o.rolbypassrls
          OR has_function_privilege(o.oid, to_regprocedure('public.engine_a_save_plan(uuid,uuid,text,text,text,text,date,integer,date,jsonb,jsonb)'), 'EXECUTE')
          OR has_function_privilege(o.oid, to_regprocedure('public.replace_user_plans_atomic(uuid,uuid,text,text,date,integer,date,jsonb,jsonb,text,text,uuid)'), 'EXECUTE')
          OR has_function_privilege(o.oid, to_regprocedure('public.engine_a_save_current_decision(uuid,uuid,uuid,text,text,date,integer,date,jsonb,jsonb,text,text)'), 'EXECUTE'))
  UNION ALL
  -- C7. Table shape that both phases share.
  SELECT 'nutrition_plans owner or RLS flags differ'
   WHERE NOT coalesce((SELECT c.relowner = 'postgres'::regrole AND c.relrowsecurity AND NOT c.relforcerowsecurity
                         FROM pg_class c WHERE c.oid = 'public.nutrition_plans'::regclass), false)
  UNION ALL
  SELECT 'a PUBLIC or anon grant, or a column grant, exists on nutrition_plans'
   WHERE EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) a
                  WHERE c.oid = 'public.nutrition_plans'::regclass
                    AND (a.grantee = 0 OR a.grantee = 'anon'::regrole))
      OR EXISTS (SELECT 1 FROM pg_attribute t
                  WHERE t.attrelid = 'public.nutrition_plans'::regclass AND t.attnum > 0
                    AND NOT t.attisdropped AND t.attacl IS NOT NULL)
  UNION ALL
  -- C8. Cross-table paths. (a) No SECURITY DEFINER trigger function is
  --     attached to any relation that a client principal can write (table
  --     or column INSERT, UPDATE, DELETE, TRUNCATE): such a trigger would
  --     run privileged code on a client write without any EXECUTE check.
  --     Invoker trigger functions run as the client, so C2 and C6 cover them.
  --     Supabase-managed exemption (auth, storage, realtime): an object
  --     there is exempt only when its owner is not a superuser, has no
  --     BYPASSRLS, is not postgres, cannot write nutrition_plans, cannot
  --     delete or truncate profiles and cannot execute the three writers.
  --     Such code runs as that owner, and PostgreSQL refuses SET ROLE inside
  --     SECURITY DEFINER functions and referential actions, so the owner's
  --     memberships give it nothing more.
  SELECT 'SECURITY DEFINER trigger on a client-writable relation: '
         || t.tgrelid::regclass::text || '.' || t.tgname || ' -> ' || f.oid::regprocedure::text
    FROM pg_trigger t JOIN pg_proc f ON f.oid = t.tgfoid
   WHERE NOT t.tgisinternal AND f.prosecdef
     AND NOT ((SELECT r.relnamespace FROM pg_class r WHERE r.oid = t.tgrelid) IN (SELECT n.oid FROM pg_namespace n WHERE n.nspname IN ('auth', 'storage', 'realtime'))
              AND f.pronamespace IN (SELECT n.oid FROM pg_namespace n WHERE n.nspname IN ('auth', 'storage', 'realtime')) AND EXISTS (SELECT 1 FROM pg_roles o WHERE o.oid = f.proowner
                        AND NOT o.rolsuper AND NOT o.rolbypassrls AND o.rolname <> 'postgres'
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'INSERT')
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'UPDATE')
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'DELETE')
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'TRUNCATE')
                        AND NOT has_any_column_privilege(o.oid, 'public.nutrition_plans', 'INSERT')
                        AND NOT has_any_column_privilege(o.oid, 'public.nutrition_plans', 'UPDATE')
                        AND NOT has_table_privilege(o.oid, 'public.profiles', 'DELETE')
                        AND NOT has_table_privilege(o.oid, 'public.profiles', 'TRUNCATE')
                        AND NOT has_function_privilege(o.oid, to_regprocedure('public.engine_a_save_plan(uuid,uuid,text,text,text,text,date,integer,date,jsonb,jsonb)'), 'EXECUTE')
                        AND NOT has_function_privilege(o.oid, to_regprocedure('public.replace_user_plans_atomic(uuid,uuid,text,text,date,integer,date,jsonb,jsonb,text,text,uuid)'), 'EXECUTE')
                        AND NOT has_function_privilege(o.oid, to_regprocedure('public.engine_a_save_current_decision(uuid,uuid,uuid,text,text,date,integer,date,jsonb,jsonb,text,text)'), 'EXECUTE')))
     AND EXISTS (SELECT 1 FROM (WITH RECURSIVE reach(oid) AS (
                SELECT oid FROM pg_roles WHERE rolname IN ('anon', 'authenticated')
                UNION
                SELECT m.roleid FROM pg_auth_members m JOIN reach ON m.member = reach.oid)
              SELECT oid FROM reach) c
                  WHERE has_table_privilege(c.oid, t.tgrelid, 'INSERT')
                     OR has_table_privilege(c.oid, t.tgrelid, 'UPDATE')
                     OR has_table_privilege(c.oid, t.tgrelid, 'DELETE')
                     OR has_table_privilege(c.oid, t.tgrelid, 'TRUNCATE')
                     OR has_any_column_privilege(c.oid, t.tgrelid, 'INSERT')
                     OR has_any_column_privilege(c.oid, t.tgrelid, 'UPDATE'))
  UNION ALL
  --     (b) Foreign keys. Referential actions run as the table owner. The
  --     only one allowed is the recorded account-deletion cascade:
  --     nutrition_plans.user_id -> profiles ON DELETE CASCADE, ON UPDATE NO
  --     ACTION. A client deleting its own profiles row (policy
  --     profiles_delete_own) used to delete its own nutrition rows; M4 also
  --     revokes client DELETE and TRUNCATE on profiles, so after M4 this
  --     cascade runs only from trusted paths (api/delete-account, auth user
  --     deletion). Nothing can insert or update nutrition_plans through a
  --     foreign key.
  SELECT 'foreign keys on nutrition_plans differ from the recorded cascade: '
         || coalesce((SELECT string_agg(k.conname || ':' || k.conrelid::regclass::text || ':' || pg_get_constraintdef(k.oid)
                            || ':' || k.confdeltype::text || k.confupdtype::text || ':' || k.convalidated::text,
                            ', ' ORDER BY k.conname COLLATE "C")
            FROM pg_constraint k
           WHERE k.contype = 'f' AND (k.conrelid = 'public.nutrition_plans'::regclass
                                      OR k.confrelid = 'public.nutrition_plans'::regclass)), 'none')
   WHERE (SELECT string_agg(k.conname || ':' || k.conrelid::regclass::text || ':' || pg_get_constraintdef(k.oid)
                            || ':' || k.confdeltype::text || k.confupdtype::text || ':' || k.convalidated::text,
                            ', ' ORDER BY k.conname COLLATE "C")
            FROM pg_constraint k
           WHERE k.contype = 'f' AND (k.conrelid = 'public.nutrition_plans'::regclass
                                      OR k.confrelid = 'public.nutrition_plans'::regclass)) IS DISTINCT FROM 'nutrition_plans_user_id_fkey:nutrition_plans:FOREIGN KEY (user_id) REFERENCES profiles(id) ON DELETE CASCADE:ca:true'
  UNION ALL
  --     (d) No user trigger of any kind on nutrition_plans. A cascade
  --     deletes nutrition rows as the table owner, so even an invoker
  --     trigger there would run with the owner's rights.
  SELECT 'user trigger on nutrition_plans: ' || t.tgname
    FROM pg_trigger t
   WHERE t.tgrelid = 'public.nutrition_plans'::regclass AND NOT t.tgisinternal
  UNION ALL
  -- C9. Closed client surface (structural, holds for any production table
  --     set). A client can only (1) run DML on relations it holds privileges
  --     on, (2) execute routines (C2, C5), (3) assume roles (below). With
  --     C1-C9 every effect of (1)-(3) on nutrition_plans is accounted for.
  --     (a) The client principals are exactly anon and authenticated (no
  --     role reachable through any membership), neither is a superuser or
  --     has BYPASSRLS, and neither owns profiles or nutrition_plans.
  SELECT 'client principals are not exactly anon and authenticated without SUPERUSER or BYPASSRLS: '
         || coalesce((SELECT string_agg(o.rolname || CASE WHEN o.rolsuper THEN ' (superuser)' ELSE '' END
                                        || CASE WHEN o.rolbypassrls THEN ' (bypassrls)' ELSE '' END,
                                        ', ' ORDER BY o.rolname COLLATE "C")
                        FROM (WITH RECURSIVE reach(oid) AS (
                SELECT oid FROM pg_roles WHERE rolname IN ('anon', 'authenticated')
                UNION
                SELECT m.roleid FROM pg_auth_members m JOIN reach ON m.member = reach.oid)
              SELECT oid FROM reach) rr JOIN pg_roles o ON o.oid = rr.oid), 'none')
   WHERE (SELECT string_agg(o.rolname, ',' ORDER BY o.rolname COLLATE "C") FROM (WITH RECURSIVE reach(oid) AS (
                SELECT oid FROM pg_roles WHERE rolname IN ('anon', 'authenticated')
                UNION
                SELECT m.roleid FROM pg_auth_members m JOIN reach ON m.member = reach.oid)
              SELECT oid FROM reach) rr JOIN pg_roles o ON o.oid = rr.oid)
         IS DISTINCT FROM 'anon,authenticated'
      OR EXISTS (SELECT 1 FROM pg_roles o WHERE o.rolname IN ('anon', 'authenticated') AND (o.rolsuper OR o.rolbypassrls))
      OR EXISTS (SELECT 1 FROM pg_class c JOIN pg_roles o ON o.oid = c.relowner
                  WHERE c.oid IN ('public.profiles'::regclass, 'public.nutrition_plans'::regclass)
                    AND o.rolname IN ('anon', 'authenticated'))
  UNION ALL
  --     (b) Every relation a client can write is a plain table: no view,
  --     materialized view, foreign or partitioned table (a view would act
  --     with its owner's rights).
  SELECT 'client-writable relation is not a plain table: ' || c.oid::regclass::text || ' (' || c.relkind::text || ')'
    FROM pg_class c WHERE c.oid IN (SELECT c.oid FROM pg_class c
          WHERE c.relnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
            AND EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated']) r
                         WHERE has_table_privilege(r, c.oid, 'INSERT') OR has_table_privilege(r, c.oid, 'UPDATE')
                            OR has_table_privilege(r, c.oid, 'DELETE') OR has_table_privilege(r, c.oid, 'TRUNCATE')
                            OR has_any_column_privilege(r, c.oid, 'INSERT') OR has_any_column_privilege(r, c.oid, 'UPDATE'))) AND c.relkind <> 'r'
     AND NOT (c.relnamespace IN (SELECT n.oid FROM pg_namespace n WHERE n.nspname IN ('auth', 'storage', 'realtime')) AND EXISTS (SELECT 1 FROM pg_roles o WHERE o.oid = c.relowner
                        AND NOT o.rolsuper AND NOT o.rolbypassrls AND o.rolname <> 'postgres'
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'INSERT')
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'UPDATE')
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'DELETE')
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'TRUNCATE')
                        AND NOT has_any_column_privilege(o.oid, 'public.nutrition_plans', 'INSERT')
                        AND NOT has_any_column_privilege(o.oid, 'public.nutrition_plans', 'UPDATE')
                        AND NOT has_table_privilege(o.oid, 'public.profiles', 'DELETE')
                        AND NOT has_table_privilege(o.oid, 'public.profiles', 'TRUNCATE')
                        AND NOT has_function_privilege(o.oid, to_regprocedure('public.engine_a_save_plan(uuid,uuid,text,text,text,text,date,integer,date,jsonb,jsonb)'), 'EXECUTE')
                        AND NOT has_function_privilege(o.oid, to_regprocedure('public.replace_user_plans_atomic(uuid,uuid,text,text,date,integer,date,jsonb,jsonb,text,text,uuid)'), 'EXECUTE')
                        AND NOT has_function_privilege(o.oid, to_regprocedure('public.engine_a_save_current_decision(uuid,uuid,uuid,text,text,date,integer,date,jsonb,jsonb,text,text)'), 'EXECUTE')))
  UNION ALL
  --     (c) No inheritance or partitioning involving nutrition_plans,
  --     profiles or any client-writable relation.
  SELECT 'inheritance involves a protected or client-writable relation: '
         || i.inhrelid::regclass::text || ' -> ' || i.inhparent::regclass::text
    FROM pg_inherits i
   WHERE (i.inhrelid IN (SELECT c.oid FROM pg_class c
          WHERE c.relnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
            AND EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated']) r
                         WHERE has_table_privilege(r, c.oid, 'INSERT') OR has_table_privilege(r, c.oid, 'UPDATE')
                            OR has_table_privilege(r, c.oid, 'DELETE') OR has_table_privilege(r, c.oid, 'TRUNCATE')
                            OR has_any_column_privilege(r, c.oid, 'INSERT') OR has_any_column_privilege(r, c.oid, 'UPDATE'))) OR i.inhparent IN (SELECT c.oid FROM pg_class c
          WHERE c.relnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
            AND EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated']) r
                         WHERE has_table_privilege(r, c.oid, 'INSERT') OR has_table_privilege(r, c.oid, 'UPDATE')
                            OR has_table_privilege(r, c.oid, 'DELETE') OR has_table_privilege(r, c.oid, 'TRUNCATE')
                            OR has_any_column_privilege(r, c.oid, 'INSERT') OR has_any_column_privilege(r, c.oid, 'UPDATE')))
          OR i.inhrelid IN ('public.profiles'::regclass, 'public.nutrition_plans'::regclass)
          OR i.inhparent IN ('public.profiles'::regclass, 'public.nutrition_plans'::regclass))
     AND NOT (EXISTS (SELECT 1 FROM pg_class pc WHERE pc.oid = i.inhparent AND pc.relnamespace IN (SELECT n.oid FROM pg_namespace n WHERE n.nspname IN ('auth', 'storage', 'realtime')) AND EXISTS (SELECT 1 FROM pg_roles o WHERE o.oid = pc.relowner
                        AND NOT o.rolsuper AND NOT o.rolbypassrls AND o.rolname <> 'postgres'
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'INSERT')
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'UPDATE')
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'DELETE')
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'TRUNCATE')
                        AND NOT has_any_column_privilege(o.oid, 'public.nutrition_plans', 'INSERT')
                        AND NOT has_any_column_privilege(o.oid, 'public.nutrition_plans', 'UPDATE')
                        AND NOT has_table_privilege(o.oid, 'public.profiles', 'DELETE')
                        AND NOT has_table_privilege(o.oid, 'public.profiles', 'TRUNCATE')
                        AND NOT has_function_privilege(o.oid, to_regprocedure('public.engine_a_save_plan(uuid,uuid,text,text,text,text,date,integer,date,jsonb,jsonb)'), 'EXECUTE')
                        AND NOT has_function_privilege(o.oid, to_regprocedure('public.replace_user_plans_atomic(uuid,uuid,text,text,date,integer,date,jsonb,jsonb,text,text,uuid)'), 'EXECUTE')
                        AND NOT has_function_privilege(o.oid, to_regprocedure('public.engine_a_save_current_decision(uuid,uuid,uuid,text,text,date,integer,date,jsonb,jsonb,text,text)'), 'EXECUTE')))
              AND EXISTS (SELECT 1 FROM pg_class cc WHERE cc.oid = i.inhrelid AND cc.relnamespace IN (SELECT n.oid FROM pg_namespace n WHERE n.nspname IN ('auth', 'storage', 'realtime')))
              -- A partition of a managed table: clients reach it only through
              -- the parent (no direct grant), and it adds nothing that would
              -- run with another role's rights (no own trigger, no rule, no
              -- SECURITY DEFINER routine in its expressions). Its owner is
              -- then irrelevant: a routed row runs nothing as that owner.
              AND NOT EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated']) r
                               WHERE has_table_privilege(r, i.inhrelid, 'INSERT') OR has_table_privilege(r, i.inhrelid, 'UPDATE')
                                  OR has_table_privilege(r, i.inhrelid, 'DELETE') OR has_table_privilege(r, i.inhrelid, 'TRUNCATE')
                                  OR has_any_column_privilege(r, i.inhrelid, 'INSERT') OR has_any_column_privilege(r, i.inhrelid, 'UPDATE'))
              AND NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = i.inhrelid AND NOT t.tgisinternal AND t.tgparentid = 0)
              AND NOT EXISTS (SELECT 1 FROM pg_rewrite rw WHERE rw.ev_class = i.inhrelid AND rw.rulename <> '_RETURN')
              AND NOT EXISTS (SELECT 1 FROM pg_depend d JOIN pg_proc f ON f.oid = d.refobjid
                               WHERE d.refclassid = 'pg_proc'::regclass AND f.prosecdef
                                 AND ((d.classid = 'pg_attrdef'::regclass AND d.objid IN (SELECT ad.oid FROM pg_attrdef ad WHERE ad.adrelid = i.inhrelid))
                                   OR (d.classid = 'pg_constraint'::regclass AND d.objid IN (SELECT k.oid FROM pg_constraint k WHERE k.conrelid = i.inhrelid))
                                   OR (d.classid = 'pg_class'::regclass AND d.objid IN (SELECT x.indexrelid FROM pg_index x WHERE x.indrelid = i.inhrelid)))))
  UNION ALL
  --     (d) No rewrite rule (other than a view's _RETURN) on nutrition_plans,
  --     profiles or any client-writable relation.
  SELECT 'rewrite rule on a protected or client-writable relation: ' || r.ev_class::regclass::text || '.' || r.rulename
    FROM pg_rewrite r
   WHERE r.rulename <> '_RETURN'
     AND (r.ev_class IN (SELECT c.oid FROM pg_class c
          WHERE c.relnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
            AND EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated']) r
                         WHERE has_table_privilege(r, c.oid, 'INSERT') OR has_table_privilege(r, c.oid, 'UPDATE')
                            OR has_table_privilege(r, c.oid, 'DELETE') OR has_table_privilege(r, c.oid, 'TRUNCATE')
                            OR has_any_column_privilege(r, c.oid, 'INSERT') OR has_any_column_privilege(r, c.oid, 'UPDATE'))) OR r.ev_class IN ('public.profiles'::regclass, 'public.nutrition_plans'::regclass))

  UNION ALL
  -- C11. Privileged writes made by the two allowlisted finish RPCs (they run
  --      as postgres). Their pinned bodies write exactly profiles (UPDATE),
  --      workout_logs, weekly_snapshots (INSERT ... ON CONFLICT DO UPDATE)
  --      and exercise_personal_records (INSERT); they delete nothing. Any
  --      trigger on those tables runs as postgres when a finish RPC writes.
  --      (a) The user triggers on those four tables are exactly the five
  --      reviewed row-local triggers (they only check or fill NEW; no DML,
  --      no dynamic SQL), with these functions, event bits and states.
  SELECT 'triggers on tables written by the finish RPCs differ from the reviewed set: '
         || coalesce((SELECT string_agg(t.tgrelid::regclass::text || '.' || t.tgname || ':' || t.tgfoid::regprocedure::text
                            || ':' || t.tgtype::text || ':' || t.tgenabled::text
                            || ':when=' || (t.tgqual IS NOT NULL)::text || ':args=' || t.tgnargs::text, ', '
                            ORDER BY t.tgrelid::regclass::text || '.' || t.tgname COLLATE "C")
            FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgrelid IN ('public.profiles'::regclass, 'public.weekly_snapshots'::regclass, 'public.workout_logs'::regclass, 'public.exercise_personal_records'::regclass)), 'none')
   WHERE (SELECT string_agg(t.tgrelid::regclass::text || '.' || t.tgname || ':' || t.tgfoid::regprocedure::text
                            || ':' || t.tgtype::text || ':' || t.tgenabled::text
                            || ':when=' || (t.tgqual IS NOT NULL)::text || ':args=' || t.tgnargs::text, ', '
                            ORDER BY t.tgrelid::regclass::text || '.' || t.tgname COLLATE "C")
            FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgrelid IN ('public.profiles'::regclass, 'public.weekly_snapshots'::regclass, 'public.workout_logs'::regclass, 'public.exercise_personal_records'::regclass)) IS DISTINCT FROM 'profiles.trg_protect_onboarding_completed_latch:protect_onboarding_completed_latch():19:O:when=false:args=0, profiles.trg_protect_profile_billing:protect_profile_billing_columns():19:O:when=false:args=0, profiles.trg_set_profile_safety_fingerprint:set_profile_safety_fingerprint():23:O:when=false:args=0, profiles.trg_zz_profile_planning_revision:engine_a_set_planning_revision():23:O:when=false:args=0, workout_logs.engine_a_log_identity_guard:engine_a_log_identity_guard():23:O:when=false:args=0'
  UNION ALL
  --      (b) Every routine those triggers and the finish RPCs call, directly
  --      or transitively, is pinned (body sha256, exact signature, single
  --      overload, invoker, volatility, settings, owner postgres).
  SELECT 'routine reached from the finish RPCs differs from its pin: ' || pp.name
    FROM (VALUES
    ('engine_a_finish_sets_problem', 'jsonb,jsonb', '081e9b7b2df8d8bc3730d92c2b12f72c80d365dc5c4dc1a8e55549c977ce9b61', 's', 'search_path=pg_catalog, public'),
    ('engine_a_log_identity_guard', '', 'd2639a12e6075963774c2a71f7ae097d6949523b1d8327a09dfc936c8c12c2a1', 'v', 'search_path=pg_catalog, public'),
    ('engine_a_planning_digests_v1', 'integer,text,text,text,text,integer,integer,text,text[],text,text,text', '481f9a421b1139da236433fbbe37484feeb9f0874f0cd9e1ad165e6a03668306', 'i', 'search_path=pg_catalog'),
    ('engine_a_planning_revision_v1', 'jsonb', '6af6a568d49755044425cdca5f693d68e3979d593e139cb741c357b2d8257bb0', 'i', 'search_path=pg_catalog'),
    ('engine_a_set_planning_revision', '', '26ade24015119e6d8aea4fc226ab719ce85e346e5df770859bd21f280ebfb9b5', 'v', 'search_path=pg_catalog, public'),
    ('engine_a_utf8', 'text', '2ebff47fd44cdad275f1eec3e7d1a73a764f19f488cbc5ad40a5048c93445d41', 'i', 'search_path=pg_catalog'),
    ('engine_a_writer_locks', '', '01cc0b3dd172b470a8c82b78cffb2638a49a89c4fb47f78ddceaa8f5489682b5', 'v', 'search_path=pg_catalog, public'),
    ('profile_safety_fingerprint', 'text,text[],text,text,text', 'a3dad6048240a57de32320c26a6fb33b5ad41e12bbe80e97d99bcd08920ab69d', 'i', 'search_path=pg_catalog'),
    ('protect_onboarding_completed_latch', '', '3f36eb126d39837f996c3e48250fb6407a5c7deab1137619c031e857090fce8f', 'v', NULL),
    ('protect_profile_billing_columns', '', '7d7bf2b5e83983f9871856b1826adc88be34b2897d4d6d7fb3ebd06839d0d08f', 'v', NULL),
    ('set_profile_safety_fingerprint', '', '2e0cf256af950263540cd1f7b86878badf99ca3037ce994fd43e4128ede34da2', 'v', 'search_path=pg_catalog, public')
  ) AS pp(name, args, sha, vol, config)
   WHERE (SELECT count(*) FROM pg_proc f WHERE f.pronamespace = 'public'::regnamespace AND f.proname = pp.name) <> 1
      OR NOT coalesce((SELECT f.proowner = 'postgres'::regrole AND NOT f.prosecdef AND f.provolatile::text = pp.vol
                              AND f.proconfig IS NOT DISTINCT FROM CASE WHEN pp.config IS NULL THEN NULL ELSE ARRAY[pp.config] END
                              AND encode(sha256(convert_to(f.prosrc, 'UTF8')), 'hex') = pp.sha
                         FROM pg_proc f WHERE f.oid = to_regprocedure('public.' || pp.name || '(' || pp.args || ')')), false)
  UNION ALL
  --      (c) No rewrite rule on those four tables.
  SELECT 'rewrite rule on a table written by the finish RPCs: ' || r.ev_class::regclass::text || '.' || r.rulename
    FROM pg_rewrite r WHERE r.ev_class IN ('public.profiles'::regclass, 'public.weekly_snapshots'::regclass, 'public.workout_logs'::regclass, 'public.exercise_personal_records'::regclass)
  UNION ALL
  --      (e) Executable expressions on those tables run as postgres on a
  --      finish write: trigger WHEN predicates, column DEFAULTs and
  --      generated columns, CHECK and other constraints, index expressions.
  --      Every non-system routine they reference (pg_depend) must be one of
  --      the pinned routines of (b), the trigger rows of (a) must have no
  --      WHEN predicate and no arguments, and no user-defined operator or
  --      cast may be referenced.
  SELECT 'expression on a table written by the finish RPCs references an unpinned routine, operator, cast or a non-built-in type (domain coercion): '
         || d.classid::regclass::text || ' -> ' || d.refclassid::regclass::text || ' ' || d.refobjid::text
    FROM pg_depend d
   WHERE ((d.classid = 'pg_attrdef'::regclass AND d.objid IN (SELECT ad.oid FROM pg_attrdef ad WHERE ad.adrelid IN ('public.profiles'::regclass, 'public.weekly_snapshots'::regclass, 'public.workout_logs'::regclass, 'public.exercise_personal_records'::regclass)))
       OR (d.classid = 'pg_constraint'::regclass AND d.objid IN (SELECT k.oid FROM pg_constraint k WHERE k.conrelid IN ('public.profiles'::regclass, 'public.weekly_snapshots'::regclass, 'public.workout_logs'::regclass, 'public.exercise_personal_records'::regclass)))
       OR (d.classid = 'pg_trigger'::regclass AND d.objid IN (SELECT t.oid FROM pg_trigger t WHERE t.tgrelid IN ('public.profiles'::regclass, 'public.weekly_snapshots'::regclass, 'public.workout_logs'::regclass, 'public.exercise_personal_records'::regclass)))
       OR (d.classid = 'pg_class'::regclass AND d.objid IN (SELECT i.indexrelid FROM pg_index i WHERE i.indrelid IN ('public.profiles'::regclass, 'public.weekly_snapshots'::regclass, 'public.workout_logs'::regclass, 'public.exercise_personal_records'::regclass))))
     AND ((d.refclassid = 'pg_proc'::regclass
           AND (SELECT f.pronamespace FROM pg_proc f WHERE f.oid = d.refobjid) <> 'pg_catalog'::regnamespace
           AND d.refobjid <> ALL (ARRAY[to_regprocedure('public.engine_a_finish_sets_problem(jsonb,jsonb)')::oid, to_regprocedure('public.engine_a_log_identity_guard()')::oid, to_regprocedure('public.engine_a_planning_digests_v1(integer,text,text,text,text,integer,integer,text,text[],text,text,text)')::oid, to_regprocedure('public.engine_a_planning_revision_v1(jsonb)')::oid, to_regprocedure('public.engine_a_set_planning_revision()')::oid, to_regprocedure('public.engine_a_utf8(text)')::oid, to_regprocedure('public.engine_a_writer_locks()')::oid, to_regprocedure('public.profile_safety_fingerprint(text,text[],text,text,text)')::oid, to_regprocedure('public.protect_onboarding_completed_latch()')::oid, to_regprocedure('public.protect_profile_billing_columns()')::oid, to_regprocedure('public.set_profile_safety_fingerprint()')::oid]))
       OR (d.refclassid = 'pg_operator'::regclass
           AND (SELECT o.oprnamespace FROM pg_operator o WHERE o.oid = d.refobjid) <> 'pg_catalog'::regnamespace)
       OR (d.refclassid = 'pg_cast'::regclass AND d.refobjid >= 16384)
       OR (d.refclassid = 'pg_type'::regclass
           AND NOT coalesce((SELECT ty.typtype = 'e' OR (ty.typtype = 'b' AND ty.typnamespace = 'pg_catalog'::regnamespace)
                               FROM pg_type ty WHERE ty.oid = d.refobjid), false)))
  UNION ALL
  --      (f) Column types of those tables are built-in base types or enums
  --      (no domain with its own CHECK, no user-defined base or composite
  --      type with its own I/O routines).
  SELECT 'column of a table written by the finish RPCs has a non-built-in type: '
         || a.attrelid::regclass::text || '.' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod)
    FROM pg_attribute a JOIN pg_type ty ON ty.oid = a.atttypid
   WHERE a.attrelid IN ('public.profiles'::regclass, 'public.weekly_snapshots'::regclass, 'public.workout_logs'::regclass, 'public.exercise_personal_records'::regclass) AND a.attnum > 0 AND NOT a.attisdropped
     AND NOT (ty.typtype = 'e' OR (ty.typtype = 'b' AND ty.typnamespace = 'pg_catalog'::regnamespace))
  UNION ALL
  --      (g) Those tables are plain tables, neither partitioned nor
  --      partitions, with no inheritance parent or child (a finish INSERT
  --      can never route into a relation whose triggers escape (a)).
  SELECT 'a table written by the finish RPCs is partitioned, a partition, or in an inheritance tree: ' || c.oid::regclass::text
    FROM pg_class c
   WHERE c.oid IN ('public.profiles'::regclass, 'public.weekly_snapshots'::regclass, 'public.workout_logs'::regclass, 'public.exercise_personal_records'::regclass)
     AND (c.relkind <> 'r' OR c.relispartition OR c.relhassubclass
          OR EXISTS (SELECT 1 FROM pg_inherits i WHERE i.inhrelid = c.oid OR i.inhparent = c.oid))
  UNION ALL
  -- C12. Index support routines. PostgreSQL calls operator-class support
  --      functions without an EXECUTE check. Every index on a
  --      client-writable relation or on a finish-written table uses only
  --      built-in operator classes.
  SELECT 'index uses a non-built-in operator class: ' || i.indexrelid::regclass::text || ' (' || o.opcname || ')'
    FROM pg_index i CROSS JOIN LATERAL unnest(i.indclass::oid[]) oc(oid) JOIN pg_opclass o ON o.oid = oc.oid
   WHERE (i.indrelid IN (SELECT c.oid FROM pg_class c
            WHERE c.relnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
              AND EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated']) r
                           WHERE has_table_privilege(r, c.oid, 'INSERT') OR has_table_privilege(r, c.oid, 'UPDATE')
                              OR has_table_privilege(r, c.oid, 'DELETE') OR has_table_privilege(r, c.oid, 'TRUNCATE')
                              OR has_any_column_privilege(r, c.oid, 'INSERT') OR has_any_column_privilege(r, c.oid, 'UPDATE'))) OR i.indrelid IN ('public.profiles'::regclass, 'public.weekly_snapshots'::regclass, 'public.workout_logs'::regclass, 'public.exercise_personal_records'::regclass))
     AND o.opcnamespace <> 'pg_catalog'::regnamespace
  UNION ALL
  -- C13. Expressions on client-writable relations (DEFAULTs, generated
  --      columns, CHECK and other constraints, index expressions, trigger
  --      WHEN) run as the client, except that a SECURITY DEFINER routine
  --      would run as its owner. None of them may reference one.
  SELECT 'expression on a client-writable relation references a SECURITY DEFINER routine: ' || f.oid::regprocedure::text
    FROM pg_depend d JOIN pg_proc f ON f.oid = d.refobjid
   WHERE d.refclassid = 'pg_proc'::regclass AND f.prosecdef
     AND NOT (f.pronamespace IN (SELECT n.oid FROM pg_namespace n WHERE n.nspname IN ('auth', 'storage', 'realtime')) AND EXISTS (SELECT 1 FROM pg_roles o WHERE o.oid = f.proowner
                        AND NOT o.rolsuper AND NOT o.rolbypassrls AND o.rolname <> 'postgres'
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'INSERT')
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'UPDATE')
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'DELETE')
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'TRUNCATE')
                        AND NOT has_any_column_privilege(o.oid, 'public.nutrition_plans', 'INSERT')
                        AND NOT has_any_column_privilege(o.oid, 'public.nutrition_plans', 'UPDATE')
                        AND NOT has_table_privilege(o.oid, 'public.profiles', 'DELETE')
                        AND NOT has_table_privilege(o.oid, 'public.profiles', 'TRUNCATE')
                        AND NOT has_function_privilege(o.oid, to_regprocedure('public.engine_a_save_plan(uuid,uuid,text,text,text,text,date,integer,date,jsonb,jsonb)'), 'EXECUTE')
                        AND NOT has_function_privilege(o.oid, to_regprocedure('public.replace_user_plans_atomic(uuid,uuid,text,text,date,integer,date,jsonb,jsonb,text,text,uuid)'), 'EXECUTE')
                        AND NOT has_function_privilege(o.oid, to_regprocedure('public.engine_a_save_current_decision(uuid,uuid,uuid,text,text,date,integer,date,jsonb,jsonb,text,text)'), 'EXECUTE')))
     AND ((d.classid = 'pg_attrdef'::regclass AND d.objid IN (SELECT ad.oid FROM pg_attrdef ad WHERE ad.adrelid IN (SELECT c.oid FROM pg_class c
            WHERE c.relnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
              AND EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated']) r
                           WHERE has_table_privilege(r, c.oid, 'INSERT') OR has_table_privilege(r, c.oid, 'UPDATE')
                              OR has_table_privilege(r, c.oid, 'DELETE') OR has_table_privilege(r, c.oid, 'TRUNCATE')
                              OR has_any_column_privilege(r, c.oid, 'INSERT') OR has_any_column_privilege(r, c.oid, 'UPDATE')))))
       OR (d.classid = 'pg_constraint'::regclass AND d.objid IN (SELECT k.oid FROM pg_constraint k WHERE k.conrelid IN (SELECT c.oid FROM pg_class c
            WHERE c.relnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
              AND EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated']) r
                           WHERE has_table_privilege(r, c.oid, 'INSERT') OR has_table_privilege(r, c.oid, 'UPDATE')
                              OR has_table_privilege(r, c.oid, 'DELETE') OR has_table_privilege(r, c.oid, 'TRUNCATE')
                              OR has_any_column_privilege(r, c.oid, 'INSERT') OR has_any_column_privilege(r, c.oid, 'UPDATE')))))
       OR (d.classid = 'pg_trigger'::regclass AND d.objid IN (SELECT t.oid FROM pg_trigger t WHERE t.tgrelid IN (SELECT c.oid FROM pg_class c
            WHERE c.relnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
              AND EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated']) r
                           WHERE has_table_privilege(r, c.oid, 'INSERT') OR has_table_privilege(r, c.oid, 'UPDATE')
                              OR has_table_privilege(r, c.oid, 'DELETE') OR has_table_privilege(r, c.oid, 'TRUNCATE')
                              OR has_any_column_privilege(r, c.oid, 'INSERT') OR has_any_column_privilege(r, c.oid, 'UPDATE')))))
       OR (d.classid = 'pg_class'::regclass AND d.objid IN (SELECT i.indexrelid FROM pg_index i WHERE i.indrelid IN (SELECT c.oid FROM pg_class c
            WHERE c.relnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
              AND EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated']) r
                           WHERE has_table_privilege(r, c.oid, 'INSERT') OR has_table_privilege(r, c.oid, 'UPDATE')
                              OR has_table_privilege(r, c.oid, 'DELETE') OR has_table_privilege(r, c.oid, 'TRUNCATE')
                              OR has_any_column_privilege(r, c.oid, 'INSERT') OR has_any_column_privilege(r, c.oid, 'UPDATE'))))))
  UNION ALL
  -- C14. Catalog hooks that PostgreSQL calls without a per-call EXECUTE
  --      check, on any relation, for writes and reads alike (direct,
  --      through views or through RPCs): index and operator-family support
  --      routines, operator implementations and estimators, type I/O,
  --      casts, aggregate support, range support, conversions, language
  --      handlers, text search parsers and templates, planner support
  --      functions. Database-wide, none of them may be SECURITY DEFINER, so
  --      every such call runs with the caller's own rights.
  SELECT 'SECURITY DEFINER routine used as a catalog hook (called without an EXECUTE check): '
         || x.hook || ' -> ' || f.oid::regprocedure::text
    FROM (SELECT h.hook, h.fn FROM (
          SELECT 'index support ' || p.amprocfamily::text AS hook, p.amproc::oid AS fn FROM pg_amproc p
UNION ALL SELECT 'operator ' || o.oprname, o.oprcode::oid FROM pg_operator o
UNION ALL SELECT 'operator restrict ' || o.oprname, o.oprrest::oid FROM pg_operator o
UNION ALL SELECT 'operator join ' || o.oprname, o.oprjoin::oid FROM pg_operator o
UNION ALL SELECT 'type input ' || t.typname, t.typinput::oid FROM pg_type t
UNION ALL SELECT 'type output ' || t.typname, t.typoutput::oid FROM pg_type t
UNION ALL SELECT 'type receive ' || t.typname, t.typreceive::oid FROM pg_type t
UNION ALL SELECT 'type send ' || t.typname, t.typsend::oid FROM pg_type t
UNION ALL SELECT 'type modin ' || t.typname, t.typmodin::oid FROM pg_type t
UNION ALL SELECT 'type modout ' || t.typname, t.typmodout::oid FROM pg_type t
UNION ALL SELECT 'type analyze ' || t.typname, t.typanalyze::oid FROM pg_type t
UNION ALL SELECT 'type subscript ' || t.typname, t.typsubscript::oid FROM pg_type t
UNION ALL SELECT 'cast ' || c.oid::text, c.castfunc FROM pg_cast c
UNION ALL SELECT 'aggregate ' || a.aggfnoid::text, f FROM pg_aggregate a,
            unnest(ARRAY[a.aggtransfn::oid, a.aggfinalfn::oid, a.aggcombinefn::oid, a.aggserialfn::oid,
                         a.aggdeserialfn::oid, a.aggmtransfn::oid, a.aggminvtransfn::oid, a.aggmfinalfn::oid]) f
UNION ALL SELECT 'range ' || r.rngtypid::text, f FROM pg_range r, unnest(ARRAY[r.rngcanonical::oid, r.rngsubdiff::oid]) f
UNION ALL SELECT 'conversion ' || v.conname, v.conproc::oid FROM pg_conversion v
UNION ALL SELECT 'language ' || l.lanname, f FROM pg_language l, unnest(ARRAY[l.lanplcallfoid, l.laninline, l.lanvalidator]) f
UNION ALL SELECT 'text search parser ' || s.prsname, f FROM pg_ts_parser s,
            unnest(ARRAY[s.prsstart::oid, s.prstoken::oid, s.prsend::oid, s.prsheadline::oid, s.prslextype::oid]) f
UNION ALL SELECT 'text search template ' || m.tmplname, f FROM pg_ts_template m, unnest(ARRAY[m.tmplinit::oid, m.tmpllexize::oid]) f
UNION ALL SELECT 'planner support of ' || p.oid::text, p.prosupport::oid FROM pg_proc p) h
 WHERE h.fn <> 0) x JOIN pg_proc f ON f.oid = x.fn
   WHERE f.prosecdef
  UNION ALL
  SELECT 'policy "Users manage own nutrition plans" is missing'
   WHERE NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = 'public.nutrition_plans'::regclass
                        AND p.polname = 'Users manage own nutrition plans')
  UNION ALL
  SELECT 'ledger: latest state is ' || coalesce((SELECT string_agg(step || ':' || action, ',' ORDER BY step COLLATE "C")
       FROM (SELECT DISTINCT ON (step) step, action FROM public.engine_a_migration_events
              ORDER BY step, id DESC) x), 'empty')
         || ', expected exactly M1-M3 applied with M4 absent (first apply) or dropped (re-apply)'
   WHERE coalesce((SELECT string_agg(step || ':' || action, ',' ORDER BY step COLLATE "C")
       FROM (SELECT DISTINCT ON (step) step, action FROM public.engine_a_migration_events
              ORDER BY step, id DESC) x) IN ('M1:applied,M2:applied,M3:applied', 'M1:applied,M2:applied,M3:applied,M4:dropped'), false) IS NOT TRUE
  UNION ALL
  SELECT 'authenticated grants are ' || coalesce((SELECT string_agg(a.privilege_type || '/' || a.grantor::regrole::text || '/' || a.is_grantable,
                          ',' ORDER BY a.privilege_type COLLATE "C")
       FROM pg_class c, aclexplode(c.relacl) a
      WHERE c.oid = 'public.nutrition_plans'::regclass AND a.grantee = 'authenticated'::regrole), 'none')
         || ', expected DELETE, INSERT, SELECT, UPDATE from postgres without grant option'
   WHERE (SELECT string_agg(a.privilege_type || '/' || a.grantor::regrole::text || '/' || a.is_grantable,
                          ',' ORDER BY a.privilege_type COLLATE "C")
       FROM pg_class c, aclexplode(c.relacl) a
      WHERE c.oid = 'public.nutrition_plans'::regclass AND a.grantee = 'authenticated'::regrole) IS DISTINCT FROM 'DELETE/postgres/false,INSERT/postgres/false,SELECT/postgres/false,UPDATE/postgres/false'
  UNION ALL
  SELECT 'anon grants on profiles are ' || coalesce((SELECT string_agg(a.privilege_type || '/' || a.grantor::regrole::text || '/' || a.is_grantable,
                          ',' ORDER BY a.privilege_type COLLATE "C")
       FROM pg_class c, aclexplode(c.relacl) a
      WHERE c.oid = 'public.profiles'::regclass AND a.grantee = 'anon'::regrole), 'none')
         || ', expected DELETE, REFERENCES, SELECT, TRIGGER, TRUNCATE (and MAINTAIN on PostgreSQL 17) from postgres without grant option'
   WHERE (SELECT string_agg(a.privilege_type || '/' || a.grantor::regrole::text || '/' || a.is_grantable,
                          ',' ORDER BY a.privilege_type COLLATE "C")
       FROM pg_class c, aclexplode(c.relacl) a
      WHERE c.oid = 'public.profiles'::regclass AND a.grantee = 'anon'::regrole) IS DISTINCT FROM 'DELETE/postgres/false,REFERENCES/postgres/false,SELECT/postgres/false,TRIGGER/postgres/false,TRUNCATE/postgres/false'
     AND (SELECT string_agg(a.privilege_type || '/' || a.grantor::regrole::text || '/' || a.is_grantable, ',' ORDER BY a.privilege_type COLLATE "C")
            FROM pg_class c, aclexplode(c.relacl) a
           WHERE c.oid = 'public.profiles'::regclass AND a.grantee = 'anon'::regrole) IS DISTINCT FROM 'DELETE/postgres/false,MAINTAIN/postgres/false,REFERENCES/postgres/false,SELECT/postgres/false,TRIGGER/postgres/false,TRUNCATE/postgres/false'
  UNION ALL
  SELECT 'authenticated grants on profiles are ' || coalesce((SELECT string_agg(a.privilege_type || '/' || a.grantor::regrole::text || '/' || a.is_grantable,
                          ',' ORDER BY a.privilege_type COLLATE "C")
       FROM pg_class c, aclexplode(c.relacl) a
      WHERE c.oid = 'public.profiles'::regclass AND a.grantee = 'authenticated'::regrole), 'none')
         || ', expected DELETE, REFERENCES, SELECT, TRIGGER, TRUNCATE (and MAINTAIN on PostgreSQL 17) from postgres without grant option'
   WHERE (SELECT string_agg(a.privilege_type || '/' || a.grantor::regrole::text || '/' || a.is_grantable,
                          ',' ORDER BY a.privilege_type COLLATE "C")
       FROM pg_class c, aclexplode(c.relacl) a
      WHERE c.oid = 'public.profiles'::regclass AND a.grantee = 'authenticated'::regrole) IS DISTINCT FROM 'DELETE/postgres/false,REFERENCES/postgres/false,SELECT/postgres/false,TRIGGER/postgres/false,TRUNCATE/postgres/false'
     AND (SELECT string_agg(a.privilege_type || '/' || a.grantor::regrole::text || '/' || a.is_grantable, ',' ORDER BY a.privilege_type COLLATE "C")
            FROM pg_class c, aclexplode(c.relacl) a
           WHERE c.oid = 'public.profiles'::regclass AND a.grantee = 'authenticated'::regrole) IS DISTINCT FROM 'DELETE/postgres/false,MAINTAIN/postgres/false,REFERENCES/postgres/false,SELECT/postgres/false,TRIGGER/postgres/false,TRUNCATE/postgres/false'
  UNION ALL
  SELECT 'client path deletes profiles: ' || CASE WHEN x.via THEN 'through a referential action' ELSE 'directly' END
    FROM (WITH RECURSIVE
      start(rel, op) AS (
        SELECT c.oid, op.op
          FROM pg_class c
          CROSS JOIN (VALUES ('d'), ('u')) op(op)
         WHERE c.relnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
           AND c.relkind IN ('r', 'p')
           AND EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated']) r
                        WHERE (op.op = 'd' AND (has_table_privilege(r, c.oid, 'DELETE')
                                                OR has_table_privilege(r, c.oid, 'TRUNCATE')))
                           OR (op.op = 'u' AND has_any_column_privilege(r, c.oid, 'UPDATE')))
           AND NOT (c.oid = 'public.profiles'::regclass AND op.op = 'd')
        UNION
        -- (d) Privileged starts: the UPDATEs made by the finish RPCs. Their
        -- referential actions are followed like a client's.
        SELECT v.rel, v.op FROM (VALUES ('public.profiles'::regclass::oid, 'u'), ('public.weekly_snapshots'::regclass::oid, 'u')) v(rel, op)),
      reach(rel, op, via) AS (
        SELECT rel, op, false FROM start
        UNION
        SELECT k.conrelid,
               CASE WHEN r.op = 'd' AND k.confdeltype = 'c' THEN 'd' ELSE 'u' END,
               true
          FROM reach r JOIN pg_constraint k ON k.contype = 'f' AND k.confrelid = r.rel
         WHERE (r.op = 'd' AND k.confdeltype IN ('c', 'n', 'd'))
            OR (r.op = 'u' AND k.confupdtype IN ('c', 'n', 'd')))
    SELECT rel, op, via FROM reach) x WHERE x.rel = 'public.profiles'::regclass AND x.op = 'd'
  UNION ALL
  -- Inventory rule: the set of relations a client operation (direct, or
  -- through a finish RPC) can modify through a referential action, which
  -- runs as the table owner and evaluates that table's DEFAULTs, CHECKs,
  -- index expressions and triggers with the owner's rights, must be empty.
  SELECT 'relation modified with owner rights through a client-triggered referential action (outside the elevated inventory): '
         || x.rel::regclass::text || ' (' || x.op || ')'
    FROM (WITH RECURSIVE
      start(rel, op) AS (
        SELECT c.oid, op.op
          FROM pg_class c
          CROSS JOIN (VALUES ('d'), ('u')) op(op)
         WHERE c.relnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
           AND c.relkind IN ('r', 'p')
           AND EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated']) r
                        WHERE (op.op = 'd' AND (has_table_privilege(r, c.oid, 'DELETE')
                                                OR has_table_privilege(r, c.oid, 'TRUNCATE')))
                           OR (op.op = 'u' AND has_any_column_privilege(r, c.oid, 'UPDATE')))
           AND NOT (c.oid = 'public.profiles'::regclass AND op.op = 'd')
        UNION
        -- (d) Privileged starts: the UPDATEs made by the finish RPCs. Their
        -- referential actions are followed like a client's.
        SELECT v.rel, v.op FROM (VALUES ('public.profiles'::regclass::oid, 'u'), ('public.weekly_snapshots'::regclass::oid, 'u')) v(rel, op)),
      reach(rel, op, via) AS (
        SELECT rel, op, false FROM start
        UNION
        SELECT k.conrelid,
               CASE WHEN r.op = 'd' AND k.confdeltype = 'c' THEN 'd' ELSE 'u' END,
               true
          FROM reach r JOIN pg_constraint k ON k.contype = 'f' AND k.confrelid = r.rel
         WHERE (r.op = 'd' AND k.confdeltype IN ('c', 'n', 'd'))
            OR (r.op = 'u' AND k.confupdtype IN ('c', 'n', 'd')))
    SELECT rel, op, via FROM reach) x WHERE x.via
     AND NOT EXISTS (SELECT 1 FROM pg_class mc WHERE mc.oid = x.rel AND mc.relnamespace IN (SELECT n.oid FROM pg_namespace n WHERE n.nspname IN ('auth', 'storage', 'realtime')) AND EXISTS (SELECT 1 FROM pg_roles o WHERE o.oid = mc.relowner
                        AND NOT o.rolsuper AND NOT o.rolbypassrls AND o.rolname <> 'postgres'
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'INSERT')
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'UPDATE')
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'DELETE')
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'TRUNCATE')
                        AND NOT has_any_column_privilege(o.oid, 'public.nutrition_plans', 'INSERT')
                        AND NOT has_any_column_privilege(o.oid, 'public.nutrition_plans', 'UPDATE')
                        AND NOT has_table_privilege(o.oid, 'public.profiles', 'DELETE')
                        AND NOT has_table_privilege(o.oid, 'public.profiles', 'TRUNCATE')
                        AND NOT has_function_privilege(o.oid, to_regprocedure('public.engine_a_save_plan(uuid,uuid,text,text,text,text,date,integer,date,jsonb,jsonb)'), 'EXECUTE')
                        AND NOT has_function_privilege(o.oid, to_regprocedure('public.replace_user_plans_atomic(uuid,uuid,text,text,date,integer,date,jsonb,jsonb,text,text,uuid)'), 'EXECUTE')
                        AND NOT has_function_privilege(o.oid, to_regprocedure('public.engine_a_save_current_decision(uuid,uuid,uuid,text,text,date,integer,date,jsonb,jsonb,text,text)'), 'EXECUTE')))
  UNION ALL
  SELECT 'client path reaches nutrition_plans through a referential action (' || x.op || ')'
    FROM (WITH RECURSIVE
      start(rel, op) AS (
        SELECT c.oid, op.op
          FROM pg_class c
          CROSS JOIN (VALUES ('d'), ('u')) op(op)
         WHERE c.relnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
           AND c.relkind IN ('r', 'p')
           AND EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated']) r
                        WHERE (op.op = 'd' AND (has_table_privilege(r, c.oid, 'DELETE')
                                                OR has_table_privilege(r, c.oid, 'TRUNCATE')))
                           OR (op.op = 'u' AND has_any_column_privilege(r, c.oid, 'UPDATE')))
           AND NOT (c.oid = 'public.profiles'::regclass AND op.op = 'd')
        UNION
        -- (d) Privileged starts: the UPDATEs made by the finish RPCs. Their
        -- referential actions are followed like a client's.
        SELECT v.rel, v.op FROM (VALUES ('public.profiles'::regclass::oid, 'u'), ('public.weekly_snapshots'::regclass::oid, 'u')) v(rel, op)),
      reach(rel, op, via) AS (
        SELECT rel, op, false FROM start
        UNION
        SELECT k.conrelid,
               CASE WHEN r.op = 'd' AND k.confdeltype = 'c' THEN 'd' ELSE 'u' END,
               true
          FROM reach r JOIN pg_constraint k ON k.contype = 'f' AND k.confrelid = r.rel
         WHERE (r.op = 'd' AND k.confdeltype IN ('c', 'n', 'd'))
            OR (r.op = 'u' AND k.confupdtype IN ('c', 'n', 'd')))
    SELECT rel, op, via FROM reach) x WHERE x.rel = 'public.nutrition_plans'::regclass AND x.via
  UNION ALL
  SELECT 'relation reached by a client-triggered referential action has a user trigger on that operation: '
         || x.rel::regclass::text || '.' || t.tgname || ' (' || x.op || ')'
    FROM (WITH RECURSIVE
      start(rel, op) AS (
        SELECT c.oid, op.op
          FROM pg_class c
          CROSS JOIN (VALUES ('d'), ('u')) op(op)
         WHERE c.relnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
           AND c.relkind IN ('r', 'p')
           AND EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated']) r
                        WHERE (op.op = 'd' AND (has_table_privilege(r, c.oid, 'DELETE')
                                                OR has_table_privilege(r, c.oid, 'TRUNCATE')))
                           OR (op.op = 'u' AND has_any_column_privilege(r, c.oid, 'UPDATE')))
           AND NOT (c.oid = 'public.profiles'::regclass AND op.op = 'd')
        UNION
        -- (d) Privileged starts: the UPDATEs made by the finish RPCs. Their
        -- referential actions are followed like a client's.
        SELECT v.rel, v.op FROM (VALUES ('public.profiles'::regclass::oid, 'u'), ('public.weekly_snapshots'::regclass::oid, 'u')) v(rel, op)),
      reach(rel, op, via) AS (
        SELECT rel, op, false FROM start
        UNION
        SELECT k.conrelid,
               CASE WHEN r.op = 'd' AND k.confdeltype = 'c' THEN 'd' ELSE 'u' END,
               true
          FROM reach r JOIN pg_constraint k ON k.contype = 'f' AND k.confrelid = r.rel
         WHERE (r.op = 'd' AND k.confdeltype IN ('c', 'n', 'd'))
            OR (r.op = 'u' AND k.confupdtype IN ('c', 'n', 'd')))
    SELECT rel, op, via FROM reach) x JOIN pg_trigger t ON t.tgrelid = x.rel AND NOT t.tgisinternal
   WHERE x.via AND ((x.op = 'd' AND (t.tgtype::int & 8) <> 0) OR (x.op = 'u' AND (t.tgtype::int & 16) <> 0))
  UNION ALL
  SELECT 'relation reached by a client-triggered referential action has a rewrite rule: '
         || x.rel::regclass::text || '.' || r.rulename
    FROM (WITH RECURSIVE
      start(rel, op) AS (
        SELECT c.oid, op.op
          FROM pg_class c
          CROSS JOIN (VALUES ('d'), ('u')) op(op)
         WHERE c.relnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
           AND c.relkind IN ('r', 'p')
           AND EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated']) r
                        WHERE (op.op = 'd' AND (has_table_privilege(r, c.oid, 'DELETE')
                                                OR has_table_privilege(r, c.oid, 'TRUNCATE')))
                           OR (op.op = 'u' AND has_any_column_privilege(r, c.oid, 'UPDATE')))
           AND NOT (c.oid = 'public.profiles'::regclass AND op.op = 'd')
        UNION
        -- (d) Privileged starts: the UPDATEs made by the finish RPCs. Their
        -- referential actions are followed like a client's.
        SELECT v.rel, v.op FROM (VALUES ('public.profiles'::regclass::oid, 'u'), ('public.weekly_snapshots'::regclass::oid, 'u')) v(rel, op)),
      reach(rel, op, via) AS (
        SELECT rel, op, false FROM start
        UNION
        SELECT k.conrelid,
               CASE WHEN r.op = 'd' AND k.confdeltype = 'c' THEN 'd' ELSE 'u' END,
               true
          FROM reach r JOIN pg_constraint k ON k.contype = 'f' AND k.confrelid = r.rel
         WHERE (r.op = 'd' AND k.confdeltype IN ('c', 'n', 'd'))
            OR (r.op = 'u' AND k.confupdtype IN ('c', 'n', 'd')))
    SELECT rel, op, via FROM reach) x JOIN pg_rewrite r ON r.ev_class = x.rel AND r.rulename <> '_RETURN'
   WHERE x.via
  UNION ALL
  SELECT 'ledger: M4 is dropped but the last M4 applied row has no catalog_before or catalog_before_profiles array'
   WHERE (SELECT string_agg(step || ':' || action, ',' ORDER BY step COLLATE "C")
       FROM (SELECT DISTINCT ON (step) step, action FROM public.engine_a_migration_events
              ORDER BY step, id DESC) x) = 'M1:applied,M2:applied,M3:applied,M4:dropped'
     AND (jsonb_typeof((SELECT e.evidence -> 'catalog_before' FROM public.engine_a_migration_events e WHERE e.step = 'M4' AND e.action = 'applied' ORDER BY e.id DESC LIMIT 1) -> 'acl') IS DISTINCT FROM 'array' OR jsonb_typeof((SELECT e.evidence -> 'catalog_before_profiles' FROM public.engine_a_migration_events e WHERE e.step = 'M4' AND e.action = 'applied' ORDER BY e.id DESC LIMIT 1) -> 'acl') IS DISTINCT FROM 'array')
  UNION ALL
  SELECT r.p FROM (
  SELECT 'nutrition_plans.' || k || ' differs from the recorded pre-M4 catalog (re-apply after drop)'
    FROM (SELECT (WITH acl AS (
    SELECT coalesce(jsonb_agg(x.e ORDER BY x.e::text COLLATE "C"), '[]'::jsonb) AS m4_acl_v
      FROM (SELECT jsonb_build_array(CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END,
                                     a.privilege_type, a.is_grantable, a.grantor::regrole::text) AS e
              FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
             WHERE c.oid = 'public.nutrition_plans'::regclass) x)
  SELECT jsonb_build_object(
    'owner', (SELECT c.relowner::regrole::text FROM pg_class c WHERE c.oid = 'public.nutrition_plans'::regclass),
    'rls', (SELECT c.relrowsecurity FROM pg_class c WHERE c.oid = 'public.nutrition_plans'::regclass),
    'force_rls', (SELECT c.relforcerowsecurity FROM pg_class c WHERE c.oid = 'public.nutrition_plans'::regclass),
    'acl', (SELECT m4_acl_v FROM acl),
    'columns', (SELECT coalesce(jsonb_object_agg(a.attname, jsonb_build_object(
                   'type', format_type(a.atttypid, a.atttypmod),
                   'not_null', a.attnotnull,
                   'default', pg_get_expr(d.adbin, d.adrelid),
                   'generated', a.attgenerated::text,
                   'identity', a.attidentity::text,
                   'acl', (SELECT coalesce(jsonb_agg(y.e ORDER BY y.e::text COLLATE "C"), '[]'::jsonb)
                             FROM (SELECT jsonb_build_array(CASE WHEN ca.grantee = 0 THEN 'PUBLIC' ELSE ca.grantee::regrole::text END,
                                                            ca.privilege_type, ca.is_grantable, ca.grantor::regrole::text) AS e
                                     FROM aclexplode(a.attacl) ca) y))), '{}'::jsonb)
                  FROM pg_attribute a
                  LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
                 WHERE a.attrelid = 'public.nutrition_plans'::regclass AND a.attnum > 0 AND NOT a.attisdropped),
    'constraints', (SELECT coalesce(jsonb_object_agg(con.conname, jsonb_build_object(
                       'type', con.contype::text, 'def', pg_get_constraintdef(con.oid),
                       'validated', con.convalidated)), '{}'::jsonb)
                      FROM pg_constraint con WHERE con.conrelid = 'public.nutrition_plans'::regclass),
    'indexes', (SELECT coalesce(jsonb_object_agg(ic.relname, pg_get_indexdef(i.indexrelid)), '{}'::jsonb)
                  FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
                 WHERE i.indrelid = 'public.nutrition_plans'::regclass),
    'triggers', (SELECT coalesce(jsonb_object_agg(t.tgname, jsonb_build_object(
                    'def', pg_get_triggerdef(t.oid), 'enabled', t.tgenabled::text)), '{}'::jsonb)
                   FROM pg_trigger t WHERE t.tgrelid = 'public.nutrition_plans'::regclass AND NOT t.tgisinternal),
    -- Internal (referential-integrity) triggers, by constraint: each as
    -- [function, tgtype event bits, enabled state], sorted. Internal names
    -- carry OIDs, so they are not used.
    'internal_triggers', (SELECT coalesce(jsonb_object_agg(z.conname, z.trg), '{}'::jsonb)
                            FROM (SELECT con.conname,
                                         jsonb_agg(jsonb_build_array(t.tgfoid::regproc::text,
                                                                     t.tgtype, t.tgenabled::text)
                                                   ORDER BY t.tgfoid::regproc::text COLLATE "C", t.tgtype) AS trg
                                    FROM pg_trigger t JOIN pg_constraint con ON con.oid = t.tgconstraint
                                   WHERE t.tgrelid = 'public.nutrition_plans'::regclass AND t.tgisinternal
                                   GROUP BY con.conname) z),
    'policies', (SELECT coalesce(jsonb_object_agg(p.polname, jsonb_build_object(
                    'cmd', p.polcmd::text, 'permissive', p.polpermissive,
                    'roles', (SELECT jsonb_agg(z.n ORDER BY z.n COLLATE "C")
                               FROM (SELECT CASE WHEN r = 0 THEN 'PUBLIC' ELSE r::regrole::text END AS n
                                       FROM unnest(p.polroles) r) z),
                    'using', pg_get_expr(p.polqual, p.polrelid),
                    'check', pg_get_expr(p.polwithcheck, p.polrelid))), '{}'::jsonb)
                   FROM pg_policy p WHERE p.polrelid = 'public.nutrition_plans'::regclass))) AS a, (SELECT e.evidence -> 'catalog_before' FROM public.engine_a_migration_events e WHERE e.step = 'M4' AND e.action = 'applied' ORDER BY e.id DESC LIMIT 1) AS b) s,
         unnest(ARRAY['owner','rls','force_rls','acl','columns','constraints','indexes','triggers','internal_triggers','policies']) k
   WHERE (s.a -> k) IS DISTINCT FROM (s.b -> k)
  UNION ALL
  SELECT 'profiles.' || k || ' differs from the recorded pre-M4 catalog (re-apply after drop)'
    FROM (SELECT (WITH acl AS (
    SELECT coalesce(jsonb_agg(x.e ORDER BY x.e::text COLLATE "C"), '[]'::jsonb) AS m4_acl_v
      FROM (SELECT jsonb_build_array(CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END,
                                     a.privilege_type, a.is_grantable, a.grantor::regrole::text) AS e
              FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
             WHERE c.oid = 'public.profiles'::regclass) x)
  SELECT jsonb_build_object(
    'owner', (SELECT c.relowner::regrole::text FROM pg_class c WHERE c.oid = 'public.profiles'::regclass),
    'rls', (SELECT c.relrowsecurity FROM pg_class c WHERE c.oid = 'public.profiles'::regclass),
    'force_rls', (SELECT c.relforcerowsecurity FROM pg_class c WHERE c.oid = 'public.profiles'::regclass),
    'acl', (SELECT m4_acl_v FROM acl),
    'columns', (SELECT coalesce(jsonb_object_agg(a.attname, jsonb_build_object(
                   'type', format_type(a.atttypid, a.atttypmod),
                   'not_null', a.attnotnull,
                   'default', pg_get_expr(d.adbin, d.adrelid),
                   'generated', a.attgenerated::text,
                   'identity', a.attidentity::text,
                   'acl', (SELECT coalesce(jsonb_agg(y.e ORDER BY y.e::text COLLATE "C"), '[]'::jsonb)
                             FROM (SELECT jsonb_build_array(CASE WHEN ca.grantee = 0 THEN 'PUBLIC' ELSE ca.grantee::regrole::text END,
                                                            ca.privilege_type, ca.is_grantable, ca.grantor::regrole::text) AS e
                                     FROM aclexplode(a.attacl) ca) y))), '{}'::jsonb)
                  FROM pg_attribute a
                  LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
                 WHERE a.attrelid = 'public.profiles'::regclass AND a.attnum > 0 AND NOT a.attisdropped),
    'constraints', (SELECT coalesce(jsonb_object_agg(con.conname, jsonb_build_object(
                       'type', con.contype::text, 'def', pg_get_constraintdef(con.oid),
                       'validated', con.convalidated)), '{}'::jsonb)
                      FROM pg_constraint con WHERE con.conrelid = 'public.profiles'::regclass),
    'indexes', (SELECT coalesce(jsonb_object_agg(ic.relname, pg_get_indexdef(i.indexrelid)), '{}'::jsonb)
                  FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
                 WHERE i.indrelid = 'public.profiles'::regclass),
    'triggers', (SELECT coalesce(jsonb_object_agg(t.tgname, jsonb_build_object(
                    'def', pg_get_triggerdef(t.oid), 'enabled', t.tgenabled::text)), '{}'::jsonb)
                   FROM pg_trigger t WHERE t.tgrelid = 'public.profiles'::regclass AND NOT t.tgisinternal),
    -- Internal (referential-integrity) triggers, by constraint: each as
    -- [function, tgtype event bits, enabled state], sorted. Internal names
    -- carry OIDs, so they are not used.
    'internal_triggers', (SELECT coalesce(jsonb_object_agg(z.conname, z.trg), '{}'::jsonb)
                            FROM (SELECT con.conname,
                                         jsonb_agg(jsonb_build_array(t.tgfoid::regproc::text,
                                                                     t.tgtype, t.tgenabled::text)
                                                   ORDER BY t.tgfoid::regproc::text COLLATE "C", t.tgtype) AS trg
                                    FROM pg_trigger t JOIN pg_constraint con ON con.oid = t.tgconstraint
                                   WHERE t.tgrelid = 'public.profiles'::regclass AND t.tgisinternal
                                   GROUP BY con.conname) z),
    'policies', (SELECT coalesce(jsonb_object_agg(p.polname, jsonb_build_object(
                    'cmd', p.polcmd::text, 'permissive', p.polpermissive,
                    'roles', (SELECT jsonb_agg(z.n ORDER BY z.n COLLATE "C")
                               FROM (SELECT CASE WHEN r = 0 THEN 'PUBLIC' ELSE r::regrole::text END AS n
                                       FROM unnest(p.polroles) r) z),
                    'using', pg_get_expr(p.polqual, p.polrelid),
                    'check', pg_get_expr(p.polwithcheck, p.polrelid))), '{}'::jsonb)
                   FROM pg_policy p WHERE p.polrelid = 'public.profiles'::regclass))) AS a, (SELECT e.evidence -> 'catalog_before_profiles' FROM public.engine_a_migration_events e WHERE e.step = 'M4' AND e.action = 'applied' ORDER BY e.id DESC LIMIT 1) AS b) s,
         unnest(ARRAY['owner','rls','force_rls','acl','columns','constraints','indexes','triggers','internal_triggers','policies']) k
   WHERE (s.a -> k) IS DISTINCT FROM (s.b -> k)) r(p)
   WHERE (SELECT string_agg(step || ':' || action, ',' ORDER BY step COLLATE "C")
       FROM (SELECT DISTINCT ON (step) step, action FROM public.engine_a_migration_events
              ORDER BY step, id DESC) x) = 'M1:applied,M2:applied,M3:applied,M4:dropped') x(p);
  IF v IS NOT NULL THEN
    RAISE EXCEPTION 'M4 precondition failed: %', v;
  END IF;
END
$guard$;

-- 2. SNAPSHOT (the catalog helper is pinned by the guard), THEN THE CHANGE.
CREATE TEMP TABLE _m4_catalog_before ON COMMIT DROP AS
SELECT public.engine_a_table_catalog('public.nutrition_plans'::regclass) AS cat,
       public.engine_a_table_catalog('public.profiles'::regclass) AS cat_profiles;

REVOKE INSERT, UPDATE, DELETE ON TABLE public.nutrition_plans FROM authenticated;
REVOKE DELETE, TRUNCATE ON TABLE public.profiles FROM anon, authenticated;

-- 3. POSTCONDITIONS: the shared checks, exact catalog delta, effective
--    privileges, then privilege probes as authenticated.
DO $post$
DECLARE
  v          text;
  stmt       text;
  probe_fail text[] := '{}';
BEGIN
  SELECT string_agg(p, '; ' ORDER BY p COLLATE "C") INTO v FROM (
  SELECT 'session: run as postgres on PostgreSQL >= 15 with UTF8'
   WHERE current_user <> 'postgres' OR current_setting('server_encoding') <> 'UTF8'
      OR current_setting('server_version_num')::int < 150000
  UNION ALL
  SELECT 'Engine A control is not off with admission disabled'
   WHERE NOT coalesce((SELECT state = 'off' AND admission_enabled IS FALSE
                         FROM public.engine_a_control WHERE id = 1), false)
  UNION ALL
  -- C1. Body pins, exact signature, single overload, owner, security mode,
  --     pinned search_path (engine_a_table_catalog is used by later checks).
  SELECT 'routine pin, signature, overload, owner, security mode or settings differ: ' || pin.name
    FROM (VALUES
    ('engine_a_table_catalog', 'regclass', 'e9427ea4dbb3ec0a0fc00c0548e25682a61b71fa1281a1eb819dd1c518944147', false, 'search_path=pg_catalog, public'),
    ('engine_a_save_current_decision', 'uuid,uuid,uuid,text,text,date,integer,date,jsonb,jsonb,text,text', 'fec404957c30b671ede2dfbe086a47241d84f1f449f732b30c953c27ae6d5ea0', false, 'search_path=pg_catalog, public'),
    ('engine_a_save_plan', 'uuid,uuid,text,text,text,text,date,integer,date,jsonb,jsonb', '8e905759faa5def101a38cf64d9516fef2b6149fc38b98e9ba9b169bacf0c9c8', true, 'search_path=pg_catalog, public'),
    ('replace_user_plans_atomic', 'uuid,uuid,text,text,date,integer,date,jsonb,jsonb,text,text,uuid', 'e51f0b0bf19fb3d834d9004f557b10aaf5a644c5d0d3b825fae4540591a9f11e', true, 'search_path=public, pg_temp'),
    ('finish_engine_a_workout', 'uuid,timestamp with time zone,text,integer,uuid,text,integer,smallint,jsonb', '0d2bc039ce9ba001488a9cdc472d0fab74030f3e9e5c5dea02bc8a0e5729172c', true, 'search_path=pg_catalog, public'),
    ('finish_strength_workout', 'uuid,timestamp with time zone,text,integer,jsonb,uuid,smallint', '7e4c67c631b34c16db73af82be0da00d857c743de3c8ed9fcc8fe7740195d20e', true, 'search_path=public')
  ) AS pin(name, args, sha, secdef, config)
   WHERE (SELECT count(*) FROM pg_proc f WHERE f.pronamespace = 'public'::regnamespace AND f.proname = pin.name) <> 1
      OR NOT coalesce((SELECT f.proowner = 'postgres'::regrole AND f.prosecdef = pin.secdef
                              AND f.proconfig = ARRAY[pin.config]
                              AND encode(sha256(convert_to(f.prosrc, 'UTF8')), 'hex') = pin.sha
                         FROM pg_proc f
                        WHERE f.oid = to_regprocedure('public.' || pin.name || '(' || pin.args || ')')), false)
  UNION ALL
  SELECT 'engine_a_table_catalog is not STABLE with search_path=pg_catalog, public'
   WHERE NOT coalesce((SELECT f.provolatile = 's' AND f.proconfig = ARRAY['search_path=pg_catalog, public']
                         FROM pg_proc f WHERE f.oid = to_regprocedure('public.engine_a_table_catalog(regclass)')), false)
  UNION ALL
  -- C2. Execution grants of every required entry point, by exact signature.
  SELECT 'EXECUTE grant, overload or settings differ: ' || ex.name
    FROM (VALUES
    ('engine_a_save_plan', 'uuid,uuid,text,text,text,text,date,integer,date,jsonb,jsonb', true, false, false, 'search_path=pg_catalog, public'),
    ('replace_user_plans_atomic', 'uuid,uuid,text,text,date,integer,date,jsonb,jsonb,text,text,uuid', true, false, false, 'search_path=public, pg_temp'),
    ('engine_a_finalize_attempt', 'uuid,uuid', true, false, false, 'search_path=pg_catalog, public'),
    ('engine_a_current_request_digest', 'text,text,text,date,integer,date,jsonb,jsonb,text', true, false, false, 'search_path=pg_catalog, public'),
    ('engine_a_schedule_offer', 'uuid,uuid,uuid,text,integer,smallint[],smallint[],timestamp with time zone', true, false, false, 'search_path=pg_catalog, public'),
    ('engine_a_schedule_confirm', 'uuid,uuid,uuid,text,jsonb,jsonb,text', true, false, false, 'search_path=pg_catalog, public'),
    ('engine_a_schedule_save', 'uuid,uuid,uuid,text,integer,jsonb,jsonb,text', true, false, false, 'search_path=pg_catalog, public'),
    ('finish_engine_a_workout', 'uuid,timestamp with time zone,text,integer,uuid,text,integer,smallint,jsonb', NULL, true, false, 'search_path=pg_catalog, public'),
    ('finish_strength_workout', 'uuid,timestamp with time zone,text,integer,jsonb,uuid,smallint', NULL, true, false, 'search_path=public')
  ) AS ex(name, args, svc, auth, anon, config)
   WHERE to_regprocedure('public.' || ex.name || '(' || ex.args || ')') IS NULL
      OR NOT coalesce((SELECT f.proconfig = ARRAY[ex.config] AND f.proowner = 'postgres'::regrole
                         FROM pg_proc f WHERE f.oid = to_regprocedure('public.' || ex.name || '(' || ex.args || ')')), false)
      OR (SELECT count(*) FROM pg_proc f WHERE f.pronamespace = 'public'::regnamespace AND f.proname = ex.name) <> 1
      OR (ex.svc IS NOT NULL AND has_function_privilege('service_role',
            to_regprocedure('public.' || ex.name || '(' || ex.args || ')'), 'EXECUTE') IS DISTINCT FROM ex.svc)
      OR has_function_privilege('authenticated',
            to_regprocedure('public.' || ex.name || '(' || ex.args || ')'), 'EXECUTE') IS DISTINCT FROM ex.auth
      OR has_function_privilege('anon',
            to_regprocedure('public.' || ex.name || '(' || ex.args || ')'), 'EXECUTE') IS DISTINCT FROM ex.anon
  UNION ALL
  SELECT 'owner-only helper has a grant beyond postgres: ' || f.proname
    FROM pg_proc f
   WHERE f.oid IN (to_regprocedure('public.engine_a_save_current_decision(uuid,uuid,uuid,text,text,date,integer,date,jsonb,jsonb,text,text)'),
                   to_regprocedure('public.engine_a_table_catalog(regclass)'))
     AND f.proacl::text IS DISTINCT FROM '{postgres=X/postgres}'
  UNION ALL
  SELECT 'schema public USAGE missing for ' || r
    FROM unnest(ARRAY['service_role', 'authenticated']) r
   WHERE NOT has_schema_privilege(r, 'public', 'USAGE')
  UNION ALL
  -- C2b. Row access of the server paths under RLS: service_role (account
  --      deletion, api reads) must bypass RLS; the writers run as the table
  --      owner postgres, which RLS does not restrict while FORCE RLS is off
  --      (checked in C7).
  SELECT 'service_role does not have BYPASSRLS (account deletion would delete zero rows under RLS)'
   WHERE NOT coalesce((SELECT rolbypassrls FROM pg_roles WHERE rolname = 'service_role'), false)
  UNION ALL
  -- C3. Direct writers by body text: exactly the three M3 writers.
  SELECT 'nutrition_plans writers by body are not exactly the three M3 writers'
   WHERE (SELECT string_agg(p.pronamespace::regnamespace::text || '.' || p.proname, ', '
                            ORDER BY p.pronamespace::regnamespace::text || '.' || p.proname COLLATE "C")
            FROM pg_proc p
           WHERE p.pronamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
             AND p.prosrc ~* '(insert[[:space:]]+into|update|delete[[:space:]]+from|truncate)[[:space:]]+(only[[:space:]]+)?(public[.])?"?nutrition_plans')
         IS DISTINCT FROM 'public.engine_a_save_current_decision, public.engine_a_save_plan, public.replace_user_plans_atomic'
  UNION ALL
  -- C4. Indirect paths recorded by the catalog: SQL-standard routine bodies
  --     (prosqlbody) and views or rules that reference nutrition_plans.
  SELECT 'a routine body, view or rule depends on nutrition_plans: '
         || CASE WHEN d.classid = 'pg_proc'::regclass THEN d.objid::regprocedure::text
                 ELSE (SELECT r.ev_class::regclass::text FROM pg_rewrite r WHERE r.oid = d.objid) END
    FROM pg_depend d
   WHERE d.refclassid = 'pg_class'::regclass AND d.refobjid = 'public.nutrition_plans'::regclass
     AND d.classid IN ('pg_proc'::regclass, 'pg_rewrite'::regclass)
  UNION ALL
  -- C5. Every SECURITY DEFINER routine (not a trigger function) that any
  --     client principal can execute is on the allowlist, whatever its
  --     owner. Client principals: anon, authenticated and every role
  --     reachable from them through any membership. A wrapper that calls a
  --     writer, directly or through another routine, must itself be such a
  --     routine, so execution through privileged routines is covered.
  SELECT 'client-callable SECURITY DEFINER routines are not exactly the allowlist: '
         || coalesce((SELECT string_agg(p.oid::regprocedure::text, ', ' ORDER BY p.oid::regprocedure::text COLLATE "C")
            FROM pg_proc p
           WHERE p.prosecdef
             AND p.prorettype NOT IN ('trigger'::regtype, 'event_trigger'::regtype)
             AND p.pronamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
             AND EXISTS (SELECT 1 FROM (WITH RECURSIVE reach(oid) AS (
                SELECT oid FROM pg_roles WHERE rolname IN ('anon', 'authenticated')
                UNION
                SELECT m.roleid FROM pg_auth_members m JOIN reach ON m.member = reach.oid)
              SELECT oid FROM reach) c WHERE has_function_privilege(c.oid, p.oid, 'EXECUTE'))), 'none')
   WHERE (SELECT string_agg(p.oid::regprocedure::text, ', ' ORDER BY p.oid::regprocedure::text COLLATE "C")
            FROM pg_proc p
           WHERE p.prosecdef
             AND p.prorettype NOT IN ('trigger'::regtype, 'event_trigger'::regtype)
             AND p.pronamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
             AND EXISTS (SELECT 1 FROM (WITH RECURSIVE reach(oid) AS (
                SELECT oid FROM pg_roles WHERE rolname IN ('anon', 'authenticated')
                UNION
                SELECT m.roleid FROM pg_auth_members m JOIN reach ON m.member = reach.oid)
              SELECT oid FROM reach) c WHERE has_function_privilege(c.oid, p.oid, 'EXECUTE'))) IS DISTINCT FROM 'finish_engine_a_workout(uuid,timestamp with time zone,text,integer,uuid,text,integer,smallint,jsonb), finish_strength_workout(uuid,timestamp with time zone,text,integer,jsonb,uuid,smallint)'
  UNION ALL
  -- C6. Roles reachable from the client session roles through any
  --     membership (SET ROLE or inheritance, any option) cannot write.
  SELECT 'a role reachable from anon or authenticated can write nutrition_plans or call a writer: ' || o.rolname
    FROM (WITH RECURSIVE reach(oid) AS (
            SELECT oid FROM pg_roles WHERE rolname IN ('anon', 'authenticated')
            UNION
            SELECT m.roleid FROM pg_auth_members m JOIN reach ON m.member = reach.oid)
          SELECT oid FROM reach) rr
    JOIN pg_roles o ON o.oid = rr.oid
   WHERE o.rolname NOT IN ('anon', 'authenticated')
     AND ((o.rolsuper
           OR has_table_privilege(o.oid, 'public.nutrition_plans', 'INSERT')
           OR has_table_privilege(o.oid, 'public.nutrition_plans', 'UPDATE')
           OR has_table_privilege(o.oid, 'public.nutrition_plans', 'DELETE')
           OR has_table_privilege(o.oid, 'public.nutrition_plans', 'TRUNCATE')
           OR has_any_column_privilege(o.oid, 'public.nutrition_plans', 'INSERT')
           OR has_any_column_privilege(o.oid, 'public.nutrition_plans', 'UPDATE')) OR o.rolbypassrls
          OR has_function_privilege(o.oid, to_regprocedure('public.engine_a_save_plan(uuid,uuid,text,text,text,text,date,integer,date,jsonb,jsonb)'), 'EXECUTE')
          OR has_function_privilege(o.oid, to_regprocedure('public.replace_user_plans_atomic(uuid,uuid,text,text,date,integer,date,jsonb,jsonb,text,text,uuid)'), 'EXECUTE')
          OR has_function_privilege(o.oid, to_regprocedure('public.engine_a_save_current_decision(uuid,uuid,uuid,text,text,date,integer,date,jsonb,jsonb,text,text)'), 'EXECUTE'))
  UNION ALL
  -- C7. Table shape that both phases share.
  SELECT 'nutrition_plans owner or RLS flags differ'
   WHERE NOT coalesce((SELECT c.relowner = 'postgres'::regrole AND c.relrowsecurity AND NOT c.relforcerowsecurity
                         FROM pg_class c WHERE c.oid = 'public.nutrition_plans'::regclass), false)
  UNION ALL
  SELECT 'a PUBLIC or anon grant, or a column grant, exists on nutrition_plans'
   WHERE EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) a
                  WHERE c.oid = 'public.nutrition_plans'::regclass
                    AND (a.grantee = 0 OR a.grantee = 'anon'::regrole))
      OR EXISTS (SELECT 1 FROM pg_attribute t
                  WHERE t.attrelid = 'public.nutrition_plans'::regclass AND t.attnum > 0
                    AND NOT t.attisdropped AND t.attacl IS NOT NULL)
  UNION ALL
  -- C8. Cross-table paths. (a) No SECURITY DEFINER trigger function is
  --     attached to any relation that a client principal can write (table
  --     or column INSERT, UPDATE, DELETE, TRUNCATE): such a trigger would
  --     run privileged code on a client write without any EXECUTE check.
  --     Invoker trigger functions run as the client, so C2 and C6 cover them.
  --     Supabase-managed exemption (auth, storage, realtime): an object
  --     there is exempt only when its owner is not a superuser, has no
  --     BYPASSRLS, is not postgres, cannot write nutrition_plans, cannot
  --     delete or truncate profiles and cannot execute the three writers.
  --     Such code runs as that owner, and PostgreSQL refuses SET ROLE inside
  --     SECURITY DEFINER functions and referential actions, so the owner's
  --     memberships give it nothing more.
  SELECT 'SECURITY DEFINER trigger on a client-writable relation: '
         || t.tgrelid::regclass::text || '.' || t.tgname || ' -> ' || f.oid::regprocedure::text
    FROM pg_trigger t JOIN pg_proc f ON f.oid = t.tgfoid
   WHERE NOT t.tgisinternal AND f.prosecdef
     AND NOT ((SELECT r.relnamespace FROM pg_class r WHERE r.oid = t.tgrelid) IN (SELECT n.oid FROM pg_namespace n WHERE n.nspname IN ('auth', 'storage', 'realtime'))
              AND f.pronamespace IN (SELECT n.oid FROM pg_namespace n WHERE n.nspname IN ('auth', 'storage', 'realtime')) AND EXISTS (SELECT 1 FROM pg_roles o WHERE o.oid = f.proowner
                        AND NOT o.rolsuper AND NOT o.rolbypassrls AND o.rolname <> 'postgres'
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'INSERT')
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'UPDATE')
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'DELETE')
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'TRUNCATE')
                        AND NOT has_any_column_privilege(o.oid, 'public.nutrition_plans', 'INSERT')
                        AND NOT has_any_column_privilege(o.oid, 'public.nutrition_plans', 'UPDATE')
                        AND NOT has_table_privilege(o.oid, 'public.profiles', 'DELETE')
                        AND NOT has_table_privilege(o.oid, 'public.profiles', 'TRUNCATE')
                        AND NOT has_function_privilege(o.oid, to_regprocedure('public.engine_a_save_plan(uuid,uuid,text,text,text,text,date,integer,date,jsonb,jsonb)'), 'EXECUTE')
                        AND NOT has_function_privilege(o.oid, to_regprocedure('public.replace_user_plans_atomic(uuid,uuid,text,text,date,integer,date,jsonb,jsonb,text,text,uuid)'), 'EXECUTE')
                        AND NOT has_function_privilege(o.oid, to_regprocedure('public.engine_a_save_current_decision(uuid,uuid,uuid,text,text,date,integer,date,jsonb,jsonb,text,text)'), 'EXECUTE')))
     AND EXISTS (SELECT 1 FROM (WITH RECURSIVE reach(oid) AS (
                SELECT oid FROM pg_roles WHERE rolname IN ('anon', 'authenticated')
                UNION
                SELECT m.roleid FROM pg_auth_members m JOIN reach ON m.member = reach.oid)
              SELECT oid FROM reach) c
                  WHERE has_table_privilege(c.oid, t.tgrelid, 'INSERT')
                     OR has_table_privilege(c.oid, t.tgrelid, 'UPDATE')
                     OR has_table_privilege(c.oid, t.tgrelid, 'DELETE')
                     OR has_table_privilege(c.oid, t.tgrelid, 'TRUNCATE')
                     OR has_any_column_privilege(c.oid, t.tgrelid, 'INSERT')
                     OR has_any_column_privilege(c.oid, t.tgrelid, 'UPDATE'))
  UNION ALL
  --     (b) Foreign keys. Referential actions run as the table owner. The
  --     only one allowed is the recorded account-deletion cascade:
  --     nutrition_plans.user_id -> profiles ON DELETE CASCADE, ON UPDATE NO
  --     ACTION. A client deleting its own profiles row (policy
  --     profiles_delete_own) used to delete its own nutrition rows; M4 also
  --     revokes client DELETE and TRUNCATE on profiles, so after M4 this
  --     cascade runs only from trusted paths (api/delete-account, auth user
  --     deletion). Nothing can insert or update nutrition_plans through a
  --     foreign key.
  SELECT 'foreign keys on nutrition_plans differ from the recorded cascade: '
         || coalesce((SELECT string_agg(k.conname || ':' || k.conrelid::regclass::text || ':' || pg_get_constraintdef(k.oid)
                            || ':' || k.confdeltype::text || k.confupdtype::text || ':' || k.convalidated::text,
                            ', ' ORDER BY k.conname COLLATE "C")
            FROM pg_constraint k
           WHERE k.contype = 'f' AND (k.conrelid = 'public.nutrition_plans'::regclass
                                      OR k.confrelid = 'public.nutrition_plans'::regclass)), 'none')
   WHERE (SELECT string_agg(k.conname || ':' || k.conrelid::regclass::text || ':' || pg_get_constraintdef(k.oid)
                            || ':' || k.confdeltype::text || k.confupdtype::text || ':' || k.convalidated::text,
                            ', ' ORDER BY k.conname COLLATE "C")
            FROM pg_constraint k
           WHERE k.contype = 'f' AND (k.conrelid = 'public.nutrition_plans'::regclass
                                      OR k.confrelid = 'public.nutrition_plans'::regclass)) IS DISTINCT FROM 'nutrition_plans_user_id_fkey:nutrition_plans:FOREIGN KEY (user_id) REFERENCES profiles(id) ON DELETE CASCADE:ca:true'
  UNION ALL
  --     (d) No user trigger of any kind on nutrition_plans. A cascade
  --     deletes nutrition rows as the table owner, so even an invoker
  --     trigger there would run with the owner's rights.
  SELECT 'user trigger on nutrition_plans: ' || t.tgname
    FROM pg_trigger t
   WHERE t.tgrelid = 'public.nutrition_plans'::regclass AND NOT t.tgisinternal
  UNION ALL
  -- C9. Closed client surface (structural, holds for any production table
  --     set). A client can only (1) run DML on relations it holds privileges
  --     on, (2) execute routines (C2, C5), (3) assume roles (below). With
  --     C1-C9 every effect of (1)-(3) on nutrition_plans is accounted for.
  --     (a) The client principals are exactly anon and authenticated (no
  --     role reachable through any membership), neither is a superuser or
  --     has BYPASSRLS, and neither owns profiles or nutrition_plans.
  SELECT 'client principals are not exactly anon and authenticated without SUPERUSER or BYPASSRLS: '
         || coalesce((SELECT string_agg(o.rolname || CASE WHEN o.rolsuper THEN ' (superuser)' ELSE '' END
                                        || CASE WHEN o.rolbypassrls THEN ' (bypassrls)' ELSE '' END,
                                        ', ' ORDER BY o.rolname COLLATE "C")
                        FROM (WITH RECURSIVE reach(oid) AS (
                SELECT oid FROM pg_roles WHERE rolname IN ('anon', 'authenticated')
                UNION
                SELECT m.roleid FROM pg_auth_members m JOIN reach ON m.member = reach.oid)
              SELECT oid FROM reach) rr JOIN pg_roles o ON o.oid = rr.oid), 'none')
   WHERE (SELECT string_agg(o.rolname, ',' ORDER BY o.rolname COLLATE "C") FROM (WITH RECURSIVE reach(oid) AS (
                SELECT oid FROM pg_roles WHERE rolname IN ('anon', 'authenticated')
                UNION
                SELECT m.roleid FROM pg_auth_members m JOIN reach ON m.member = reach.oid)
              SELECT oid FROM reach) rr JOIN pg_roles o ON o.oid = rr.oid)
         IS DISTINCT FROM 'anon,authenticated'
      OR EXISTS (SELECT 1 FROM pg_roles o WHERE o.rolname IN ('anon', 'authenticated') AND (o.rolsuper OR o.rolbypassrls))
      OR EXISTS (SELECT 1 FROM pg_class c JOIN pg_roles o ON o.oid = c.relowner
                  WHERE c.oid IN ('public.profiles'::regclass, 'public.nutrition_plans'::regclass)
                    AND o.rolname IN ('anon', 'authenticated'))
  UNION ALL
  --     (b) Every relation a client can write is a plain table: no view,
  --     materialized view, foreign or partitioned table (a view would act
  --     with its owner's rights).
  SELECT 'client-writable relation is not a plain table: ' || c.oid::regclass::text || ' (' || c.relkind::text || ')'
    FROM pg_class c WHERE c.oid IN (SELECT c.oid FROM pg_class c
          WHERE c.relnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
            AND EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated']) r
                         WHERE has_table_privilege(r, c.oid, 'INSERT') OR has_table_privilege(r, c.oid, 'UPDATE')
                            OR has_table_privilege(r, c.oid, 'DELETE') OR has_table_privilege(r, c.oid, 'TRUNCATE')
                            OR has_any_column_privilege(r, c.oid, 'INSERT') OR has_any_column_privilege(r, c.oid, 'UPDATE'))) AND c.relkind <> 'r'
     AND NOT (c.relnamespace IN (SELECT n.oid FROM pg_namespace n WHERE n.nspname IN ('auth', 'storage', 'realtime')) AND EXISTS (SELECT 1 FROM pg_roles o WHERE o.oid = c.relowner
                        AND NOT o.rolsuper AND NOT o.rolbypassrls AND o.rolname <> 'postgres'
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'INSERT')
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'UPDATE')
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'DELETE')
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'TRUNCATE')
                        AND NOT has_any_column_privilege(o.oid, 'public.nutrition_plans', 'INSERT')
                        AND NOT has_any_column_privilege(o.oid, 'public.nutrition_plans', 'UPDATE')
                        AND NOT has_table_privilege(o.oid, 'public.profiles', 'DELETE')
                        AND NOT has_table_privilege(o.oid, 'public.profiles', 'TRUNCATE')
                        AND NOT has_function_privilege(o.oid, to_regprocedure('public.engine_a_save_plan(uuid,uuid,text,text,text,text,date,integer,date,jsonb,jsonb)'), 'EXECUTE')
                        AND NOT has_function_privilege(o.oid, to_regprocedure('public.replace_user_plans_atomic(uuid,uuid,text,text,date,integer,date,jsonb,jsonb,text,text,uuid)'), 'EXECUTE')
                        AND NOT has_function_privilege(o.oid, to_regprocedure('public.engine_a_save_current_decision(uuid,uuid,uuid,text,text,date,integer,date,jsonb,jsonb,text,text)'), 'EXECUTE')))
  UNION ALL
  --     (c) No inheritance or partitioning involving nutrition_plans,
  --     profiles or any client-writable relation.
  SELECT 'inheritance involves a protected or client-writable relation: '
         || i.inhrelid::regclass::text || ' -> ' || i.inhparent::regclass::text
    FROM pg_inherits i
   WHERE (i.inhrelid IN (SELECT c.oid FROM pg_class c
          WHERE c.relnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
            AND EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated']) r
                         WHERE has_table_privilege(r, c.oid, 'INSERT') OR has_table_privilege(r, c.oid, 'UPDATE')
                            OR has_table_privilege(r, c.oid, 'DELETE') OR has_table_privilege(r, c.oid, 'TRUNCATE')
                            OR has_any_column_privilege(r, c.oid, 'INSERT') OR has_any_column_privilege(r, c.oid, 'UPDATE'))) OR i.inhparent IN (SELECT c.oid FROM pg_class c
          WHERE c.relnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
            AND EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated']) r
                         WHERE has_table_privilege(r, c.oid, 'INSERT') OR has_table_privilege(r, c.oid, 'UPDATE')
                            OR has_table_privilege(r, c.oid, 'DELETE') OR has_table_privilege(r, c.oid, 'TRUNCATE')
                            OR has_any_column_privilege(r, c.oid, 'INSERT') OR has_any_column_privilege(r, c.oid, 'UPDATE')))
          OR i.inhrelid IN ('public.profiles'::regclass, 'public.nutrition_plans'::regclass)
          OR i.inhparent IN ('public.profiles'::regclass, 'public.nutrition_plans'::regclass))
     AND NOT (EXISTS (SELECT 1 FROM pg_class pc WHERE pc.oid = i.inhparent AND pc.relnamespace IN (SELECT n.oid FROM pg_namespace n WHERE n.nspname IN ('auth', 'storage', 'realtime')) AND EXISTS (SELECT 1 FROM pg_roles o WHERE o.oid = pc.relowner
                        AND NOT o.rolsuper AND NOT o.rolbypassrls AND o.rolname <> 'postgres'
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'INSERT')
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'UPDATE')
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'DELETE')
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'TRUNCATE')
                        AND NOT has_any_column_privilege(o.oid, 'public.nutrition_plans', 'INSERT')
                        AND NOT has_any_column_privilege(o.oid, 'public.nutrition_plans', 'UPDATE')
                        AND NOT has_table_privilege(o.oid, 'public.profiles', 'DELETE')
                        AND NOT has_table_privilege(o.oid, 'public.profiles', 'TRUNCATE')
                        AND NOT has_function_privilege(o.oid, to_regprocedure('public.engine_a_save_plan(uuid,uuid,text,text,text,text,date,integer,date,jsonb,jsonb)'), 'EXECUTE')
                        AND NOT has_function_privilege(o.oid, to_regprocedure('public.replace_user_plans_atomic(uuid,uuid,text,text,date,integer,date,jsonb,jsonb,text,text,uuid)'), 'EXECUTE')
                        AND NOT has_function_privilege(o.oid, to_regprocedure('public.engine_a_save_current_decision(uuid,uuid,uuid,text,text,date,integer,date,jsonb,jsonb,text,text)'), 'EXECUTE')))
              AND EXISTS (SELECT 1 FROM pg_class cc WHERE cc.oid = i.inhrelid AND cc.relnamespace IN (SELECT n.oid FROM pg_namespace n WHERE n.nspname IN ('auth', 'storage', 'realtime')))
              -- A partition of a managed table: clients reach it only through
              -- the parent (no direct grant), and it adds nothing that would
              -- run with another role's rights (no own trigger, no rule, no
              -- SECURITY DEFINER routine in its expressions). Its owner is
              -- then irrelevant: a routed row runs nothing as that owner.
              AND NOT EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated']) r
                               WHERE has_table_privilege(r, i.inhrelid, 'INSERT') OR has_table_privilege(r, i.inhrelid, 'UPDATE')
                                  OR has_table_privilege(r, i.inhrelid, 'DELETE') OR has_table_privilege(r, i.inhrelid, 'TRUNCATE')
                                  OR has_any_column_privilege(r, i.inhrelid, 'INSERT') OR has_any_column_privilege(r, i.inhrelid, 'UPDATE'))
              AND NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = i.inhrelid AND NOT t.tgisinternal AND t.tgparentid = 0)
              AND NOT EXISTS (SELECT 1 FROM pg_rewrite rw WHERE rw.ev_class = i.inhrelid AND rw.rulename <> '_RETURN')
              AND NOT EXISTS (SELECT 1 FROM pg_depend d JOIN pg_proc f ON f.oid = d.refobjid
                               WHERE d.refclassid = 'pg_proc'::regclass AND f.prosecdef
                                 AND ((d.classid = 'pg_attrdef'::regclass AND d.objid IN (SELECT ad.oid FROM pg_attrdef ad WHERE ad.adrelid = i.inhrelid))
                                   OR (d.classid = 'pg_constraint'::regclass AND d.objid IN (SELECT k.oid FROM pg_constraint k WHERE k.conrelid = i.inhrelid))
                                   OR (d.classid = 'pg_class'::regclass AND d.objid IN (SELECT x.indexrelid FROM pg_index x WHERE x.indrelid = i.inhrelid)))))
  UNION ALL
  --     (d) No rewrite rule (other than a view's _RETURN) on nutrition_plans,
  --     profiles or any client-writable relation.
  SELECT 'rewrite rule on a protected or client-writable relation: ' || r.ev_class::regclass::text || '.' || r.rulename
    FROM pg_rewrite r
   WHERE r.rulename <> '_RETURN'
     AND (r.ev_class IN (SELECT c.oid FROM pg_class c
          WHERE c.relnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
            AND EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated']) r
                         WHERE has_table_privilege(r, c.oid, 'INSERT') OR has_table_privilege(r, c.oid, 'UPDATE')
                            OR has_table_privilege(r, c.oid, 'DELETE') OR has_table_privilege(r, c.oid, 'TRUNCATE')
                            OR has_any_column_privilege(r, c.oid, 'INSERT') OR has_any_column_privilege(r, c.oid, 'UPDATE'))) OR r.ev_class IN ('public.profiles'::regclass, 'public.nutrition_plans'::regclass))

  UNION ALL
  -- C11. Privileged writes made by the two allowlisted finish RPCs (they run
  --      as postgres). Their pinned bodies write exactly profiles (UPDATE),
  --      workout_logs, weekly_snapshots (INSERT ... ON CONFLICT DO UPDATE)
  --      and exercise_personal_records (INSERT); they delete nothing. Any
  --      trigger on those tables runs as postgres when a finish RPC writes.
  --      (a) The user triggers on those four tables are exactly the five
  --      reviewed row-local triggers (they only check or fill NEW; no DML,
  --      no dynamic SQL), with these functions, event bits and states.
  SELECT 'triggers on tables written by the finish RPCs differ from the reviewed set: '
         || coalesce((SELECT string_agg(t.tgrelid::regclass::text || '.' || t.tgname || ':' || t.tgfoid::regprocedure::text
                            || ':' || t.tgtype::text || ':' || t.tgenabled::text
                            || ':when=' || (t.tgqual IS NOT NULL)::text || ':args=' || t.tgnargs::text, ', '
                            ORDER BY t.tgrelid::regclass::text || '.' || t.tgname COLLATE "C")
            FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgrelid IN ('public.profiles'::regclass, 'public.weekly_snapshots'::regclass, 'public.workout_logs'::regclass, 'public.exercise_personal_records'::regclass)), 'none')
   WHERE (SELECT string_agg(t.tgrelid::regclass::text || '.' || t.tgname || ':' || t.tgfoid::regprocedure::text
                            || ':' || t.tgtype::text || ':' || t.tgenabled::text
                            || ':when=' || (t.tgqual IS NOT NULL)::text || ':args=' || t.tgnargs::text, ', '
                            ORDER BY t.tgrelid::regclass::text || '.' || t.tgname COLLATE "C")
            FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgrelid IN ('public.profiles'::regclass, 'public.weekly_snapshots'::regclass, 'public.workout_logs'::regclass, 'public.exercise_personal_records'::regclass)) IS DISTINCT FROM 'profiles.trg_protect_onboarding_completed_latch:protect_onboarding_completed_latch():19:O:when=false:args=0, profiles.trg_protect_profile_billing:protect_profile_billing_columns():19:O:when=false:args=0, profiles.trg_set_profile_safety_fingerprint:set_profile_safety_fingerprint():23:O:when=false:args=0, profiles.trg_zz_profile_planning_revision:engine_a_set_planning_revision():23:O:when=false:args=0, workout_logs.engine_a_log_identity_guard:engine_a_log_identity_guard():23:O:when=false:args=0'
  UNION ALL
  --      (b) Every routine those triggers and the finish RPCs call, directly
  --      or transitively, is pinned (body sha256, exact signature, single
  --      overload, invoker, volatility, settings, owner postgres).
  SELECT 'routine reached from the finish RPCs differs from its pin: ' || pp.name
    FROM (VALUES
    ('engine_a_finish_sets_problem', 'jsonb,jsonb', '081e9b7b2df8d8bc3730d92c2b12f72c80d365dc5c4dc1a8e55549c977ce9b61', 's', 'search_path=pg_catalog, public'),
    ('engine_a_log_identity_guard', '', 'd2639a12e6075963774c2a71f7ae097d6949523b1d8327a09dfc936c8c12c2a1', 'v', 'search_path=pg_catalog, public'),
    ('engine_a_planning_digests_v1', 'integer,text,text,text,text,integer,integer,text,text[],text,text,text', '481f9a421b1139da236433fbbe37484feeb9f0874f0cd9e1ad165e6a03668306', 'i', 'search_path=pg_catalog'),
    ('engine_a_planning_revision_v1', 'jsonb', '6af6a568d49755044425cdca5f693d68e3979d593e139cb741c357b2d8257bb0', 'i', 'search_path=pg_catalog'),
    ('engine_a_set_planning_revision', '', '26ade24015119e6d8aea4fc226ab719ce85e346e5df770859bd21f280ebfb9b5', 'v', 'search_path=pg_catalog, public'),
    ('engine_a_utf8', 'text', '2ebff47fd44cdad275f1eec3e7d1a73a764f19f488cbc5ad40a5048c93445d41', 'i', 'search_path=pg_catalog'),
    ('engine_a_writer_locks', '', '01cc0b3dd172b470a8c82b78cffb2638a49a89c4fb47f78ddceaa8f5489682b5', 'v', 'search_path=pg_catalog, public'),
    ('profile_safety_fingerprint', 'text,text[],text,text,text', 'a3dad6048240a57de32320c26a6fb33b5ad41e12bbe80e97d99bcd08920ab69d', 'i', 'search_path=pg_catalog'),
    ('protect_onboarding_completed_latch', '', '3f36eb126d39837f996c3e48250fb6407a5c7deab1137619c031e857090fce8f', 'v', NULL),
    ('protect_profile_billing_columns', '', '7d7bf2b5e83983f9871856b1826adc88be34b2897d4d6d7fb3ebd06839d0d08f', 'v', NULL),
    ('set_profile_safety_fingerprint', '', '2e0cf256af950263540cd1f7b86878badf99ca3037ce994fd43e4128ede34da2', 'v', 'search_path=pg_catalog, public')
  ) AS pp(name, args, sha, vol, config)
   WHERE (SELECT count(*) FROM pg_proc f WHERE f.pronamespace = 'public'::regnamespace AND f.proname = pp.name) <> 1
      OR NOT coalesce((SELECT f.proowner = 'postgres'::regrole AND NOT f.prosecdef AND f.provolatile::text = pp.vol
                              AND f.proconfig IS NOT DISTINCT FROM CASE WHEN pp.config IS NULL THEN NULL ELSE ARRAY[pp.config] END
                              AND encode(sha256(convert_to(f.prosrc, 'UTF8')), 'hex') = pp.sha
                         FROM pg_proc f WHERE f.oid = to_regprocedure('public.' || pp.name || '(' || pp.args || ')')), false)
  UNION ALL
  --      (c) No rewrite rule on those four tables.
  SELECT 'rewrite rule on a table written by the finish RPCs: ' || r.ev_class::regclass::text || '.' || r.rulename
    FROM pg_rewrite r WHERE r.ev_class IN ('public.profiles'::regclass, 'public.weekly_snapshots'::regclass, 'public.workout_logs'::regclass, 'public.exercise_personal_records'::regclass)
  UNION ALL
  --      (e) Executable expressions on those tables run as postgres on a
  --      finish write: trigger WHEN predicates, column DEFAULTs and
  --      generated columns, CHECK and other constraints, index expressions.
  --      Every non-system routine they reference (pg_depend) must be one of
  --      the pinned routines of (b), the trigger rows of (a) must have no
  --      WHEN predicate and no arguments, and no user-defined operator or
  --      cast may be referenced.
  SELECT 'expression on a table written by the finish RPCs references an unpinned routine, operator, cast or a non-built-in type (domain coercion): '
         || d.classid::regclass::text || ' -> ' || d.refclassid::regclass::text || ' ' || d.refobjid::text
    FROM pg_depend d
   WHERE ((d.classid = 'pg_attrdef'::regclass AND d.objid IN (SELECT ad.oid FROM pg_attrdef ad WHERE ad.adrelid IN ('public.profiles'::regclass, 'public.weekly_snapshots'::regclass, 'public.workout_logs'::regclass, 'public.exercise_personal_records'::regclass)))
       OR (d.classid = 'pg_constraint'::regclass AND d.objid IN (SELECT k.oid FROM pg_constraint k WHERE k.conrelid IN ('public.profiles'::regclass, 'public.weekly_snapshots'::regclass, 'public.workout_logs'::regclass, 'public.exercise_personal_records'::regclass)))
       OR (d.classid = 'pg_trigger'::regclass AND d.objid IN (SELECT t.oid FROM pg_trigger t WHERE t.tgrelid IN ('public.profiles'::regclass, 'public.weekly_snapshots'::regclass, 'public.workout_logs'::regclass, 'public.exercise_personal_records'::regclass)))
       OR (d.classid = 'pg_class'::regclass AND d.objid IN (SELECT i.indexrelid FROM pg_index i WHERE i.indrelid IN ('public.profiles'::regclass, 'public.weekly_snapshots'::regclass, 'public.workout_logs'::regclass, 'public.exercise_personal_records'::regclass))))
     AND ((d.refclassid = 'pg_proc'::regclass
           AND (SELECT f.pronamespace FROM pg_proc f WHERE f.oid = d.refobjid) <> 'pg_catalog'::regnamespace
           AND d.refobjid <> ALL (ARRAY[to_regprocedure('public.engine_a_finish_sets_problem(jsonb,jsonb)')::oid, to_regprocedure('public.engine_a_log_identity_guard()')::oid, to_regprocedure('public.engine_a_planning_digests_v1(integer,text,text,text,text,integer,integer,text,text[],text,text,text)')::oid, to_regprocedure('public.engine_a_planning_revision_v1(jsonb)')::oid, to_regprocedure('public.engine_a_set_planning_revision()')::oid, to_regprocedure('public.engine_a_utf8(text)')::oid, to_regprocedure('public.engine_a_writer_locks()')::oid, to_regprocedure('public.profile_safety_fingerprint(text,text[],text,text,text)')::oid, to_regprocedure('public.protect_onboarding_completed_latch()')::oid, to_regprocedure('public.protect_profile_billing_columns()')::oid, to_regprocedure('public.set_profile_safety_fingerprint()')::oid]))
       OR (d.refclassid = 'pg_operator'::regclass
           AND (SELECT o.oprnamespace FROM pg_operator o WHERE o.oid = d.refobjid) <> 'pg_catalog'::regnamespace)
       OR (d.refclassid = 'pg_cast'::regclass AND d.refobjid >= 16384)
       OR (d.refclassid = 'pg_type'::regclass
           AND NOT coalesce((SELECT ty.typtype = 'e' OR (ty.typtype = 'b' AND ty.typnamespace = 'pg_catalog'::regnamespace)
                               FROM pg_type ty WHERE ty.oid = d.refobjid), false)))
  UNION ALL
  --      (f) Column types of those tables are built-in base types or enums
  --      (no domain with its own CHECK, no user-defined base or composite
  --      type with its own I/O routines).
  SELECT 'column of a table written by the finish RPCs has a non-built-in type: '
         || a.attrelid::regclass::text || '.' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod)
    FROM pg_attribute a JOIN pg_type ty ON ty.oid = a.atttypid
   WHERE a.attrelid IN ('public.profiles'::regclass, 'public.weekly_snapshots'::regclass, 'public.workout_logs'::regclass, 'public.exercise_personal_records'::regclass) AND a.attnum > 0 AND NOT a.attisdropped
     AND NOT (ty.typtype = 'e' OR (ty.typtype = 'b' AND ty.typnamespace = 'pg_catalog'::regnamespace))
  UNION ALL
  --      (g) Those tables are plain tables, neither partitioned nor
  --      partitions, with no inheritance parent or child (a finish INSERT
  --      can never route into a relation whose triggers escape (a)).
  SELECT 'a table written by the finish RPCs is partitioned, a partition, or in an inheritance tree: ' || c.oid::regclass::text
    FROM pg_class c
   WHERE c.oid IN ('public.profiles'::regclass, 'public.weekly_snapshots'::regclass, 'public.workout_logs'::regclass, 'public.exercise_personal_records'::regclass)
     AND (c.relkind <> 'r' OR c.relispartition OR c.relhassubclass
          OR EXISTS (SELECT 1 FROM pg_inherits i WHERE i.inhrelid = c.oid OR i.inhparent = c.oid))
  UNION ALL
  -- C12. Index support routines. PostgreSQL calls operator-class support
  --      functions without an EXECUTE check. Every index on a
  --      client-writable relation or on a finish-written table uses only
  --      built-in operator classes.
  SELECT 'index uses a non-built-in operator class: ' || i.indexrelid::regclass::text || ' (' || o.opcname || ')'
    FROM pg_index i CROSS JOIN LATERAL unnest(i.indclass::oid[]) oc(oid) JOIN pg_opclass o ON o.oid = oc.oid
   WHERE (i.indrelid IN (SELECT c.oid FROM pg_class c
            WHERE c.relnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
              AND EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated']) r
                           WHERE has_table_privilege(r, c.oid, 'INSERT') OR has_table_privilege(r, c.oid, 'UPDATE')
                              OR has_table_privilege(r, c.oid, 'DELETE') OR has_table_privilege(r, c.oid, 'TRUNCATE')
                              OR has_any_column_privilege(r, c.oid, 'INSERT') OR has_any_column_privilege(r, c.oid, 'UPDATE'))) OR i.indrelid IN ('public.profiles'::regclass, 'public.weekly_snapshots'::regclass, 'public.workout_logs'::regclass, 'public.exercise_personal_records'::regclass))
     AND o.opcnamespace <> 'pg_catalog'::regnamespace
  UNION ALL
  -- C13. Expressions on client-writable relations (DEFAULTs, generated
  --      columns, CHECK and other constraints, index expressions, trigger
  --      WHEN) run as the client, except that a SECURITY DEFINER routine
  --      would run as its owner. None of them may reference one.
  SELECT 'expression on a client-writable relation references a SECURITY DEFINER routine: ' || f.oid::regprocedure::text
    FROM pg_depend d JOIN pg_proc f ON f.oid = d.refobjid
   WHERE d.refclassid = 'pg_proc'::regclass AND f.prosecdef
     AND NOT (f.pronamespace IN (SELECT n.oid FROM pg_namespace n WHERE n.nspname IN ('auth', 'storage', 'realtime')) AND EXISTS (SELECT 1 FROM pg_roles o WHERE o.oid = f.proowner
                        AND NOT o.rolsuper AND NOT o.rolbypassrls AND o.rolname <> 'postgres'
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'INSERT')
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'UPDATE')
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'DELETE')
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'TRUNCATE')
                        AND NOT has_any_column_privilege(o.oid, 'public.nutrition_plans', 'INSERT')
                        AND NOT has_any_column_privilege(o.oid, 'public.nutrition_plans', 'UPDATE')
                        AND NOT has_table_privilege(o.oid, 'public.profiles', 'DELETE')
                        AND NOT has_table_privilege(o.oid, 'public.profiles', 'TRUNCATE')
                        AND NOT has_function_privilege(o.oid, to_regprocedure('public.engine_a_save_plan(uuid,uuid,text,text,text,text,date,integer,date,jsonb,jsonb)'), 'EXECUTE')
                        AND NOT has_function_privilege(o.oid, to_regprocedure('public.replace_user_plans_atomic(uuid,uuid,text,text,date,integer,date,jsonb,jsonb,text,text,uuid)'), 'EXECUTE')
                        AND NOT has_function_privilege(o.oid, to_regprocedure('public.engine_a_save_current_decision(uuid,uuid,uuid,text,text,date,integer,date,jsonb,jsonb,text,text)'), 'EXECUTE')))
     AND ((d.classid = 'pg_attrdef'::regclass AND d.objid IN (SELECT ad.oid FROM pg_attrdef ad WHERE ad.adrelid IN (SELECT c.oid FROM pg_class c
            WHERE c.relnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
              AND EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated']) r
                           WHERE has_table_privilege(r, c.oid, 'INSERT') OR has_table_privilege(r, c.oid, 'UPDATE')
                              OR has_table_privilege(r, c.oid, 'DELETE') OR has_table_privilege(r, c.oid, 'TRUNCATE')
                              OR has_any_column_privilege(r, c.oid, 'INSERT') OR has_any_column_privilege(r, c.oid, 'UPDATE')))))
       OR (d.classid = 'pg_constraint'::regclass AND d.objid IN (SELECT k.oid FROM pg_constraint k WHERE k.conrelid IN (SELECT c.oid FROM pg_class c
            WHERE c.relnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
              AND EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated']) r
                           WHERE has_table_privilege(r, c.oid, 'INSERT') OR has_table_privilege(r, c.oid, 'UPDATE')
                              OR has_table_privilege(r, c.oid, 'DELETE') OR has_table_privilege(r, c.oid, 'TRUNCATE')
                              OR has_any_column_privilege(r, c.oid, 'INSERT') OR has_any_column_privilege(r, c.oid, 'UPDATE')))))
       OR (d.classid = 'pg_trigger'::regclass AND d.objid IN (SELECT t.oid FROM pg_trigger t WHERE t.tgrelid IN (SELECT c.oid FROM pg_class c
            WHERE c.relnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
              AND EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated']) r
                           WHERE has_table_privilege(r, c.oid, 'INSERT') OR has_table_privilege(r, c.oid, 'UPDATE')
                              OR has_table_privilege(r, c.oid, 'DELETE') OR has_table_privilege(r, c.oid, 'TRUNCATE')
                              OR has_any_column_privilege(r, c.oid, 'INSERT') OR has_any_column_privilege(r, c.oid, 'UPDATE')))))
       OR (d.classid = 'pg_class'::regclass AND d.objid IN (SELECT i.indexrelid FROM pg_index i WHERE i.indrelid IN (SELECT c.oid FROM pg_class c
            WHERE c.relnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
              AND EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated']) r
                           WHERE has_table_privilege(r, c.oid, 'INSERT') OR has_table_privilege(r, c.oid, 'UPDATE')
                              OR has_table_privilege(r, c.oid, 'DELETE') OR has_table_privilege(r, c.oid, 'TRUNCATE')
                              OR has_any_column_privilege(r, c.oid, 'INSERT') OR has_any_column_privilege(r, c.oid, 'UPDATE'))))))
  UNION ALL
  -- C14. Catalog hooks that PostgreSQL calls without a per-call EXECUTE
  --      check, on any relation, for writes and reads alike (direct,
  --      through views or through RPCs): index and operator-family support
  --      routines, operator implementations and estimators, type I/O,
  --      casts, aggregate support, range support, conversions, language
  --      handlers, text search parsers and templates, planner support
  --      functions. Database-wide, none of them may be SECURITY DEFINER, so
  --      every such call runs with the caller's own rights.
  SELECT 'SECURITY DEFINER routine used as a catalog hook (called without an EXECUTE check): '
         || x.hook || ' -> ' || f.oid::regprocedure::text
    FROM (SELECT h.hook, h.fn FROM (
          SELECT 'index support ' || p.amprocfamily::text AS hook, p.amproc::oid AS fn FROM pg_amproc p
UNION ALL SELECT 'operator ' || o.oprname, o.oprcode::oid FROM pg_operator o
UNION ALL SELECT 'operator restrict ' || o.oprname, o.oprrest::oid FROM pg_operator o
UNION ALL SELECT 'operator join ' || o.oprname, o.oprjoin::oid FROM pg_operator o
UNION ALL SELECT 'type input ' || t.typname, t.typinput::oid FROM pg_type t
UNION ALL SELECT 'type output ' || t.typname, t.typoutput::oid FROM pg_type t
UNION ALL SELECT 'type receive ' || t.typname, t.typreceive::oid FROM pg_type t
UNION ALL SELECT 'type send ' || t.typname, t.typsend::oid FROM pg_type t
UNION ALL SELECT 'type modin ' || t.typname, t.typmodin::oid FROM pg_type t
UNION ALL SELECT 'type modout ' || t.typname, t.typmodout::oid FROM pg_type t
UNION ALL SELECT 'type analyze ' || t.typname, t.typanalyze::oid FROM pg_type t
UNION ALL SELECT 'type subscript ' || t.typname, t.typsubscript::oid FROM pg_type t
UNION ALL SELECT 'cast ' || c.oid::text, c.castfunc FROM pg_cast c
UNION ALL SELECT 'aggregate ' || a.aggfnoid::text, f FROM pg_aggregate a,
            unnest(ARRAY[a.aggtransfn::oid, a.aggfinalfn::oid, a.aggcombinefn::oid, a.aggserialfn::oid,
                         a.aggdeserialfn::oid, a.aggmtransfn::oid, a.aggminvtransfn::oid, a.aggmfinalfn::oid]) f
UNION ALL SELECT 'range ' || r.rngtypid::text, f FROM pg_range r, unnest(ARRAY[r.rngcanonical::oid, r.rngsubdiff::oid]) f
UNION ALL SELECT 'conversion ' || v.conname, v.conproc::oid FROM pg_conversion v
UNION ALL SELECT 'language ' || l.lanname, f FROM pg_language l, unnest(ARRAY[l.lanplcallfoid, l.laninline, l.lanvalidator]) f
UNION ALL SELECT 'text search parser ' || s.prsname, f FROM pg_ts_parser s,
            unnest(ARRAY[s.prsstart::oid, s.prstoken::oid, s.prsend::oid, s.prsheadline::oid, s.prslextype::oid]) f
UNION ALL SELECT 'text search template ' || m.tmplname, f FROM pg_ts_template m, unnest(ARRAY[m.tmplinit::oid, m.tmpllexize::oid]) f
UNION ALL SELECT 'planner support of ' || p.oid::text, p.prosupport::oid FROM pg_proc p) h
 WHERE h.fn <> 0) x JOIN pg_proc f ON f.oid = x.fn
   WHERE f.prosecdef
  UNION ALL
  SELECT 'policy "Users manage own nutrition plans" is missing'
   WHERE NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = 'public.nutrition_plans'::regclass
                        AND p.polname = 'Users manage own nutrition plans')
  UNION ALL
  SELECT 'effective privilege differs: ' || v.r || ' ' || v.priv
    FROM (VALUES ('authenticated','SELECT',true), ('authenticated','INSERT',false),
                 ('authenticated','UPDATE',false), ('authenticated','DELETE',false),
                 ('authenticated','TRUNCATE',false), ('authenticated','REFERENCES',false),
                 ('authenticated','TRIGGER',false),
                 ('anon','SELECT',false), ('anon','INSERT',false), ('anon','UPDATE',false),
                 ('anon','DELETE',false), ('anon','TRUNCATE',false),
                 ('service_role','SELECT',true), ('service_role','INSERT',true),
                 ('service_role','UPDATE',true), ('service_role','DELETE',true)) v(r, priv, want)
   WHERE has_table_privilege(v.r, 'public.nutrition_plans', v.priv) IS DISTINCT FROM v.want
  UNION ALL
  SELECT 'effective privilege on profiles differs: ' || v.r || ' ' || v.priv
    FROM (VALUES ('anon','DELETE',false), ('anon','TRUNCATE',false),
                 ('authenticated','DELETE',false), ('authenticated','TRUNCATE',false),
                 ('authenticated','SELECT',true), ('service_role','DELETE',true)) v(r, priv, want)
   WHERE has_table_privilege(v.r, 'public.profiles', v.priv) IS DISTINCT FROM v.want
  UNION ALL
  SELECT 'profile editing lost: authenticated has no column-level ' || v.priv || ' on profiles'
    FROM (VALUES ('INSERT'), ('UPDATE')) v(priv)
   WHERE NOT has_any_column_privilege('authenticated', 'public.profiles', v.priv)
  UNION ALL
  SELECT 'a column-level ' || v.priv || ' path exists for ' || v.r
    FROM (VALUES ('authenticated','INSERT'), ('authenticated','UPDATE'),
                 ('anon','SELECT'), ('anon','INSERT'), ('anon','UPDATE')) v(r, priv)
   WHERE has_any_column_privilege(v.r, 'public.nutrition_plans', v.priv)
  UNION ALL
  SELECT 'authenticated grants are not exactly SELECT from postgres'
   WHERE (SELECT string_agg(a.privilege_type || '/' || a.grantor::regrole::text || '/' || a.is_grantable,
                          ',' ORDER BY a.privilege_type COLLATE "C")
       FROM pg_class c, aclexplode(c.relacl) a
      WHERE c.oid = 'public.nutrition_plans'::regclass AND a.grantee = 'authenticated'::regrole) IS DISTINCT FROM 'SELECT/postgres/false'
  UNION ALL
  SELECT 'client path deletes profiles: ' || CASE WHEN x.via THEN 'through a referential action' ELSE 'directly' END
    FROM (WITH RECURSIVE
      start(rel, op) AS (
        SELECT c.oid, op.op
          FROM pg_class c
          CROSS JOIN (VALUES ('d'), ('u')) op(op)
         WHERE c.relnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
           AND c.relkind IN ('r', 'p')
           AND EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated']) r
                        WHERE (op.op = 'd' AND (has_table_privilege(r, c.oid, 'DELETE')
                                                OR has_table_privilege(r, c.oid, 'TRUNCATE')))
                           OR (op.op = 'u' AND has_any_column_privilege(r, c.oid, 'UPDATE')))
           
        UNION
        -- (d) Privileged starts: the UPDATEs made by the finish RPCs. Their
        -- referential actions are followed like a client's.
        SELECT v.rel, v.op FROM (VALUES ('public.profiles'::regclass::oid, 'u'), ('public.weekly_snapshots'::regclass::oid, 'u')) v(rel, op)),
      reach(rel, op, via) AS (
        SELECT rel, op, false FROM start
        UNION
        SELECT k.conrelid,
               CASE WHEN r.op = 'd' AND k.confdeltype = 'c' THEN 'd' ELSE 'u' END,
               true
          FROM reach r JOIN pg_constraint k ON k.contype = 'f' AND k.confrelid = r.rel
         WHERE (r.op = 'd' AND k.confdeltype IN ('c', 'n', 'd'))
            OR (r.op = 'u' AND k.confupdtype IN ('c', 'n', 'd')))
    SELECT rel, op, via FROM reach) x WHERE x.rel = 'public.profiles'::regclass AND x.op = 'd'
  UNION ALL
  -- Inventory rule: the set of relations a client operation (direct, or
  -- through a finish RPC) can modify through a referential action, which
  -- runs as the table owner and evaluates that table's DEFAULTs, CHECKs,
  -- index expressions and triggers with the owner's rights, must be empty.
  SELECT 'relation modified with owner rights through a client-triggered referential action (outside the elevated inventory): '
         || x.rel::regclass::text || ' (' || x.op || ')'
    FROM (WITH RECURSIVE
      start(rel, op) AS (
        SELECT c.oid, op.op
          FROM pg_class c
          CROSS JOIN (VALUES ('d'), ('u')) op(op)
         WHERE c.relnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
           AND c.relkind IN ('r', 'p')
           AND EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated']) r
                        WHERE (op.op = 'd' AND (has_table_privilege(r, c.oid, 'DELETE')
                                                OR has_table_privilege(r, c.oid, 'TRUNCATE')))
                           OR (op.op = 'u' AND has_any_column_privilege(r, c.oid, 'UPDATE')))
           
        UNION
        -- (d) Privileged starts: the UPDATEs made by the finish RPCs. Their
        -- referential actions are followed like a client's.
        SELECT v.rel, v.op FROM (VALUES ('public.profiles'::regclass::oid, 'u'), ('public.weekly_snapshots'::regclass::oid, 'u')) v(rel, op)),
      reach(rel, op, via) AS (
        SELECT rel, op, false FROM start
        UNION
        SELECT k.conrelid,
               CASE WHEN r.op = 'd' AND k.confdeltype = 'c' THEN 'd' ELSE 'u' END,
               true
          FROM reach r JOIN pg_constraint k ON k.contype = 'f' AND k.confrelid = r.rel
         WHERE (r.op = 'd' AND k.confdeltype IN ('c', 'n', 'd'))
            OR (r.op = 'u' AND k.confupdtype IN ('c', 'n', 'd')))
    SELECT rel, op, via FROM reach) x WHERE x.via
     AND NOT EXISTS (SELECT 1 FROM pg_class mc WHERE mc.oid = x.rel AND mc.relnamespace IN (SELECT n.oid FROM pg_namespace n WHERE n.nspname IN ('auth', 'storage', 'realtime')) AND EXISTS (SELECT 1 FROM pg_roles o WHERE o.oid = mc.relowner
                        AND NOT o.rolsuper AND NOT o.rolbypassrls AND o.rolname <> 'postgres'
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'INSERT')
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'UPDATE')
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'DELETE')
                        AND NOT has_table_privilege(o.oid, 'public.nutrition_plans', 'TRUNCATE')
                        AND NOT has_any_column_privilege(o.oid, 'public.nutrition_plans', 'INSERT')
                        AND NOT has_any_column_privilege(o.oid, 'public.nutrition_plans', 'UPDATE')
                        AND NOT has_table_privilege(o.oid, 'public.profiles', 'DELETE')
                        AND NOT has_table_privilege(o.oid, 'public.profiles', 'TRUNCATE')
                        AND NOT has_function_privilege(o.oid, to_regprocedure('public.engine_a_save_plan(uuid,uuid,text,text,text,text,date,integer,date,jsonb,jsonb)'), 'EXECUTE')
                        AND NOT has_function_privilege(o.oid, to_regprocedure('public.replace_user_plans_atomic(uuid,uuid,text,text,date,integer,date,jsonb,jsonb,text,text,uuid)'), 'EXECUTE')
                        AND NOT has_function_privilege(o.oid, to_regprocedure('public.engine_a_save_current_decision(uuid,uuid,uuid,text,text,date,integer,date,jsonb,jsonb,text,text)'), 'EXECUTE')))
  UNION ALL
  SELECT 'client path reaches nutrition_plans through a referential action (' || x.op || ')'
    FROM (WITH RECURSIVE
      start(rel, op) AS (
        SELECT c.oid, op.op
          FROM pg_class c
          CROSS JOIN (VALUES ('d'), ('u')) op(op)
         WHERE c.relnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
           AND c.relkind IN ('r', 'p')
           AND EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated']) r
                        WHERE (op.op = 'd' AND (has_table_privilege(r, c.oid, 'DELETE')
                                                OR has_table_privilege(r, c.oid, 'TRUNCATE')))
                           OR (op.op = 'u' AND has_any_column_privilege(r, c.oid, 'UPDATE')))
           
        UNION
        -- (d) Privileged starts: the UPDATEs made by the finish RPCs. Their
        -- referential actions are followed like a client's.
        SELECT v.rel, v.op FROM (VALUES ('public.profiles'::regclass::oid, 'u'), ('public.weekly_snapshots'::regclass::oid, 'u')) v(rel, op)),
      reach(rel, op, via) AS (
        SELECT rel, op, false FROM start
        UNION
        SELECT k.conrelid,
               CASE WHEN r.op = 'd' AND k.confdeltype = 'c' THEN 'd' ELSE 'u' END,
               true
          FROM reach r JOIN pg_constraint k ON k.contype = 'f' AND k.confrelid = r.rel
         WHERE (r.op = 'd' AND k.confdeltype IN ('c', 'n', 'd'))
            OR (r.op = 'u' AND k.confupdtype IN ('c', 'n', 'd')))
    SELECT rel, op, via FROM reach) x WHERE x.rel = 'public.nutrition_plans'::regclass AND x.via
  UNION ALL
  SELECT 'relation reached by a client-triggered referential action has a user trigger on that operation: '
         || x.rel::regclass::text || '.' || t.tgname || ' (' || x.op || ')'
    FROM (WITH RECURSIVE
      start(rel, op) AS (
        SELECT c.oid, op.op
          FROM pg_class c
          CROSS JOIN (VALUES ('d'), ('u')) op(op)
         WHERE c.relnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
           AND c.relkind IN ('r', 'p')
           AND EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated']) r
                        WHERE (op.op = 'd' AND (has_table_privilege(r, c.oid, 'DELETE')
                                                OR has_table_privilege(r, c.oid, 'TRUNCATE')))
                           OR (op.op = 'u' AND has_any_column_privilege(r, c.oid, 'UPDATE')))
           
        UNION
        -- (d) Privileged starts: the UPDATEs made by the finish RPCs. Their
        -- referential actions are followed like a client's.
        SELECT v.rel, v.op FROM (VALUES ('public.profiles'::regclass::oid, 'u'), ('public.weekly_snapshots'::regclass::oid, 'u')) v(rel, op)),
      reach(rel, op, via) AS (
        SELECT rel, op, false FROM start
        UNION
        SELECT k.conrelid,
               CASE WHEN r.op = 'd' AND k.confdeltype = 'c' THEN 'd' ELSE 'u' END,
               true
          FROM reach r JOIN pg_constraint k ON k.contype = 'f' AND k.confrelid = r.rel
         WHERE (r.op = 'd' AND k.confdeltype IN ('c', 'n', 'd'))
            OR (r.op = 'u' AND k.confupdtype IN ('c', 'n', 'd')))
    SELECT rel, op, via FROM reach) x JOIN pg_trigger t ON t.tgrelid = x.rel AND NOT t.tgisinternal
   WHERE x.via AND ((x.op = 'd' AND (t.tgtype::int & 8) <> 0) OR (x.op = 'u' AND (t.tgtype::int & 16) <> 0))
  UNION ALL
  SELECT 'relation reached by a client-triggered referential action has a rewrite rule: '
         || x.rel::regclass::text || '.' || r.rulename
    FROM (WITH RECURSIVE
      start(rel, op) AS (
        SELECT c.oid, op.op
          FROM pg_class c
          CROSS JOIN (VALUES ('d'), ('u')) op(op)
         WHERE c.relnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
           AND c.relkind IN ('r', 'p')
           AND EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated']) r
                        WHERE (op.op = 'd' AND (has_table_privilege(r, c.oid, 'DELETE')
                                                OR has_table_privilege(r, c.oid, 'TRUNCATE')))
                           OR (op.op = 'u' AND has_any_column_privilege(r, c.oid, 'UPDATE')))
           
        UNION
        -- (d) Privileged starts: the UPDATEs made by the finish RPCs. Their
        -- referential actions are followed like a client's.
        SELECT v.rel, v.op FROM (VALUES ('public.profiles'::regclass::oid, 'u'), ('public.weekly_snapshots'::regclass::oid, 'u')) v(rel, op)),
      reach(rel, op, via) AS (
        SELECT rel, op, false FROM start
        UNION
        SELECT k.conrelid,
               CASE WHEN r.op = 'd' AND k.confdeltype = 'c' THEN 'd' ELSE 'u' END,
               true
          FROM reach r JOIN pg_constraint k ON k.contype = 'f' AND k.confrelid = r.rel
         WHERE (r.op = 'd' AND k.confdeltype IN ('c', 'n', 'd'))
            OR (r.op = 'u' AND k.confupdtype IN ('c', 'n', 'd')))
    SELECT rel, op, via FROM reach) x JOIN pg_rewrite r ON r.ev_class = x.rel AND r.rulename <> '_RETURN'
   WHERE x.via) x(p);
  IF v IS NOT NULL THEN
    RAISE EXCEPTION 'M4 postcondition failed: %', v;
  END IF;
  SELECT string_agg(p, '; ' ORDER BY p COLLATE "C") INTO v FROM (
  SELECT 'nutrition_plans.' || k || ' differs from the expected post-M4 catalog'
    FROM (SELECT CASE WHEN coalesce((SELECT f.proowner = 'postgres'::regrole AND NOT f.prosecdef AND f.provolatile = 's'
                         AND f.proconfig = ARRAY['search_path=pg_catalog, public']
                         AND f.proacl::text = '{postgres=X/postgres}'
                         AND encode(sha256(convert_to(f.prosrc, 'UTF8')), 'hex') = 'e9427ea4dbb3ec0a0fc00c0548e25682a61b71fa1281a1eb819dd1c518944147'
                         AND (SELECT count(*) FROM pg_proc g WHERE g.pronamespace = 'public'::regnamespace
                                AND g.proname = 'engine_a_table_catalog') = 1
                    FROM pg_proc f WHERE f.oid = to_regprocedure('public.engine_a_table_catalog(regclass)')), false) THEN public.engine_a_table_catalog('public.nutrition_plans'::regclass) END AS a,
                 jsonb_set((SELECT cat FROM _m4_catalog_before), '{acl}', coalesce((SELECT jsonb_agg(x ORDER BY x::text COLLATE "C")
                     FROM jsonb_array_elements(((SELECT cat FROM _m4_catalog_before)) -> 'acl') x
                    WHERE NOT (x ->> 0 = 'authenticated' AND x ->> 1 IN ('INSERT','UPDATE','DELETE'))), '[]'::jsonb)) AS b) s,
         unnest(ARRAY['owner','rls','force_rls','acl','columns','constraints','indexes','triggers','internal_triggers','policies']) k
   WHERE (s.a -> k) IS DISTINCT FROM (s.b -> k)
  UNION ALL
  SELECT 'profiles.' || k || ' differs from the expected post-M4 catalog'
    FROM (SELECT CASE WHEN coalesce((SELECT f.proowner = 'postgres'::regrole AND NOT f.prosecdef AND f.provolatile = 's'
                         AND f.proconfig = ARRAY['search_path=pg_catalog, public']
                         AND f.proacl::text = '{postgres=X/postgres}'
                         AND encode(sha256(convert_to(f.prosrc, 'UTF8')), 'hex') = 'e9427ea4dbb3ec0a0fc00c0548e25682a61b71fa1281a1eb819dd1c518944147'
                         AND (SELECT count(*) FROM pg_proc g WHERE g.pronamespace = 'public'::regnamespace
                                AND g.proname = 'engine_a_table_catalog') = 1
                    FROM pg_proc f WHERE f.oid = to_regprocedure('public.engine_a_table_catalog(regclass)')), false) THEN public.engine_a_table_catalog('public.profiles'::regclass) END AS a,
                 jsonb_set((SELECT cat_profiles FROM _m4_catalog_before), '{acl}', coalesce((SELECT jsonb_agg(x ORDER BY x::text COLLATE "C")
                     FROM jsonb_array_elements(((SELECT cat_profiles FROM _m4_catalog_before)) -> 'acl') x
                    WHERE NOT (x ->> 0 IN ('anon', 'authenticated') AND x ->> 1 IN ('DELETE','TRUNCATE'))), '[]'::jsonb)) AS b) s,
         unnest(ARRAY['owner','rls','force_rls','acl','columns','constraints','indexes','triggers','internal_triggers','policies']) k
   WHERE (s.a -> k) IS DISTINCT FROM (s.b -> k)) x(p);
  IF v IS NOT NULL THEN
    RAISE EXCEPTION 'M4 postcondition failed: %', v;
  END IF;

  -- Probes. EXPLAIN without ANALYZE runs the executor's permission check
  -- but never executes the statement, so no row trigger or statement
  -- trigger can fire. Role setup is checked separately and an unexpected
  -- setup failure aborts the file. The outer subtransaction always rolls
  -- back, which undoes SET LOCAL ROLE.
  FOREACH stmt IN ARRAY ARRAY[
    'EXPLAIN (COSTS OFF) INSERT INTO public.nutrition_plans (user_id) SELECT user_id FROM public.nutrition_plans WHERE false',
    'EXPLAIN (COSTS OFF) UPDATE public.nutrition_plans SET user_id = user_id WHERE false',
    'EXPLAIN (COSTS OFF) DELETE FROM public.nutrition_plans WHERE false',
    'EXPLAIN (COSTS OFF) SELECT 1 FROM public.nutrition_plans WHERE false'] LOOP
    BEGIN
      EXECUTE 'SET LOCAL ROLE authenticated';
      IF current_user <> 'authenticated' THEN
        RAISE EXCEPTION USING ERRCODE = 'EAM4S', MESSAGE = 'M4 probe setup failed: SET ROLE authenticated';
      END IF;
      BEGIN
        EXECUTE stmt;
        IF stmt NOT LIKE 'EXPLAIN (COSTS OFF) SELECT%' THEN
          probe_fail := probe_fail || ('allowed: ' || stmt);
        END IF;
      EXCEPTION WHEN insufficient_privilege THEN
        IF stmt LIKE 'EXPLAIN (COSTS OFF) SELECT%' THEN
          probe_fail := probe_fail || ('SELECT refused: ' || SQLERRM);
        ELSIF SQLERRM IS DISTINCT FROM 'permission denied for table nutrition_plans' THEN
          probe_fail := probe_fail || ('unexpected denial: ' || SQLERRM);
        END IF;
      END;
      RAISE EXCEPTION USING ERRCODE = 'EAM4P', MESSAGE = 'm4 probe rollback';
    EXCEPTION WHEN SQLSTATE 'EAM4P' THEN NULL;
    END;
  END LOOP;
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'M4 postcondition failed: role not restored after probes';
  END IF;
  IF cardinality(probe_fail) > 0 THEN
    RAISE EXCEPTION 'M4 postcondition failed: probes: %', array_to_string(probe_fail, '; ');
  END IF;
END
$post$;

INSERT INTO public.engine_a_migration_events (step, action, evidence)
VALUES ('M4', 'applied', jsonb_build_object(
  'catalog_before', (SELECT cat FROM _m4_catalog_before),
  'catalog_before_profiles', (SELECT cat_profiles FROM _m4_catalog_before),
  'revoked', jsonb_build_array(
    jsonb_build_object('roles', jsonb_build_array('authenticated'), 'table', 'public.nutrition_plans',
                       'privileges', jsonb_build_array('DELETE','INSERT','UPDATE')),
    jsonb_build_object('roles', jsonb_build_array('anon','authenticated'), 'table', 'public.profiles',
                       'privileges', jsonb_build_array('DELETE','TRUNCATE'))),
  'nutrition_rows', (SELECT count(*) FROM public.nutrition_plans)));

COMMIT;
