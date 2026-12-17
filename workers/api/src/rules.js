// Pure money and date rules for the family loan book. No I/O, so they are unit-tested directly.
// Money is integer paise. Dates are 'YYYY-MM-DD' calendar dates in India (UTC+05:30).

export const AMOUNT_MIN_PAISE = 10000;      // ₹100
export const AMOUNT_MAX_PAISE = 5000000;    // ₹50,000 (D-5)
export const MAX_MONTHS = 12;               // repaid within 12 months (D-5)
export const MIN_DAYS_TO_FIRST_DUE = 7;
export const CONTACT_TIMEOUT_HOURS = 48;    // D-4
export const CONFIRM_NUDGE_BORROWER_DAYS = 2; // D-7
export const CONFIRM_NUDGE_CONTACT_DAYS = 5;  // D-7
export const OVERDUE_TELL_CONTACT_DAYS = 7;   // D-10
export const DUE_REMINDER_DAYS = [7, 1];      // D-8
export const THANK_YOU_MAX_PAISE = 500000;    // ₹5,000 cap on the optional thank-you (D-9)
export const PURPOSE_MIN = 20;
export const PURPOSE_MAX = 1000;

const IST_OFFSET_MS = 330 * 60000;
const DAY_MS = 86400000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const UTR_RE = /^[A-Za-z0-9]{6,35}$/;
export const UPI_RE = /^[A-Za-z0-9._-]{2,64}@[A-Za-z][A-Za-z0-9.-]{1,64}$/;

export function isIsoDate(s) {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  const t = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s;
}

