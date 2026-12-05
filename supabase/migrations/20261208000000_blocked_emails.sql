-- Admin hub: emails that may never have an account again (set when an admin deletes and blocks a customer).
-- Enforced in the database, so it covers every way in: email sign-up, Google, magic link, and changing email later.
-- Service role only, like the other admin tables.

create table public.blocked_emails (
  email text primary key check (email = lower(email)),
  reason text,
  blocked_by uuid references public.admin_users (id) on delete set null,
  created_at timestamptz not null default now()
);
alter table public.blocked_emails enable row level security;
revoke all on table public.blocked_emails from anon, authenticated;
grant select, insert, delete on table public.blocked_emails to service_role;

create function public.refuse_blocked_email() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.email is not null and exists (select 1 from public.blocked_emails b where b.email = lower(new.email)) then
    raise exception 'This email address is blocked.' using errcode = 'P0001';
  end if;
  return new;
end $$;

create trigger refuse_blocked_email before insert or update of email on auth.users
  for each row execute function public.refuse_blocked_email();

revoke execute on function public.refuse_blocked_email() from public, anon, authenticated;
