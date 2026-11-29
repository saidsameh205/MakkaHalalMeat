const {
  json,
  requireStaff,
  supabaseFetch,
  computeAdjusted,
  appendEvent
} = require('./_util');

const {
  shapeOrders,
  ORDER_COLUMNS
} = require('./_staff');

const EDITABLE = [
  'New',
  'Preparing',
  'Ready for Pickup',
  'Paid - Preparing'
];

const STAFF_STATUSES = [
  'Preparing',
  'Ready for Pickup',
  'Completed'
];

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

function fail(message, status = 400) {
  return Object.assign(
    new Error(message),
    { status }
  );
}

function assertNotOnHold(order) {
  if (order.cancel_request_status === 'pending') {
    throw fail(
      'The customer asked to cancel this order. Picking is paused until the store admin confirms or denies the request.',
      409
    );
  }
}

async function loadOrder(id) {
  const rows = await supabaseFetch(
    `orders?id=eq.${id}&select=id,items,status,updated_at,cancel_request_status,events`
  );

  return rows && rows[0];
}

async function patchWithRetry(id, buildPatch) {

  for (let attempt = 0; attempt < 4; attempt++) {

    const order = await loadOrder(id);

    if (!order) {
      throw fail('Order not found', 404);
    }

    const patch = buildPatch(order);

    patch.updated_at = new Date().toISOString();

    const rows = await supabaseFetch(
      `orders?id=eq.${id}&updated_at=eq.${encodeURIComponent(order.updated_at)}`,
      {
        method: 'PATCH',
        headers: {
          Prefer: 'return=representation'
        },
        body: JSON.stringify(patch)
      }
    );

    if (rows && rows.length) {
      return {
        before: order,
        after: rows[0]
      };
    }
  }

  throw fail(
    'Someone else just edited this order — please try again.',
    409
  );
}

async function markSoldOut(id, size) {

  for (let attempt = 0; attempt < 5; attempt++) {

    const rows = await supabaseFetch(
      `products?id=eq.${id}&select=id,stock,size_inventory`
    );

    const product = rows && rows[0];

    if (!product) {
      throw fail('Product not found', 404);
    }

    const inventory = product.size_inventory || {};
    const sized = Object.keys(inventory).length > 0;

    let query = `products?id=eq.${id}`;
    let patch;

    if (sized) {

      if (
        !size ||
        !Object.prototype.hasOwnProperty.call(
          inventory, size
        )
      ) {
        throw fail('Invalid clothing size');
      }

      const next = {
        ...inventory,
        [size]: 0
      };

      query +=
        `&size_inventory=eq.${encodeURIComponent(JSON.stringify(inventory))}`;

      patch = {
        size_inventory: next,
        stock: Object.values(next).reduce(
          (sum, qty) => sum + Number(qty),
          0
        )
      };

    } else {

      if (size) {
        throw fail('Clothing size no longer exists');
      }

      query +=
        '&size_inventory=eq.' +
        encodeURIComponent('{}');

      query += product.stock == null
        ? '&stock=is.null'
        : `&stock=eq.${product.stock}`;

      patch = { stock: 0 };
    }

    patch.updated_at = new Date().toISOString();

    const changed = await supabaseFetch(
      query,
      {
        method: 'PATCH',
        headers: {
          Prefer: 'return=representation'
        },
        body: JSON.stringify(patch)
      }
    );

    if (changed && changed.length) {
      return;
    }
  }

  throw fail('Inventory changed. Please retry.', 409);
}

