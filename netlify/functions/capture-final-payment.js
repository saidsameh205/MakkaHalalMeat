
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

    const body = JSON.parse(event.body || '{}');

    const sessionId = String(
      body.sessionId || ''
    ).trim();

    const finalAmount = Number(body.finalAmount);

    if (!sessionId.startsWith('cs_')) {
      throw new Error(
        'Missing or invalid Stripe Checkout Session ID'
      );
    }

    if (
      !Number.isFinite(finalAmount) ||
      finalAmount < 0.5
    ) {
      throw new Error(
        'Final amount must be at least $0.50'
      );
    }

    const rows = await supabaseFetch(
      `orders?stripe_session_id=eq.${encodeURIComponent(sessionId)}&select=id,status,items,total,adjusted_total,payment_status,cancel_request_status`
    );

    const order = rows && rows[0];

    if (!order) {
      throw new Error('Order not found');
    }

    if (
      order.cancel_request_status === 'pending'
    ) {
      throw new Error(
        'The customer asked to cancel this order. Approve or deny the request in GIF before charging.'
      );
    }

    if (
      order.status === 'Cancelled' ||
      order.status === 'Abandoned'
    ) {
      throw new Error(
        'Cancelled or abandoned orders cannot be charged.'
      );
    }

    const items = Array.isArray(order.items)
      ? order.items
      : [];

    const sizedItems = items.filter(
      item =>
        typeof item.size === 'string' &&
        item.size.trim()
    );

    const cents = Math.round(finalAmount * 100);

    if (sizedItems.length) {

      if (
        order.status !== 'Ready for Pickup' &&
        order.status !== 'Completed'
      ) {
        throw new Error(
          'Finish picking the clothing order before capturing payment.'
        );
      }

      for (const item of sizedItems) {

        if (
          item.pick_status !== 'picked' ||
          !Number.isSafeInteger(
            Number(item.picked_qty)
          ) ||
          Number(item.picked_qty) !==
            Number(item.qty)
        ) {
          throw new Error(
            `Verify the picked quantity for ${item.name}, size ${item.size}.`
          );
        }
      }

      const expectedAmount = Number(
        order.adjusted_total != null
          ? order.adjusted_total
          : order.total
      );

      const expectedCents = Math.round(
        expectedAmount * 100
      );

      if (
        !Number.isFinite(expectedAmount) ||
        expectedCents !== cents
      ) {
        throw new Error(
          `Final amount must match the verified order total of $${expectedAmount.toFixed(2)}.`
        );
      }
    }

    if (!process.env.STRIPE_SECRET_KEY) {
      throw new Error('Stripe is not configured.');
    }

    const stripe = new Stripe(
      process.env.STRIPE_SECRET_KEY
    );

    const session =
      await stripe.checkout.sessions.retrieve(
        sessionId,
        { expand: ['payment_intent'] }
      );

    const pi = session.payment_intent;

    if (!pi) {
      throw new Error(
        'No PaymentIntent found for this checkout session'
      );
    }

    let captured;

    if (pi.status === 'succeeded') {

      // Recover from a previous successful capture
      // whose database update may have failed.

      if (pi.amount_received !== cents) {
        throw new Error(
          'Payment was already captured for a different amount.'
        );
      }

      captured = pi;

    } else {

      if (pi.status !== 'requires_capture') {
        throw new Error(
          `Payment is ${pi.status}, not awaiting capture`
        );
      }

      if (cents > pi.amount_capturable) {

        return json(400, {
          error:
            `Final amount $${finalAmount.toFixed(2)} exceeds authorized amount $${(pi.amount_capturable / 100).toFixed(2)}.`
        });

      }

      // Recheck the order immediately before capture.

      const latest = await supabaseFetch(
        `orders?id=eq.${order.id}&select=status,cancel_request_status,items,total,adjusted_total`
      );

      const current = latest && latest[0];

      if (
        !current ||
        current.cancel_request_status === 'pending' ||
        current.status === 'Cancelled' ||
        current.status === 'Abandoned'
      ) {
        throw new Error(
          'Order changed before payment capture.'
        );
      }

      if (sizedItems.length) {

        if (
          current.status !== order.status ||
          JSON.stringify(current.items) !==
            JSON.stringify(order.items) ||
          Number(current.adjusted_total ?? current.total) !==
            Number(order.adjusted_total ?? order.total)
        ) {
          throw new Error(
            'Order was edited. Refresh and verify the total again.'
          );
        }
      }

      captured = await stripe.paymentIntents.capture(
        pi.id,
        {
          amount_to_capture: cents
        },
        {
          idempotencyKey:
            `capture-final-${order.id}-${cents}`
        }
      );

    }

    if (captured.status !== 'succeeded') {
      throw new Error(
        `Payment capture is ${captured.status}. Verify it in Stripe.`
      );
    }

    let orderUpdated = false;

    try {

      const saved = await supabaseFetch(
        `orders?id=eq.${order.id}&status=not.in.(Cancelled,Abandoned)`,
        {
          method: 'PATCH',
          headers: {
            Prefer: 'return=representation'
          },
          body: JSON.stringify({
            total: captured.amount_received / 100,
            payment_status: 'captured',
            updated_at: new Date().toISOString()
          })
        }
      );

      orderUpdated = Boolean(
        saved && saved.length
      );

    } catch (e) {

      console.error(
        'capture-final-payment order update failed',
        e
      );

    }

    return json(200, {
      ok: true,
      paymentIntentId: captured.id,
      status: captured.status,
      capturedAmount:
        captured.amount_received / 100,
      orderCode:
        session.client_reference_id || '',
      orderUpdated,
      ...(!orderUpdated
        ? {
            warning:
              'Payment captured, but the order record was not updated. Check Stripe and retry reconciliation.'
          }
        : {})
    });

  } catch (err) {

    console.error(
      'capture-final-payment',
      err
    );

    return json(400, {
      error:
        err.message ||
        'Unable to capture payment'
    });

  }

};
