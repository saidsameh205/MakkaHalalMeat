const { json, supabaseFetch } = require('./_util');
const { getOffers, priceCart } = require('./_promotion-pricing');

exports.handler = async event => {
  if (event.httpMethod !== 'POST') {
    return json(405, { error: 'Method Not Allowed' });
  }

  try {
    const b = JSON.parse(event.body || '{}');
    const items = Array.isArray(b.items)
      ? b.items.slice(0, 100)
      : [];

    if (!items.length) {
      return json(400, { error: 'Cart is empty' });
    }

    const ids = items.map(i => Number(i.id))
      .filter(Number.isSafeInteger);

    if (!ids.length) {
      return json(400, { error: 'Invalid cart' });
    }

    const products = await supabaseFetch(
      `products?id=in.(${ids.join(',')})&select=id,price,active,department,category,sale_price,is_reduced,reduced_price,is_food,size_inventory,size_prices`
    );

    const byId = new Map(
      products.map(p => [Number(p.id), p])
    );

    const regular = [];
    const sized = [];

    items.forEach((i, index) => {
      const p = byId.get(Number(i.id));
      const qty = Number(i.qty);

      if (
        !p || !p.active ||
        !Number.isFinite(qty) ||
        qty <= 0 || qty > 50
      ) {
        throw new Error('Invalid cart item');
      }

      const inventory = p.size_inventory || {};

      if (Object.keys(inventory).length) {
        const size = String(i.size || '')
          .trim().toUpperCase();

        if (
          !Object.prototype.hasOwnProperty.call(
            inventory, size
          )
        ) {
          throw new Error('Select a valid clothing size');
        }

        if (!Number.isSafeInteger(qty)) {
          throw new Error('Invalid clothing quantity');
        }

        const prices = p.size_prices || {};

        const price = Number(
          Object.prototype.hasOwnProperty.call(
            prices, size
          ) ? prices[size] : p.price
        );

        if (!Number.isFinite(price) || price <= 0) {
          throw new Error('Invalid clothing price');
        }

        const total = Math.round(price * qty * 100) / 100;

        sized.push({
          index,
          id: p.id,
          size,
          discount: 0,
          net: total,
          source: 'none'
        });

      } else {
        if (i.size) {
          throw new Error('Invalid product size');
        }

        regular.push({ ...p, qty, index });
      }
    });

    const code = String(b.code || '')
      .trim().slice(0, 50);

    const priced = regular.length
      ? priceCart(regular, await getOffers(code), code)
      : {
          subtotal: 0,
          gross: 0,
          discount: 0,
          code: null,
          lines: []
        };

    const clothingTotal = sized.reduce(
      (sum, line) => sum + line.net, 0
    );

    const resultItems = [
      ...priced.lines.map(l => ({
        index: l.index,
        id: l.id,
        discount: l.savingCents / 100,
        net: l.netCents / 100,
        source: l.source
      })),
      ...sized
    ].sort((a, b) => a.index - b.index);

    return json(200, {
      subtotal: Math.round(
        (priced.subtotal + clothingTotal) * 100
      ) / 100,
      gross: Math.round(
        (priced.gross + clothingTotal) * 100
      ) / 100,
      discount: priced.discount,
      code: priced.code,
      items: resultItems
    });

  } catch (e) {
    console.error('preview-promotion', e);

    return json(400, {
      error: e.message || 'Cannot calculate promotions'
    });
  }
};
