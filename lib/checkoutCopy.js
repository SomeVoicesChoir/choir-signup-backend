/**
 * The two sentences WE write on the Stripe Checkout page, and what a code does to them.
 *
 * IN PLAIN ENGLISH: the checkout page says what somebody pays today and what their monthly
 * payment will be. A code that takes a fixed amount off the first MONTHLY payment (a gift card,
 * LEHAVRE10) changes nothing today, so until Dec 2026 the page still said "your first monthly
 * payment is €36.50" and the code looked as if it had not worked. This says the real figure.
 *
 * WHICH CODES. Only the shape that skips today's payment and lands on the first monthly one:
 * `amount_off`, `duration: once`, with `applies_to` naming THIS choir's membership product
 * (the joining line is an ad-hoc item, so such a code cannot touch it; measured on Stripe test
 * clocks, 8 Oct and 8 Dec 2026). Every other code either discounts today's payment, where
 * Stripe's own summary shows it, or runs for several months; those keep the wording as it was.
 *
 * ⚠️ COPY ONLY. Nothing here decides what anybody is charged. If the coupon cannot be read,
 * `codeOnFirstMonthly` answers null and the page reads exactly as it did before.
 *
 * ⚠️ `applies_to` is ABSENT from a coupon unless the read expands it, and absent must never be
 * read as "applies to everything" here: no list means "not this shape", so null.
 */

// One symbol per currency we sell in. Anything else shows its own code and never a pound sign:
// until Dec 2026 every currency but the euro was written with "£", so a Melbourne joiner was
// about to read "£90.00" beside a charge Stripe takes in Australian dollars.
const CURRENCY_SYMBOLS = { gbp: '£', eur: '€', aud: 'A$' };
const money = (currency) => {
  const code = String(currency || '').toLowerCase();
  const sym = CURRENCY_SYMBOLS[code] ?? `${code.toUpperCase()} `;
  return (minor) => sym + (Number(minor || 0) / 100).toFixed(2);
};

/**
 * @param {object} p
 * @param {object|null} p.coupon      a Stripe coupon read WITH expand: ['applies_to']
 * @param {string} p.productId        the choir's membership product
 * @param {number} p.monthlyPrice     the membership price's unit_amount (minor units)
 * @param {string} p.currency         the checkout's currency
 * @returns {{ amountOff: number, firstMonthly: number, monthlyPrice: number } | null}
 */
export function codeOnFirstMonthly({ coupon, productId, monthlyPrice, currency }) {
  if (!coupon || coupon.duration !== 'once') return null;
  const off = Number(coupon.amount_off);
  if (!Number.isFinite(off) || off <= 0) return null;
  if (String(coupon.currency || '').toLowerCase() !== String(currency || '').toLowerCase()) return null;
  const products = coupon.applies_to?.products;
  if (!Array.isArray(products) || !productId || !products.includes(productId)) return null;
  const price = Number(monthlyPrice);
  if (!Number.isFinite(price) || price <= 0) return null;
  const amountOff = Math.min(off, price);
  return { amountOff, firstMonthly: price - amountOff, monthlyPrice: price };
}

/**
 * Which monthly payment today's money stands in for, when a whole month was taken up front
 * because the billing day was too close for Stripe ({Will Push to Next Month} = "Yes").
 *
 * IN PLAIN ENGLISH: somebody who joins on 30 January and pays on the 1st is charged a month
 * today, and their monthly payments start on 1 March. That month is their FEBRUARY payment,
 * taken early. Until Dec 2026 the page called it "for the rest of January": two days.
 *
 * ⚠️ COPY ONLY, and only when the claim is plainly true: the row says the month was pushed, its
 * {Next Billing Date (Before Push)} can be read, and the monthly payments start AFTER that date.
 * Anything else answers null and the page says "the rest of <join month>" as it always did.
 *
 * @param {object} p
 * @param {string} p.willPush           {Will Push to Next Month}
 * @param {string} p.nextBillingDate    {Next Billing Date (Before Push)}, an ISO date-time (UTC)
 * @param {number} p.trialEnd           the first monthly payment (unix seconds)
 * @returns {string|null} "February"
 */
