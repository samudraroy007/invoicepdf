-- Read-only: shows which files in supabase/migrations are already applied to this project. Changes nothing.
-- Paste into Supabase Dashboard > SQL Editor and run. Apply every "missing" file, in order, oldest first.
select migration, case when applied then 'applied' else 'MISSING' end as status from (values
  ('20261122000000_initial_schema',                 to_regclass('public.documents') is not null),
  ('20261126000000_auth_profiles',                  to_regprocedure('public.handle_user_email_change()') is not null),
  ('20261126010000_explicit_table_grants',          to_regclass('public.documents') is not null and has_table_privilege('authenticated', 'public.documents', 'select')),
  ('20261127000000_phase0_service_role_and_schema', exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'documents' and column_name = 'version')),
  ('20261127010000_exports_and_save_document_state', to_regclass('public.exports') is not null),
  ('20261127020000_allow_openrouter_extractor',     exists (select 1 from pg_constraint where conname = 'documents_extractor_check' and pg_get_constraintdef(oid) like '%openrouter%')),
  ('20261128000000_durable_extraction_jobs',        to_regclass('public.provider_cooldowns') is not null),
  ('20261201000000_direct_uploads',                 to_regclass('public.upload_intents') is not null),
  ('20261202000000_upload_content_hash',            exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'upload_intents' and column_name = 'content_sha256')),
  ('20261205000000_document_retention',             exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'documents' and column_name = 'expires_at' and is_nullable = 'NO')),
  ('20261206000000_billing_service_role',             has_table_privilege('service_role', 'public.subscriptions', 'insert')),
  ('20261207000000_admin_hub',                        to_regclass('public.admin_users') is not null),
  ('20261208000000_blocked_emails',                   to_regclass('public.blocked_emails') is not null),
  ('20261209000000_plan_features',                    to_regclass('public.clients') is not null),
  ('20261210000000_bank_statements',                  exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'documents' and column_name = 'statement')),
  ('20261211000000_topups_api_keys',                  to_regclass('public.api_keys') is not null),
  ('20261224000000_integrations',                     to_regclass('public.accounting_sends') is not null),
  ('20261225000000_consent_rate_limits',              to_regclass('public.rate_limits') is not null),
  ('20261226000000_abuse_limits',                     to_regclass('public.extraction_starts') is not null),
  ('20261227000000_ten_workers',                      pg_get_functiondef(to_regprocedure('public.claim_extraction_job(text, text, int)')) like '%>= 10 then%'),
  ('20261228000000_document_search',                   to_regprocedure('public.document_stats(uuid, timestamptz, text, text)') is not null),
  ('20261229000000_admin_weekly',                      to_regprocedure('public.admin_weekly(int)') is not null),
  ('20261231000000_allow_openai_extractor',         exists (select 1 from pg_constraint where conname = 'documents_extractor_check' and pg_get_constraintdef(oid) like '%openai%')),
  ('20270101000000_document_sort',                     pg_get_functiondef(to_regprocedure('public.search_documents(uuid, jsonb, boolean, text, text, text, int, int)')) like '%''deletes''%'),
  ('20270102000000_uptime_monitor',                    to_regclass('public.uptime_monitor') is not null)
) as m(migration, applied)
order by migration;
