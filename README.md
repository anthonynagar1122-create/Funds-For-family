# Funds For Family

A private loan book for families. A member asks their circle for up to ₹50,000, their trusted contact vouches for it, family members pay by UPI, and both sides confirm every payment and repayment. No interest. The app keeps the record; it never holds or moves money.

Decisions: [docs/16-redesign-decisions.md](docs/16-redesign-decisions.md). Older documents are in `docs/archive/` and no longer apply.

## How it is built

| Part | Where | Notes |
|---|---|---|
| Web pages | Vercel, static files in `public/` | Landing page at `/`, member app at `/app/` (plain ES modules, no build step) |
| API | Cloudflare Worker in `workers/api/` | `funds-for-family-api-preview` (preview) and `funds-for-family-api` (production) |
| Database | Neon project `funds-for-family` | Branch `preview` for previews, `production` for the live app; schema `ff`; the Worker connects as role `ff_worker` |
| Sign-in | Firebase project `funds-for-family` | Google and email/password; the Worker checks Firebase ID tokens |
| Email | Resend | Optional; alerts still show in the app without it |

## Worker settings

Plain settings are in `workers/api/wrangler.jsonc` (preview) and `wrangler.production.jsonc` (production). Secrets are set in Cloudflare only, never in this repository:

- `DATABASE_URL`: Neon connection string for role `ff_worker` on the matching branch
- `OWNER_EMAIL`: the owner's sign-in email; that person can join without an invite and sees the owner screen
- `FIREBASE_API_KEY`, `FIREBASE_APP_ID`: the Firebase web app's apiKey and appId (Firebase Project settings > Your apps)
- `RESEND_API_KEY`: optional, for email alerts (also set `EMAIL_FROM` to a sender on a verified domain)

## Database changes

Migrations are in `db/migrations/`, applied in order to the Neon `preview` branch first. A production migration needs the owner's approval.

## Tests

`npm test` runs the Worker's unit tests (money rules, sign-in checks, CORS).

## Releases

Pushing to `main` deploys the web pages on Vercel. The production API deploys only from branch `deploy/production-api`. Every production release, production migration and merge to `main` needs the owner's approval.
