-- PRECHECK_engine_a_m3.sql
-- Read-only. Run BEFORE 20261127140000_engine_a_m3_writers.sql, as postgres,
-- in the SQL Editor. Expected: every row PASS. A FAIL means stop and report
-- the row; the forward file would refuse anyway.
WITH r(n, check_name, ok, detail) AS (
  SELECT 1, 'server: PostgreSQL >= 15, UTF8, run as postgres',
         current_setting('server_version_num')::int >= 150000 AND current_setting('server_encoding') = 'UTF8'
         AND current_user = 'postgres',
         current_setting('server_version') || ' ' || current_setting('server_encoding') || ' ' || current_user
  UNION ALL
  SELECT 2, 'ledger: latest M1 and M2 applied, M3-M5 not applied',
         (SELECT string_agg(step || ':' || action, ',' ORDER BY step COLLATE "C")
            FROM (SELECT DISTINCT ON (step) step, action FROM public.engine_a_migration_events
                   ORDER BY step, id DESC) x) IN ('M1:applied,M2:applied', 'M1:applied,M2:applied,M3:dropped'),
         (SELECT string_agg(step || ':' || action, ',' ORDER BY id) FROM public.engine_a_migration_events)
  UNION ALL
  SELECT 3, 'control: off, admission disabled',
         EXISTS (SELECT 1 FROM public.engine_a_control WHERE id = 1 AND state = 'off' AND NOT admission_enabled),
         (SELECT 'releases=' || count(*) FROM public.engine_a_releases)
  UNION ALL
  SELECT 4, 'M2 check set passes (M2 exactly as installed; routines at the M1 baseline)',
         NOT EXISTS (SELECT 1 FROM public.engine_a_m2_problems() p
                      WHERE NOT (p = 'a plan or log row carries provenance or identity before M3'
                                 AND NOT EXISTS (SELECT 1 FROM public.workout_plans
                                                  WHERE plan_source IS DISTINCT FROM 'current'
                                                    AND num_nonnulls(plan_source, plan_schema_version, content_revision,
                                                          schedule_revision, release_id, manifest_sha256, eligibility_id,
                                                          planning_revision, planning_field_digests, attempt_digest) <> 0)
                                 AND NOT EXISTS (SELECT 1 FROM public.workout_logs
                                                  WHERE num_nonnulls(content_revision, schedule_revision, session_index) <> 0))),
         (SELECT string_agg(p, '; ') FROM public.engine_a_m2_problems() p)
  UNION ALL
  SELECT 5, 'replace_user_plans_atomic: one overload, 11 arguments, pinned body',
         (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'replace_user_plans_atomic') = 1
         AND (SELECT encode(sha256(convert_to(p.prosrc, 'UTF8')), 'hex') FROM pg_proc p
               WHERE p.oid = to_regprocedure('public.replace_user_plans_atomic(uuid, uuid, text, text, date, integer, date, jsonb, jsonb, text, text)'))
             = '84d639ad0f9b3fe0e7836508dee7a7e9d9a5ebf51d65652b579637a82a04f0cb',
         (SELECT string_agg(p.oid::regprocedure::text || ' ' || encode(sha256(convert_to(p.prosrc, 'UTF8')), 'hex'), '; ')
            FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'replace_user_plans_atomic')
  UNION ALL
  SELECT 6, 'finish_strength_workout: one overload, pinned body',
         (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'finish_strength_workout') = 1
         AND (SELECT encode(sha256(convert_to(p.prosrc, 'UTF8')), 'hex') FROM pg_proc p
               WHERE p.oid = to_regprocedure('public.finish_strength_workout(uuid, timestamptz, text, integer, jsonb, uuid, smallint)'))
             = '6eba32efab52a2104d3a23217bad4abd480518ac7ba43d4c883441e2652b05eb',
         (SELECT string_agg(p.oid::regprocedure::text || ' ' || encode(sha256(convert_to(p.prosrc, 'UTF8')), 'hex'), '; ')
            FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'finish_strength_workout')
  UNION ALL
  SELECT 7, 'routine ACLs (recorded for the report)', true,
         (SELECT string_agg(p.proname || '=' || coalesce(p.proacl::text, 'default'), '; ' ORDER BY p.proname)
            FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
             AND p.proname IN ('replace_user_plans_atomic', 'finish_strength_workout', 'get_active_plan_safety_status'))
  UNION ALL
  SELECT 8, 'workout_plans: exactly the one SELECT policy, unfiltered',
         (SELECT string_agg(p.polname || ':' || p.polcmd::text || ':' || pg_get_expr(p.polqual, p.polrelid)
                            || ':' || coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '-')
                            || ':' || p.polroles::text, ';')
            FROM pg_policy p WHERE p.polrelid = 'public.workout_plans'::regclass)
         = 'Users can read own workout plans:r:(auth.uid() = user_id):-:{0}',
         (SELECT string_agg(p.polname || ':' || p.polcmd::text || ':' || pg_get_expr(p.polqual, p.polrelid), ';')
            FROM pg_policy p WHERE p.polrelid = 'public.workout_plans'::regclass)
  UNION ALL
  SELECT 9, 'service_role: UPDATE on attempts and INSERT on offers (M3 revokes them); no column grants there',
         has_table_privilege('service_role', 'public.engine_a_attempts', 'UPDATE')
         AND has_table_privilege('service_role', 'public.engine_a_schedule_offers', 'INSERT')
         AND NOT EXISTS (SELECT 1 FROM pg_attribute a
                          WHERE a.attrelid IN ('public.engine_a_attempts'::regclass, 'public.engine_a_schedule_offers'::regclass)
                            AND a.attnum > 0 AND a.attacl IS NOT NULL), NULL
  UNION ALL
  SELECT 16, 'effective privileges on the 4 Engine A tables exactly M1 (all privileges, MAINTAIN on 17+, column grants)',
         (SELECT string_agg(r.rl || ' ' || r.pr || ' on ' || r.tbl, ', ')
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
                ELSE has_table_privilege(r.rl, r.tbl, r.pr) END)) IS NULL,
         (SELECT string_agg(r.rl || ' ' || r.pr || ' on ' || r.tbl, ', ')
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
                ELSE has_table_privilege(r.rl, r.tbl, r.pr) END))
  UNION ALL
  SELECT 10, 'dependencies: user_entitlements, nutrition_plans, profiles anchors, weekly_snapshots key, unique indexes',
         (SELECT count(*) FROM (VALUES ('user_entitlements','user_id','uuid'), ('user_entitlements','active','boolean'),
                 ('user_entitlements','access_expires_at','timestamp with time zone'),
                 ('user_entitlements','last_synced_at','timestamp with time zone'),
                 ('nutrition_plans','id','uuid'), ('nutrition_plans','user_id','uuid'),
                 ('nutrition_plans','plan_data','jsonb'), ('nutrition_plans','is_active','boolean'),
                 ('nutrition_plans','client_attempt_id','uuid'),
                 ('profiles','first_plan_at','timestamp with time zone'),
                 ('profiles','last_plan_adjustment_at','timestamp with time zone'),
                 ('weekly_snapshots','week_start','date')) x(t, c, typ)
             JOIN pg_attribute a ON a.attrelid = to_regclass('public.' || x.t) AND a.attname = x.c
                                AND NOT a.attisdropped AND format_type(a.atttypid, a.atttypmod) = x.typ) = 12
         AND to_regclass('public.workout_logs_user_attempt_uniq') IS NOT NULL
         AND to_regclass('public.workout_plans_user_attempt_uniq') IS NOT NULL
         AND to_regclass('public.workout_plans_one_active_per_user') IS NOT NULL
         AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'weekly_snapshots_user_id_week_start_key'),
         NULL
  UNION ALL
  SELECT 11, 'no M3 function exists yet',
         NOT EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace
                      AND proname IN ('engine_a_canonical_json','engine_a_content_revision','engine_a_placement_problem',
                        'engine_a_plan_v2_problem','engine_a_finish_sets_problem','engine_a_plan_save_gate',
                        'engine_a_record_refusal','engine_a_save_current_decision','engine_a_save_plan',
                        'engine_a_finalize_attempt','engine_a_schedule_lock','engine_a_schedule_apply',
                        'engine_a_schedule_offer','engine_a_schedule_confirm','engine_a_schedule_save','engine_a_current_request_digest','engine_a_writer_locks','engine_a_attempt_id_used',
                        'finish_engine_a_workout','engine_a_m3_problems')), NULL
  UNION ALL
  SELECT 12, 'no Engine A data and no open attempt',
         NOT EXISTS (SELECT 1 FROM public.engine_a_attempts WHERE state IN ('admitted', 'in_progress_unknown')) AND NOT EXISTS (SELECT 1 FROM public.engine_a_schedule_revisions)
         AND NOT EXISTS (SELECT 1 FROM public.engine_a_schedule_offers) AND NOT EXISTS (SELECT 1 FROM public.exercise_personal_records),
         NULL
  UNION ALL
  SELECT 13, 'canonical encoding primitive: to_json(text) escapes as JSON.stringify (known answer)',
         to_json(E'a"b\\c\n\t\u0001\u001f\u007f é😀 '::text)::text = E'"a\\"b\\\\c\\n\\t\\u0001\\u001f\u007f é😀 "',
         to_json(E'a"b\\c\n\t\u0001\u001f\u007f é😀 '::text)::text
  UNION ALL
  SELECT 14, 'canonical key order: COLLATE "C" is UTF-8 byte order on this server',
         (SELECT string_agg(k, ',' ORDER BY k COLLATE "C") FROM unnest(ARRAY['é', 'z', 'B', 'a', '😀', E'！']) k)
         = 'B,a,z,é,' || E'！' || ',😀', NULL
  UNION ALL
  SELECT 15, 'isolation level of this session (writers use the default)', true,
         current_setting('default_transaction_isolation')
)
SELECT n, check_name, CASE WHEN ok THEN 'PASS' ELSE 'FAIL' END AS result, detail FROM r ORDER BY n;
