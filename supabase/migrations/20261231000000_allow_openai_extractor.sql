-- Allow 'openai' as a recorded extractor. NOT applied: review, then run before setting EXTRACTOR=openai on the live site.
-- Also covers 20261127020000 (same constraint); existing rows are unaffected.
alter table public.documents drop constraint if exists documents_extractor_check;
alter table public.documents add constraint documents_extractor_check
  check (extractor in ('claude', 'openai', 'gemini', 'openrouter', 'heuristic'));
