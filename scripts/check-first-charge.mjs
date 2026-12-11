#!/usr/bin/env node
/**
 * Proves lib/firstCharge.js does what it says, across every case rather than a handful.
 *
 *   npm run check:firstcharge
 *
 * Run under TZ=UTC because that is Vercel's clock (the npm script sets it). Exits 1 on any
 * failure, printing the first few counter-examples.
 *
 * WHAT IS ASSERTED, AND WHY
 *  A. legacyFirstCharge() is IDENTICAL to the function it replaced (a frozen copy lives below),
 *     every 3 hours for two years, both billing days, skip Yes and No. The refactor moved code;
 *     it must not have changed any answer.
 *  B. With no {First Term Anchor}, or one not later than the legacy date, firstChargeFor() returns
 *     the legacy date to the second. i.e. NOTHING changes for a choir that is already rehearsing.
 *  C. ⚠️ NEVER LATER THAN DUE. A deferred date is EXACTLY the term's first billing date — never a
 *     month past it — and only ever when that date is later than the legacy one. Policy, 2 Nov
 *     2026: a charge due this month must never move into next month.
 *  D. Never earlier than the term's first billing date, and always ≥ 48h away (Stripe's minimum).
 *  E. THE GOLDEN RULE — the up-front charge and the first monthly charge must agree. A mirror of
 *     the live Airtable formulas decides which tier the initial invoice used; a deferral may only
 *     follow tier 3 (activation fee only). Never tier 2, 4 or 5: each of those takes a month up
 *     front or means the term is already billing.
 *  F. AN UP-FRONT MONTH IS ONE THAT IS OWED. Tier 2 (a full month taken at signup because the
 *     billing day is too close for Stripe) only ever stands in for a billing date on or after the
 *     term's first one, and the first monthly charge is then exactly one month after it.
 *     Until Dec 2026 {Will Push to Next Month} ignored the term: somebody joining on the 13th or
 *     14th (or in a month's last two days) at a choir whose term started billing a month or more
 *     later paid a full month up front and a full month again on the term's first billing date.
 *  G. A MONTH THE 48-HOUR RULE JUMPS OVER IS PAID UP FRONT. Whenever the code moves the first
 *     charge on a month because the billing day is under 48 hours away, and that billing day is
 *     on or after the term's first one, the initial invoice is tier 2. Until Dec 2026 {Next
 *     Billing Date (Before Push)} built the month as MONTH(TODAY()) + 1, which is month 13 in
 *     December: the date failed, the push never fired, and a 1st-of-the-month payer joining on 30
 *     or 31 December was never charged for January.
 *     (Not asserted while {Skip Next Month} is "Yes": skipping a month with no rehearsal in it is
 *     that field's purpose.)
 *
 * The mirror below is the formulas AS PASTED IN DEC 2026. `npm run check:billing` is what proves
 * Airtable still holds them.
 */

import { legacyFirstCharge, firstChargeFor, parseTermAnchor, monthsBetween } from '../lib/firstCharge.js';

if (new Date(2026, 0, 1).getTimezoneOffset() !== 0) {
  console.error('Run under TZ=UTC (Vercel\'s clock): `TZ=UTC node scripts/check-first-charge.mjs`');
  process.exit(1);
}

// ── A frozen copy of getBillingAnchorTimestamp() as it stood in create-subscription-first.js
//    before Nov 2026. Do not edit: it is the reference the refactor is judged against.
function ORIGINAL(billing_date, skipNextMonth, now) {
  const currentMonth = now.getMonth();
  const currentYear = now.getFullYear();
  const currentDay = now.getDate();
  const dayOfMonth = parseInt(billing_date.replace(/\D/g, ''));
  let billingDate;
  if (currentDay > dayOfMonth || currentDay === dayOfMonth || skipNextMonth === 'Yes') {
      billingDate = new Date(currentYear, currentMonth + 1, dayOfMonth);
  } else {
      billingDate = new Date(currentYear, currentMonth, dayOfMonth);
  }
  const minTrialEnd = new Date(now.getTime() + 48 * 60 * 60 * 1000);
  if (billingDate < minTrialEnd) {
    billingDate = new Date(billingDate.getFullYear(), billingDate.getMonth() + 1, dayOfMonth);
  }
  return Math.floor(billingDate.getTime() / 1000);
}

