
const Stripe = require('stripe');

const {
  json,
  supabaseFetch
} = require('./_util');

exports.handler = async (event) => {

  try {

    const id =
      event.queryStringParameters &&
      event.queryStringParameters.session_id;

    if (!id || !id.startsWith('cs_')) {
      return json(400, {
        error: 'Bad session'
      });
    }

    if (!process.env.STRIPE_SECRET_KEY) {
      throw new Error('Stripe is not configured.');
    }

    const stripe = new Stripe(
      process.env.STRIPE_SECRET_KEY
    );

    const s =
      await stripe.checkout.sessions.retrieve(
        id,
        { expand: ['payment_intent'] }
      );

    const pi = s.payment_intent;

    const authorized =
      !!pi &&
      pi.status === 'requires_capture';

    const captured =
      !!pi &&
      pi.status === 'succeeded';

    const paymentConfirmed =
      authorized || captured;

    if (paymentConfirmed) {

      const rows = await supabaseFetch(
        `orders?stripe_session_id=eq.${encodeURIComponent(id)}&select=id,status,order_code,payment_status`
      );

      const order = rows && rows[0];

      if (!order) {
        throw new Error(
          'Payment confirmed but order was not found.'
        );
      }

      if (
        order.status === 'Cancelled' ||
        order.status === 'Abandoned'
      ) {
        return json(409, {
          authorized: false,
          error: 'This order is no longer active.'
        });
      }

      if (order.status === 'Awaiting Payment') {

        const now = new Date().toISOString();

        await supabaseFetch(
          `orders?id=eq.${order.id}&status=eq.Awaiting%20Payment`,
          {
            method: 'PATCH',
            headers: {
              Prefer: 'return=representation'
            },
            body: JSON.stringify({
              status: 'New',
              payment_status: captured
                ? 'captured'
                : 'authorized',
              placed_at: now,
              updated_at: now
            })
          }
        );

      }

      const currentRows = await supabaseFetch(
        `orders?id=eq.${order.id}&select=status`
      );

      const current =
        currentRows && currentRows[0];

      if (
        !current ||
        current.status === 'Awaiting Payment' ||
        current.status === 'Cancelled' ||
        current.status === 'Abandoned'
      ) {
        throw new Error(
          'Unable to confirm the active order.'
        );
      }

      const pickupCode =
        order.order_code ||
        s.client_reference_id;

      if (pickupCode) {

        await supabaseFetch(
          'rpc/makka_pickup_confirm',
          {
            method: 'POST',
            body: JSON.stringify({
              p_code: pickupCode
            })
          }
        );

      }

    }

    return json(200, {
      authorized: paymentConfirmed,
      captured,
      orderCode: s.client_reference_id || '',
      amountTotal: s.amount_total || 0,
      status: pi
        ? pi.status
        : s.payment_status
    });

  } catch (e) {

    console.error(
      'verify-checkout-session',
      e
    );

    return json(500, {
      authorized: false,
      error: 'Unable to verify payment. Please retry.'
    });

  }

};
