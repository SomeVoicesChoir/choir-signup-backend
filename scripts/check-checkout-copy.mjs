#!/usr/bin/env node
/**
 * Pins the two sentences we write on the Stripe Checkout page (lib/checkoutCopy.js).
 *
 *  1. With NO code, both read exactly as they did before Dec 2026 (frozen copies below).
 *  2. Only a fixed amount off, once, scoped to THIS choir's product changes them, and then they
 *     quote the real first monthly payment.
 *  3. Every other coupon shape, and a coupon whose `applies_to` was not read, changes nothing.
 *  5. A month taken up front two days before a billing day is called that month's payment,
 *     and only then; every other joiner still reads "the rest of <month>".
 */
import { codeOnFirstMonthly, initialPaymentDescription, submitMessage, pushedPaymentMonth } from '../lib/checkoutCopy.js';

let passed = 0, failed = 0;
const eq = (name, got, want) => {
  if (JSON.stringify(got) === JSON.stringify(want)) { passed++; return; }
  failed++; console.error(`✗ ${name}\n    got:  ${JSON.stringify(got)}\n    want: ${JSON.stringify(want)}`);
};

// ── 1. frozen copies of the original inline expressions ──────────────────────
const legacy = ({ currency, amount, rehearsalPortion, activationFee, monthlyAmount, joinMonth, trialEndReadable }) => {
  const sym = currency === 'eur' ? '€' : '£';
  const fmt = (pence) => sym + (Number(pence || 0) / 100).toFixed(2);
  return {
    description: rehearsalPortion > 0
      ? `Rehearsals for the rest of ${joinMonth} ${fmt(rehearsalPortion)}, plus a one-off ${fmt(activationFee)} activation fee.`
      : `One-off ${fmt(activationFee)} activation fee. Your first monthly payment is ${fmt(monthlyAmount)} on ${trialEndReadable}.`,
    message: `You'll pay ${fmt(amount)} today${rehearsalPortion > 0
      ? ` — ${fmt(rehearsalPortion)} for the rest of ${joinMonth}, plus a one-off ${fmt(activationFee)} activation fee`
      : ` — a one-off ${fmt(activationFee)} activation fee`}. Your ${fmt(monthlyAmount)} monthly payments then start on ${trialEndReadable}. Stripe shows that gap as "free" above — it isn't a free trial, just the wait until your first monthly payment date.`,
  };
};
const shapes = [
  { currency: 'eur', amount: 150, rehearsalPortion: 0, activationFee: 150, monthlyAmount: 3650, joinMonth: 'December', trialEndReadable: '1 January 2027' },
  { currency: 'gbp', amount: 100, rehearsalPortion: 0, activationFee: 100, monthlyAmount: 2900, joinMonth: 'December', trialEndReadable: '15 January 2027' },
  { currency: 'gbp', amount: 1550, rehearsalPortion: 1450, activationFee: 100, monthlyAmount: 2900, joinMonth: 'October', trialEndReadable: '1 November 2026' },
  { currency: 'eur', amount: 3800, rehearsalPortion: 3650, activationFee: 150, monthlyAmount: 3650, joinMonth: 'January', trialEndReadable: '1 February 2027' },
];
for (const c of shapes) {
  eq(`no code: description unchanged (${c.currency} ${c.amount})`, initialPaymentDescription(c), legacy(c).description);
  eq(`no code: message unchanged (${c.currency} ${c.amount})`, submitMessage(c), legacy(c).message);
  eq(`code: null is the same as no code (${c.currency} ${c.amount})`, submitMessage({ ...c, code: null }), legacy(c).message);
}

// ── 2. the one shape that changes the wording ────────────────────────────────
const PRODUCT = 'prod_choir';
const scoped = { amount_off: 1000, currency: 'eur', duration: 'once', applies_to: { products: ['prod_other', PRODUCT] } };
const ask = (coupon, over = {}) => codeOnFirstMonthly({ coupon, productId: PRODUCT, monthlyPrice: 3650, currency: 'eur', ...over });
eq('scoped amount once: 10 off 36.50', ask(scoped), { amountOff: 1000, firstMonthly: 2650, monthlyPrice: 3650 });
eq('worth more than a month: capped at the month', ask({ ...scoped, amount_off: 5000 }), { amountOff: 3650, firstMonthly: 0, monthlyPrice: 3650 });
const code = ask(scoped);
eq('description quotes the real first monthly payment',
  initialPaymentDescription({ ...shapes[0], code }),
  'One-off €1.50 activation fee. Your first monthly payment is €26.50 on 1 January 2027 (€10.00 off with your code), then €36.50 a month.');
eq('message quotes the real first monthly payment',
  submitMessage({ ...shapes[0], code }),
  'You\'ll pay €1.50 today — a one-off €1.50 activation fee. Your monthly payments then start on 1 January 2027: €26.50 for the first one (your code takes €10.00 off it), then €36.50 a month. Stripe shows that gap as "free" above — it isn\'t a free trial, just the wait until your first monthly payment date.');
