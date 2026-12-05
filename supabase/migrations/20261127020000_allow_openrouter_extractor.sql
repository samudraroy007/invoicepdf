-- Allow 'openrouter' as a recorded extractor (free fallback after Gemini). NOT applied: review, then run.
-- Replaces the check from 20261127000000_phase0_service_role_and_schema.sql; existing rows are unaffected.
alter table public.documents drop constraint if exists documents_extractor_check;
alter table public.documents add constraint documents_extractor_check
  check (extractor in ('claude', 'gemini', 'openrouter', 'heuristic'));
