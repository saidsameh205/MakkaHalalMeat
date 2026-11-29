
const Stripe = require('stripe');

const {
  json,
  requireAdmin,
  supabaseFetch
} = require('./_util');

exports.handler = async (event) => {

  if (event.httpMethod !== 'POST') {
    return json(405, {
      error: 'Method Not Allowed'
    });
  }

  const auth = requireAdmin(event);
  if (!auth.ok) return auth.response;

  try {

    const b = JSON.parse(event.body || '{}');
    const sid = String(b.sessionId || '');

    if (!sid.startsWith('cs_')) {
      throw new Error('Invalid Checkout Session ID');
    }

    const orders = await supabaseFetch(
      `orders?stripe_session_id=eq.${encodeURIComponent(sid)}&select=id,status,order_code`
    );

    const order = orders && orders[0];

    if (!order) {
      throw new Error('Order not found');
    }

    const allowedStatuses = [
      'Awaiting Payment',
      'New',
      'Preparing',
      'Ready for Pickup',
      'Paid - Preparing',
      'Cancelled',
      'Abandoned'
    ];

    if (!allowedStatuses.includes(order.status)) {
      throw new Error('This order cannot be cancelled');
    }

    const stripe = new Stripe(
      process.env.STRIPE_SECRET_KEY
    );

    const session =
      await stripe.checkout.sessions.retrieve(
        sid,
        { expand: ['payment_intent'] }
      );

    const pi = session.payment_intent;

    if (!pi) {
      throw new Error('No PaymentIntent found');
    }

    if (pi.status === 'requires_capture') {

      try {
        await stripe.paymentIntents.cancel(
          pi.id,
          {
            cancellation_reason: 'requested_by_customer'
          }
        );
      } catch (err) {

        // Another request may have cancelled it already.
        const latest =
          await stripe.paymentIntents.retrieve(pi.id);

        if (latest.status !== 'canceled') {
          throw err;
        }
      }

    } else if (pi.status === 'succeeded') {

      throw new Error(
        'Payment was already captured. Use the refund workflow instead.'
      );

    } else if (pi.status !== 'canceled') {

      throw new Error(
        `Payment is ${pi.status}; it cannot be cancelled from this screen.`
      );

    }

    // Verify Stripe cancellation before returning inventory.
    const confirmed =
      await stripe.paymentIntents.retrieve(pi.id);

    if (confirmed.status !== 'canceled') {
      throw new Error('Stripe cancellation not confirmed');
    }

    // Restore inventory and cancel the order atomically.
    // Repeated requests cannot restore the same stock twice.
    const released = await supabaseFetch(
      'rpc/makka_cancel_order',
      {
        method: 'POST',
        body: JSON.stringify({
          p_order_id: String(order.id)
        })
      }
    );

    if (released !== true) {
      throw new Error(
        'Unable to update order inventory. Retry cancellation.'
      );
    }

    // Release the reserved pickup slot.
    const pickupCode =
      order.order_code || session.client_reference_id;

    if (pickupCode) {
      try {

        await supabaseFetch(
          'rpc/makka_pickup_release',
          {
            method: 'POST',
            body: JSON.stringify({
              p_code: pickupCode
            })
          }
        );

      } catch (err) {

        console.error('Pickup release failed', err);

        return json(500, {
          error: 'Payment cancelled and inventory restored, but pickup release failed. Retry cancellation.'
        });

      }
    }

    return json(200, {
      ok: true,
      status: 'canceled'
    });

  } catch (err) {

    console.error('cancel-authorization', err);

    return json(400, {
      error: err.message ||
        'Unable to cancel authorization'
    });

  }

};
