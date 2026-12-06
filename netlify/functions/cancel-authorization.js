
const {
  getStripe,
  isPaymentReference,
  resolvePayment
} = require('./_stripe-payment');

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

    const sid = String(
      b.sessionId || ''
    ).trim();

    // Accept both website Checkout Sessions
    // and native PaymentIntents.

    if (!isPaymentReference(sid)) {
      throw new Error(
        'Invalid Stripe payment reference'
      );
    }

    const orders = await supabaseFetch(
      `orders?stripe_session_id=eq.${encodeURIComponent(sid)}&select=id,status,order_code,payment_status`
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
      throw new Error(
        'This order cannot be cancelled'
      );
    }

    if (!order.order_code) {
      throw new Error('Missing order code');
    }

    const stripe = getStripe();

    const payment = await resolvePayment(
      stripe,
      sid,
      {
        orderCode: order.order_code
      }
    );

    const pi = payment.paymentIntent;

    if (!pi) {
      throw new Error(
        'No PaymentIntent found'
      );
    }

    if (pi.currency !== 'usd') {
      throw new Error(
        'Unexpected payment currency'
      );
    }

    if (pi.status === 'requires_capture') {

      try {

        await stripe.paymentIntents.cancel(
          pi.id,
          {
            cancellation_reason:
              'requested_by_customer'
          },
          {
            idempotencyKey:
              `cancel-authorization-${order.id}-${pi.id}`
          }
        );

      } catch (err) {

        // Recover if another request
        // already cancelled the payment.

        const latest =
          await stripe.paymentIntents.retrieve(
            pi.id
          );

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

    // Verify cancellation directly with Stripe
    // before releasing inventory.

    const confirmed =
      await stripe.paymentIntents.retrieve(
        pi.id
      );

    if (confirmed.status !== 'canceled') {

      throw new Error(
        'Stripe cancellation not confirmed'
      );

    }

    // Restore inventory and cancel the order
    // using the existing atomic Supabase function.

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
      order.order_code || payment.orderCode;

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

        console.error(
          'Pickup release failed',
          err
        );

        return json(500, {
          error:
            'Payment cancelled and inventory restored, but pickup release failed. Retry cancellation.'
        });

      }

    }

    return json(200, {
      ok: true,
      status: 'canceled',
      paymentIntentId: pi.id,
      orderCode: order.order_code
    });

  } catch (err) {

    console.error(
      'cancel-authorization',
      err
    );

    return json(400, {
      error:
        err.message ||
        'Unable to cancel authorization'
    });

  }

};
