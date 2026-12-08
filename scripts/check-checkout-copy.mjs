#!/usr/bin/env node
/**
 * Pins the two sentences we write on the Stripe Checkout page (lib/checkoutCopy.js).
 *
 *  1. With NO code, both read exactly as they did before Dec 2026 (frozen copies below).
 *  2. Only a fixed amount off, once, scoped to THIS choir's product changes them, and then they
 *     quote the real first monthly payment.
 *  3. Every other coupon shape, and a coupon whose `applies_to` was not read, changes nothing.
 */
import { codeOnFirstMonthly, initialPaymentDescription, submitMessage } from '../lib/checkoutCopy.js';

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

if (failed) { console.error(`\ncheck:checkoutcopy ✗ ${failed} failed, ${passed} passed`); process.exit(1); }
console.log(`check:checkoutcopy ✓ ${passed} cases`);
