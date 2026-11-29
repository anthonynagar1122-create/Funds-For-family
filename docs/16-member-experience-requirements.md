# Funds For Family — Member pages, cards and feature requirements

Status: implementation baseline for the customer-facing application.
Source of truth: `docs/superpowers/specs/2026-11-23-customer-ready-design.md`, the approved product decisions P-21 to P-44, and the Phase B page plan. This document translates those decisions into page-level acceptance requirements. It does not supersede money, privacy, visibility or security rules.

## Product principles

1. **Record, not wallet.** Funds For Family never receives or holds money. Every amount is a record of an external transfer between members.
2. **Confirmed is different from sent.** Only the receiving person can confirm a transfer. Confirmed and pending amounts must remain separate in every card, chart, list and statement.
3. **Private by default.** Members see their own records and requests belonging to mutual connections only where the API permits. The frontend must not widen visibility or expose email, UPI ID, UTR or private verification notes.
4. **One clear next action.** A page should identify what the member can do now. Destructive actions are secondary, confirmed and explained.
5. **Calm Ledger.** Green communicates the core product; marigold is reserved for welcome, invite and repayment-complete moments. Status is always written in words and never communicated by colour alone.

## Navigation and information architecture

### Member destinations
- **Home** — personalised overview, action queue, member's requests and lending.
- **Requests** — approved/open requests from the member's mutual circle and the member's own requests, with status filters and purpose search.
- **+ New** — focused creation flow; unavailable while a member has an active request and links to that active request.
- **Circle** — mutual connections, following-only, followers-only, invite creation, one-time link sharing and invite history.
- **Profile** — identity, UPI ID, factual trust history, statements, preferences, support, account deletion and sign-out.

Mobile uses five bottom tabs (Home, Requests, + New, Circle, Profile). Desktop uses Home, Requests, Circle and Profile plus a prominent New request action; role-specific workspace access is separate and appears only for members whom the server has authorised as admins or verifiers. Activity is a secondary destination linked from Home and Profile, not an additional primary tab.

### Home
- Start with the member's name and a short explanation that the app records payments but does not move money.
- Show **Needs you** before all financial summaries. Include a count, readable action, amount where relevant, counterparty's display name only, and one link to the request. Supported actions: contact decision, verification, contribution confirmation, repayment confirmation, not-received correction and selecting a replacement trusted contact.
- Show compact snapshot cards for action count, active requests and confirmed money still owed to the member. Never label any metric “balance” or “wallet”.
- Show the member's own requests with requested, confirmed, pending confirmation and due date. Show lending per request with lent, repaid and still owed.
- Provide useful empty states for a new member: create a request and invite a trusted person.

### Requests
- Load only the server's `GET /api/feed` response. Do not query Supabase from the browser or infer extra visibility.
- Show purpose, category, borrower display name or “Your request”, state, confirmed/pending/requested amounts, funding progress, due date and a clear detail link.
- Filters: All, Open for funding, Funded and Repaid. Search is local across purpose/category/display name and must not call a broader search endpoint.
- Status chips include text; progress bars have an accessible label and numeric value plus adjacent textual amounts.

### New request
- Amount in rupees, ₹100–₹50,000 range, two decimal places, live readable preview and inline validation.
- Purpose 20–2,000 characters with visible count; category is one of the seven approved choices.
- Repayment date starts tomorrow and cannot exceed twelve months.
- Trusted contact must be a mutual connection and must accept being named before verification. Never call this person a guarantor.
- Prevent duplicate submission. Show field-level server validation. Existing active request blocks a second request and gives a link to the active request.

### Request detail
- Header: purpose, category, request state, borrower, trusted contact, requested amount and repayment date.
- Funding summary: confirmed, pending confirmation, remaining to fund; confirmed segment is solid, pending segment is patterned and text is adjacent.
- Each lender has their own amount lent, amount repaid, pending repayments and amount still owed.
- Role-based actions: trusted-contact decision; verifier decision and reason; contribute via UPI; record sent with UTR; borrower confirms or marks not received; repayment in instalments to a selected lender; lender confirms or marks not received.
- Show a chronological record of payment and confirmation events, with a calm completion message only when fully repaid.
- Any 403/404 visibility result renders only a generic unavailable message. Do not partially render cached or previously loaded private request details.
- Only render advanced actions when their server API and policy are implemented. Do not show dead links or simulate successful actions.

