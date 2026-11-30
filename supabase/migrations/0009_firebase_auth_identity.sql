-- Funds For Family: Firebase Auth identity bridge.
-- Additive only: preserve existing Clerk IDs and every member/ledger relationship.
-- Apply to staging first. Do not drop clerk_id until the Firebase cutover is separately approved.

begin;

alter table public.users
  add column if not exists firebase_uid text;

create unique index if not exists users_firebase_uid_key
  on public.users (firebase_uid)
  where firebase_uid is not null;

comment on column public.users.firebase_uid is
  'Firebase Authentication UID. Nullable during staged migration; legacy clerk_id is retained until all accounts are safely linked.';

commit;
