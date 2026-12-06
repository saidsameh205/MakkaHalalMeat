const { getStripe, isPaymentIntent } = require('./_stripe-payment');
const { json, supabaseFetch } = require('./_util');
const { handler: verifyPayment } = require('./verify-payment-intent');

const EVENTS = new Set([
  'payment_intent.amount_capturable_updated',
  'payment_intent.succeeded',
  'payment_intent.canceled'
]);

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return json(405, { error: 'Method Not Allowed' });
  }

  const signingSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!signingSecret) return json(503, { error: 'Webhook not configured' });

  let stripe;
  try { stripe = getStripe(); }
  catch (_) { return json(503, { error: 'Stripe not configured' }); }

  const signature = Object.entries(event.headers || {}).find(
    ([key]) => key.toLowerCase() === 'stripe-signature'
  )?.[1];
  if (!signature || typeof event.body !== 'string') {
    return json(400, { error: 'Missing signature or body' });
  }

  let received;
  try {
    const raw = Buffer.from(event.body, event.isBase64Encoded ? 'base64' : 'utf8');
    received = stripe.webhooks.constructEvent(raw, signature, signingSecret);
  } catch (_) {
    return json(400, { error: 'Invalid webhook signature' });
  }

  if (!EVENTS.has(received.type)) return json(200, { received: true });
  const object = received.data?.object;
  if (!isPaymentIntent(object?.id) || object.metadata?.checkout_source !== 'native_ios') {
    return json(200, { received: true, ignored: true });
  }

  try {
    // Fetch current Stripe state instead of trusting a potentially old event.
    const pi = await stripe.paymentIntents.retrieve(object.id);
    if (pi.metadata?.checkout_source !== 'native_ios' || pi.livemode !== received.livemode || pi.currency !== 'usd' || pi.capture_method !== 'manual') {
      throw new Error('Unexpected payment configuration');
    }
    const orders = await supabaseFetch(
      `orders?stripe_session_id=eq.${encodeURIComponent(pi.id)}&select=id,order_code,status,payment_status`
    );
    if (!Array.isArray(orders) || orders.length !== 1 || !orders[0].order_code || orders[0].order_code !== pi.metadata.order_code) {
      throw new Error('Order not matched');
    }
    const order = orders[0];

    // Active-order capture/refund/cancellation is owned by the staff endpoints.
    // Never re-activate a canceled order or overwrite a refund here.
    // Retry pickup release for an already abandoned, canceled payment.
    if (order.status !== 'Awaiting Payment' && !(order.status === 'Abandoned' && pi.status === 'canceled')) {
      return json(200, { received: true, ignored: true });
    }
    if (!['requires_capture', 'succeeded', 'canceled'].includes(pi.status)) {
      return json(200, { received: true, ignored: true });
    }
    if (!pi.client_secret) throw new Error('Payment credentials unavailable');

    // Reuse the existing verified order transition and inventory RPCs.
    // This is an internal function call, not a public network request.
    const result = await verifyPayment({
      httpMethod: 'POST',
      headers: {},
      body: JSON.stringify({ id: pi.id, clientSecret: pi.client_secret, cancel: false })
    });
    if (result.statusCode !== 200) throw new Error('Verification did not complete');
    const state = JSON.parse(result.body);
    if (!state.authorized && !state.safeToRestart) throw new Error('Order transition not confirmed');
    return json(200, { received: true });
  } catch (err) {
    // Never log raw events or payment secrets.
    console.error('stripe-webhook', received.id, err.code || err.name || 'Error');
    return json(500, { error: 'Payment reconciliation incomplete' });
  }
};
