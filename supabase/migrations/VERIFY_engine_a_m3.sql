-- VERIFY_engine_a_m3.sql
-- Read-only. Run right after 20261127140000_engine_a_m3_writers.sql, as
-- postgres, in the SQL Editor. Expected: one row  result | all checks | PASS.
-- Independent of search_path (catalog names and built-ins are qualified).
-- 1. Body pins: sha256 of prosrc, volatility, and sha256 of the argument
--    list (names, types, defaults) plus result type, of every M3 function, of the
--    wrapper and the new legacy finish, and of the M1/M2 helpers the check
--    set uses (so the check set cannot vouch for itself).
-- 2. The shared check set public.engine_a_m3_problems() (also run by the
--    forward file before COMMIT).
WITH pins(name, sha, vol, sig) AS (VALUES
    ('engine_a_attempt_id_used', 'd1f937c64f1a48944a030e2e4f8d87921a6341dd5d83bd862255bef41b71bf47', 's', 'c6bec9fb80b502e1a246d3caf2cf6cfe4813b95465692062b4e705f30eb70065'),
    ('engine_a_canonical_json', '33c0753007ed2aac49a94d7c24d5fe8c363ee36b072bb67d4d021eb5619fffbb', 's', '99bfde8bbcea64808fa660fb79eb483c7c9a32632bc0e0dad2aabd0ced45d951'),
    ('engine_a_content_revision', '677ceee1f5255a111545030e87cf632be4bf2efa8661c02f2ca0395699b66a4f', 's', 'e421a6c3fdbe67b297c4f19bd68fcf04fa886452de5108017583dced02116426'),
    ('engine_a_current_request_digest', '783a1e362a0e3e4e44931630ea1ffbef9e01d0051b04b21097b24fde60cd3d8c', 's', '880e18ebe175f336cd6464af65ec15a0260be591d67a52447d933f2c485de509'),
    ('engine_a_finalize_attempt', '7bdfcd2ae28ed12e047042af59bf6038d928c770121842519d6338cfffc4432f', 'v', '8efb4af944c0684f0b2a8fcae3c722b828a621c3705c69265be32c51805ad7a1'),
    ('engine_a_finish_sets_problem', '081e9b7b2df8d8bc3730d92c2b12f72c80d365dc5c4dc1a8e55549c977ce9b61', 's', '71eb046b83b42188576f002164718e84eb4602affba5982d4aa13859406b72ba'),
    ('engine_a_m3_problems', 'b3e9769e35fafc510e4b15b0ca95204876eee466ba542342aeb8d63996c362a7', 's', '5bf609efefa416b3c78fe8eb00123b25e1ca5920fb84501ebf998a42d0076a5b'),
    ('engine_a_placement_problem', 'c864106d8d1cd85cc6a3f26fe4239b3b446d5f4165baf42d64fa72e069e65b26', 's', '5eff1ccd64c0f17267986f0742784c38a1668600b6c69e590eed15d1a5d0cc55'),
    ('engine_a_plan_save_gate', '4ea3f9f1e08930932c9d0837f15a35289d71f4850065cae5684e8e3d69f01f2d', 'v', '7aea5c3a54e9ea17c3a2f3c8517ff47bed38f74c7c43c9751fb1ac4cda6f0081'),
    ('engine_a_plan_v2_problem', '1b772a0f945cadbe00e1f596a79fd5409968f0ba1e5e136957ae02f2fb271a93', 's', 'c42f58f18eb657438e6464d441cce85f5dce4cc0b06c52266377923b4bf5c108'),
    ('engine_a_record_refusal', '851acb01a658adcee8a9ab14e0d643d65178f3ccbc9bad917067fea96660a30e', 'v', '2d99444035d41098ea70433f56c31b21c4d7aadda866ca8f9332293c658a5abc'),
    ('engine_a_routine_baseline', 'a9a6673d240650e957487843e2d13d523b2ab0c45fd5a82de9dd0dd7314fb07b', 's', '4d317dc62c0e9e4b5b8ebf5de1f0c27975e5f691cd15b04dc7373c59a19bb687'),
    ('engine_a_save_current_decision', 'fec404957c30b671ede2dfbe086a47241d84f1f449f732b30c953c27ae6d5ea0', 'v', 'b9591435bd7cbd1377968739517684473e6094eb060114b9c48efe1450c451bf'),
    ('engine_a_save_plan', '8e905759faa5def101a38cf64d9516fef2b6149fc38b98e9ba9b169bacf0c9c8', 'v', '4f0d73b6bc45ee5e0a672706467aa9735ea885a3cbe5b82d6fd5281617b17251'),
    ('engine_a_schedule_apply', '2d3ed0cf1513880372fd0808e7ce88b876dda34b1b2ff3a6d8516be59c2fc761', 'v', 'afd207b4df259d6116bfb4d8daaeb54a13f76a9f2b599958579b5e5657098897'),
    ('engine_a_schedule_confirm', 'e4a47d3a7e36caa971700a3d0e735a4b312383993bdd6c594c6dc489cef6e397', 'v', 'f7e9ba90ab33749aadc33c6643fdad1a3f02677eefd377e946431423e1c7ae4d'),
    ('engine_a_schedule_lock', '184fdd0ed61c3c9c1e2a98f2a8c41053e4ef6ce72241ad17aa331a3485e52ff3', 'v', 'ca77e2e9e8f741d380e4419d30256715f76bd08773faf9f80b72b9e930d79afb'),
    ('engine_a_schedule_offer', 'ac033a597c83861d291b6538e51f6cfc0c32d533bf338a09a0e82f18b8a21a74', 'v', '3ce447607cd6f94eccc9c584db73b0b76ba5223bc461ec33b478885f4edca8a4'),
    ('engine_a_schedule_save', '6650ffe213017ec5b37b0de492f29fba26f403def44aa048a1a71779e6c45f47', 'v', 'd8c02c7bb0d717cfd047cf771aa471e26dbcc3fd3c816bd561149accdcb5ff50'),
    ('engine_a_table_catalog', 'e9427ea4dbb3ec0a0fc00c0548e25682a61b71fa1281a1eb819dd1c518944147', 's', '6327bfe29bbe612cc68ef70d18311a786f0f951283c9ab05377350a643a81575'),
    ('engine_a_utf8', '2ebff47fd44cdad275f1eec3e7d1a73a764f19f488cbc5ad40a5048c93445d41', 'i', 'd51cb74bcded1004a17b37dff9b427f2a9f36ddba5e7f5dafa74d46b20f756b6'),
    ('engine_a_writer_locks', '01cc0b3dd172b470a8c82b78cffb2638a49a89c4fb47f78ddceaa8f5489682b5', 'v', '998a2d2588cf2f6272edd8a307bd300a0315a24fd8d433e9af782e18968b8b8d'),
    ('finish_engine_a_workout', '0d2bc039ce9ba001488a9cdc472d0fab74030f3e9e5c5dea02bc8a0e5729172c', 'v', 'd284d57fb9511db3ed51d8980cb7cc8a3365994bd57c0c3f514414f4141b8731'),
    ('finish_strength_workout', '7e4c67c631b34c16db73af82be0da00d857c743de3c8ed9fcc8fe7740195d20e', 'v', 'a90b1538a210352be658d37d70142af86370788f1237772897cd6d76e4dffac9'),
    ('get_active_plan_safety_status', 'dc7686dcfb5ee830004e6efd8dffa58ca626a9d08dd8c29b69db9e0dfde40c5c', 's', 'e25194ae9728857c2b7b4ade480b24557537e5b367a8752969d08519c7a8c472'),
    ('replace_user_plans_atomic', 'e51f0b0bf19fb3d834d9004f557b10aaf5a644c5d0d3b825fae4540591a9f11e', 'v', '702e1a7e7dff26ab96e9cb15dcde87203f6986731dfe687c108878957f413f2f')),
problems(problem) AS (
  SELECT 'body pin: ' || pins.name
    FROM pins
   WHERE (SELECT pg_catalog.count(*) FROM pg_catalog.pg_proc p
           WHERE p.pronamespace = 'public'::pg_catalog.regnamespace AND p.proname = pins.name
             AND pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p.prosrc, 'UTF8')), 'hex') = pins.sha
             AND p.provolatile::text = pins.vol
             AND pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
                   pg_catalog.pg_get_function_arguments(p.oid) || ' -> ' || pg_catalog.pg_get_function_result(p.oid), 'UTF8')), 'hex') = pins.sig) <> 1
      OR (SELECT pg_catalog.count(*) FROM pg_catalog.pg_proc p
           WHERE p.pronamespace = 'public'::pg_catalog.regnamespace AND p.proname = pins.name) <> 1
  UNION ALL
  SELECT 'check set: ' || x FROM public.engine_a_m3_problems() AS x
)
SELECT 'result' AS check_name, 'all checks' AS item,
       CASE WHEN pg_catalog.count(*) = 0 THEN 'PASS'
            ELSE 'FAIL: ' || pg_catalog.string_agg(problem, '; ' ORDER BY problem COLLATE "C") END AS status
  FROM problems;
