# Firebase Auth migration — Funds For Family

## Current implementation state

- Supabase PostgreSQL remains the only primary database. The existing numeric users.id is the permanent member identity.
- Clerk remains the default authentication provider. Firebase is enabled only when AUTH_PROVIDER=firebase is explicitly set in a single environment.
- The Firebase browser flow supports email/password sign-in, account creation with email verification, password reset, and Google sign-in.
- API calls in Firebase mode carry a Firebase ID token as a bearer token. The server validates the token signature using Google's rotating X.509 signing certificates and checks the issuer, audience, subject and time claims before accepting the Firebase UID.
- Existing Clerk sessions continue to work when AUTH_PROVIDER=clerk. The provider is selected server-side; the browser does not choose its identity provider.
- The API maps Firebase UID and Clerk ID to the same numeric member row. An existing row is linked only when Firebase reports a verified email that exactly matches the stored email. A row already linked to another Firebase UID is rejected.
- New Firebase-native members have a null clerk_id and a Firebase UID. New account admission remains invite-only (or the existing owner-email admission rule).
- The Firebase account deletion flow anonymises the member row, clears the Firebase UID and then calls the Firebase Auth REST deletion endpoint using the signed-in ID token.
- Firebase SDK 13.4.0 is used for the browser compat bundle. Firebase's official release notes list 13.4.0 as the current JavaScript SDK version on November 16, 2026.

## Staging database migration

Two additive migrations exist in the feature branch:

1. 0009_firebase_auth_identity.sql adds nullable users.firebase_uid and a partial unique index. It does not rewrite Clerk IDs.
2. 0010_firebase_native_users.sql makes users.clerk_id nullable so newly created Firebase-native members do not need a synthetic Clerk identity.

The 0010 change was applied to the staging Supabase project only. Post-migration verification confirmed that clerk_id and firebase_uid are nullable and that the unique firebase UID index exists. At the verification point, staging contained 652 users, 187 requests, 293 financial audit events and 17 support audit events. These counts were unchanged from the pre-migration baseline checked during this work.

Production was not migrated, queried or modified.

## Environment rollout

- AUTH_PROVIDER defaults to clerk. Do not change this default.
- Set AUTH_PROVIDER=firebase only in a Development or Preview environment after confirming its Firebase web config and its staging-only Supabase server URL and secret are correct.
- Keep Production on AUTH_PROVIDER=clerk until a Firebase pilot, identity audit and explicit release approval are complete.
- Firebase browser settings are public application configuration: FIREBASE_apiKey, FIREBASE_authDomain, FIREBASE_projectId and FIREBASE_appId. Optional browser settings are FIREBASE_messagingSenderId, FIREBASE_storageBucket and FIREBASE_measurementId.
- Optional server-only setting: FIREBASE_SERVER_API_KEY. The backend uses it for accounts:lookup and accounts:delete; if absent, it falls back to FIREBASE_apiKey. Use a separate key when the browser key is restricted to HTTP referrers. Restrict the server key to the Identity Toolkit API and keep it out of browser configuration.
- Never put Firebase service-account JSON, private keys, Supabase service secrets or any other server credential into browser variables.
- The Vercel environment listing confirms the Firebase keys have environment entries, but sensitive values are masked. The actual values and Firebase project identity still need to be verified through the intended Preview before switching the provider.
- A feature-branch Preview also needs branch-scoped Supabase server credentials that point to staging. A publishable key alone cannot run the server-side Supabase repository. The existing branch-scoped Preview config observed during this check was for the base security branch, not this feature branch; do not enable Firebase on Preview until the feature branch has a staging-only SUPABASE_URL and SUPABASE_SECRET_KEY (or supported legacy service-role key).
- Preview startup rejects the production Supabase project reference enqxchwiqfdqwrvuqlph.

## Security and privacy controls

- A Firebase email is trusted for linking and invite admission only when email_verified is true in a verified ID token.
- The Firebase UID is unique in PostgreSQL. Linking uses a conditional update and rejects conflicting identities.
- The public API config endpoint returns only the Firebase web configuration or Clerk publishable configuration; it does not return Supabase or Clerk server secrets.
- Service-worker requests containing an Authorization bearer header bypass the shared API cache. This prevents account-specific responses such as /api/me from being stored in the shared offline cache.
- Member deletion preserves ledger rows and numeric member references. The Firebase UID is cleared before the provider account deletion call.
- In addition to JWT signature and expiry verification, the server calls Firebase Auth accounts:lookup on each authenticated API request. It verifies the returned UID, verified-email state and enabled state, and compares validSince with the token auth_time to reject revoked sessions. The request is failed closed if the status lookup is unavailable. This adds one Firebase Auth network round-trip per API request; measure latency and quota during the Preview pilot.

## Tests and preview acceptance still required

Automated tests were added for Firebase token signature and claim validation, certificate caching, unverified email claims, account deletion, linked member IDs, invite-only admission, email mismatch, UID conflicts, and service-worker bearer-token cache bypass. The full GitHub Actions run for the latest commit must pass before review.

Before enabling Firebase on a Preview, verify all of the following:

- Feature-branch Preview has its own staging-only SUPABASE_URL and SUPABASE_SECRET_KEY.
- AUTH_PROVIDER=firebase is scoped only to the feature Preview branch; Production stays on Clerk.
- The public Firebase values belong to the intended Firebase project and the Firebase authorized domains include the Preview hostname.
- Test Google sign-in, email/password sign-in, email verification, password reset, sign-out and invite-only denial/acceptance.
- Test linking a pre-existing Clerk member and confirm that the numeric member ID, requests, financial entries, trust-circle links and audit history remain unchanged.
- Test request creation, verification, contribution and repayment confirmation, role restrictions, receipts and account deletion on staging.
- Inspect Supabase security and performance advisors and review application logs.
- Test phone and desktop layouts and multi-account sign-out/cache behavior.

## Deployment limit and release boundary

Vercel rejected Preview builds with api-deployments-free-per-day after more than 100 deployments in a 24-hour period. Do not repeatedly retry builds or change plans just to force a deployment. Wait for quota reset before creating the next Preview.

This work remains on the isolated feature branch and open draft PR. Do not merge, enable Firebase globally, remove Clerk columns or credentials, modify Production environment variables, run Production migrations, promote a deployment or release to Production without explicit approval.