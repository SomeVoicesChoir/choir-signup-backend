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
 *
 * And the JOINING payment (section 7): over the same hours, in every tier Airtable prices, the
 * month or part-month paid for today costs what that month costs a member already in, the
 * activation fee is never touched, and whoever joins, each month before the end date is paid
 * for once at the introductory price.
 */
import {
  addMonths, countCharges, parseIntroOffer, planIntroOffer, introCouponProblem, introCopy, introUntil,
  planIntroJoining, introJoiningAmount,
  INTRO_ENDS_KEY, INTRO_COUPONS_KEY,
} from '../lib/introOffer.js';
import { firstChargeFor } from '../lib/firstCharge.js';
import { initialPaymentDescription, submitMessage, pushedPaymentMonth } from '../lib/checkoutCopy.js';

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

// ── 7. The joining payment follows the same price ───────────────────────────────────────────
const FULL = 9000, OFF = 1000, FEE = 300;
const anyCoupon = { ...good, id: 'cpn1', duration_in_months: 1 };
const joinArgs = (over = {}) => ({ metadata: META, now: dec11, amount: FULL + FEE, activationFee: FEE, multiplier: 1, willPush: 'No', nextBillingDate: utc(2027, 1, 1), ...over });
eq('a month up front while the offer runs: reduce, reading the first coupon listed',
  planIntroJoining(joinArgs()), { action: 'reduce', couponId: 'cpn1', multiplier: 1, endsOn: '2027-07-01', endsAt: ENDS });
eq('no offer on the choir: none', planIntroJoining(joinArgs({ metadata: {} })).action, 'none');
eq('only the activation fee today: none', planIntroJoining(joinArgs({ amount: FEE, multiplier: 0 })).action, 'none');
eq('nothing at all today: none', planIntroJoining(joinArgs({ amount: 0, activationFee: 0, multiplier: 0 })).action, 'none');
eq('an unreadable total: none (the line is not sold at all)', planIntroJoining(joinArgs({ amount: NaN })).action, 'none');
eq('the offer is over: none', planIntroJoining(joinArgs({ now: ENDS })).action, 'none');
eq('pushed, and the month paid for is July: none', planIntroJoining(joinArgs({ now: utc(2027, 5, 29, 10), willPush: 'Yes', nextBillingDate: ENDS })).action, 'none');
eq('pushed, and the month paid for is June: reduce', planIntroJoining(joinArgs({ now: utc(2027, 4, 30, 10), willPush: 'Yes', nextBillingDate: utc(2027, 5, 1) })).action, 'reduce');
eq('not pushed on 29 June (the rest of June): reduce', planIntroJoining(joinArgs({ now: utc(2027, 5, 29, 10), amount: 2250 + FEE, multiplier: 0.25, nextBillingDate: ENDS })).action, 'reduce');
for (const [label, over] of [
  ['an offer that cannot be read', { metadata: { [INTRO_ENDS_KEY]: '2027-07-01' } }],
  ['a month in today\'s payment and no multiplier', { multiplier: undefined }],
  ['a month in today\'s payment and a multiplier of 0', { multiplier: 0 }],
  ['a multiplier Airtable never gives', { multiplier: 0.6 }],
  ['an errored multiplier', { multiplier: { error: '#ERROR!' } }],
  ['pushed, with no billing date to read', { willPush: 'Yes', nextBillingDate: NaN }],
  ['no clock', { now: NaN }],
]) eq(`${label}: refuse, never full price in silence`, planIntroJoining(joinArgs(over)).action, 'refuse');

