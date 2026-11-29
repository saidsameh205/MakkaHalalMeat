
const {
  json,
  requireAdmin,
  supabaseFetch
} = require('./_util');

exports.handler = async event => {

  const auth = requireAdmin(event);
  if (!auth.ok) return auth.response;

  if (event.httpMethod !== 'PATCH') {
    return json(405, {
      error: 'Method Not Allowed'
    });
  }

  try {

    const b = JSON.parse(event.body || '{}');
    const id = Number(b.id);

    if (!Number.isSafeInteger(id) || id <= 0) {
      return json(400, {
        error: 'Invalid order id'
      });
    }

    if (!['Ready for Pickup', 'Completed'].includes(b.status)) {
      return json(400, {
        error: 'Unsupported order status'
      });
    }

    const rows = await supabaseFetch(
      `orders?id=eq.${id}&select=id,status,items,payment_status,cancel_request_status,updated_at`
    );

    const order = rows && rows[0];

    if (!order) {
      return json(404, {
        error: 'Order not found'
      });
    }

    if (order.cancel_request_status === 'pending') {
      return json(409, {
        error: 'Resolve the cancellation request first.'
      });
    }

    if (
      ![
        'New',
        'Preparing',
        'Paid - Preparing',
        'Ready for Pickup',
        'Completed'
      ].includes(order.status)
    ) {
      return json(409, {
        error: 'This order cannot be advanced.'
      });
    }

    if (
      order.status === 'Completed' &&
      b.status !== 'Completed'
    ) {
      return json(409, {
        error: 'Completed orders cannot be reopened.'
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

    if (sizedItems.length) {

      const unresolved = sizedItems.some(
        item =>
          item.pick_status !== 'picked' ||
          !Number.isSafeInteger(Number(item.qty)) ||
          Number(item.qty) <= 0 ||
          Number(item.picked_qty) !== Number(item.qty)
      );

      if (unresolved) {
        return json(409, {
          error: 'Verify all clothing sizes and quantities before advancing this order.'
        });
      }

      const pending = items.some(
        item =>
          !item.pick_status ||
          item.pick_status === 'pending'
      );

      if (pending) {
        return json(409, {
          error: 'Finish picking all order items first.'
        });
      }

      if (
        b.status === 'Completed' &&
        order.status !== 'Completed'
      ) {

        if (order.status !== 'Ready for Pickup') {
          return json(409, {
            error: 'Mark the order Ready for Pickup first.'
          });
        }

        if (order.payment_status !== 'captured') {
          return json(409, {
            error: 'Capture the payment before completing this clothing order.'
          });
        }
      }
    }

    const versionFilter = order.updated_at == null
      ? '&updated_at=is.null'
      : `&updated_at=eq.${encodeURIComponent(order.updated_at)}`;

    const changed = await supabaseFetch(
      `orders?id=eq.${id}${versionFilter}&status=eq.${encodeURIComponent(order.status)}`,
      {
        method: 'PATCH',
        headers: {
          Prefer: 'return=representation'
        },
        body: JSON.stringify({
          status: b.status,
          updated_at: new Date().toISOString()
        })
      }
    );

    if (!changed || !changed.length) {
      return json(409, {
        error: 'Order changed. Refresh and try again.'
      });
    }

    return json(200, changed[0]);

  } catch (e) {

    console.error('admin-order-status', e);

    return json(400, {
      error: e.message || 'Unable to update order'
    });

  }

};
