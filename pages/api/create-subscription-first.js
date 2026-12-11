// create-subscription-first.js
import Stripe from 'stripe';
import Airtable from 'airtable';
import { resolveDiscountCode } from '../../lib/discountCodes.js';
import { firstChargeFor } from '../../lib/firstCharge.js';
import { codeOnFirstMonthly, initialPaymentDescription, submitMessage, pushedPaymentMonth } from '../../lib/checkoutCopy.js';
import { planIntroOffer, introCouponProblem, introCopy, planIntroJoining, introJoiningAmount } from '../../lib/introOffer.js';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const app_url = process.env.APP_URL || 'https://choir-signup-backend-atuj.vercel.app';
const base = new Airtable({ apiKey: process.env.AIRTABLE_API_KEY }).base(process.env.AIRTABLE_BASE_ID);

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const { recordId, priceId, discountCode, billing_date, paymentMethod } = req.body;
  if (!recordId) return res.status(400).json({ error: 'Missing recordId' });
  if (!priceId) return res.status(400).json({ error: 'Missing priceId' });

  try {
    // Fetch the record from Airtable
    const record = await base('Signup Queue').find(recordId);
    const email = record.fields['Email'];
    const existingCustomerId = record.fields['Stripe Customer ID'] || undefined;
    const skipNextMonth = record.fields['Skip Next Month'] || 'No';
    
    const amount = Number(record.fields['Total Cost Initial Invoice'] || 0);
    
    const currencyField = record.fields["Stripe 'default_price_data[currency]'"] || 'gbp';
    const currency = typeof currencyField === 'string'
      ? currencyField.toLowerCase()
      : Array.isArray(currencyField)
        ? currencyField[0].toLowerCase()
        : 'gbp';
    
    // Metadata for both subscription and initial payment
    const metadata = {
      choir: record.fields['Choir']?.[0] || '',
      voicePart: record.fields['Voice Part'] || '',
      firstName: record.fields['First Name'] || '',
      surname: record.fields['Surname'] || '',
      chartCode: (record.fields['Chart of Accounts Code'] || [])[0] || '',
      chartDescription: (record.fields['Chart of Accounts Full Length'] || [])[0] || '',
      trackingCode: String(record.fields['Tracking Code'] || ''),
      sku: String(record.fields['SKU'] || ''),
      choirName: String(record.fields['Choir Name'] || ''),
      skipNextMonth: skipNextMonth === 'Yes' ? 'Yes' : 'No',
      recordId,
    };

    // Validate existing customer ID or create a new one
    let finalCustomerId = '';
    if (email) {
      // Verify customer id base on email
      const customers = await stripe.customers.list({
        email: email,
        limit: 1
      });
      if (customers.data.length > 0) {
        finalCustomerId = customers.data[0].id;
        console.log('Found existing customer:', finalCustomerId);
      } else {
        const customer = await stripe.customers.create({
          email,
          name: `${record.fields['First Name'] || ''} ${record.fields['Surname'] || ''}`.trim(),
          metadata: {
            airtable_record_id: recordId
          }
        });
        finalCustomerId = customer.id;
        // Update Airtable with new customer ID
        await base('Signup Queue').update(recordId, {
          'Stripe Customer ID': finalCustomerId
        });
        console.log('Created new customer:', finalCustomerId);
      }
    }

    if (!finalCustomerId) {
      throw new Error('Unable to create or validate customer');
    }

    // Snapshot the pricing inputs as they stand RIGHT NOW, at the moment of sale.
    // {Billing Anchor Rehearsals Left Multiplier} and {Tier (Current)} are formulas
    // keyed on TODAY(), so they drift every day — by tomorrow the record no longer
    // shows what this customer was priced on. Nothing else can recover these after
    // the fact (the charge amount can be reconciled from Stripe later; the multiplier
    // and tier cannot). Non-fatal: never block a paying signup on bookkeeping.
    // typecast:true so a newly-added tier name creates its select option rather than 422ing.
    try {
      await base('Signup Queue').update(recordId, {
        'Multiplier at Signup': record.fields['Billing Anchor Rehearsals Left Multiplier'] ?? null,
        'Tier at Signup': record.fields['Tier (Current)'] || null,
      }, { typecast: true });
      console.log('Wrote signup snapshot:', record.fields['Tier (Current)'],
                  'x' + record.fields['Billing Anchor Rehearsals Left Multiplier']);
    } catch (snapshotErr) {
      console.error('Could not write signup snapshot (non-fatal):', snapshotErr.message);
    }

    // We'll create the subscription through the Stripe hosted page
    // No need to create it separately here

    console.log('Creating Stripe hosted subscription page');
    
    // Configure payment methods based on currency
    let payment_method_types = ['card'];
    
    // For EUR currency, offer SEPA Direct Debit (supports recurring payments)
    if (currency === 'eur') {
      payment_method_types = ['card', 'ideal'];
    }
    
    // Airtable's own summary string. No longer shown to the customer — the checkout
    // copy below is built from `amount`, the same number Stripe charges, so the two
    // cannot drift apart. Kept for the log, as a readable record of what Airtable
    // computed for this row.
    const description = record.fields['Initial Payment Description'] || 'Some Voices – Initial Pro-Rata Payment';
    console.log('Airtable summary for this signup:', description);

    // Retrieve the price to get the product ID
    const price = await stripe.prices.retrieve(priceId, { expand: ['product'] });
    const productId = typeof price.product === 'string' ? price.product : price.product.id;

    // --- Checkout copy -------------------------------------------------------
    // Split the one figure people actually care about into its two parts, so the
    // line items can say what each is for instead of repeating one long string.
    const choirName = record.fields['Choir Name'] || 'Some Voices';
    const activationFee = Number(record.fields['Activation Fee'] || 0);
    const rehearsalPortion = Math.max(0, amount - activationFee);
    const monthlyAmount = Number(record.fields['Monthly Subscription Cost (inc Discount)']) || price.unit_amount;
    const joinMonth = new Date(record.fields['Created'] || Date.now())
      .toLocaleDateString('en-GB', { month: 'long' });

    // The product is shared by EVERY member of this choir, so it must never carry
    // one person's figures — two people checking out at once would each see the
    // other's amount, and whoever finished last would leave their number frozen
    // there for the next person. Personal detail belongs on the one-off line item
    // and in custom_text, both of which are per-session.
    await stripe.products.update(productId, {
      description: `Your monthly ${choirName} membership, billed on the same date each month.`,
    });

    // Compute trial_end once and format a human-readable date string for customer-facing messaging.
    // The "trial" here is Stripe's mechanism for delaying the first subscription invoice to the
    // customer's billing anchor — not a complimentary period. Never earlier than the term's first
    // billing date, never later than the legacy answer otherwise — see lib/firstCharge.js.
    const { trialEnd, legacy: legacyTrialEnd, deferredMonths } = firstChargeFor({
      billingDate: billing_date,
      skipNextMonth,
      firstTermAnchor: record.fields['First Term Anchor'],
    });
    if (deferredMonths > 0) {
      console.log(`First charge deferred ${deferredMonths} month(s) to the term's first billing date:`,
        new Date(legacyTrialEnd * 1000).toISOString(), '→', new Date(trialEnd * 1000).toISOString());
    }
    // The webhook reads this to extend a REPEATING discount by the same number of months —
    // Stripe counts a repeating coupon's months from signup, not from the first charge.
    metadata.deferredMonths = String(deferredMonths);
    const trialEndDate = new Date(trialEnd * 1000);
    const trialEndReadable = trialEndDate.toLocaleDateString('en-GB', {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    });

    // Everything our two sentences on the checkout page are built from (lib/checkoutCopy.js).
    // `pushedMonth`: a month taken up front two days before a billing day is that month's
    // payment, not "the rest of" the month they joined in (wording only; null says it the old way).
    const pushedMonth = pushedPaymentMonth({
      willPush: record.fields['Will Push to Next Month'],
      nextBillingDate: record.fields['Next Billing Date (Before Push)'],
      trialEnd,
    });
    const copy = { currency, amount, rehearsalPortion, activationFee, monthlyAmount, joinMonth, trialEndReadable, pushedMonth };

    // Create a subscription session
    const sessionConfig = {
      customer: finalCustomerId,
      billing_address_collection: 'required',
      payment_method_collection: 'always',
      payment_method_types,
      line_items: [
        {
          price: priceId,
          quantity: 1,
        },
        // Add initial payment if amount is greater than 0
        ...(amount > 0 ? [{
          price_data: {
            currency,
            unit_amount: amount,
            product_data: {
              // Name deliberately unchanged: it lands on the Stripe invoice line that
              // Zapier forwards to Xero, so it may be matched on downstream.
              name: `${record.fields['Choir Name'] || ''} - Initial Payment`,
              description: initialPaymentDescription(copy),
            },
          },
          quantity: 1,
        }] : [])
      ],
      mode: 'subscription',
      success_url: `https://somevoices.co.uk/success?&recordId=${recordId}&status=active`,
      cancel_url: 'https://somevoices.co.uk/cancelled',
      metadata,
      subscription_data: {
        trial_end: trialEnd,
        description: `${choirName} monthly membership — first payment ${trialEndReadable}`,
        metadata,
      },
      custom_text: {
        submit: {
          // Lead with what they pay, then head off the "free" badge above. Stripe
          // renders any trial_end as "N days free" and gives us no way to relabel
          // it, so the wait until the first monthly payment has to be named here.
          message: submitMessage(copy),
        }
      },
      automatic_tax: { enabled: true },
      consent_collection: {
        terms_of_service: 'required'
      },
      phone_number_collection: {
        enabled: true
      },
      customer_update: {
        address: 'auto'
      },
    };

    // ── Apply the discount, via the SAME resolver the pre-check used.
    //
    // ⚠️ THIS USED TO FAIL SILENTLY, AND THAT WAS THE WHOLE BUG. The old block
    // tried coupons.retrieve() first, then promotionCodes.list({ limit: 1 }),
    // and swallowed every failure — so a code that didn't resolve meant the
    // member was charged FULL PRICE with no error raised anywhere, on any
    // surface. And because the pre-check consulted AIRTABLE rather than Stripe,
    // a code could pass validation and arrive here with nothing to apply: 2 of
    // the 35 Airtable rows were in exactly that state on 8 Oct 2026.
    //
    // Three things change:
    //   · ONE resolver shared with check-discount-code, so a code that
    //     validates is a code that applies.
    //   · PROMOTION CODES FIRST, so their single-use cap and expiry can't be
    //     bypassed by typing the underlying coupon's id instead.
    //   · ALL duplicate matches considered, not data[0] — the live account has
    //     25OXFORDFIRSTTERM three times and 50GARRYWALTONCOUPON twice, so
    //     "which one did Stripe return" decided whether a code worked.
    //
    // ⚠️ IT REFUSES THE SIGNUP rather than quietly charging full price, and that
    // is a deliberate decision (confirmed 8 Oct 2026), including when Stripe
    // itself is unreachable. "Try again in a moment" is recoverable; an
    // unexpected full charge on a membership somebody was promised free is not,
    // and it is invisible to us — the member just sees money leave. Every
    // refusal tells them to email sing@ if they think it's wrong, and they can
    // always clear the code and continue deliberately.
    //
    // The cost, accepted: a Stripe outage blocks a signup that carries a code.
    // Signups without one are unaffected.
    if (discountCode) {
      const resolved = await resolveDiscountCode(discountCode);
      if (!resolved.ok) {
        return res.status(400).json({
          error: resolved.message || 'That discount code is not valid.',
          code: 'DISCOUNT_NOT_APPLICABLE',
          reason: resolved.reason,
        });
      }
      // `resolved.discount` is already in the shape Checkout wants —
      // { promotion_code } or { coupon } — so there is no second place where
      // the choice between them could be got wrong.
      sessionConfig.discounts = [resolved.discount];
      console.log(`Applied ${resolved.kind} to checkout: ${resolved.code} (${resolved.describe})`);

      // WORDING ONLY. A fixed amount off the first MONTHLY payment changes nothing today, so
      // without this the page still quotes the full monthly price and the code looks as if it
      // did not work (reported 8 Dec 2026, LEHAVRE10). A coupon that cannot be read leaves the
      // wording as it was: copy must never cost a signup.
      try {
        const coupon = await stripe.coupons.retrieve(resolved.couponId, { expand: ['applies_to'] });
        const code = codeOnFirstMonthly({ coupon, productId, monthlyPrice: price.unit_amount, currency });
        if (code) {
          sessionConfig.custom_text.submit.message = submitMessage({ ...copy, code });
          const initial = sessionConfig.line_items.find((l) => l.price_data);
          if (initial) initial.price_data.product_data.description = initialPaymentDescription({ ...copy, code });
        }
      } catch (err) {
        console.error('[checkout copy] coupon read failed, wording left as it was:', err.message);
      }
    }

    // ── The choir's introductory price (lib/introOffer.js), given to everybody who joins while it
    // runs and types no code. Checkout takes ONE discount, so a typed code stands in its place.
    //
    // ⚠️ Like a typed code, it REFUSES the signup rather than sell at full price in silence: the
    // join page's terms have just told this person the lower price. An offer that is over, or a
    // first payment after its end, is not a refusal; it is simply not given.
    if (!discountCode) {
      const nowSeconds = Math.floor(Date.now() / 1000);
      const product = typeof price.product === 'object' ? price.product : null;
      const plan = planIntroOffer({ metadata: product?.metadata, firstCharge: trialEnd, now: nowSeconds });
      let problem = plan.action === 'refuse' ? plan.reason : null;
      let introCoupon = null;
      if (plan.action === 'apply') {
        try {
          introCoupon = await stripe.coupons.retrieve(plan.couponId, { expand: ['applies_to'] });
          problem = introCouponProblem({ coupon: introCoupon, plan, productId, currency, now: nowSeconds });
        } catch (err) {
          problem = `coupon ${plan.couponId} could not be read: ${err.message}`;
        }
      }
      // ── Today's joining payment at the same price. It can hold a month, or part of one, of
      // membership, and the coupon cannot reach it (an ad-hoc line), so without this a 30 January
      // joiner pays the full price up front for the February a 20 January joiner gets at the
      // introductory one. Rule and reasons: planIntroJoining (lib/introOffer.js).
      let joiningAmount = null;
      const initialLine = sessionConfig.line_items.find((l) => l.price_data);
      const joiningMultiplier = record.fields['Billing Anchor Rehearsals Left Multiplier'];
      if (!problem) {
        const joining = planIntroJoining({
          metadata: product?.metadata,
          now: nowSeconds,
          amount,
          activationFee,
          multiplier: joiningMultiplier,
          willPush: record.fields['Will Push to Next Month'],
          nextBillingDate: Date.parse(record.fields['Next Billing Date (Before Push)']) / 1000,
        });
        if (joining.action === 'refuse') {
          problem = joining.reason;
        } else if (joining.action === 'reduce') {
          try {
            // Every coupon of one offer takes the same amount off, so the monthly plan's coupon
            // (already read and checked) answers; otherwise read one for the amount alone.
            let coupon = introCoupon;
            if (!coupon) {
              coupon = await stripe.coupons.retrieve(joining.couponId, { expand: ['applies_to'] });
              problem = introCouponProblem({ coupon, plan: joining, productId, currency, now: nowSeconds });
            }
            if (!problem) {
              const lower = introJoiningAmount({ coupon, amount, activationFee, multiplier: joiningMultiplier });
              if (!lower.ok) problem = lower.reason;
              else if (!initialLine) problem = 'no joining line to bring down';
              else joiningAmount = lower;
            }
          } catch (err) {
            problem = `coupon ${joining.couponId} could not be read: ${err.message}`;
          }
        } else {
          console.log(`[intro offer] ${choirName}: joining payment as priced, ${joining.reason}`);
        }
      }
      if (problem) {
        console.error(`[intro offer] ${choirName}: signup refused, ${problem}`);
        return res.status(503).json({
          error: "We couldn't set up this choir's introductory price just now. Please try again in a moment, or email sing@somevoices.co.uk and we'll sort it out.",
          code: 'INTRO_OFFER_UNAVAILABLE',
        });
      }
      // What the two sentences are built from, with today's lower figure when there is one.
      let say = copy;
      if (joiningAmount) {
        initialLine.price_data.unit_amount = joiningAmount.amount;
        say = { ...copy, amount: joiningAmount.amount, rehearsalPortion: joiningAmount.amount - activationFee, introJoining: true };
        // Shared object: lands on the session and on the subscription. Airtable's
        // {Total Cost Initial Invoice} still shows the first figure; this is the record of why.
        metadata.introJoining = `joining payment ${amount} -> ${joiningAmount.amount}; ${joiningAmount.off} off (x${joiningMultiplier})`;
        console.log(`[intro offer] ${choirName}: ${metadata.introJoining}`);
      }
      let intro = null;
      if (plan.action === 'apply') {
        sessionConfig.discounts = [{ coupon: introCoupon.id }];
        metadata.introOffer = `ends ${plan.endsOn}; ${plan.payments} payment(s); ${plan.months}-month coupon`;
        intro = introCopy({ coupon: introCoupon, plan, monthlyPrice: price.unit_amount });
        console.log(`[intro offer] ${choirName}: ${plan.months}-month coupon ${introCoupon.id}, ${plan.payments} payment(s) before ${plan.endsOn}`);
      } else {
        console.log(`[intro offer] ${choirName}: ${plan.reason}`);
      }
      if (intro || joiningAmount) {
        sessionConfig.custom_text.submit.message = submitMessage({ ...say, intro });
        if (initialLine) initialLine.price_data.product_data.description = initialPaymentDescription({ ...say, intro });
      }
    }

    console.log('Creating Stripe Checkout session with config:', sessionConfig);
    const session = await stripe.checkout.sessions.create(sessionConfig);

    res.status(200).json({ checkoutUrl: session.url });
  } catch (error) {
    const errorMessage = error instanceof Stripe.errors.StripeError 
      ? error.message 
      : 'Failed to create subscription checkout session';

    console.error('Detailed error:', {
      message: error.message,
      stack: error.stack,
      data: req.body
    });

    res.status(500).json({ 
      error: error.message,
      code: error.code || 'UNKNOWN_ERROR'
    });
  }
}