eq('a whole month: A$10 off', introJoiningAmount({ coupon: anyCoupon, amount: 9300, activationFee: FEE, multiplier: 1 }), { ok: true, amount: 8300, off: 1000 });
eq('half a month: A$5 off', introJoiningAmount({ coupon: anyCoupon, amount: 4800, activationFee: FEE, multiplier: 0.5 }), { ok: true, amount: 4300, off: 500 });
eq('a quarter: A$2.50 off', introJoiningAmount({ coupon: anyCoupon, amount: 2550, activationFee: FEE, multiplier: 0.25 }), { ok: true, amount: 2300, off: 250 });
for (const [label, args] of [
  ['a coupon with no fixed amount', { coupon: { ...anyCoupon, amount_off: null }, amount: 9300, activationFee: FEE, multiplier: 1 }],
  ['no coupon', { coupon: null, amount: 9300, activationFee: FEE, multiplier: 1 }],
  ['an amount worth the whole month', { coupon: { ...anyCoupon, amount_off: 9000 }, amount: 9300, activationFee: FEE, multiplier: 1 }],
  ['an amount worth more than the month', { coupon: { ...anyCoupon, amount_off: 20000 }, amount: 9300, activationFee: FEE, multiplier: 1 }],
  ['a total that is not whole cents', { coupon: anyCoupon, amount: 9300.5, activationFee: FEE, multiplier: 1 }],
  ['no multiplier', { coupon: anyCoupon, amount: 9300, activationFee: FEE, multiplier: 0 }],
]) ok(introJoiningAmount(args).ok === false, `the joining payment is not guessed: ${label}`);
eq('a coupon read for its amount alone need not match a number of months',
  introCouponProblem({ coupon: anyCoupon, plan: planIntroJoining(joinArgs()), productId: PRODUCT, currency: 'aud', now: dec11 }), null);
ok(typeof introCouponProblem({ coupon: { ...anyCoupon, applies_to: undefined }, plan: planIntroJoining(joinArgs()), productId: PRODUCT, currency: 'aud', now: dec11 }) === 'string',
  'read for its amount alone, a coupon not limited to this choir is still refused');
ok(typeof introCouponProblem({ coupon: { ...anyCoupon, duration: 'forever' }, plan: planIntroJoining(joinArgs()), productId: PRODUCT, currency: 'aud', now: dec11 }) === 'string',
  'read for its amount alone, a forever coupon is still refused');

