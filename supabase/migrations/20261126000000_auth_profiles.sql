-- Phase 1 (accounts): profiles get the display name entered at signup and follow email changes.
-- PREPARED, NOT APPLIED. Apply after 20261122000000_initial_schema.sql, to a development project first.
--
-- The profiles table, its RLS policies ("read own", "update own name") and the column grant that lets a user
-- change only full_name are in the initial migration. This one does not loosen any of that.

-- Signup sends { full_name } as user metadata. Blank or over-long names are stored as null / cut, never rejected,
-- so a bad name can't block account creation.
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (user_id, email, full_name)
  values (new.id, new.email, nullif(left(btrim(new.raw_user_meta_data ->> 'full_name'), 200), ''))
  on conflict (user_id) do nothing;
  return new;
end $$;

-- Email lives in auth.users; the profile copy is for display and follows it once a change is confirmed.
create function public.handle_user_email_change() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  update public.profiles set email = new.email where user_id = new.id;
  return new;
end $$;

create trigger on_auth_user_email_changed after update of email on auth.users
  for each row when (old.email is distinct from new.email)
  execute function public.handle_user_email_change();

-- Trigger functions run as their owner; nobody should be able to call them directly.
revoke execute on function public.handle_new_user() from public, anon, authenticated;
revoke execute on function public.handle_user_email_change() from public, anon, authenticated;

-- A saved name can't be blank (the app trims and requires one; this holds for any other client too).
alter table public.profiles add constraint profiles_full_name_not_blank check (full_name is null or btrim(full_name) <> '');
alter table public.profiles add constraint profiles_email_length check (email is null or length(email) <= 320);
