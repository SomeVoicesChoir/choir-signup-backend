/**
 * An introductory price: a fixed amount off every monthly payment taken before a set date.
 *
 * IN PLAIN ENGLISH: a new choir can open at a lower monthly price until a date we choose
 * (Tuesday Melbourne: A$10 off, so A$80 a month, for payments before 1 July 2027). Everybody who
 * joins that choir gets it without typing anything. Whenever they join, the lower price stops
 * on the same date for all of them, and Stripe ends it by itself.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * WHERE THE OFFER LIVES: on the choir's Stripe PRODUCT, and nowhere else
 * ──────────────────────────────────────────────────────────────────────────
 *   metadata.sv_intro_ends     "2027-07-01"   the first day the full price applies (UTC)
 *   metadata.sv_intro_coupons  "1:abc,2:def"  months → coupon id
 *
 * Checkout already reads the product, so a choir with no offer costs nothing extra. The amount is
 * each coupon's own `amount_off`; it is typed nowhere else. sv-app reads the same two keys to say
 * the offer in the join page's terms. Made by scripts/create-intro-offer.mjs.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * WHY SEVERAL COUPONS, ONE PER NUMBER OF MONTHS
 * ──────────────────────────────────────────────────────────────────────────
 * Stripe has no "discount until a date". A repeating coupon runs a whole number of months from
 * the moment the subscription is made, and a discount applies to every invoice raised strictly
 * before its end (measured on test clocks, 11 Dec 2026: a 6-month coupon started 11 Dec took
 * A$10 off 1 Feb to 1 Jun and nothing off 1 Jul). So the number of months is SOLVED for each
 * joiner: the one that covers exactly their payments before the end date. Stripe's own checkout
 * page then says the true thing ("A$10.00 off next 5 billing cycles", "Then A$90.00 per month
 * after coupon expires"), which a `forever` coupon removed later by a job would not.
 *
 * ⚠️ The count is taken from the moment checkout is OPENED. Somebody who opens it on the day
 * before a billing day and pays after midnight UTC gets one more discounted payment than the
 * page said. Never one fewer: a later start only ever moves the end later.
 *
 * ⚠️ `addMonths` is a copy of sv-app's (lib/deferredDiscounts.js) and of Stripe's own rule: a day
 * the target month lacks becomes that month's last day (31 Dec + 6 months = 30 Jun; measured).
 *
 * ⚠️ NOT for sv-app's deferred-discount job. That job keeps the COUNT of discounted payments
 * when a first charge is put off; this offer is a DATE, so it must skip any coupon carrying
 * `sv_intro_ends` (it does: planSubscription in sv-app).
 *
 * ⚠️ The joining payment is not discounted. The coupons name the choir's membership product,
 * and the joining line is an ad-hoc item, so today's payment stays what Airtable priced.
 */

export const INTRO_ENDS_KEY = 'sv_intro_ends';
export const INTRO_COUPONS_KEY = 'sv_intro_coupons';
/** The longest coupon we will ever look for. */
export const INTRO_MAX_MONTHS = 36;

/** Add whole calendar months in UTC, keeping the time of day; a missing day becomes the month's last. */
export function addMonths(seconds, k) {
  const d = new Date(seconds * 1000);
  const y = d.getUTCFullYear(), m = d.getUTCMonth() + k, day = d.getUTCDate();
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return Math.floor(Date.UTC(y, m, Math.min(day, last), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()) / 1000);
}

/** Monthly charges from `firstCharge` that fall strictly before `end`. */
export function countCharges(firstCharge, end) {
  let n = 0;
  while (n < 1200 && addMonths(firstCharge, n) < end) n += 1;
  return n;
}

/**
 * Read the offer off a product's metadata.
 * @returns {{ state: 'none' } | { state: 'malformed', why: string }
 *          | { state: 'offer', endsOn: string, endsAt: number, coupons: Record<number, string> }}
 */
export function parseIntroOffer(metadata) {
  const ends = String(metadata?.[INTRO_ENDS_KEY] ?? '').trim();
  const list = String(metadata?.[INTRO_COUPONS_KEY] ?? '').trim();
  if (!ends && !list) return { state: 'none' };
  if (!ends || !list) return { state: 'malformed', why: `only one of ${INTRO_ENDS_KEY} / ${INTRO_COUPONS_KEY} is set` };

  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ends);
  if (!m) return { state: 'malformed', why: `${INTRO_ENDS_KEY} is not YYYY-MM-DD` };
  const [y, mo, d] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])];
  const date = new Date(Date.UTC(y, mo, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo || date.getUTCDate() !== d) {
    return { state: 'malformed', why: `${INTRO_ENDS_KEY} is not a real date` };
  }

  const coupons = {};
  for (const part of list.split(',')) {
    const pair = /^\s*(\d{1,2})\s*:\s*([A-Za-z0-9_-]+)\s*$/.exec(part);
    if (!pair) return { state: 'malformed', why: `${INTRO_COUPONS_KEY} has an entry that is not months:coupon` };
    const months = Number(pair[1]);
    if (months < 1 || months > INTRO_MAX_MONTHS) return { state: 'malformed', why: `${INTRO_COUPONS_KEY} names ${months} months` };
    if (coupons[months]) return { state: 'malformed', why: `${INTRO_COUPONS_KEY} names ${months} months twice` };
    coupons[months] = pair[2];
  }
  return { state: 'offer', endsOn: ends, endsAt: Math.floor(date.getTime() / 1000), coupons };
}

