-- Funds For Family: family loan book on Neon (decisions D-1 to D-16, Dec 16 2026).
-- Money is integer paise. The app records loans; money moves directly between members by UPI.
-- The Worker connects as role ff_worker, which may only use schema ff.

create schema if not exists ff;

create table ff.users (
  id            bigint generated always as identity primary key,
  firebase_uid  text not null unique check (length(firebase_uid) between 1 and 128),
  email         text not null unique check (email = lower(email) and position('@' in email) > 1),
  name          text not null check (length(name) between 1 and 100),
  upi_id        text check (upi_id is null or upi_id ~ '^[A-Za-z0-9._-]{2,64}@[A-Za-z][A-Za-z0-9.-]{1,64}$'),
  is_owner      boolean not null default false,
  blocked_at    timestamptz,
  accepted_terms_at timestamptz,
  created_at    timestamptz not null default now()
);

-- D-3: named family circles.
create table ff.circles (
  id          bigint generated always as identity primary key,
  name        text not null check (length(name) between 2 and 60),
  created_by  bigint not null references ff.users(id),
  created_at  timestamptz not null default now()
);

create table ff.circle_members (
  circle_id  bigint not null references ff.circles(id) on delete cascade,
  user_id    bigint not null references ff.users(id),
  role       text not null default 'member' check (role in ('admin', 'member')),
  joined_at  timestamptz not null default now(),
  primary key (circle_id, user_id)
);
create index circle_members_user_idx on ff.circle_members (user_id);

-- D-2: invite link. Only the SHA-256 of the token is stored.
create table ff.invites (
  id          bigint generated always as identity primary key,
  circle_id   bigint not null references ff.circles(id) on delete cascade,
  token_hash  text not null unique check (length(token_hash) = 64),
  created_by  bigint not null references ff.users(id),
  expires_at  timestamptz not null,
  max_uses    int not null default 10 check (max_uses between 1 and 50),
  uses        int not null default 0 check (uses >= 0),
  revoked_at  timestamptz,
  created_at  timestamptz not null default now()
);
create index invites_created_by_idx on ff.invites (created_by);

-- D-1, D-4, D-5, D-8: one request, checked by a trusted contact, repaid on the borrower's plan.
create table ff.requests (
  id                  bigint generated always as identity primary key,
  borrower_id         bigint not null references ff.users(id),
  trusted_contact_id  bigint not null references ff.users(id),
  amount_paise        int not null check (amount_paise between 10000 and 5000000),
  purpose             text not null check (length(purpose) between 20 and 1000),
  plan                text not null check (plan in ('single', 'monthly')),
  instalments         int not null check (instalments between 1 and 12),
  first_due_date      date not null,
  final_due_date      date not null,
  status              text not null default 'awaiting_contact'
                      check (status in ('awaiting_contact', 'open', 'funded', 'repaid', 'withdrawn', 'declined')),
  contact_asked_at    timestamptz not null default now(),
  contact_decided_at  timestamptz,
  funded_at           timestamptz,
  closed_at           timestamptz,
  created_at          timestamptz not null default now(),
  check (trusted_contact_id <> borrower_id),
  check (final_due_date >= first_due_date),
  check ((plan = 'single' and instalments = 1) or (plan = 'monthly' and instalments >= 2))
);
-- D-5: one open request per person.
create unique index requests_one_active_per_borrower on ff.requests (borrower_id)
  where status in ('awaiting_contact', 'open', 'funded');
create index requests_contact_idx on ff.requests (trusted_contact_id);

create table ff.request_circles (
  request_id  bigint not null references ff.requests(id) on delete cascade,
  circle_id   bigint not null references ff.circles(id),
  primary key (request_id, circle_id)
);
create index request_circles_circle_idx on ff.request_circles (circle_id);

-- D-8: the schedule is fixed when the request is funded; amounts are request totals.
create table ff.schedule (
  request_id    bigint not null references ff.requests(id) on delete cascade,
  instalment    int not null check (instalment between 1 and 12),
  due_date      date not null,
  amount_paise  int not null check (amount_paise > 0),
  primary key (request_id, instalment)
);

