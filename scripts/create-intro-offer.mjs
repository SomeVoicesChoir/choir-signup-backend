#!/usr/bin/env node
/**
 * Give a choir an introductory price (lib/introOffer.js): make its coupons in Stripe and point
 * the choir's membership product at them.
 *
 *   node scripts/create-intro-offer.mjs --product prod_XXX --off 1000 --ends 2027-07-01
 *       shows what it would make and writes NOTHING
 *   … --write          makes it
 *   … --test           uses STRIPE_TEST_SECRET_KEY (Stripe's test mode) instead of the live key
 *   … --months 8       how many coupons to make (1 month … N months; default 8)
 *   … --remove --write takes the pointer off the product, so new joiners pay the full price.
 *                      The coupons stay, and so does the price of everybody who already joined.
 *
 * `--off` is in the currency's smallest unit (1000 = A$10.00) and is taken off every monthly
 * payment raised before `--ends` (UTC midnight; the first day the full price applies).
 *
 * It refuses to touch a product that already has an offer: change one by removing it first.
 * After writing it reads everything back and checks each coupon the way checkout will.
 */
import Stripe from 'stripe';
import { parseIntroOffer, introCouponProblem, INTRO_ENDS_KEY, INTRO_COUPONS_KEY } from '../lib/introOffer.js';

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const value = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const stop = (msg) => { console.error(`✗ ${msg}`); process.exit(1); };

const key = flag('test') ? process.env.STRIPE_TEST_SECRET_KEY : process.env.STRIPE_SECRET_KEY;
if (!key) stop(`no Stripe key in ${flag('test') ? 'STRIPE_TEST_SECRET_KEY' : 'STRIPE_SECRET_KEY'}`);
const live = !key.startsWith('sk_test_') && !key.startsWith('rk_test_');
if (flag('test') && live) stop('--test was given but the key is not a test key');
const stripe = new Stripe(key);
const write = flag('write');

const productId = value('product');
if (!/^prod_[A-Za-z0-9]+$/.test(productId || '')) stop('--product prod_… is needed');
const product = await stripe.products.retrieve(productId);
const existing = parseIntroOffer(product.metadata);
console.log(`${live ? 'LIVE' : 'TEST'} Stripe · ${product.name} (${product.id}) · ${write ? 'WRITING' : 'dry run, nothing is written'}`);

if (flag('remove')) {
  if (existing.state === 'none') stop('this product has no introductory price');
  console.log(`Removing the pointer (${product.metadata[INTRO_ENDS_KEY]} · ${product.metadata[INTRO_COUPONS_KEY]}). Coupons and existing members are left as they are.`);
  if (write) {
    await stripe.products.update(productId, { metadata: { [INTRO_ENDS_KEY]: '', [INTRO_COUPONS_KEY]: '' } });
    const after = parseIntroOffer((await stripe.products.retrieve(productId)).metadata);
    if (after.state !== 'none') stop('the pointer is still there');
    console.log('✓ removed');
  }
  process.exit(0);
}

if (existing.state !== 'none') stop(`this product already has an introductory price (${product.metadata[INTRO_ENDS_KEY] || '?'}). Remove it first.`);

const off = Number(value('off'));
if (!Number.isInteger(off) || off <= 0) stop('--off is the amount in the smallest unit, e.g. 1000');
const ends = value('ends');
const probe = parseIntroOffer({ [INTRO_ENDS_KEY]: ends, [INTRO_COUPONS_KEY]: '1:x' });
if (probe.state !== 'offer') stop('--ends is a date, YYYY-MM-DD');
const now = Math.floor(Date.now() / 1000);
if (probe.endsAt <= now) stop('--ends is in the past');
const months = Number(value('months') || 8);
if (!Number.isInteger(months) || months < 1 || months > 36) stop('--months is 1 to 36');

const prices = await stripe.prices.list({ product: productId, active: true, limit: 100 });
const monthly = prices.data.filter((p) => p.recurring?.interval === 'month' && (p.recurring?.interval_count || 1) === 1);
if (monthly.length !== 1) stop(`expected one active monthly price on this product, found ${monthly.length}`);
const { currency, unit_amount: full } = monthly[0];
if (off >= full) stop(`--off (${off}) is not less than the monthly price (${full})`);
const money = (minor) => `${(minor / 100).toFixed(2)} ${currency.toUpperCase()}`;
console.log(`Monthly price ${money(full)} → ${money(full - off)} for payments before ${ends}, then ${money(full)}.`);
console.log(`Coupons to make: ${months} (1 to ${months} months), each ${money(off)} off, this product only, not redeemable from ${ends}.`);
if (!write) { console.log('Dry run: add --write to make it.'); process.exit(0); }

const made = {};
for (let n = 1; n <= months; n += 1) {
  const coupon = await stripe.coupons.create({
    name: 'Introductory price',
    amount_off: off,
    currency,
    duration: 'repeating',
    duration_in_months: n,
    applies_to: { products: [productId] },
    redeem_by: probe.endsAt,
    metadata: { [INTRO_ENDS_KEY]: ends, sv_intro_product: productId },
  });
  made[n] = coupon.id;
  console.log(`  ${n} month${n === 1 ? '' : 's'}: ${coupon.id}`);
}
// The pointer goes on LAST: until it is there, checkout gives nothing.
await stripe.products.update(productId, {
  metadata: { [INTRO_ENDS_KEY]: ends, [INTRO_COUPONS_KEY]: Object.entries(made).map(([n, id]) => `${n}:${id}`).join(',') },
});

// Read it all back and judge each coupon the way checkout will.
const offer = parseIntroOffer((await stripe.products.retrieve(productId)).metadata);
if (offer.state !== 'offer') stop(`read back as ${offer.state}${offer.why ? `: ${offer.why}` : ''}`);
let bad = 0;
for (const [n, id] of Object.entries(offer.coupons)) {
  const coupon = await stripe.coupons.retrieve(id, { expand: ['applies_to'] });
  const problem = introCouponProblem({ coupon, plan: { months: Number(n), endsOn: offer.endsOn }, productId, currency, now });
  if (problem) { bad += 1; console.error(`  ✗ ${n} months (${id}): ${problem}`); }
}
if (bad) stop(`${bad} coupon(s) would be refused at checkout`);
console.log(`✓ ${Object.keys(offer.coupons).length} coupons made and read back; ${product.name} now has an introductory price until ${ends}.`);