/**
 * What to do for ONE joiner. Pure.
 *
 * @param {object} p
 * @param {object} p.metadata     the product's metadata
 * @param {number} p.firstCharge  the subscription's trial_end (unix seconds)
 * @param {number} p.now          when checkout is being opened (unix seconds)
 * @returns {{ action: 'none', reason: string }
 *          | { action: 'refuse', reason: string }
 *          | { action: 'apply', months: number, couponId: string, payments: number, endsOn: string, endsAt: number }}
 *   none    no offer on this choir, the offer is over, or none of their payments falls inside it
 *   refuse  an offer is there but cannot be given exactly: never sell at full price in silence
 */
export function planIntroOffer({ metadata, firstCharge, now }) {
  const offer = parseIntroOffer(metadata);
  if (offer.state === 'none') return { action: 'none', reason: 'no introductory price on this choir' };
  if (offer.state === 'malformed') return { action: 'refuse', reason: `introductory price unreadable: ${offer.why}` };
  if (!Number.isFinite(firstCharge) || !Number.isFinite(now)) return { action: 'refuse', reason: 'no first charge date to count from' };
  if (now >= offer.endsAt) return { action: 'none', reason: 'the introductory price has ended' };

  const payments = countCharges(firstCharge, offer.endsAt);
  if (payments === 0) return { action: 'none', reason: 'their first monthly payment is after the introductory price ends' };

  for (let months = 1; months <= INTRO_MAX_MONTHS; months += 1) {
    const n = countCharges(firstCharge, addMonths(now, months));
    if (n === payments) {
      const couponId = offer.coupons[months];
      if (!couponId) return { action: 'refuse', reason: `no ${months}-month coupon is listed for this introductory price` };
      return { action: 'apply', months, couponId, payments, endsOn: offer.endsOn, endsAt: offer.endsAt };
    }
    if (n > payments) break;
  }
  return { action: 'refuse', reason: `no whole number of months covers exactly ${payments} payment(s)` };
}

/**
 * Is this the coupon the plan asked for? Null when it is; otherwise what is wrong with it.
 * `coupon` must be read WITH expand: ['applies_to']: an absent list is never "applies to
 * everything" here, because a coupon with no product list would also take money off today.
 */
export function introCouponProblem({ coupon, plan, productId, currency, now }) {
  if (!coupon) return 'coupon not found';
  if (coupon.valid === false) return 'coupon is no longer valid';
  if (coupon.redeem_by && coupon.redeem_by <= now) return 'coupon can no longer be redeemed';
  if (coupon.duration !== 'repeating' || coupon.duration_in_months !== plan.months) return `coupon does not run ${plan.months} month(s)`;
  if (!Number.isInteger(coupon.amount_off) || coupon.amount_off <= 0) return 'coupon is not a fixed amount off';
  if (String(coupon.currency || '').toLowerCase() !== String(currency || '').toLowerCase()) return 'coupon is in another currency';
  const products = coupon.applies_to?.products;
  if (!Array.isArray(products) || !productId || !products.includes(productId)) return 'coupon is not limited to this choir\'s membership';
  if (coupon.metadata?.[INTRO_ENDS_KEY] !== plan.endsOn) return 'coupon belongs to an offer with another end date';
  return null;
}

/** "until the end of June 2027" when the offer ends on the 1st of a month; else "for payments before 12 July 2027". */
export function introUntil(endsOn) {
  const [y, m, d] = String(endsOn).split('-').map(Number);
  if (d === 1) {
    const last = new Date(Date.UTC(y, m - 1, 0));
    return `until the end of ${last.toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' })}`;
  }
  const day = new Date(Date.UTC(y, m - 1, d));
  return `for payments before ${day.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })}`;
}

/**
 * The figures the checkout page's two sentences need (lib/checkoutCopy.js).
 * Null when the coupon is worth the whole month or more: that is not an introductory price.
 */
export function introCopy({ coupon, plan, monthlyPrice }) {
  const full = Number(monthlyPrice);
  const off = Number(coupon?.amount_off);
  if (!Number.isFinite(full) || !Number.isFinite(off) || off <= 0 || off >= full) return null;
  return { amountOff: off, introMonthly: full - off, fullMonthly: full, payments: plan.payments, until: introUntil(plan.endsOn) };
}