### Circle
- Separate Mutual, Following only and Followers only groups with member names and initials/photo.
- Follow-back and unfollow actions have confirmation/feedback and update the correct list.
- Invite form validates email. The one-time token is held only in memory for the immediate share/copy action; never display it as plain text, put it in the URL after the initial invite handling, or persist/cache it.
- Show remaining monthly invite allowance, invite state and revoke only for open invites.

### Receipt
- A print-friendly request receipt is available only to the borrower, trusted contact, contributors and repayment participants.
- The server enforces this additional participant check after the general request-visibility check.
- Show purpose, category, borrower, trusted contact, request amount, due date, confirmed and pending contribution totals, all available contribution/repayment rows, UTR references only where the existing API permissions allow them, confirmer names/timestamps, lender-wise outstanding amounts, and generated-at time.
- Actions: print/save as PDF and share/copy a plain-language summary. No receipt route should expose the private verifier notes or payment-target UPI IDs.

### Activity
- Secondary ledger grouped as Borrowing, Lending, Repayments made, Repayments received, Trusted contact and Verification.
- Every row links to a request the API says the member can see. Amount is shown only when the API supplies a member-specific amount.

### Profile and settings
- Profile image only from an HTTPS URL; otherwise initials. Display name, verified email and editable UPI ID.
- Factual trust history: member since, repaid count, on-time repaid count, and number of requests lent to. Never publish overdue/unpaid counts.
- Statement link opens a print/share page; amount and UTR visibility remains server-controlled.
- Due-date reminders and thank-you preferences are optional; essential account/payment emails remain on.
- Get-help message is 10–2,000 characters and visible to the member; support triage is in the owner workspace.
- Account deletion requires typing DELETE and is blocked while an active request or either-way outstanding amount exists. Ledger rows are retained and member data is anonymised.
- Sign-out clears all saved API responses before leaving the authenticated area.

### Welcome and invite-only state
- Three steps: name/optional UPI and required acceptance of Terms/Privacy; connection to inviter; plain-language rules.
- Terms and Privacy links open separately and do not lose the in-progress welcome.
- A user with no valid invite sees a polite invite-only explanation and a return path to the public site.

## Card system

All cards use the same base tokens: 12px radius, 1px border, 28px padding (24px below 600px), 12px internal gap, 24px grid gap (16px below 600px), white surface by default, calm resting shadow, 18px semibold title and 16px body. Tinted cards are for neutral calculations; elevated cards are reserved for a single featured example/primary moment.

### Required card variants
- **Action card:** action verb, optional amount, counterparty name and request link. No hidden action discoverability.
- **Request card:** category, purpose, member context, status chip, confirmed/pending/requested amounts, segmented progress, due date and “View details”.
- **Metric card:** short label, value and explanatory caption. Never imply money is held by the app.
- **Person card:** avatar or initials, full name and one context-appropriate action.
- **Ledger card:** role, purpose, status/due date, member-specific amount and request link.
- **Empty-state card:** explains why the area is empty and offers one or two relevant next steps.
- **Form/help card:** one task, labelled inputs, concise hints, inline errors and a single primary submit action.

### Card behaviour and accessibility
- Cards are not clickable by default; only their explicit links/buttons are interactive.
- All content supplied by the API is escaped before HTML insertion. Never interpolate raw names, purposes, notes, UPI IDs, UTRs or errors into HTML.
- Status uses an explicit label and semantic tone. Progress has text and ARIA values.
- Keyboard focus is visible, targets are at least 44px, page works at 320px, and reduced-motion preferences are respected.
- Avoid decorative counts, repeated promotional banners, unnecessary icons, arbitrary accent colours and card title size drift.

## Implementation acceptance checks

- One primary navigation destination is current at a time. On mobile there are exactly five tabs; desktop has four member links plus a clear New request action.
- No horizontal scroll at 320, 375, 768, 1024 and 1440 pixels.
- All member pages have one H1, accessible labels, helpful loading/error/empty states and 44px touch targets.
- No email/UPI leakage on Home, Requests or Circle. UTR remains restricted to the relevant payer/receiver. The receipt endpoint additionally denies access to non-participants.
- No fake balance, no app-held-money implication, no interest language, no public overdue shame.
- Browser tests cover filter behavior, role-gated cards, one-time invite handling, server errors, keyboard access and responsive navigation.
- Production database, production secrets, main branch and release promotion are outside this implementation task.