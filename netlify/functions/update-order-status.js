
const {
  json,
  requireAdmin,
  supabaseFetch
} = require('./_util');

const ALLOWED_STATUSES = [
  'Awaiting Payment',
  'New',
  'Preparing',
  'Ready for Pickup',
  'Completed',
  'Cancelled',
  'Abandoned',
  'Paid - Preparing'
];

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
    const id = Number(b.id);

    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new Error('Invalid order id');
    }

    const rows = await supabaseFetch(
      `orders?id=eq.${id}&select=id,status,items,order_code,payment_status,cancel_request_status,updated_at`
    );

    const order = rows && rows[0];

    if (!order) {
      return json(404, {
        error: 'Order not found'
      });
    }

    const items = Array.isArray(order.items)
      ? order.items
      : [];

    const sizedItems = items.filter(
      item =>
        typeof item.size === 'string' &&
        item.size.trim()
    );

    const patch = {
      updated_at: new Date().toISOString()
    };

    if (b.status !== undefined) {

      if (!ALLOWED_STATUSES.includes(b.status)) {
        throw new Error('Invalid status');
      }

      const next = b.status;

      if (next !== order.status) {

        // Prevent cancelled or abandoned orders
        // from being reopened without reserving stock.

        if (
          order.status === 'Cancelled' ||
          order.status === 'Abandoned'
        ) {
          throw new Error(
            'Cancelled or abandoned orders cannot be reopened.'
          );
        }

        if (order.status === 'Completed') {
          throw new Error(
            'Completed orders cannot be reopened.'
          );
        }

        // Cancellation must go through the verified
        // Stripe cancellation or refund workflow.

        if (next === 'Cancelled') {
          throw new Error(
            'Use the payment cancellation or GIF approval workflow to cancel this order safely.'
          );
        }

        // Abandoned orders are handled by reconciliation
        // after Stripe confirms checkout expiration.

        if (next === 'Abandoned') {
          throw new Error(
            'Abandoned orders are handled automatically by payment reconciliation.'
          );
        }

        if (
          order.cancel_request_status === 'pending'
        ) {
          throw new Error(
            'Resolve the customer cancellation request first.'
          );
        }

        // Never advance an unpaid checkout manually.

        if (order.status === 'Awaiting Payment') {
          throw new Error(
            'Payment must be verified before advancing this order.'
          );
        }

        if (next === 'Awaiting Payment') {
          throw new Error(
            'An active order cannot be returned to Awaiting Payment.'
          );
        }

        // Clothing fulfillment safeguards.

        if (
          sizedItems.length &&
          (
            next === 'Ready for Pickup' ||
            next === 'Completed'
          )
        ) {

          const unresolved = sizedItems.some(
            item =>
              item.pick_status !== 'picked' ||
              !Number.isSafeInteger(Number(item.qty)) ||
              Number(item.qty) <= 0 ||
              Number(item.picked_qty) !== Number(item.qty)
          );

          if (unresolved) {
            throw new Error(
              'Verify every clothing size and quantity before advancing this order.'
            );
          }

          const pending = items.some(
            item =>
              !item.pick_status ||
              item.pick_status === 'pending'
          );

          if (pending) {
            throw new Error(
              'Finish picking all order items first.'
            );
          }

          if (next === 'Completed') {

            if (order.status !== 'Ready for Pickup') {
              throw new Error(
                'Mark the order Ready for Pickup first.'
              );
            }

            if (order.payment_status !== 'captured') {
              throw new Error(
                'Capture payment before completing this clothing order.'
              );
            }
          }
        }
      }

      patch.status = next;
    }

    if (b.pickup_time !== undefined) {

      if (b.pickup_time) {

        const time = new Date(b.pickup_time);

        if (Number.isNaN(time.getTime())) {
          throw new Error('Invalid pickup time');
        }

        patch.pickup_time = time.toISOString();

      } else {

        patch.pickup_time = null;

      }
    }

    if (b.staff_notes !== undefined) {

      patch.staff_notes = String(
        b.staff_notes
      ).slice(0, 1000);

    }

    if (Object.keys(patch).length === 1) {
      throw new Error('Nothing to update');
    }

    // Conditional update protects against overwriting
    // another worker's recent order changes.

    const versionFilter =
      order.updated_at == null
        ? '&updated_at=is.null'
        : `&updated_at=eq.${encodeURIComponent(order.updated_at)}`;

    const saved = await supabaseFetch(
      `orders?id=eq.${id}${versionFilter}&status=eq.${encodeURIComponent(order.status)}`,
      {
        method: 'PATCH',
        headers: {
          Prefer: 'return=representation'
        },
        body: JSON.stringify(patch)
      }
    );

    if (!saved || !saved.length) {

      return json(409, {
        error: 'Order changed. Refresh and try again.'
      });

    }

    return json(200, {
      ok: true,
      ...patch
    });

  } catch (e) {

    console.error('update-order-status', e);

    return json(400, {
      error: e.message ||
        'Unable to update order'
    });

  }

};