export function pushedPaymentMonth({ willPush, nextBillingDate, trialEnd }) {
  if (willPush !== 'Yes' || typeof nextBillingDate !== 'string') return null;
  const at = Date.parse(nextBillingDate);
  if (!Number.isFinite(at) || !Number.isFinite(trialEnd) || at / 1000 >= trialEnd) return null;
  return new Date(at).toLocaleDateString('en-GB', { month: 'long', timeZone: 'UTC' });
}

/**
 * The description under the "Initial Payment" line. `code` is codeOnFirstMonthly's answer or null.
 * `intro` is introCopy's answer (lib/introOffer.js) or null: a choir's introductory price, which
 * is only ever given when no code was typed, so the two never arrive together.
 * `introJoining` is true when today's rehearsal money was itself brought down to that price
 * (introJoiningAmount): `rehearsalPortion` and `amount` are then already the lower figures.
 * `pushedMonth` is pushedPaymentMonth's answer or null: today's money is that month's payment.
 */
export function initialPaymentDescription({ currency, rehearsalPortion, activationFee, monthlyAmount, joinMonth, trialEndReadable, code = null, intro = null, introJoining = false, pushedMonth = null }) {
  const fmt = money(currency);
  if (rehearsalPortion > 0 && pushedMonth) {
    return `Your ${pushedMonth} payment, taken today: ${fmt(rehearsalPortion)}${introJoining ? ' at our introductory price' : ''}, plus a one-off ${fmt(activationFee)} activation fee.`;
  }
  if (rehearsalPortion > 0) {
    return `Rehearsals for the rest of ${joinMonth} ${fmt(rehearsalPortion)}${introJoining ? ' at our introductory price' : ''}, plus a one-off ${fmt(activationFee)} activation fee.`;
  }
  if (intro) {
    return `One-off ${fmt(activationFee)} activation fee. Your first monthly payment is ${fmt(intro.introMonthly)} on ${trialEndReadable}: our introductory price, ${intro.until}. After that it is ${fmt(intro.fullMonthly)} a month.`;
  }
  if (code) {
    return `One-off ${fmt(activationFee)} activation fee. Your first monthly payment is ${fmt(code.firstMonthly)} on ${trialEndReadable} (${fmt(code.amountOff)} off with your code), then ${fmt(code.monthlyPrice)} a month.`;
  }
  return `One-off ${fmt(activationFee)} activation fee. Your first monthly payment is ${fmt(monthlyAmount)} on ${trialEndReadable}.`;
}

/** The message above the pay button. `code` is codeOnFirstMonthly's answer or null. */
export function submitMessage({ currency, amount, rehearsalPortion, activationFee, monthlyAmount, joinMonth, trialEndReadable, code = null, intro = null, introJoining = false, pushedMonth = null }) {
  const fmt = money(currency);
  const whatFor = pushedMonth
    ? `your ${pushedMonth} payment (taken today${introJoining ? ', at our introductory price' : ''})`
    : `the rest of ${joinMonth}${introJoining ? ' at our introductory price' : ''}`;
  const today = `You'll pay ${fmt(amount)} today${rehearsalPortion > 0
    ? ` — ${fmt(rehearsalPortion)} for ${whatFor}, plus a one-off ${fmt(activationFee)} activation fee`
    : ` — a one-off ${fmt(activationFee)} activation fee`}.`;
  const monthly = intro
    ? ` Your monthly payments then start on ${trialEndReadable}: ${fmt(intro.introMonthly)} a month ${intro.until} (our introductory price), then ${fmt(intro.fullMonthly)} a month.`
    : code
      ? ` Your monthly payments then start on ${trialEndReadable}: ${fmt(code.firstMonthly)} for the first one (your code takes ${fmt(code.amountOff)} off it), then ${fmt(code.monthlyPrice)} a month.`
      : ` Your ${fmt(monthlyAmount)} monthly payments then start on ${trialEndReadable}.`;
  return `${today}${monthly} Stripe shows that gap as "free" above — it isn't a free trial, just the wait until your first monthly payment date.`;
}
