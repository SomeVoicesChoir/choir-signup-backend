#!/usr/bin/env node
/**
 * check:introoffer — a choir's introductory price (lib/introOffer.js) is given for exactly the
 * monthly payments before its end date, whenever somebody joins.
 *
 *   npm run check:introoffer          (TZ=UTC, like check:firstcharge: the first-charge code
 *                                      builds its dates on the server's clock, UTC on Vercel)
 *
 * The property, over every hour from the day the offer opens until after it ends, for both
 * billing days: play Stripe's own rule (a discount covers every invoice raised strictly before
 * `start + months`, months added with a missing day becoming the month's last) and require
 *   · every monthly payment before the end date is discounted, and
 *   · no payment on or after it is.
 * Then the same with checkout paid up to 24 hours after it was opened: never FEWER discounted
 * payments than the page promised, at most one more.
 */
import {
  addMonths, countCharges, parseIntroOffer, planIntroOffer, introCouponProblem, introCopy, introUntil,
  INTRO_ENDS_KEY, INTRO_COUPONS_KEY,
} from '../lib/introOffer.js';
import { firstChargeFor } from '../lib/firstCharge.js';
import { initialPaymentDescription, submitMessage } from '../lib/checkoutCopy.js';

if (new Date(2027, 0, 1).getTimezoneOffset() !== 0) {
  console.error('check:introoffer must run with TZ=UTC (npm run check:introoffer).');
  process.exit(1);
}

let passed = 0, failed = 0;
const ok = (cond, label) => { if (cond) { passed += 1; return; } failed += 1; if (failed <= 25) console.error(`  ✗ ${label}`); };
const eq = (label, got, want) => ok(JSON.stringify(got) === JSON.stringify(want), `${label}\n      got:  ${JSON.stringify(got)}\n      want: ${JSON.stringify(want)}`);
const iso = (s) => new Date(s * 1000).toISOString().slice(0, 16);
const utc = (...a) => Math.floor(Date.UTC(...a) / 1000);

// ── 1. Month arithmetic is Stripe's (measured on test clocks, 11 Dec 2026) ───────────────────
eq('31 Dec + 6 months = 30 Jun', iso(addMonths(utc(2026, 11, 31, 10, 30), 6)), '2027-06-30T10:30');
eq('31 Jan + 1 month = 28 Feb', iso(addMonths(utc(2027, 0, 31, 10, 30), 1)), '2027-02-28T10:30');
eq('29 Jan + 1 month = 28 Feb', iso(addMonths(utc(2027, 0, 29, 10, 30), 1)), '2027-02-28T10:30');
eq('31 Dec + 2 months = 28 Feb', iso(addMonths(utc(2026, 11, 31, 10, 30), 2)), '2027-02-28T10:30');
eq('31 Mar + 1 month = 30 Apr', iso(addMonths(utc(2027, 2, 31, 10, 30), 1)), '2027-04-30T10:30');
eq('11 Dec + 6 months = 11 Jun', iso(addMonths(utc(2026, 11, 11, 11, 51), 6)), '2027-06-11T11:51');
eq('a charge exactly at the end is not counted', countCharges(utc(2027, 1, 1), utc(2027, 6, 1)), 5);

// ── 2. Reading the offer off the product ─────────────────────────────────────────────────────
const COUPONS = Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map((n) => [n, `cpn${n}`]));
const META = { [INTRO_ENDS_KEY]: '2027-07-01', [INTRO_COUPONS_KEY]: Object.entries(COUPONS).map(([n, id]) => `${n}:${id}`).join(',') };
eq('no keys: no offer', parseIntroOffer({}).state, 'none');
eq('no metadata at all: no offer', parseIntroOffer(undefined).state, 'none');
eq('other metadata only: no offer', parseIntroOffer({ Name: 'Tuesday Melbourne' }).state, 'none');
eq('the offer', parseIntroOffer(META), { state: 'offer', endsOn: '2027-07-01', endsAt: utc(2027, 6, 1), coupons: COUPONS });
for (const [label, bad] of [
  ['end date only', { [INTRO_ENDS_KEY]: '2027-07-01' }],
  ['coupons only', { [INTRO_COUPONS_KEY]: '1:a' }],
  ['a date that is not one', { ...META, [INTRO_ENDS_KEY]: '2027-02-30' }],
  ['a date in another shape', { ...META, [INTRO_ENDS_KEY]: '1 July 2027' }],
  ['an entry with no months', { ...META, [INTRO_COUPONS_KEY]: 'abc' }],
  ['months twice', { ...META, [INTRO_COUPONS_KEY]: '1:a,1:b' }],
  ['zero months', { ...META, [INTRO_COUPONS_KEY]: '0:a' }],
  ['a coupon id with a space', { ...META, [INTRO_COUPONS_KEY]: '1:a b' }],
]) {
  eq(`unreadable (${label}) is malformed, never "no offer"`, parseIntroOffer(bad).state, 'malformed');
  eq(`unreadable (${label}) refuses the signup`, planIntroOffer({ metadata: bad, firstCharge: utc(2027, 1, 1), now: utc(2026, 11, 11) }).action, 'refuse');
}

