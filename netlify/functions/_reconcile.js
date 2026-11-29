
const Stripe = require('stripe');
const { supabaseFetch } = require('./_util');

async function reconcilePendingOrders() {
  if (!process.env.STRIPE_SECRET_KEY) return;

  let pending = [];

  try {
    pending = await supabaseFetch(
      'orders?status=eq.Awaiting%20Payment&select=id,stripe_session_id,items,created_at&order=created_at.asc&limit=25'
    );
  } catch (e) {
    console.error('reconcile: could not list pending orders', e);
    return;
  }

  if (!pending || !pending.length) return;

  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

  for (const order of pending) {
    try {
      if (!order.stripe_session_id) continue;

      let session = await stripe.checkout.sessions.retrieve(
        order.stripe_session_id,
        { expand: ['payment_intent'] }
      );

      const ageMinutes =
        (Date.now() - new Date(order.created_at).getTime()) / 60000;

      // Close stale sessions, then retrieve their actual Stripe status.
      if (session.status === 'open' && ageMinutes > 45) {
        try {
          await stripe.checkout.sessions.expire(
            order.stripe_session_id
          );
        } catch (e) {
          console.error('reconcile: session expiry', e);
        }

        session = await stripe.checkout.sessions.retrieve(
          order.stripe_session_id,
          { expand: ['payment_intent'] }
        );
      }

      const pi = session.payment_intent;
      const now = new Date().toISOString();

      // Authorized or captured payment: send order to staff.
      if (
        pi &&
        (
          pi.status === 'requires_capture' ||
          pi.status === 'succeeded'
        )
      ) {
        await supabaseFetch(
          `orders?id=eq.${order.id}&status=eq.Awaiting%20Payment`,
          {
            method: 'PATCH',
            headers: {
              Prefer: 'return=representation'
            },
            body: JSON.stringify({
              status: 'New',
              payment_status:
                pi.status === 'succeeded'
                  ? 'captured'
                  : 'authorized',
              placed_at: now,
              updated_at: now
            })
          }
        );

        if (session.client_reference_id) {
          try {
            await supabaseFetch(
              'rpc/makka_pickup_confirm',
              {
                method: 'POST',
                body: JSON.stringify({
                  p_code: session.client_reference_id
                })
              }
            );
          } catch (e) {
            console.error('pickup confirmation', e);
          }
        }

        continue;
      }

      // Only release stock after Stripe confirms expiry.
      if (
        session.status === 'expired' &&
        (
          !pi ||
          pi.status === 'canceled' ||
          pi.status === 'requires_payment_method'
        )
      ) {
        // Restore inventory and mark the order abandoned atomically.
        // Repeated reconciliation cannot restore the same stock twice.
        const released = await supabaseFetch(
          'rpc/makka_abandon_order',
          {
            method: 'POST',
            body: JSON.stringify({
              p_order_id: String(order.id)
            })
          }
        );

        if (
          released === true &&
          session.client_reference_id
        ) {
          try {
            await supabaseFetch(
              'rpc/makka_pickup_release',
              {
                method: 'POST',
                body: JSON.stringify({
                  p_code: session.client_reference_id
                })
              }
            );
          } catch (e) {
            console.error('pickup release', e);
          }
        }
      }

    } catch (e) {
      console.error('reconcile: order', order.id, e);
    }
  }
}

module.exports = { reconcilePendingOrders };