-- D-6, D-7: lender records a UPI payment, borrower confirms receipt.
create table ff.contributions (
  id            bigint generated always as identity primary key,
  request_id    bigint not null references ff.requests(id),
  lender_id     bigint not null references ff.users(id),
  amount_paise  int not null check (amount_paise >= 10000),
  utr           text not null check (utr ~ '^[A-Za-z0-9]{6,35}$'),
  status        text not null default 'sent' check (status in ('sent', 'confirmed', 'not_received')),
  sent_at       timestamptz not null default now(),
  decided_at    timestamptz,
  unique (request_id, utr)
);
create index contributions_lender_idx on ff.contributions (lender_id);

-- D-8, D-9: borrower repays each lender; an optional thank-you is never owed.
create table ff.repayments (
  id              bigint generated always as identity primary key,
  request_id      bigint not null references ff.requests(id),
  lender_id       bigint not null references ff.users(id),
  amount_paise    int not null check (amount_paise >= 100),
  thank_you_paise int not null default 0 check (thank_you_paise >= 0 and thank_you_paise <= 500000),
  utr             text not null check (utr ~ '^[A-Za-z0-9]{6,35}$'),
  status          text not null default 'sent' check (status in ('sent', 'confirmed', 'not_received')),
  sent_at         timestamptz not null default now(),
  decided_at      timestamptz,
  unique (request_id, utr)
);
create index repayments_lender_idx on ff.repayments (lender_id);

-- D-10: the borrower can propose a new final date; every lender must accept.
create table ff.date_changes (
  id              bigint generated always as identity primary key,
  request_id      bigint not null references ff.requests(id),
  new_final_date  date not null,
  reason          text not null check (length(reason) between 5 and 300),
  status          text not null default 'pending' check (status in ('pending', 'accepted', 'declined')),
  created_at      timestamptz not null default now(),
  decided_at      timestamptz
);
create unique index date_changes_one_pending on ff.date_changes (request_id) where status = 'pending';

create table ff.date_change_votes (
  date_change_id  bigint not null references ff.date_changes(id) on delete cascade,
  lender_id       bigint not null references ff.users(id),
  accept          boolean not null,
  voted_at        timestamptz not null default now(),
  primary key (date_change_id, lender_id)
);

-- D-11: in-app alerts, also sent by email and phone push.
create table ff.notifications (
  id          bigint generated always as identity primary key,
  user_id     bigint not null references ff.users(id),
  kind        text not null check (length(kind) between 2 and 40),
  request_id  bigint references ff.requests(id),
  body        text not null check (length(body) between 1 and 300),
  dedupe_key  text unique,
  emailed_at  timestamptz,
  pushed_at   timestamptz,
  read_at     timestamptz,
  created_at  timestamptz not null default now()
);
create index notifications_user_idx on ff.notifications (user_id, created_at desc);

create table ff.push_subscriptions (
  id          bigint generated always as identity primary key,
  user_id     bigint not null references ff.users(id),
  endpoint    text not null unique check (endpoint ~ '^https://'),
  p256dh      text not null,
  auth        text not null,
  created_at  timestamptz not null default now()
);
create index push_subscriptions_user_idx on ff.push_subscriptions (user_id);

-- D-13: members report problems; the owner sees a loan only through a report.
create table ff.reports (
  id           bigint generated always as identity primary key,
  reporter_id  bigint not null references ff.users(id),
  request_id   bigint references ff.requests(id),
  reason       text not null check (length(reason) between 10 and 500),
  status       text not null default 'open' check (status in ('open', 'resolved')),
  created_at   timestamptz not null default now(),
  resolved_at  timestamptz
);

create table ff.audit_events (
  id          bigint generated always as identity primary key,
  actor_id    bigint references ff.users(id),
  action      text not null,
  entity      text not null,
  entity_id   bigint,
  detail      jsonb not null default '{}'::jsonb,
  at          timestamptz not null default now()
);
create index audit_events_entity_idx on ff.audit_events (entity, entity_id);

create table ff.schema_migrations (
  version     text primary key,
  applied_at  timestamptz not null default now()
);

-- Keys the Worker generates for itself, such as the phone-alert (VAPID) key pair.
create table ff.app_settings (
  key         text primary key check (length(key) between 2 and 60),
  value       jsonb not null,
  updated_at  timestamptz not null default now()
);

insert into ff.schema_migrations (version) values ('0001_init');
