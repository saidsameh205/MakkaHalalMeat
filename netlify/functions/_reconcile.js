
const {
  getStripe,
  isPaymentReference,
  resolvePayment
} = require('./_stripe-payment');

const { supabaseFetch } = require('./_util');

const CHECKOUT_TIMEOUT_MINUTES = 45;

async function reconcilePendingOrders() {

  if (!process.env.STRIPE_SECRET_KEY) return;

  let pending = [];

  try {

    pending = await supabaseFetch(
      'orders?status=eq.Awaiting%20Payment&select=id,order_code,stripe_session_id,items,created_at&order=created_at.asc&limit=25'
    );

  } catch (e) {

    console.error(
      'reconcile: could not list pending orders',
      e
    );

    return;

  }

  if (!pending || !pending.length) return;

  const stripe = getStripe();

  for (const order of pending) {

    try {

      const reference = order.stripe_session_id;

      if (!isPaymentReference(reference)) {
        continue;
      }

      if (!order.order_code) {
        throw new Error('Missing order code');
      }

      const options = {
        orderCode: order.order_code
      };

      let payment = await resolvePayment(
        stripe,
        reference,
        options
      );

      const ageMinutes =
        (Date.now() -
          new Date(order.created_at).getTime()) /
        60000;

      // EXPIRE ABANDONED WEBSITE CHECKOUTS

      if (
        payment.type === 'checkout' &&
        payment.session?.status === 'open' &&
        ageMinutes > CHECKOUT_TIMEOUT_MINUTES
      ) {

        try {

          await stripe.checkout.sessions.expire(
            reference
          );

        } catch (e) {

          console.error(
            'reconcile: session expiry',
            e.message
          );

        }

        payment = await resolvePayment(
          stripe,
          reference,
          options
        );

      }

      // CANCEL ABANDONED NATIVE PAYMENTS

      if (
        payment.type === 'native' &&
        ageMinutes > CHECKOUT_TIMEOUT_MINUTES &&
        payment.paymentIntent &&
        [
          'requires_payment_method',
          'requires_confirmation',
          'requires_action'
        ].includes(payment.paymentIntent.status)
      ) {

        try {

          await stripe.paymentIntents.cancel(
            payment.paymentIntent.id,
            {
              cancellation_reason: 'abandoned'
            },
            {
              idempotencyKey:
                `reconcile-abandon-${order.id}-${reference}`
            }
          );

        } catch (e) {

          console.error(
            'reconcile: native payment cancellation',
            e.message
          );

        }

        payment = await resolvePayment(
          stripe,
          reference,
          options
        );

      }

      const pi = payment.paymentIntent;
      const now = new Date().toISOString();

      // CONFIRM AUTHORIZED OR CAPTURED PAYMENTS

      if (
        pi &&
        (
          pi.status === 'requires_capture' ||
          pi.status === 'succeeded'
        )
      ) {

        const updated = await supabaseFetch(
          `orders?id=eq.${order.id}&status=eq.Awaiting%20Payment&stripe_session_id=eq.${encodeURIComponent(reference)}`,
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

        if (updated && updated.length) {

          try {

            await supabaseFetch(
              'rpc/makka_pickup_confirm',
              {
                method: 'POST',
                body: JSON.stringify({
                  p_code: order.order_code
                })
              }
            );

          } catch (e) {

            console.error(
              'reconcile: pickup confirmation failed',
              order.id,
              e.message
            );

          }

        }

        continue;

      }

      // VERIFY WEBSITE EXPIRATION

      const websiteExpired =
        payment.type === 'checkout' &&
        payment.session?.status === 'expired' &&
        (
          !pi ||
          pi.status === 'canceled' ||
          pi.status === 'requires_payment_method'
        );

      // VERIFY NATIVE PAYMENT CANCELLATION

      const nativeCanceled =
        payment.type === 'native' &&
        pi?.status === 'canceled';

      // NEVER RELEASE INVENTORY WHILE
      // PAYMENT CAN STILL SUCCEED.

      if (websiteExpired || nativeCanceled) {

        await supabaseFetch(
          'rpc/makka_abandon_order',
          {
            method: 'POST',
            body: JSON.stringify({
              p_order_id: String(order.id)
            })
          }
        );

        const fresh = await supabaseFetch(
          `orders?id=eq.${order.id}&select=status,order_code`
        );

        const current = fresh && fresh[0];

        if (current?.status === 'Abandoned') {

          try {

            await supabaseFetch(
              'rpc/makka_pickup_release',
              {
                method: 'POST',
                body: JSON.stringify({
                  p_code: current.order_code
                })
              }
            );

          } catch (e) {

            console.error(
              'reconcile: pickup release failed',
              order.id,
              e.message
            );

          }

        }

      }

    } catch (e) {

      console.error(
        'reconcile: order',
        order.id,
        e.message
      );

    }

  }

}

module.exports = {
  reconcilePendingOrders
};