eq('joining mid-term: the rehearsal line is unchanged, the message still names the first monthly',
  [initialPaymentDescription({ ...shapes[3], code }), submitMessage({ ...shapes[3], code }).includes('€26.50 for the first one')],
  [legacy(shapes[3]).description, true]);
eq('message stays inside Stripe\'s 1200 characters', submitMessage({ ...shapes[3], code }).length <= 1200, true);

// ── 3. everything else changes nothing ───────────────────────────────────────
eq('no coupon', ask(null), null);
eq('applies_to not read (absent) is NOT "applies to everything"', ask({ amount_off: 1000, currency: 'eur', duration: 'once' }), null);
eq('scoped to other products only', ask({ ...scoped, applies_to: { products: ['prod_other'] } }), null);
eq('empty product list', ask({ ...scoped, applies_to: { products: [] } }), null);
eq('percentage code', ask({ percent_off: 100, duration: 'once', applies_to: { products: [PRODUCT] } }), null);
eq('repeating amount', ask({ ...scoped, duration: 'repeating', duration_in_months: 2 }), null);
eq('forever amount', ask({ ...scoped, duration: 'forever' }), null);
eq('other currency', ask({ ...scoped, currency: 'gbp' }), null);
eq('zero amount', ask({ ...scoped, amount_off: 0 }), null);
eq('no product id', ask(scoped, { productId: '' }), null);
eq('unreadable monthly price', ask(scoped, { monthlyPrice: undefined }), null);

// ── 4. each currency is written with its own sign ────────────────────────────
// Until Dec 2026 everything but the euro got "£": a Melbourne joiner would have read "£90.00"
// beside a charge taken in Australian dollars.
const aud = { currency: 'aud', amount: 300, rehearsalPortion: 0, activationFee: 300, monthlyAmount: 9000, joinMonth: 'December', trialEndReadable: '1 February 2027' };
eq('aud: description',
  initialPaymentDescription(aud),
  'One-off A$3.00 activation fee. Your first monthly payment is A$90.00 on 1 February 2027.');
eq('aud: message',
  submitMessage(aud),
  'You\'ll pay A$3.00 today — a one-off A$3.00 activation fee. Your A$90.00 monthly payments then start on 1 February 2027. Stripe shows that gap as "free" above — it isn\'t a free trial, just the wait until your first monthly payment date.');
const audMid = { ...aud, amount: 4800, rehearsalPortion: 4500, joinMonth: 'March', trialEndReadable: '1 April 2027' };
const audCode = codeOnFirstMonthly({ coupon: { amount_off: 1000, currency: 'aud', duration: 'once', applies_to: { products: [PRODUCT] } }, productId: PRODUCT, monthlyPrice: 9000, currency: 'aud' });
for (const [name, text] of [
  ['aud description', initialPaymentDescription(aud)], ['aud message', submitMessage(aud)],
  ['aud mid-term description', initialPaymentDescription(audMid)], ['aud mid-term message', submitMessage(audMid)],
  ['aud description with a code', initialPaymentDescription({ ...aud, code: audCode })], ['aud message with a code', submitMessage({ ...aud, code: audCode })],
]) {
  eq(`${name}: no pound or euro sign`, /[£€]/.test(text), false);
  eq(`${name}: every figure is in A$`, (text.match(/\d+\.\d\d/g) || []).length, (text.match(/A\$\d+\.\d\d/g) || []).length);
}
eq('aud with a code: the real first monthly payment', submitMessage({ ...aud, code: audCode }).includes('A$80.00 for the first one (your code takes A$10.00 off it), then A$90.00 a month'), true);
eq('the currency is matched whatever its case', submitMessage({ ...aud, currency: 'AUD' }), submitMessage(aud));
eq('gbp is still pounds', initialPaymentDescription({ ...aud, currency: 'gbp' }).startsWith('One-off £3.00'), true);
const chf = submitMessage({ ...aud, currency: 'chf' });
eq('a currency with no sign listed shows its code, never a pound sign', [chf.includes('CHF 3.00') && chf.includes('CHF 90.00'), /[£€]|A\$/.test(chf)], [true, false]);

