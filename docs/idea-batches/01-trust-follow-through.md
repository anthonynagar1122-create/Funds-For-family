# Idea Batch 01 — Trust, follow-through and member confidence

Branch: `feature/idea-batch-01-trust-workflows`
Base: `claude/combined-production`
Scope: first ten user-facing ideas for the existing Funds For Family product. This is an implementation batch, not a technical module list.

## Product guardrails
- Funds For Family is a trusted-circle, invite-only, record-only mutual-aid lending app.
- Transfers happen outside the app. The app records what was sent and separately confirmed.
- INR is stored in integer paise.
- Interest and late fees remain disabled.
- A trusted contact is informed and may choose to help; they are never a guarantor and have no repayment obligation.
- Mutual connections only, plus a member's own relevant records.
- No production data, credentials, or service settings are changed by this batch.

## The ten ideas

| # | Idea | Member value | Acceptance criteria |
|---|---|---|---|
| 01 | Trusted-contact response window | A borrower is not blocked forever when a contact does not respond. | After 7 full days in `awaiting_contact`, borrower can choose another eligible mutual contact; before then the change is unavailable; the new contact must be a different mutual connection. |
| 02 | Accepted-contact Home visibility | A trusted contact can find the request after accepting. | Accepted requests appear in the contact's Home and open to the same request detail; unrelated requests remain hidden. |
| 03 | Due-date guardrails | Requests do not continue collecting contributions after their due date. | Contributions are rejected on/after due date; daily job closes part-funded requests at confirmed amounts and withdraws unfunded requests; job is secret-protected and idempotent. |
| 04 | Private overdue status | Members are not publicly shamed by overdue labels. | Only borrower, trusted contact and lenders see overdue status and overdue days; other mutuals see funded. |
| 05 | Borrower trust snapshot | Lenders can make a more informed decision before contributing. | Request detail shows only factual, non-score history available to mutual connections: member since, repaid count, on-time count; no credit score or prediction. |
| 06 | Verification capacity transparency | Borrowers understand when the queue cannot progress. | When fewer than two eligible verifiers exist, borrower sees a clear waiting-for-team message; admin sees the corresponding gap. |
| 07 | In-app due-date reminders | Borrowers and trusted contacts know when a repayment date is approaching without email noise. | Home shows reminders 7 days and 1 day before the due date; reminder links open the relevant request; no email is sent. |
| 08 | Lender confirmation nudge | Lenders can politely remind borrowers to confirm receipt. | Lender sees a WhatsApp message action for a sent contribution; it clearly asks for confirmation and never implies the app moved money. |
| 09 | Clear rejection reason | Borrowers understand why a purpose was rejected. | Reject action requires a visible 10–500 character reason; approval note remains optional; errors are inline and focus is moved to the invalid field. |
| 10 | Trusted-contact wording consistency | The app never implies a contact guarantees or owes repayment. | Request form, detail, invite, email and help copy consistently say the contact is informed and may choose to help, with no obligation. |

## Implementation and verification
- Implement against the existing Express + Supabase + Clerk + Resend + Vercel architecture.
- Add/enable focused unit, API and browser tests for each idea.
- Use a preview branch only. Do not apply migrations or run destructive tests against production.
- Do not enable real email sending; `EMAIL_ENABLED` remains off by default.
- Run the repository's full test command and responsive/a11y Playwright checks where the environment permits.
- Do not merge to `main` or promote production without owner approval.

## Modern Web Guidance decisions
- Preserve semantic forms, visible labels, native constraints and inline error associations.
- Keep mobile controls at least 44px and ensure layouts reflow at 320px.
- Keep motion non-essential, transform/opacity-only where used, and respect `prefers-reduced-motion`.
- Prefer broadly supported CSS and progressive enhancement; do not make critical workflows depend on experimental browser APIs.