// The sweep. A copy of check-first-charge's mirror of the live Signup Queue formulas (Dec 2026):
// {Skip Next Month}, {Next Billing Date (Before Push)}, {Will Push to Next Month} and the tier.
const ymd = (d) => d.toISOString().slice(0, 10);
const WEEK1 = new Date(Date.UTC(2027, 1, 2));                    // semester 1, week 1
const REHEARSALS = Array.from({ length: 18 }, (_, i) => new Date(WEEK1.getTime() + i * 7 * 86400000)).filter((_, i) => i !== 8 && i !== 9); // 16, a break in the middle
function airtableRow(nowSeconds, day) {
  const now = new Date(nowSeconds * 1000);
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const next = REHEARSALS.find((r) => r >= today) || null;
  const monthsAhead = next ? (next.getUTCFullYear() - today.getUTCFullYear()) * 12 + next.getUTCMonth() - today.getUTCMonth() : 0;
  const skip = next && monthsAhead > 1 ? 'Yes' : 'No';
  const m = today.getUTCMonth() + (skip === 'Yes' ? 2 : (today.getUTCDate() >= day ? 1 : 0));
  const nextBilling = new Date(Date.UTC(today.getUTCFullYear(), m, day));
  const days = Math.round((nextBilling - today) / 86400000);
  const fta = ymd(new Date(Date.UTC(2027, 1, day)));
  const willPush = days < 3 && !(ymd(nextBilling) < fta);
  let tier, multiplier;
  if (willPush) { tier = 2; multiplier = 1; }
  else if (ymd(today) < fta) { tier = 3; multiplier = 0; }
  else if (today < WEEK1) { tier = 4; multiplier = 1; }
  else {
    tier = 5;
    const left = REHEARSALS.filter((r) => r >= today && r < nextBilling).length;
    multiplier = left >= 4 ? 1 : left * 0.25;
  }
  return { tier, skip, willPush: willPush ? 'Yes' : 'No', nextBilling: Math.floor(nextBilling.getTime() / 1000), multiplier, fta,
    amount: Math.round(FULL * multiplier) + FEE };
}
/** What a member already in pays for the month billed on `date`. */
const memberPays = (date) => (date < ENDS ? FULL - OFF : FULL);
const tiers = {}; let reducedTimes = 0, sweptJoining = 0, namedMonth = 0, oldWay = 0;
for (const day of [1, 15]) {
  for (let now = utc(2026, 11, 1); now < utc(2027, 6, 20); now += 3600) {
    const row = airtableRow(now, day);
    sweptJoining += 1;
    const where = `${iso(now)} billing day ${day} tier ${row.tier} x${row.multiplier}`;
    const joining = planIntroJoining({ metadata: META, now, amount: row.amount, activationFee: FEE, multiplier: row.multiplier, willPush: row.willPush, nextBillingDate: row.nextBilling });
    if (joining.action === 'refuse') { ok(false, `refused (${joining.reason}): ${where}`); continue; }
    let charged = row.amount;
    if (joining.action === 'reduce') {
      const lower = introJoiningAmount({ coupon: anyCoupon, amount: row.amount, activationFee: FEE, multiplier: row.multiplier });
      if (!lower.ok) { ok(false, `no lower figure (${lower.reason}): ${where}`); continue; }
      charged = lower.amount; reducedTimes += 1; tiers[row.tier] = (tiers[row.tier] || 0) + 1;
    }
    // The fee is never part of it, and nothing is ever added.
    ok(charged >= FEE && charged <= row.amount, `today's payment went outside fee..priced: ${where}`);
    if (row.multiplier === 0) { ok(charged === FEE, `nothing but the fee is due, yet ${charged}: ${where}`); continue; }
    // The month paid for today costs what it costs a member already in; a part-month, that part.
    // Pushed: the month billed on {Next Billing Date (Before Push)}. Otherwise: the month they
    // are joining in, which a member is paying the introductory price for until the end date.
    const monthPrice = row.willPush === 'Yes' ? memberPays(row.nextBilling) : (now < ENDS ? FULL - OFF : FULL);
    ok(charged === Math.round(monthPrice * row.multiplier) + FEE, `charged ${charged}, the month is worth ${monthPrice} x${row.multiplier} + ${FEE}: ${where}`);
    if (now >= ENDS) ok(charged === row.amount, `reduced after the offer ended: ${where}`);
    // Pushed joiners: the month paid up front and the monthly payments that follow cover every
    // billing date before the end once each, all at the introductory price.
    if (row.willPush === 'Yes') {
      // The page calls a pushed month "<Month> payment, taken today" (pushedPaymentMonth). With
      // the real first-charge code: it names the month of the billing date that was skipped,
      // and falls back to the old words only when the monthly payments were NOT moved past it.
      const first = firstChargeFor({ billingDate: String(day), skipNextMonth: row.skip, firstTermAnchor: row.fta, now: new Date(now * 1000) }).trialEnd;
      const named = pushedPaymentMonth({ willPush: row.willPush, nextBillingDate: new Date(row.nextBilling * 1000).toISOString(), trialEnd: first });
      const want = new Date(row.nextBilling * 1000).toLocaleDateString('en-GB', { month: 'long', timeZone: 'UTC' });
      if (first > row.nextBilling) { namedMonth += 1; ok(named === want, `pushed: the page names "${named}", the payment skipped is ${want}'s: ${where}`); }
      else { oldWay += 1; ok(named === null, `monthly payments start on the pushed date itself, yet the page names "${named}": ${where}`); }
    }
    if (row.willPush === 'Yes' && now < ENDS) {
      const { trialEnd } = firstChargeFor({ billingDate: String(day), skipNextMonth: row.skip, firstTermAnchor: row.fta, now: new Date(now * 1000) });
      if (trialEnd === addMonths(row.nextBilling, 1)) {
        const monthly = planIntroOffer({ metadata: META, firstCharge: trialEnd, now });
        const laterDiscounted = monthly.action === 'apply' ? monthly.payments : 0;
        const upFront = charged < row.amount ? 1 : 0;
        ok(upFront + laterDiscounted === countCharges(row.nextBilling, ENDS), `${upFront} up front + ${laterDiscounted} monthly at the introductory price, ${countCharges(row.nextBilling, ENDS)} billing dates before the end: ${where}`);
      }
    }
  }
}
ok(namedMonth > 400 && oldWay <= 20, `pushed hours: ${namedMonth} named their month, ${oldWay} said the old way`);
ok(tiers[2] > 0 && tiers[4] > 0 && tiers[5] > 0, `the sweep reduced a joining payment in tiers 2, 4 and 5 (${JSON.stringify(tiers)})`);
const jan30 = airtableRow(utc(2027, 0, 30, 10), 1);
eq('30 January, pays on the 1st: Airtable prices a month up front', [jan30.tier, jan30.amount], [2, 9300]);
eq('...and checkout charges A$83.00', introJoiningAmount({ coupon: anyCoupon, amount: jan30.amount, activationFee: FEE, multiplier: jan30.multiplier }).amount, 8300);