// ── 3. The plan, by hand ──────────────────────────────────────────────────────────────────────
const dec11 = utc(2026, 11, 11, 11, 51);
eq('joins 11 Dec, pays on the 1st: 5 payments, 6-month coupon',
  planIntroOffer({ metadata: META, firstCharge: utc(2027, 1, 1), now: dec11 }),
  { action: 'apply', months: 6, couponId: 'cpn6', payments: 5, endsOn: '2027-07-01', endsAt: utc(2027, 6, 1) });
eq('joins 11 Dec, pays on the 15th: 5 payments, 7-month coupon',
  planIntroOffer({ metadata: META, firstCharge: utc(2027, 1, 15), now: dec11 }),
  { action: 'apply', months: 7, couponId: 'cpn7', payments: 5, endsOn: '2027-07-01', endsAt: utc(2027, 6, 1) });
eq('no offer on the product: none', planIntroOffer({ metadata: {}, firstCharge: utc(2027, 1, 1), now: dec11 }).action, 'none');
eq('the offer is over: none', planIntroOffer({ metadata: META, firstCharge: utc(2027, 7, 1), now: utc(2027, 6, 1) }).action, 'none');
eq('first payment after the end: none', planIntroOffer({ metadata: META, firstCharge: utc(2027, 6, 1), now: utc(2027, 5, 20) }).action, 'none');
eq('the months needed are not listed: refuse, never full price in silence',
  planIntroOffer({ metadata: { ...META, [INTRO_COUPONS_KEY]: '1:cpn1,2:cpn2' }, firstCharge: utc(2027, 1, 1), now: dec11 }).action, 'refuse');
eq('no first charge date: refuse', planIntroOffer({ metadata: META, firstCharge: NaN, now: dec11 }).action, 'refuse');

// ── 4. The property, hour by hour ────────────────────────────────────────────────────────────
// Stripe's rule: an invoice raised at t is discounted when t < start + months.
const discounted = (firstCharge, start, months) => countCharges(firstCharge, addMonths(start, months));
const ENDS = utc(2027, 6, 1);
let swept = 0, applied = 0, lateExtra = 0, maxMonths = 0;
const seenMonths = new Set();
for (const anchorDay of [1, 15]) {
  const firstTermAnchor = `2027-02-${String(anchorDay).padStart(2, '0')}`;
  for (let now = utc(2026, 11, 1); now < utc(2027, 6, 20); now += 3600) {
    for (const skipNextMonth of ['No', 'Yes']) {
      // {Skip Next Month} is "Yes" only while the next rehearsal is two months or more away.
      if (skipNextMonth === 'Yes' && now >= utc(2027, 0, 1)) continue;
      if (skipNextMonth === 'No' && now < utc(2026, 11, 1)) continue;
      const { trialEnd } = firstChargeFor({ billingDate: String(anchorDay), skipNextMonth, firstTermAnchor, now: new Date(now * 1000) });
      const plan = planIntroOffer({ metadata: META, firstCharge: trialEnd, now });
      swept += 1;
      const due = countCharges(trialEnd, ENDS);
      const where = `${iso(now)} billing day ${anchorDay} skip ${skipNextMonth} (first charge ${iso(trialEnd)})`;
      if (now >= ENDS || due === 0) { ok(plan.action === 'none', `nothing to give, yet ${plan.action}: ${where}`); continue; }
      if (plan.action !== 'apply') { ok(false, `${plan.action} (${plan.reason}): ${where}`); continue; }
      applied += 1;
      seenMonths.add(plan.months);
      maxMonths = Math.max(maxMonths, plan.months);
      ok(plan.payments === due, `plan says ${plan.payments} payments, ${due} fall before the end: ${where}`);
      const got = discounted(trialEnd, now, plan.months);
      ok(got === due, `${got} discounted, ${due} due: ${where}`);
      // The last discounted payment is before the end; the next one is on or after it.
      ok(addMonths(trialEnd, got - 1) < ENDS && addMonths(trialEnd, got) >= ENDS, `the discount stops on the wrong side of the end date: ${where}`);
      // Paid up to 24 hours after checkout was opened.
      for (const delay of [600, 3 * 3600, 12 * 3600, 24 * 3600]) {
        const late = discounted(trialEnd, now + delay, plan.months);
        ok(late >= due && late <= due + 1, `paid ${delay / 3600}h later: ${late} discounted, ${due} due: ${where}`);
        if (delay === 24 * 3600 && late > due) lateExtra += 1;
      }
    }
  }
}
ok(applied > 9000, `the sweep gave the offer ${applied} times`);
ok(maxMonths <= 8, `longest coupon needed is ${maxMonths} months (8 are made)`);

