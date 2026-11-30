-- Permit Firebase-native users while preserving legacy Clerk identifiers.
-- Existing users keep their clerk_id; only new Firebase-only accounts may leave it NULL.
alter table public.users
  alter column clerk_id drop not null;

comment on column public.users.clerk_id is
  'Legacy Clerk identity. Nullable for Firebase-native members during and after the staged auth migration.';