// What the page says when today's payment was brought down.
const pushed = { ...copy, amount: 8300, rehearsalPortion: 8000, joinMonth: 'January', trialEndReadable: '1 March 2027', introJoining: true };
eq('description, joining payment at the introductory price',
  initialPaymentDescription({ ...pushed, intro }),
  'Rehearsals for the rest of January A$80.00 at our introductory price, plus a one-off A$3.00 activation fee.');
eq('message, joining payment at the introductory price',
  submitMessage({ ...pushed, intro }),
  'You\'ll pay A$83.00 today — A$80.00 for the rest of January at our introductory price, plus a one-off A$3.00 activation fee. Your monthly payments then start on 1 March 2027: A$80.00 a month until the end of June 2027 (our introductory price), then A$90.00 a month. Stripe shows that gap as "free" above — it isn\'t a free trial, just the wait until your first monthly payment date.');
eq('message, last weeks of the offer: today at A$80, monthly at the full price',
  submitMessage({ ...copy, amount: 4300, rehearsalPortion: 4000, joinMonth: 'June', trialEndReadable: '1 July 2027', introJoining: true }),
  'You\'ll pay A$43.00 today — A$40.00 for the rest of June at our introductory price, plus a one-off A$3.00 activation fee. Your A$90.00 monthly payments then start on 1 July 2027. Stripe shows that gap as "free" above — it isn\'t a free trial, just the wait until your first monthly payment date.');
eq('without the flag the sentences are as they were', [initialPaymentDescription(mid), submitMessage(mid)], [initialPaymentDescription({ ...mid, introJoining: false }), submitMessage({ ...mid, introJoining: false })]);

if (failed) { console.error(`\ncheck:introoffer ✗ ${failed} failed, ${passed} passed`); process.exit(1); }
console.log(`check:introoffer ✓ ${passed.toLocaleString('en-GB')} checks · ${swept.toLocaleString('en-GB')} joining hours, the offer given ${applied.toLocaleString('en-GB')} times with coupons of ${[...seenMonths].sort((a, b) => a - b).join(', ')} months · ${lateExtra.toLocaleString('en-GB')} where paying a day late gives one more discounted payment · joining payment: ${sweptJoining.toLocaleString('en-GB')} hours, brought down ${reducedTimes.toLocaleString('en-GB')} times (by tier ${JSON.stringify(tiers)}) · pushed hours: ${namedMonth} name the month paid for, ${oldWay} on the 48-hour line say it the old way`);