// ── Mirror of the live Signup Queue formulas (Dec 2026), for assertions E, F and G.
const ymd = (d) => d.toISOString().slice(0, 10);
const midnight = (d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
/** {First Term Anchor}: the 1st/15th of week 1's month, +1 month when week 1 is in April. */
function ftaFor(week1, day) {
  const m = week1.getUTCMonth();
  return ymd(new Date(Date.UTC(week1.getUTCFullYear(), m + (m === 3 ? 1 : 0), day)));
}
/** Which tier {Billing Anchor Rehearsals Left Multiplier} lands on, given the NEXT rehearsal. */
function airtableTier({ now, week1, nextRehearsal, day }) {
  const today = midnight(now);
  const sameOrNext = (d) => {
    const diff = (d.getUTCFullYear() - today.getUTCFullYear()) * 12 + d.getUTCMonth() - today.getUTCMonth();
    return diff === 0 || diff === 1;
  };
  const skip = nextRehearsal && !sameOrNext(nextRehearsal) ? 'Yes' : 'No';
  // {Next Billing Date (Before Push)}: this month's billing day, moved on with DATEADD, so
  // December rolls into January (Date.UTC rolls a month past 11 the same way).
  const m = today.getUTCMonth() + (skip === 'Yes' ? 2 : (today.getUTCDate() >= day ? 1 : 0));
  const nextBilling = new Date(Date.UTC(today.getUTCFullYear(), m, day));
  const days = Math.round((nextBilling - today) / 86400000);
  // {Will Push to Next Month}: too close for Stripe AND a billing date the term covers.
  const fta = week1 ? ftaFor(week1, day) : '';
  const willPush = days < 3 && !(fta && ymd(nextBilling) < fta);
  let tier;
  if (!week1) tier = 1;
  else if (willPush) tier = 2;
  else if (ymd(today) < ftaFor(week1, day)) tier = 3;
  else if (today < week1) tier = 4;
  else tier = 5;
  return { tier, skip, nextBilling };
}

/** The billing day the code aims at before its 48-hour rule, and whether that rule moves it on. */
function beforeTheBump(day, skip, now) {
  const next = now.getDate() >= day || skip === 'Yes';
  const aimed = new Date(now.getFullYear(), now.getMonth() + (next ? 1 : 0), day);
  const gap = aimed.getTime() - now.getTime();
  return { aimed, bumped: gap < 48 * 3600 * 1000, onTheLine: gap === 48 * 3600 * 1000 };
}

const failures = {};
let checks = 0;
// Counts every failure but keeps only a few examples — a badly broken function fails millions of
// cases, and storing them all runs Node out of memory instead of reporting.
function fail(name, detail) {
  const f = (failures[name] = failures[name] || { count: 0, examples: [] });
  f.count++;
  if (f.examples.length < 4) f.examples.push(detail);
}
const iso = (s) => new Date(s * 1000).toISOString().slice(0, 16);

const START = Date.UTC(2026, 0, 1), END = Date.UTC(2028, 0, 1);
const STEP = 3 * 3600 * 1000;
let deferrals = 0, upFrontMonths = 0, onTheLine = 0;

for (let t = START; t < END; t += STEP) {
  const now = new Date(t);
  for (const day of [1, 15]) {
    for (const skip of ['Yes', 'No']) {
      const legacy = legacyFirstCharge(String(day), skip, now);
      const orig = ORIGINAL(String(day), skip, now);
      checks++;
      if (legacy !== orig) fail('A legacy == original', { now: now.toISOString(), day, skip, legacy: iso(legacy), orig: iso(orig) });
      const none = firstChargeFor({ billingDate: String(day), skipNextMonth: skip, firstTermAnchor: undefined, now });
      checks++;
      if (none.trialEnd !== orig || none.deferredMonths !== 0) fail('B no anchor ⇒ unchanged', { now: now.toISOString(), day, skip });
    }

    // Week 1 anywhere from 9 months ago to 9 months ahead, one day at a time. Skip is derived
    // the way Airtable derives it, so every combination the live system can produce is covered.
    for (let k = -270; k <= 270; k++) {
      const week1 = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + k, 18));
      // Mid-term the next rehearsal is next week; before the term it is week 1 itself.
      const nextRehearsal = week1 > now ? week1 : new Date(t + 7 * 86400000);
      const { tier, skip, nextBilling } = airtableTier({ now, week1, nextRehearsal, day });
      const fta = ftaFor(week1, day);
      const anchor = parseTermAnchor(fta);
      const orig = ORIGINAL(String(day), skip, now);
      const r = firstChargeFor({ billingDate: String(day), skipNextMonth: skip, firstTermAnchor: fta, now });
      const ctx = () => ({ now: now.toISOString(), day, week1: ymd(week1), fta, skip, tier, legacy: iso(orig), got: iso(r.trialEnd) });
      checks += 6;

      if (r.legacy !== orig) fail('A legacy == original (with anchor)', ctx());
      if (anchor <= orig && r.trialEnd !== orig) fail('B anchor not later ⇒ unchanged', ctx());
      if (r.trialEnd !== orig && r.trialEnd !== anchor) fail('C deferral lands exactly ON the term anchor', ctx());
      if (r.trialEnd < orig) fail('C never earlier than legacy', ctx());
      if (r.trialEnd < anchor) fail('D never before the term anchor', ctx());
      if (r.trialEnd * 1000 < t + 48 * 3600 * 1000) fail('D at least 48h away', ctx());
      if (r.deferredMonths !== (r.trialEnd === orig ? 0 : monthsBetween(orig, r.trialEnd))) fail('deferredMonths consistent', ctx());

      if (r.trialEnd !== orig) {
        deferrals++;
        checks++;
        // Tier 3 = activation fee only: the deferral is exactly what tier 3 promised.
        // Tier 2 = a FULL month up front, so a deferral beside it is a month paid twice (the
        // 13th/14th over-charge). Tiers 4/5 mean the term is already billing.
        if (tier !== 3) fail('E deferral only ever follows tier 3', ctx());
      }

      // F and G. One instant is left out of both: exactly 48 hours before the billing day, to the
      // millisecond, Airtable counts 2 days (push) while the code's `<` does not move the date.
      const bump = beforeTheBump(day, skip, now);
      if (bump.onTheLine) onTheLine++;
      else {
        if (tier === 2) {
          upFrontMonths++;
          checks += 2;
          if (ymd(nextBilling) < fta) fail('F an up-front month is never one before the term bills', ctx());
          const monthAfter = Date.UTC(nextBilling.getUTCFullYear(), nextBilling.getUTCMonth() + 1, day) / 1000;
          if (r.trialEnd !== monthAfter) fail('F after an up-front month, the next charge is one month on', ctx());
        }
        if (skip === 'No' && bump.bumped && ymd(bump.aimed) >= fta) {
          checks++;
          if (tier !== 2) fail('G a month the 48-hour rule jumps over is paid up front', ctx());
        }
      }
      // The converse: tier 3 promises "the monthly charges cover everything" — so the first
      // monthly charge must not fall before the term starts billing. This is the bug being fixed.
      if (tier === 3) {
        checks++;
        if (r.trialEnd < anchor) fail('E tier 3 ⇒ first charge not before the term anchor', ctx());
      }
      // In-term (billing has started): absolutely no change.
      if (ymd(midnight(now)) >= fta) {
        checks++;
        if (r.trialEnd !== orig) fail('C term already billing ⇒ unchanged', ctx());
      }
    }
  }
}

