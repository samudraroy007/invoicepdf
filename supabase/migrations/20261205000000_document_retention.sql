-- Document retention: every document (PDF and extracted data) is permanently deleted at expires_at unless its owner
-- extends it, which sets expires_at to now + 7 days again (lib/retention.ts RETENTION_DAYS must match).
-- Deletion is done by the server's sweep (lib/sweep.ts), which removes the row (invoice and line items cascade) and
-- the PDF. Existing documents get 7 days from when this migration runs, never an immediate deletion.

alter table public.documents alter column expires_at set default now() + interval '7 days';
update public.documents set expires_at = now() + interval '7 days' where expires_at is null;
alter table public.documents alter column expires_at set not null;

-- An extension changes only expires_at and is not an edit: it must bump neither version (complete_extraction_job
-- treats a changed version as "document changed" and cancels the job) nor updated_at (the review page remounts its
-- editor when updated_at changes, which would drop unsaved edits). Both triggers now skip an update that changes
-- expires_at and nothing else; every other update, including a no-op one (saves rely on it), still bumps both.
drop trigger documents_bump_version on public.documents;
create trigger documents_bump_version before update on public.documents for each row
  when (not (new.expires_at is distinct from old.expires_at and (to_jsonb(new) - 'expires_at') = (to_jsonb(old) - 'expires_at')))
  execute function public.bump_document_version();

drop trigger documents_updated_at on public.documents;
create trigger documents_updated_at before update on public.documents for each row
  when (not (new.expires_at is distinct from old.expires_at and (to_jsonb(new) - 'expires_at') = (to_jsonb(old) - 'expires_at')))
  execute function public.set_updated_at();
