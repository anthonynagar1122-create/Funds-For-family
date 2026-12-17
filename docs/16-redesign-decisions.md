# 16 — Redesign decisions (owner, 16 December 2026)

Funds For Family was redesigned decision by decision, the same way as SafarSaathi. These decisions replace docs/archive.

| # | Area | Decision |
|---|---|---|
| D-0 | Stack | Same as SafarSaathi: Cloudflare Workers (API), Vercel (web pages), Firebase (sign-in only), Neon (database). Supabase, Clerk and GitHub Actions are no longer used. |
| D-1 | Product | Family loan book: the borrower's own circle and trusted contact vouch. No central verifier team. |
| D-2 | Joining | Invite link from a member; sign in with Google or email (Firebase). No phone codes. |
| D-3 | Visibility | Named family circles. The borrower picks which circles see each request. |
| D-4 | Purpose check | The trusted contact confirms first. After 48 hours with no answer the borrower can pick someone else. |
| D-5 | Limits | Up to ₹50,000 a request, repaid within 12 months, one open request per person. |
| D-6 | Money | UPI pay button: the app opens the payer's UPI app with payee and amount filled in. Money never passes through the app. |
| D-7 | Confirming | Lender records, borrower confirms. Reminder to the borrower after 2 days, to the trusted contact after 5. |
| D-8 | Repayment | Borrower picks one payment or 2–12 monthly instalments; lenders see the plan before lending; reminders 7 days and 1 day before each date. |
| D-9 | Interest | None. An optional thank-you (up to ₹5,000) is never owed. |
| D-10 | Missed repayment | Private: reminder on the missed day, trusted contact told after 7 days, borrower can propose a new date that every lender must accept, no new request while overdue, the circle never sees it. |
| D-11 | Alerts | In the app, by email (Resend) and as phone notifications (web push). No WhatsApp. |
| D-12 | Screens | Three tabs: Home (to-dos first, my loans, Ask for money), Circles, Profile. |
| D-13 | Owner screen | Counts and reports only; a loan's details open only from a member's report; the owner can pause an account. |
| D-14 | Legal | Draft terms and privacy notice for the pilot; a lawyer reviews before families the owner does not know can join. |
| D-15 | Pilot | One circle of 5–6 people the owner knows, for 4 weeks, then review. |
| D-16 | Old work | Fresh build on branch rebuild/new-stack, reusing the tested money rules; old draft PRs #1, #9, #10, #11 closed (branches kept). |