// ── 5. a month taken up front is that month's payment ────────────────────────
const sec = (iso) => Date.parse(iso) / 1000;
const pushedRow = { willPush: 'Yes', nextBillingDate: '2027-02-01T00:00:00.000Z', trialEnd: sec('2027-03-01T00:00:00.000Z') };
eq('joins 30 January, pays on the 1st: it is the February payment', pushedPaymentMonth(pushedRow), 'February');
eq('joins 14 June, pays on the 15th: the June payment', pushedPaymentMonth({ willPush: 'Yes', nextBillingDate: '2027-06-15T00:00:00.000Z', trialEnd: sec('2027-07-15T00:00:00.000Z') }), 'June');
eq('joins 30 December: the January payment', pushedPaymentMonth({ willPush: 'Yes', nextBillingDate: '2027-01-01T00:00:00.000Z', trialEnd: sec('2027-02-01T00:00:00.000Z') }), 'January');
eq('the month is read in UTC, like the billing date', pushedPaymentMonth({ ...pushedRow, nextBillingDate: '2027-02-01T00:00:00.000Z' }), 'February');
for (const [label, row] of [
  ['not pushed', { ...pushedRow, willPush: 'No' }],
  ['the push field unreadable', { ...pushedRow, willPush: { error: '#ERROR!' } }],
  ['no billing date', { ...pushedRow, nextBillingDate: undefined }],
  ['an errored billing date', { ...pushedRow, nextBillingDate: { error: '#ERROR!' } }],
  ['a billing date that is not one', { ...pushedRow, nextBillingDate: 'soon' }],
  ['monthly payments start ON that date (it was not skipped)', { ...pushedRow, trialEnd: sec('2027-02-01T00:00:00.000Z') }],
  ['monthly payments start before it', { ...pushedRow, trialEnd: sec('2027-01-15T00:00:00.000Z') }],
  ['no first payment date', { ...pushedRow, trialEnd: NaN }],
]) eq(`says it the old way: ${label}`, pushedPaymentMonth(row), null);

const gbpPushed = { currency: 'gbp', amount: 3150, rehearsalPortion: 3000, activationFee: 150, monthlyAmount: 3000, joinMonth: 'January', trialEndReadable: '1 March 2027', pushedMonth: 'February' };
eq('pushed: description names the payment',
  initialPaymentDescription(gbpPushed),
  'Your February payment, taken today: £30.00, plus a one-off £1.50 activation fee.');
eq('pushed: message names the payment',
  submitMessage(gbpPushed),
  'You\'ll pay £31.50 today — £30.00 for your February payment (taken today), plus a one-off £1.50 activation fee. Your £30.00 monthly payments then start on 1 March 2027. Stripe shows that gap as "free" above — it isn\'t a free trial, just the wait until your first monthly payment date.');
const audPushed = { ...aud, amount: 8300, rehearsalPortion: 8000, joinMonth: 'January', trialEndReadable: '1 March 2027', pushedMonth: 'February', introJoining: true };
const audIntro = { amountOff: 1000, introMonthly: 8000, fullMonthly: 9000, payments: 4, until: 'until the end of June 2027' };
eq('pushed, at an introductory price: description',
  initialPaymentDescription({ ...audPushed, intro: audIntro }),
  'Your February payment, taken today: A$80.00 at our introductory price, plus a one-off A$3.00 activation fee.');
eq('pushed, at an introductory price: message',
  submitMessage({ ...audPushed, intro: audIntro }),
  'You\'ll pay A$83.00 today — A$80.00 for your February payment (taken today, at our introductory price), plus a one-off A$3.00 activation fee. Your monthly payments then start on 1 March 2027: A$80.00 a month until the end of June 2027 (our introductory price), then A$90.00 a month. Stripe shows that gap as "free" above — it isn\'t a free trial, just the wait until your first monthly payment date.');
eq('pushed, with a code: the monthly sentence is the code\'s', submitMessage({ ...gbpPushed, code: { amountOff: 1000, firstMonthly: 2000, monthlyPrice: 3000 } }).includes('£30.00 for your February payment (taken today), plus a one-off £1.50 activation fee. Your monthly payments then start on 1 March 2027: £20.00 for the first one'), true);
for (const text of [initialPaymentDescription(gbpPushed), submitMessage(gbpPushed), initialPaymentDescription({ ...audPushed, intro: audIntro }), submitMessage({ ...audPushed, intro: audIntro })]) {
  eq('pushed: nothing is called "the rest of" a month', /the rest of/.test(text), false);
}
eq('a month named with only the fee due changes nothing', [initialPaymentDescription({ ...aud, pushedMonth: 'February' }), submitMessage({ ...aud, pushedMonth: 'February' })], [initialPaymentDescription(aud), submitMessage(aud)]);
for (const c of shapes) {
  eq(`no pushed month: unchanged (${c.currency} ${c.amount})`, [initialPaymentDescription({ ...c, pushedMonth: null }), submitMessage({ ...c, pushedMonth: null })], [legacy(c).description, legacy(c).message]);
}
eq('pushed message stays inside Stripe\'s 1200 characters', submitMessage({ ...audPushed, intro: audIntro }).length <= 1200, true);

if (failed) { console.error(`\ncheck:checkoutcopy ✗ ${failed} failed, ${passed} passed`); process.exit(1); }
console.log(`check:checkoutcopy ✓ ${passed} cases`);
