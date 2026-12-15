-- Add Firebase identity mapping while preserving every existing Clerk identity.
-- Existing members keep their numeric user IDs and ledger relationships.
begin;

alter table public.users
  alter column clerk_id drop not null,
  add column if not exists firebase_uid text;

create unique index if not exists users_firebase_uid_key
  on public.users (firebase_uid)
  where firebase_uid is not null;

commit;