exports.handler = async (event) => {

  if (event.httpMethod !== 'POST') {
    return json(405, {
      error: 'Method Not Allowed'
    });
  }

  const auth = await requireStaff(event);

  if (!auth.ok) return auth.response;

  try {

    const b = JSON.parse(event.body || '{}');
    const id = Number(b.id);

    if (!Number.isSafeInteger(id) || id <= 0) {
      throw fail('Invalid order id');
    }

    const op = String(b.op || '');
    let soldOutProduct = null;
    let inventoryWarning = null;

    if (op === 'item') {

      const action = String(b.action || '');
      const index = Number(b.index);

      await patchWithRetry(id, (order) => {

        soldOutProduct = null;

        assertNotOnHold(order);

        if (!EDITABLE.includes(order.status)) {
          throw fail(
            `This order is ${order.status} and can't be edited.`
          );
        }

        const items = Array.isArray(order.items)
          ? order.items.map(x => ({ ...x }))
          : [];

        if (
          !Number.isInteger(index) ||
          index < 0 ||
          index >= items.length
        ) {
          throw fail('Item not found on this order');
        }

        const item = items[index];

        const size =
          typeof item.size === 'string'
            ? item.size.trim()
            : '';

        const sized = Boolean(size);

        const label = sized
          ? `${item.name} (Size: ${size})`
          : item.name;

        if (action === 'picked') {

          const q =
            b.picked_qty !== undefined &&
            b.picked_qty !== null &&
            b.picked_qty !== ''
              ? num(b.picked_qty)
              : Number(item.qty);

          if (!(q > 0) || q > 500) {
            throw fail(
              'Enter the picked amount (more than 0).'
            );
          }

          if (
            sized &&
            (
              !Number.isSafeInteger(q) ||
              q !== Number(item.qty)
            )
          ) {
            throw fail(
              'Pick the exact ordered clothing quantity. Contact the admin if fewer items are available.'
            );
          }

          item.pick_status = 'picked';

          item.picked_qty =
            Math.round(q * 100) / 100;

          delete item.substitute;

        } else if (action === 'unavailable') {

          item.pick_status = 'unavailable';

          delete item.picked_qty;
          delete item.substitute;

          if (b.mark_sold_out) {

            // Sized inventory remains reserved until
            // cancellation or final fulfillment is settled.
            // Avoid conflicting inventory corrections.
            if (sized) {
              throw fail(
                'Mark this item unavailable without selecting sold out. The admin must review clothing stock separately.'
              );
            }

            soldOutProduct = {
              id: Number(item.id),
              size: null
            };
          }

        } else if (action === 'substitute') {

          if (sized) {
            throw fail(
              'Clothing substitutions are not supported yet.'
            );
          }

          const s = b.substitute || {};
          const sq = num(s.qty);
          const sp = num(s.price);

          if (
            !s.name ||
            !(sq > 0) ||
            !(sp >= 0)
          ) {
            throw fail(
              'Choose a substitute item and amount.'
            );
          }

          item.pick_status = 'substituted';

          delete item.picked_qty;

          item.substitute = {
            product_id: s.product_id
              ? Number(s.product_id)
              : null,
            name: String(s.name).slice(0, 200),
            qty: Math.round(sq * 100) / 100,
            price: sp,
            unit: String(s.unit || '').slice(0, 20)
          };

          if (b.mark_sold_out) {
            soldOutProduct = {
              id: Number(item.id),
              size: null
            };
          }

        } else if (action === 'reset') {

          item.pick_status = 'pending';

          delete item.picked_qty;
          delete item.substitute;

        } else {

          throw fail('Unknown item action');

        }

        if (b.note !== undefined) {
          item.note = String(b.note).slice(0, 200);
        }

        const patch = {
          items,
          ...computeAdjusted(items)
        };

        if (order.status === 'New') {
          patch.status = 'Preparing';
        }

        const lb = /lb/i.test(item.unit || '')
          ? ' lb'
          : '';

        const what =
          action === 'picked'
            ? `Picked ${label} ${item.picked_qty}${lb}`
            : action === 'unavailable'
              ? `Marked ${label} unavailable`
              : action === 'substitute'
                ? `Substituted ${label} → ${item.substitute.name}`
                : `Undid ${label}`;

        patch.events = appendEvent(
          order.events,
          auth.staffName,
          what
        );

        return patch;
      });

      if (soldOutProduct) {
        try {

          await markSoldOut(
            soldOutProduct.id,
            soldOutProduct.size
          );

        } catch (e) {

          console.error(
            'staff-update-order: could not mark sold out',
            e
          );

          inventoryWarning =
            'Item updated, but inventory could not be marked sold out. Contact the admin.';
        }
      }

    } else if (op === 'status') {

      const status = String(b.status || '');

      if (!STAFF_STATUSES.includes(status)) {
        throw fail('Invalid status');
      }

      await patchWithRetry(id, (order) => {

        assertNotOnHold(order);

        if (
          !EDITABLE.includes(order.status) &&
          order.status !== 'Completed'
        ) {
          throw fail(
            `This order is ${order.status} and can't be changed here.`
          );
        }

        if (order.status === 'Completed') {
          throw fail(
            'A completed order cannot be reopened here.',
            409
          );
        }

        const items = Array.isArray(order.items)
          ? order.items
          : [];

        if (
          status === 'Ready for Pickup' ||
          status === 'Completed'
        ) {

          const pending = items.filter(
            it =>
              !it.pick_status ||
              it.pick_status === 'pending'
          ).length;

          if (pending) {
            throw fail(
              `${pending} item${pending === 1 ? '' : 's'} still need to be picked, substituted, or marked unavailable.`
            );
          }

          const unresolvedSized = items.some(
            it =>
              it.size &&
              (
                it.pick_status !== 'picked' ||
                Number(it.picked_qty) !== Number(it.qty)
              )
          );

          if (unresolvedSized) {
            throw fail(
              'A clothing item requires admin review before this order can be completed.',
              409
            );
          }
        }

        if (
          status === 'Completed' &&
          order.status !== 'Ready for Pickup'
        ) {
          throw fail(
            'Mark the order Ready for Pickup first.'
          );
        }

        const what =
          status === 'Preparing'
            ? 'Started picking'
            : status === 'Ready for Pickup'
              ? 'Marked ready for pickup'
              : 'Handed to customer';

        return {
          status,
          ...computeAdjusted(items),
          events: appendEvent(
            order.events,
            auth.staffName,
            what
          )
        };
      });

    } else if (op === 'notes') {

      await patchWithRetry(id, (order) => ({
        staff_notes: String(
          b.staff_notes || ''
        ).slice(0, 1000),

        events: appendEvent(
          order.events,
          auth.staffName,
          'Updated the team notes'
        )
      }));

    } else {

      throw fail('Unknown operation');

    }

    const rows = await supabaseFetch(
      `orders?id=eq.${id}&select=${ORDER_COLUMNS}`
    );

    const [order] = await shapeOrders(rows || []);

    return json(200, {
      ok: true,
      order,
      ...(inventoryWarning
        ? { warning: inventoryWarning }
        : {})
    });

  } catch (e) {

    console.error('staff-update-order', e);

    return json(e.status || 400, {
      error: e.message ||
        'Unable to update order'
    });
  }
};
