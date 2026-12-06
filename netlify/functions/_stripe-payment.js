
const Stripe = require('stripe');

function getStripe() {
  if (!process.env.STRIPE_SECRET_KEY) {
    throw new Error('Stripe is not configured.');
  }

  return new Stripe(process.env.STRIPE_SECRET_KEY);
}

function isCheckoutSession(id) {
  return typeof id === 'string' &&
    id.length <= 255 &&
    /^cs_[a-zA-Z0-9_]+$/.test(id);
}

function isPaymentIntent(id) {
  return typeof id === 'string' &&
    id.length <= 255 &&
    /^pi_[a-zA-Z0-9]+$/.test(id);
}

function isPaymentReference(id) {
  return isCheckoutSession(id) ||
    isPaymentIntent(id);
}

async function resolvePayment(
  stripe,
  reference,
  options = {}
) {
  if (!isPaymentReference(reference)) {
    throw new Error('Invalid Stripe payment reference.');
  }

  let session = null;
  let paymentIntent = null;

  if (isCheckoutSession(reference)) {
    session = await stripe.checkout.sessions.retrieve(
      reference,
      { expand: ['payment_intent'] }
    );

    paymentIntent = session.payment_intent;

    if (typeof paymentIntent === 'string') {
      paymentIntent = await stripe.paymentIntents.retrieve(
        paymentIntent
      );
    }

  } else {
    paymentIntent = await stripe.paymentIntents.retrieve(
      reference
    );
  }

  if (paymentIntent && options.expandCharge) {
    paymentIntent = await stripe.paymentIntents.retrieve(
      paymentIntent.id,
      { expand: ['latest_charge'] }
    );
  }

  const orderCode =
    session?.client_reference_id ||
    paymentIntent?.metadata?.order_code ||
    '';

  if (
    options.orderCode &&
    orderCode !== options.orderCode
  ) {
    throw new Error('Payment does not match this order.');
  }

  return {
    reference,
    type: session ? 'checkout' : 'native',
    session,
    paymentIntent,
    orderCode,
    authorized:
      paymentIntent?.status === 'requires_capture',
    captured:
      paymentIntent?.status === 'succeeded',
    canceled:
      paymentIntent?.status === 'canceled',
    amountTotal:
      session?.amount_total ??
      paymentIntent?.amount ??
      0
  };
}

module.exports = {
  getStripe,
  isCheckoutSession,
  isPaymentIntent,
  isPaymentReference,
  resolvePayment
};
