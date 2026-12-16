// Daily reminders (runs at 9 AM India time). Every alert has a dedupe key, so a rerun sends nothing twice.
import { notify, deliverPending } from './notify.js';
import {
  CONTACT_TIMEOUT_HOURS, CONFIRM_NUDGE_BORROWER_DAYS, CONFIRM_NUDGE_CONTACT_DAYS, OVERDUE_TELL_CONTACT_DAYS,
  DUE_REMINDER_DAYS, formatInr, repaymentStatus, todayIst, addDays,
} from './rules.js';

export async function runDailyJobs(sql, env, now = new Date()) {
  const today = todayIst(now);
  const report = { contactTimeouts: 0, confirmNudges: 0, dueReminders: 0, missed: 0 };

  // D-4: the trusted contact has not answered in 48 hours.
  const waiting = await sql`
    select id, borrower_id, contact_asked_at from ff.requests
    where status = 'awaiting_contact' and contact_asked_at < now() - make_interval(hours => ${CONTACT_TIMEOUT_HOURS})`;
  for (const r of waiting) {
    const ok = await notify(sql, {
      userId: r.borrower_id, kind: 'contact_timeout', requestId: r.id,
      body: 'Your trusted contact has not answered in 48 hours. You can choose someone else on your request.',
      dedupeKey: `contact-timeout:${r.id}:${new Date(r.contact_asked_at).toISOString()}`,
    });
    if (ok) report.contactTimeouts += 1;
  }

  // D-7: payments waiting for confirmation.
  const unconfirmed = await sql`
    select c.id, c.amount_paise, c.sent_at, r.id as request_id, r.borrower_id, r.trusted_contact_id, l.name as lender_name,
           floor(extract(epoch from now() - c.sent_at) / 86400)::int as days
    from ff.contributions c join ff.requests r on r.id = c.request_id join ff.users l on l.id = c.lender_id
    where c.status = 'sent' and c.sent_at < now() - make_interval(days => ${CONFIRM_NUDGE_BORROWER_DAYS})`;
  for (const c of unconfirmed) {
    if (await notify(sql, {
      userId: c.borrower_id, kind: 'confirm_nudge', requestId: c.request_id,
      body: `${c.lender_name} says they sent you ${formatInr(c.amount_paise)}. Check your bank and confirm whether it arrived.`,
      dedupeKey: `confirm-borrower:${c.id}`,
    })) report.confirmNudges += 1;
    if (c.days >= CONFIRM_NUDGE_CONTACT_DAYS && await notify(sql, {
      userId: c.trusted_contact_id, kind: 'confirm_nudge_contact', requestId: c.request_id,
      body: `A payment of ${formatInr(c.amount_paise)} from ${c.lender_name} has waited 5 days for confirmation on a request you vouched for. You may want to check in.`,
      dedupeKey: `confirm-contact:${c.id}`,
    })) report.confirmNudges += 1;
  }
  const unconfirmedRepay = await sql`
    select p.id, p.amount_paise, p.lender_id, p.request_id, b.name as borrower_name
    from ff.repayments p join ff.requests r on r.id = p.request_id join ff.users b on b.id = r.borrower_id
    where p.status = 'sent' and p.sent_at < now() - make_interval(days => ${CONFIRM_NUDGE_BORROWER_DAYS})`;
  for (const p of unconfirmedRepay) {
    if (await notify(sql, {
      userId: p.lender_id, kind: 'repay_confirm_nudge', requestId: p.request_id,
      body: `${p.borrower_name} says they repaid you ${formatInr(p.amount_paise)}. Check your bank and confirm whether it arrived.`,
      dedupeKey: `repay-confirm:${p.id}`,
    })) report.confirmNudges += 1;
  }

  // D-8 and D-10: reminders before each date, and private steps once a date is missed.
  const loans = await sql`
    select r.id, r.borrower_id, r.trusted_contact_id, b.name as borrower_name,
      coalesce((select json_agg(json_build_object('instalment', s.instalment, 'dueDate', s.due_date, 'amountPaise', s.amount_paise) order by s.instalment)
                from ff.schedule s where s.request_id = r.id), '[]'::json) as schedule,
      coalesce((select sum(p.amount_paise) from ff.repayments p where p.request_id = r.id and p.status = 'confirmed'), 0)::int as repaid
    from ff.requests r join ff.users b on b.id = r.borrower_id
    where r.status = 'funded'`;
  for (const loan of loans) {
    const schedule = loan.schedule.map((s) => ({ ...s, dueDate: String(s.dueDate).slice(0, 10) }));
    const st = repaymentStatus(schedule, loan.repaid, today);
    let cumulative = 0;
    for (const row of schedule) {
      cumulative += row.amountPaise;
      const unpaid = cumulative - loan.repaid;
      if (unpaid <= 0) continue;
      for (const days of DUE_REMINDER_DAYS) {
        if (row.dueDate === addDays(today, days) && await notify(sql, {
          userId: loan.borrower_id, kind: 'due_reminder', requestId: loan.id,
          body: `${formatInr(Math.min(unpaid, row.amountPaise))} is due on ${row.dueDate}${days === 1 ? ', tomorrow' : ', in 7 days'}. You can repay each lender with the UPI button.`,
          dedupeKey: `due:${loan.id}:${row.instalment}:${row.dueDate}:${days}`,
        })) report.dueReminders += 1;
      }
    }
    if (st.behind > 0) {
      if (await notify(sql, {
        userId: loan.borrower_id, kind: 'missed', requestId: loan.id,
        body: `${formatInr(st.behind)} was due on ${st.overdueSince}. If you need more time, you can propose a new date to your lenders.`,
        dedupeKey: `missed:${loan.id}:${st.overdueSince}`,
      })) report.missed += 1;
      if (st.daysOverdue >= OVERDUE_TELL_CONTACT_DAYS && await notify(sql, {
        userId: loan.trusted_contact_id, kind: 'missed_contact', requestId: loan.id,
        body: `${loan.borrower_name}'s repayment due on ${st.overdueSince} is 7 days late. Only you, ${loan.borrower_name} and the lenders can see this.`,
        dedupeKey: `missed-contact:${loan.id}:${st.overdueSince}`,
      })) report.missed += 1;
    }
  }

  report.delivered = await deliverPending(sql, env, 200);
  return report;
}
