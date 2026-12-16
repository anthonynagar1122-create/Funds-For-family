import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateRequest, buildSchedule, shiftSchedule, fundingTotals, checkContribution, owedByLender,
  checkRepayment, repaymentStatus, upiLink, addMonths, formatInr, todayIst,
} from './rules.js';

const NOW = new Date('2026-12-16T08:00:00Z'); // 1:30 PM in India

const good = {
  amountPaise: 2000000, purpose: 'School fees for the January term', plan: 'monthly', instalments: 4,
  firstDueDate: '2027-01-20', trustedContactId: 2, circleIds: [1],
};

test('a valid monthly request passes and gets its final date', () => {
  const { errors, value } = validateRequest(good, NOW);
  assert.deepEqual(errors, {});
  assert.equal(value.finalDueDate, '2027-04-20');
});

test('amount must be ₹100 to ₹50,000', () => {
  assert.ok(validateRequest({ ...good, amountPaise: 5000001 }, NOW).errors.amount);
  assert.ok(validateRequest({ ...good, amountPaise: 9999 }, NOW).errors.amount);
  assert.equal(validateRequest({ ...good, amountPaise: 5000000 }, NOW).errors.amount, undefined);
});

test('first date at least 7 days away and repaid within 12 months', () => {
  assert.ok(validateRequest({ ...good, firstDueDate: '2026-12-20' }, NOW).errors.firstDueDate);
  assert.ok(validateRequest({ ...good, firstDueDate: '2027-10-01', instalments: 12 }, NOW).errors.firstDueDate);
  assert.deepEqual(validateRequest({ ...good, firstDueDate: '2027-01-16', instalments: 12 }, NOW).errors, {});
});

test('single plan has one instalment on the chosen date', () => {
  const { value } = validateRequest({ ...good, plan: 'single', instalments: 9 }, NOW);
  assert.equal(value.instalments, 1);
  assert.equal(value.finalDueDate, '2027-01-20');
});

test('circles must be a non-empty list without repeats', () => {
  assert.ok(validateRequest({ ...good, circleIds: [] }, NOW).errors.circleIds);
  assert.ok(validateRequest({ ...good, circleIds: [1, 1] }, NOW).errors.circleIds);
});

test('schedule splits equally and puts leftover paise last', () => {
  const rows = buildSchedule({ amountPaise: 1000001, instalments: 3, firstDueDate: '2027-01-31' });
  assert.deepEqual(rows.map((r) => r.amountPaise), [333333, 333333, 333335]);
  assert.deepEqual(rows.map((r) => r.dueDate), ['2027-01-31', '2027-02-28', '2027-03-31']);
});

test('a new final date shifts every instalment by the same days', () => {
  const rows = buildSchedule({ amountPaise: 300000, instalments: 3, firstDueDate: '2027-01-10' });
  const shifted = shiftSchedule(rows, '2027-03-20');
  assert.deepEqual(shifted.map((r) => r.dueDate), ['2027-01-20', '2027-02-20', '2027-03-20']);
});

test('only confirmed money counts as funded', () => {
  const t = fundingTotals([{ status: 'confirmed', amountPaise: 100 }, { status: 'sent', amountPaise: 50 }, { status: 'not_received', amountPaise: 999 }]);
  assert.deepEqual(t, { confirmed: 100, pending: 50, committed: 150 });
});

test('contributions are capped at what is still needed', () => {
  const request = { status: 'open', borrowerId: 1, amountPaise: 100000 };
  assert.equal(checkContribution({ amountPaise: 50000, utr: 'ABC123456', request, lenderId: 2, committed: 40000 }), null);
  assert.match(checkContribution({ amountPaise: 70000, utr: 'ABC123456', request, lenderId: 2, committed: 40000 }), /₹600/);
  assert.match(checkContribution({ amountPaise: 50000, utr: 'ABC123456', request, lenderId: 1, committed: 0 }), /own request/);
  assert.match(checkContribution({ amountPaise: 50000, utr: 'x', request, lenderId: 2, committed: 0 }), /UPI reference/);
});

test('owed per lender ignores the thank-you and unconfirmed repayments', () => {
  const owed = owedByLender(
    [{ lenderId: 2, status: 'confirmed', amountPaise: 60000 }, { lenderId: 3, status: 'confirmed', amountPaise: 40000 }],
    [{ lenderId: 2, status: 'confirmed', amountPaise: 20000, thankYouPaise: 5000 }, { lenderId: 3, status: 'sent', amountPaise: 40000 }],
  );
  assert.equal(owed.get(2), 40000);
  assert.equal(owed.get(3), 40000);
});

test('repayment cannot exceed what is owed, counting payments awaiting confirmation', () => {
  const request = { status: 'funded' };
  const owed = new Map([[2, 40000]]);
  assert.equal(checkRepayment({ amountPaise: 40000, utr: 'UTR123456', request, lenderId: 2, owed }), null);
  assert.match(checkRepayment({ amountPaise: 30000, utr: 'UTR123456', request, lenderId: 2, owed, pendingToLender: 20000 }), /₹200 at most/);
  assert.match(checkRepayment({ amountPaise: 100, thankYouPaise: 600000, utr: 'UTR123456', request, lenderId: 2, owed }), /thank-you/);
  assert.match(checkRepayment({ amountPaise: 100, utr: 'UTR123456', request, lenderId: 9, owed }), /did not lend/);
});

test('repayment status finds the overdue start and the next instalment', () => {
  const schedule = buildSchedule({ amountPaise: 300000, instalments: 3, firstDueDate: '2027-01-10' });
  const s = repaymentStatus(schedule, 100000, '2027-02-17');
  assert.equal(s.behind, 100000);
  assert.equal(s.overdueSince, '2027-02-10');
  assert.equal(s.daysOverdue, 7);
  assert.deepEqual(s.next, { dueDate: '2027-03-10', amountPaise: 100000 });
  assert.equal(repaymentStatus(schedule, 200000, '2027-02-17').behind, 0);
});

test('UPI link fills the payee and amount', () => {
  const link = upiLink({ upiId: 'asha@okaxis', name: 'Asha', amountPaise: 250050, note: 'Loan 12' });
  assert.match(link, /^upi:\/\/pay\?pa=asha%40okaxis&pn=Asha&am=2500\.50&cu=INR&tn=Loan\+12$/);
  assert.equal(upiLink({ upiId: 'bad', amountPaise: 1 }), null);
});

test('helpers', () => {
  assert.equal(addMonths('2027-01-31', 1), '2027-02-28');
  assert.equal(formatInr(5000000), '₹50,000');
  assert.equal(formatInr(12345678), '₹1,23,456.78');
  assert.equal(todayIst(new Date('2026-12-16T19:00:00Z')), '2026-12-17');
});
