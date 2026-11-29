const Stripe = require('stripe');
const { json, supabaseFetch } = require('./_util');

// The existing opaque Stripe session ID is the capability used by guest checkout.
// GET checks status; POST explicitly requests expiration of an unpaid session.
exports.handler = async (event) => {
  if (!['GET', 'POST'].includes(event.httpMethod)) return json(405, { error: 'Method Not Allowed' });
  try {
    const cancel = event.httpMethod === 'POST';
    const body = cancel ? JSON.parse(event.body || '{}') : {};
    const id = cancel ? body.session_id : event.queryStringParameters?.session_id;
    if (typeof id !== 'string' || !/^cs_[a-zA-Z0-9_]+$/.test(id) || id.length > 255) {
      return json(400, { error: 'Bad session' });
    }
    if (!process.env.STRIPE_SECRET_KEY) throw new Error('Stripe is not configured.');
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
    const lookup = async () => {
      const rows = await supabaseFetch(`orders?stripe_session_id=eq.${encodeURIComponent(id)}&select=id,status,order_code,payment_status`);
      return rows && rows[0];
    };
    const retrieve = () => stripe.checkout.sessions.retrieve(id, { expand: ['payment_intent'] });
    let s = await retrieve();
    let order = await lookup();
    if (!order) return json(409, { authorized: false, error: 'Order not found. Contact the store before starting another payment.' });
    if (cancel && s.status === 'open' && order.status === 'Awaiting Payment') {
      // Stripe decides the winner if payment and expiration happen concurrently.
      try { await stripe.checkout.sessions.expire(id); }
      catch (e) { console.error('checkout expiration request failed', e.message); }
      s = await retrieve();
      order = await lookup();
      if (!order) throw new Error('Order no longer found');
    }
    const pi = s.payment_intent;
    const captured = !!pi && pi.status === 'succeeded';
    const authorized = !!pi && pi.status === 'requires_capture';
    const confirmed = authorized || captured;
    const pickupCode = order.order_code || s.client_reference_id;
    const result = { authorized: confirmed, captured, orderCode: s.client_reference_id || order.order_code || '', amountTotal: s.amount_total || 0, status: pi ? pi.status : s.payment_status, sessionStatus: s.status, safeToRestart: false };
    if (confirmed) {
      if (['Cancelled', 'Abandoned'].includes(order.status)) return json(409, { authorized: false, error: 'This order is no longer active.' });
      if (order.status === 'Awaiting Payment') {
        const now = new Date().toISOString();
        await supabaseFetch(`orders?id=eq.${encodeURIComponent(order.id)}&status=eq.Awaiting%20Payment`, {
          method: 'PATCH', headers: { Prefer: 'return=representation' },
          body: JSON.stringify({ status: 'New', payment_status: captured ? 'captured' : 'authorized', placed_at: now, updated_at: now })
        });
      }
      const current = await lookup();
      if (!current || ['Awaiting Payment', 'Cancelled', 'Abandoned'].includes(current.status)) throw new Error('Unable to confirm active order');
      if (pickupCode) await supabaseFetch('rpc/makka_pickup_confirm', { method: 'POST', body: JSON.stringify({ p_code: pickupCode }) });
      return json(200, result);
    }
    // Never release stock merely because a customer closes Stripe or requests cancellation.
    if (s.status === 'expired' && (!pi || ['canceled', 'requires_payment_method'].includes(pi.status))) {
      if (order.status === 'Awaiting Payment') {
        await supabaseFetch('rpc/makka_abandon_order', { method: 'POST', body: JSON.stringify({ p_order_id: String(order.id) }) });
      }
      const current = await lookup();
      if (current?.status === 'Abandoned') {
        // Release by the original pickup code, including retries after reconciliation.
        if (!pickupCode) throw new Error('Missing pickup code');
        await supabaseFetch('rpc/makka_pickup_release', { method: 'POST', body: JSON.stringify({ p_code: pickupCode }) });
        result.safeToRestart = true;
      }
    }
    return json(200, result);
  } catch (e) {
    console.error('verify-checkout-session', e);
    return json(500, { authorized: false, error: 'Unable to verify payment. Please retry.' });
  }
};
