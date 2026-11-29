# Firebase Auth migration — Funds For Family

## Current state

- Supabase PostgreSQL remains the sole primary database.
- The app currently authenticates with Clerk and stores legacy identifiers in `public.users.clerk_id`.
- The staging database contains existing member, request, support and financial-audit records.
- Firebase configuration has been added to Vercel for development, preview and production, but the Firebase Web API key and App ID are still missing in the inspected environment configuration.

## Safe migration design

1. Add nullable `public.users.firebase_uid` with a partial unique index. Keep `clerk_id` intact.
2. Verify Firebase ID tokens server-side before any API route trusts an identity.
3. Link an existing account only after the user presents a valid Firebase token with a verified email that exactly matches the existing account email. Refuse ambiguous or already-linked accounts.
4. Keep the existing numeric `users.id` as the permanent internal identity. All requests, ledger entries, invites, roles and audit records continue referencing it.
5. Test login, invite acceptance, role enforcement, financial operations, account deletion, sign-out and token expiry on staging.
6. Remove Clerk only after a successful pilot and explicit release approval.

## Vercel configuration

Required public Firebase web configuration variables (set independently for Development, Preview and Production):

- `FIREBASE_API_KEY`
- `FIREBASE_AUTH_DOMAIN`
- `FIREBASE_PROJECT_ID`
- `FIREBASE_APP_ID`

Optional:
- `FIREBASE_MESSAGING_SENDER_ID`
- `FIREBASE_STORAGE_BUCKET`
- `FIREBASE_MEASUREMENT_ID`

Do not put Firebase service-account JSON or private keys in browser variables. If administrative account deletion or revocation is required server-side, use a separate server-only credential and a narrowly scoped service identity.

## Release boundary

This migration is staging-only. No production database, environment variable, deployment promotion, merge or release is changed by this workstream.