// ── 5. The coupon must be the one the plan asked for ─────────────────────────────────────────
const plan = planIntroOffer({ metadata: META, firstCharge: utc(2027, 1, 1), now: dec11 });
const PRODUCT = 'prod_melbourne';
const good = { id: 'cpn6', valid: true, duration: 'repeating', duration_in_months: 6, amount_off: 1000, currency: 'aud', applies_to: { products: [PRODUCT] }, metadata: { [INTRO_ENDS_KEY]: '2027-07-01' }, redeem_by: utc(2027, 6, 1) };
const problem = (coupon) => introCouponProblem({ coupon, plan, productId: PRODUCT, currency: 'aud', now: dec11 });
eq('the right coupon', problem(good), null);
for (const [label, bad] of [
  ['missing', null],
  ['no longer valid', { ...good, valid: false }],
  ['redeem-by passed', { ...good, redeem_by: dec11 - 1 }],
  ['forever', { ...good, duration: 'forever', duration_in_months: null }],
  ['another number of months', { ...good, duration_in_months: 7 }],
  ['a percentage', { ...good, amount_off: null, percent_off: 10 }],
  ['another currency', { ...good, currency: 'gbp' }],
  ['applies_to not read: NOT "applies to everything"', { ...good, applies_to: undefined }],
  ['limited to another product', { ...good, applies_to: { products: ['prod_other'] } }],
  ['another offer\'s end date', { ...good, metadata: { [INTRO_ENDS_KEY]: '2028-01-01' } }],
  ['no offer marker', { ...good, metadata: {} }],
]) ok(typeof problem(bad) === 'string', `a wrong coupon is refused: ${label}`);

// ── 6. What the checkout page says ───────────────────────────────────────────────────────────
eq('ends on the 1st: "until the end of" the month before', introUntil('2027-07-01'), 'until the end of June 2027');
eq('ends on 1 January: the year before', introUntil('2028-01-01'), 'until the end of December 2027');
eq('ends mid-month: the date itself', introUntil('2027-07-12'), 'for payments before 12 July 2027');
const intro = introCopy({ coupon: good, plan, monthlyPrice: 9000 });
eq('the figures', intro, { amountOff: 1000, introMonthly: 8000, fullMonthly: 9000, payments: 5, until: 'until the end of June 2027' });
eq('a coupon worth the whole month is not an introductory price', introCopy({ coupon: { ...good, amount_off: 9000 }, plan, monthlyPrice: 9000 }), null);
eq('an unreadable price says nothing', introCopy({ coupon: good, plan, monthlyPrice: undefined }), null);
const copy = { currency: 'aud', amount: 300, rehearsalPortion: 0, activationFee: 300, monthlyAmount: 9000, joinMonth: 'December', trialEndReadable: '1 February 2027' };
eq('description',
  initialPaymentDescription({ ...copy, intro }),
  'One-off A$3.00 activation fee. Your first monthly payment is A$80.00 on 1 February 2027: our introductory price, until the end of June 2027. After that it is A$90.00 a month.');
eq('message',
  submitMessage({ ...copy, intro }),
  'You\'ll pay A$3.00 today — a one-off A$3.00 activation fee. Your monthly payments then start on 1 February 2027: A$80.00 a month until the end of June 2027 (our introductory price), then A$90.00 a month. Stripe shows that gap as "free" above — it isn\'t a free trial, just the wait until your first monthly payment date.');
const mid = { ...copy, amount: 4800, rehearsalPortion: 4500, joinMonth: 'March', trialEndReadable: '1 April 2027' };
eq('joining mid-semester: the rehearsal line is unchanged', initialPaymentDescription({ ...mid, intro }), initialPaymentDescription(mid));
ok(submitMessage({ ...mid, intro }).includes('A$80.00 a month until the end of June 2027 (our introductory price), then A$90.00 a month'), 'joining mid-semester: the message still says the introductory price');
ok(submitMessage({ ...mid, intro }).length <= 1200, 'the message stays inside Stripe\'s 1200 characters');
eq('no intro: the sentences are untouched', [initialPaymentDescription({ ...copy, intro: null }), submitMessage({ ...copy, intro: null })], [initialPaymentDescription(copy), submitMessage(copy)]);

if (failed) { console.error(`\ncheck:introoffer ✗ ${failed} failed, ${passed} passed`); process.exit(1); }
console.log(`check:introoffer ✓ ${passed.toLocaleString('en-GB')} checks · ${swept.toLocaleString('en-GB')} joining hours, the offer given ${applied.toLocaleString('en-GB')} times with coupons of ${[...seenMonths].sort((a, b) => a - b).join(', ')} months · ${lateExtra.toLocaleString('en-GB')} where paying a day late gives one more discounted payment`);
