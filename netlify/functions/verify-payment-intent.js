const { timingSafeEqual } = require('crypto');
const { getStripe, isPaymentIntent } = require('./_stripe-payment');
const { json, supabaseFetch } = require('./_util');

function sameSecret(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function reply(status, body) {
  const response = json(status, body);
  return { ...response, headers: { ...response.headers, 'Cache-Control': 'no-store' } };
}

exports.handler = async (event) => {
  // Use POST for both verification and cancellation so the client secret
  // never appears in a URL. Verification alone never requests cancellation.
  if (event.httpMethod !== 'POST') {
    return reply(405, { error: 'Method Not Allowed' });
  }

  try {
    const body = JSON.parse(event.body || '{}');
    const id = body.id;
    const secret = body.clientSecret;
    const cancel = body.cancel === true;
    if (!isPaymentIntent(id) || typeof secret !== 'string' ||
        secret.length > 512 || !secret.startsWith(`${id}_secret_`)) {
      return reply(400, { error: 'Invalid payment credentials.' });
    }

    const stripe = getStripe();
    let pi;
    try {
      pi = await stripe.paymentIntents.retrieve(id);
    } catch (e) {
      if (e.code === 'resource_missing') {
        return reply(403, { error: 'Payment could not be verified.' });
      }
      throw e;
    }

    if (!sameSecret(secret, pi.client_secret) ||
        pi.metadata?.checkout_source !== 'native_ios' || pi.currency !== 'usd') {
      return reply(403, { error: 'Payment could not be verified.' });
    }

    const lookup = async () => {
      const rows = await supabaseFetch(
        `orders?stripe_session_id=eq.${encodeURIComponent(id)}&select=id,order_code,status,payment_status,total`
      );
      if (!Array.isArray(rows) || rows.length !== 1) return null;
      return rows[0];
    };

    let order = await lookup();
    if (!order || !order.order_code || pi.metadata.order_code !== order.order_code) {
      return reply(409, { authorized: false, error: 'Order could not be matched. Contact the store before retrying.' });
    }

    // Only cancel unfinished authorizations on explicit request. If payment
    // wins the race, retrieve the Stripe state and confirm it instead.
    if (cancel && order.status === 'Awaiting Payment' &&
        ['requires_payment_method', 'requires_confirmation', 'requires_action'].includes(pi.status)) {
      try {
        await stripe.paymentIntents.cancel(id, { cancellation_reason: 'requested_by_customer' }, {
          idempotencyKey: `native-customer-cancel-${order.id}-${id}`
        });
      } catch (e) {
        console.error('native cancellation attempt', e.code || e.name);
      }
      pi = await stripe.paymentIntents.retrieve(id);
      order = await lookup();
      if (!order || pi.metadata.order_code !== order.order_code) throw new Error('Order mismatch');
    }

    const confirmed = ['requires_capture', 'succeeded'].includes(pi.status);
    const result = {
      authorized: false,
      captured: pi.status === 'succeeded',
      orderCode: order.order_code,
      amountTotal: pi.amount,
      status: pi.status,
      sessionStatus: pi.status === 'canceled' ? 'expired' : (confirmed ? 'complete' : 'open'),
      safeToRestart: false
    };

    if (confirmed) {
      if (['Cancelled', 'Abandoned'].includes(order.status) ||
          ['refunded', 'partially_refunded', 'cancelled'].includes(order.payment_status)) {
        return reply(409, { authorized: false, error: 'This payment is no longer active. Contact the store.' });
      }
      if (order.status === 'Awaiting Payment') {
        if (Math.round(Number(order.total) * 100) !== pi.amount || pi.capture_method !== 'manual') {
          throw new Error('Unexpected payment amount or capture method');
        }
        // Confirm the reservation before removing the order from the pending
        // queue so a failed pickup RPC can be retried.
        await supabaseFetch('rpc/makka_pickup_confirm', {
          method: 'POST', body: JSON.stringify({ p_code: order.order_code })
        });
        const now = new Date().toISOString();
        await supabaseFetch(
          `orders?id=eq.${encodeURIComponent(order.id)}&stripe_session_id=eq.${encodeURIComponent(id)}&status=eq.Awaiting%20Payment`,
          { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify({
            status: 'New', payment_status: pi.status === 'succeeded' ? 'captured' : 'authorized',
            placed_at: now, updated_at: now
          }) }
        );
      }
      const current = await lookup();
      if (!current || ['Awaiting Payment', 'Cancelled', 'Abandoned'].includes(current.status) ||
          !['authorized', 'captured'].includes(current.payment_status)) {
        throw new Error('Unable to verify active order');
      }
      result.authorized = true;
      return reply(200, result);
    }

    // Only a confirmed canceled PaymentIntent permits inventory release.
    if (pi.status === 'canceled') {
      if (order.status === 'Awaiting Payment') {
        await supabaseFetch('rpc/makka_abandon_order', {
          method: 'POST', body: JSON.stringify({ p_order_id: String(order.id) })
        });
      }
      const current = await lookup();
      if (current?.status === 'Abandoned') {
        await supabaseFetch('rpc/makka_pickup_release', {
          method: 'POST', body: JSON.stringify({ p_code: current.order_code })
        });
        result.safeToRestart = true;
      }
    }

    return reply(200, result);
  } catch (e) {
    // Do not log request bodies, Stripe secrets or entire Stripe errors.
    console.error('verify-payment-intent', e.code || e.name || 'Error');
    return reply(500, { authorized: false, error: 'Unable to verify payment. Please retry or contact the store.' });
  }
};