export function todayIst(now = new Date()) {
  return new Date(now.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

export function dayNumber(date) {
  return Math.floor(Date.parse(`${date}T00:00:00Z`) / DAY_MS);
}

export function addDays(date, n) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

/** Add whole months, clamped to the month end (2027-01-31 + 1 month = 2027-02-28). */
export function addMonths(date, n) {
  const [y, m, d] = date.split('-').map(Number);
  const total = y * 12 + (m - 1) + n;
  const year = Math.floor(total / 12);
  const month = total % 12;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const pad = (v, w) => String(v).padStart(w, '0');
  return `${pad(year, 4)}-${pad(month + 1, 2)}-${pad(Math.min(d, lastDay), 2)}`;
}

export function formatInr(paise) {
  const abs = Math.abs(paise);
  const rupees = String(Math.floor(abs / 100));
  const fraction = abs % 100;
  const head = rupees.slice(0, -3);
  const tail = rupees.slice(-3);
  const grouped = head ? head.replace(/\B(?=(\d{2})+$)/g, ',') + ',' + tail : tail;
  return (paise < 0 ? '-' : '') + '₹' + grouped + (fraction ? '.' + String(fraction).padStart(2, '0') : '');
}

/**
 * Validate a new loan request (D-4, D-5, D-8). Returns { errors, value }.
 * errors is keyed by field; an empty object means valid.
 */
export function validateRequest(input, now = new Date()) {
  const errors = {};
  const value = {};
  const amount = input?.amountPaise;
  if (!Number.isInteger(amount) || amount < AMOUNT_MIN_PAISE || amount > AMOUNT_MAX_PAISE) {
    errors.amount = 'Enter an amount from ₹100 to ₹50,000.';
  } else value.amountPaise = amount;

  const purpose = typeof input?.purpose === 'string' ? input.purpose.trim() : '';
  if (purpose.length < PURPOSE_MIN || purpose.length > PURPOSE_MAX) {
    errors.purpose = `Say what the money is for in ${PURPOSE_MIN} to ${PURPOSE_MAX} characters.`;
  } else value.purpose = purpose;

  const plan = input?.plan;
  if (plan !== 'single' && plan !== 'monthly') errors.plan = 'Choose one payment or monthly instalments.';
  const instalments = plan === 'single' ? 1 : input?.instalments;
  if (plan === 'monthly' && (!Number.isInteger(instalments) || instalments < 2 || instalments > MAX_MONTHS)) {
    errors.instalments = 'Choose 2 to 12 monthly instalments.';
  }

  const today = todayIst(now);
  const first = input?.firstDueDate;
  if (!isIsoDate(first)) {
    errors.firstDueDate = 'Choose the first repayment date.';
  } else if (dayNumber(first) < dayNumber(today) + MIN_DAYS_TO_FIRST_DUE) {
    errors.firstDueDate = `The first repayment date must be at least ${MIN_DAYS_TO_FIRST_DUE} days away.`;
  } else if (!errors.plan && !errors.instalments) {
    const final = addMonths(first, instalments - 1);
    if (dayNumber(final) > dayNumber(addMonths(today, MAX_MONTHS))) {
      errors.firstDueDate = 'The loan must be fully repaid within 12 months.';
    } else {
      Object.assign(value, { plan, instalments, firstDueDate: first, finalDueDate: final });
    }
  }

  const contact = input?.trustedContactId;
  if (!Number.isInteger(contact) || contact <= 0) errors.trustedContactId = 'Choose a trusted contact.';
  else value.trustedContactId = contact;

  const circles = input?.circleIds;
  if (!Array.isArray(circles) || circles.length < 1 || circles.length > 10
      || !circles.every((c) => Number.isInteger(c) && c > 0) || new Set(circles).size !== circles.length) {
    errors.circleIds = 'Choose at least one circle.';
  } else value.circleIds = circles;

  return { errors, value };
}

/** Equal monthly parts; any paise left over go on the last instalment (D-8). */
export function buildSchedule({ amountPaise, instalments, firstDueDate }) {
  const base = Math.floor(amountPaise / instalments);
  const rows = [];
  for (let i = 0; i < instalments; i += 1) {
    const amount = i === instalments - 1 ? amountPaise - base * (instalments - 1) : base;
    rows.push({ instalment: i + 1, dueDate: addMonths(firstDueDate, i), amountPaise: amount });
  }
  return rows;
}

/** Shift every unpaid date so the last one lands on the agreed new final date (D-10). */
export function shiftSchedule(schedule, newFinalDate) {
  const last = schedule[schedule.length - 1];
  const delta = dayNumber(newFinalDate) - dayNumber(last.dueDate);
  return schedule.map((row) => ({ ...row, dueDate: addDays(row.dueDate, delta) }));
}

/** Totals of a request's contributions. Only confirmed money counts as funded (D-7). */
export function fundingTotals(contributions) {
  let confirmed = 0;
  let pending = 0;
  for (const c of contributions) {
    if (c.status === 'confirmed') confirmed += c.amountPaise;
    else if (c.status === 'sent') pending += c.amountPaise;
  }
  return { confirmed, pending, committed: confirmed + pending };
}

export function checkContribution({ amountPaise, utr, request, lenderId, committed }) {
  if (request.status !== 'open') return 'This request is not taking contributions.';
  if (lenderId === request.borrowerId) return 'You cannot lend to your own request.';
  if (!Number.isInteger(amountPaise) || amountPaise < AMOUNT_MIN_PAISE) return 'Enter at least ₹100.';
  if (committed + amountPaise > request.amountPaise) {
    return `Only ${formatInr(Math.max(0, request.amountPaise - committed))} is still needed.`;
  }
  if (typeof utr !== 'string' || !UTR_RE.test(utr.trim())) return 'Enter the UPI reference number from your payment.';
  return null;
}

/** What the borrower still owes each lender: confirmed lending minus confirmed repayments (thank-you excluded). */
export function owedByLender(contributions, repayments) {
  const owed = new Map();
  for (const c of contributions) {
    if (c.status === 'confirmed') owed.set(c.lenderId, (owed.get(c.lenderId) ?? 0) + c.amountPaise);
  }
  for (const r of repayments) {
    if (r.status === 'confirmed' && owed.has(r.lenderId)) owed.set(r.lenderId, owed.get(r.lenderId) - r.amountPaise);
  }
  return owed;
}

export function checkRepayment({ amountPaise, thankYouPaise = 0, utr, request, lenderId, owed, pendingToLender = 0 }) {
  if (request.status !== 'funded') return 'This loan is not being repaid yet.';
  const remaining = (owed.get(lenderId) ?? 0) - pendingToLender;
  if (!owed.has(lenderId)) return 'That person did not lend to this request.';
  if (!Number.isInteger(amountPaise) || amountPaise < 100) return 'Enter the amount you paid.';
  if (amountPaise > remaining) return `You owe this person ${formatInr(Math.max(0, remaining))} at most.`;
  if (!Number.isInteger(thankYouPaise) || thankYouPaise < 0 || thankYouPaise > THANK_YOU_MAX_PAISE) {
    return 'A thank-you can be up to ₹5,000.';
  }
  if (typeof utr !== 'string' || !UTR_RE.test(utr.trim())) return 'Enter the UPI reference number from your payment.';
  return null;
}

/**
 * Where repayment stands against the schedule on a given day (D-8, D-10).
 * dueSoFar: total of instalments due on or before today. behind: unpaid part of that.
 * overdueSince: due date of the earliest instalment not yet covered, when behind.
 */
export function repaymentStatus(schedule, repaidPaise, today) {
  let dueSoFar = 0;
  let cumulative = 0;
  let overdueSince = null;
  let next = null;
  for (const row of schedule) {
    cumulative += row.amountPaise;
    if (dayNumber(row.dueDate) <= dayNumber(today)) {
      dueSoFar = cumulative;
      if (overdueSince === null && repaidPaise < cumulative) overdueSince = row.dueDate;
    } else if (!next && repaidPaise < cumulative) {
      next = { dueDate: row.dueDate, amountPaise: Math.min(row.amountPaise, cumulative - repaidPaise) };
    }
  }
  const behind = Math.max(0, dueSoFar - repaidPaise);
  return {
    dueSoFar,
    behind,
    overdueSince: behind > 0 ? overdueSince : null,
    daysOverdue: behind > 0 ? dayNumber(today) - dayNumber(overdueSince) : 0,
    next,
  };
}

/** A UPI payment link that opens the payer's UPI app with the payee and amount filled in (D-6). */
export function upiLink({ upiId, name, amountPaise, note }) {
  if (!UPI_RE.test(upiId ?? '')) return null;
  const params = new URLSearchParams({
    pa: upiId,
    pn: String(name ?? '').slice(0, 50),
    am: (amountPaise / 100).toFixed(2),
    cu: 'INR',
    tn: String(note ?? '').slice(0, 50),
  });
  return `upi://pay?${params.toString()}`;
}

export function hoursSince(iso, now = new Date()) {
  return (now.getTime() - new Date(iso).getTime()) / 3600000;
}

export function daysSince(iso, now = new Date()) {
  return Math.floor((now.getTime() - new Date(iso).getTime()) / DAY_MS);
}