// parseTermAnchor guards
for (const [input, ok] of [['2027-01-01', true], [['2027-01-15'], true], ['', false], [undefined, false],
  ['2027-02-30', false], ['01/01/2027', false], [{ error: '#ERROR!' }, false], ['2027-1-1', false]]) {
  checks++;
  if ((parseTermAnchor(input) !== null) !== ok) fail('parseTermAnchor', { input });
}
// An anchor not on the member's billing day is refused (falls back to legacy).
{
  const now = new Date(Date.UTC(2026, 10, 2, 12));
  const r = firstChargeFor({ billingDate: '1', skipNextMonth: 'Yes', firstTermAnchor: '2027-01-15', now });
  checks++;
  if (r.deferredMonths !== 0) fail('mismatched billing day ⇒ legacy', { got: iso(r.trialEnd) });
}
// The case that started this: Thursday Amsterdam, signup today, week 1 in January.
{
  const now = new Date(Date.UTC(2026, 10, 2, 12));
  for (const day of [1, 15]) {
    const r = firstChargeFor({ billingDate: String(day), skipNextMonth: 'Yes', firstTermAnchor: `2027-01-${day === 1 ? '01' : '15'}`, now });
    console.log(`  Amsterdam, signup 2 Nov 2026, billing day ${day}: legacy ${iso(r.legacy).slice(0, 10)} → now ${iso(r.trialEnd).slice(0, 10)} (deferred ${r.deferredMonths})`);
  }
}

const names = Object.keys(failures);
console.log(`\n${checks.toLocaleString()} checks · ${deferrals.toLocaleString()} deferred cases · ${upFrontMonths.toLocaleString()} up-front months, every one owed · ${onTheLine.toLocaleString()} left out on the 48-hour line`);
if (!names.length) {
  console.log('✅ first-charge: every assertion holds.\n');
  process.exit(0);
}
console.error('\n❌ first-charge FAILED:');
for (const n of names) {
  console.error(`── ${n}: ${failures[n].count.toLocaleString()} case(s)`);
  for (const d of failures[n].examples) console.error('   ', JSON.stringify(d));
}
process.exit(1);
