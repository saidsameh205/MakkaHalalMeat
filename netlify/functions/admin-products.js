
const { json, requireAdmin, supabaseFetch } = require('./_util');

exports.handler = async (event) => {
  const auth = requireAdmin(event);
  if (!auth.ok) return auth.response;

  try {
    if (event.httpMethod === 'GET') {
      const rows = await supabaseFetch(
        'products?select=*&order=department.asc,category.asc,name.asc'
      );
      return json(200, rows);
    }

    if (event.httpMethod === 'POST') {
      const b = JSON.parse(event.body || '{}');
      const product = sanitizeProduct(b);

      if (!product.name || !product.department) {
        throw new Error('name and department are required');
      }

      validateSizeInventory(product);

      const rows = await supabaseFetch('products', {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify(product),
      });

      return json(201, rows[0]);
    }

    if (event.httpMethod === 'PATCH') {
      const b = JSON.parse(event.body || '{}');
      const id = Number(b.id);

      if (!Number.isSafeInteger(id) || id <= 0) {
        return json(400, { error: 'Valid product ID required' });
      }

      const existing = await supabaseFetch(
        `products?id=eq.${id}&select=*`
      );

      if (!existing || !existing.length) {
        return json(404, { error: 'Product not found' });
      }

      const product = sanitizeProduct(b);
      delete product.id;

      const merged = { ...existing[0], ...product };

      validateSizeInventory(merged);

      if (Object.keys(merged.size_inventory || {}).length) {
        product.stock = merged.stock;
      }

      product.updated_at = new Date().toISOString();

      const rows = await supabaseFetch(
        `products?id=eq.${id}`, {
          method: 'PATCH',
          headers: { Prefer: 'return=representation' },
          body: JSON.stringify(product),
        }
      );

      return json(200, rows[0]);
    }

    if (event.httpMethod === 'DELETE') {
      const b = JSON.parse(event.body || '{}');
      const id = Number(b.id);

      if (!Number.isSafeInteger(id) || id <= 0) {
        return json(400, { error: 'Valid product ID required' });
      }

      const rows = await supabaseFetch(
        `products?id=eq.${id}&select=id`, {
          method: 'DELETE',
          headers: { Prefer: 'return=representation' },
        }
      );

      if (!rows || !rows.length) {
        return json(404, { error: 'Product not found' });
      }

      return json(200, {
        ok: true,
        deleted: true,
        id
      });
    }

    return json(405, {
      error: 'Method Not Allowed'
    });

  } catch (e) {
    console.error('admin-products', e);

    return json(400, {
      error: e.message || 'Unable to complete this action'
    });
  }
};

function normalizeSize(rawSize) {
  const size = String(rawSize).trim().toUpperCase();

  if (
    !size ||
    size.length > 40 ||
    ['__PROTO__', 'CONSTRUCTOR', 'PROTOTYPE'].includes(size)
  ) {
    throw new Error('Invalid clothing size');
  }

  return size;
}

function sanitizeSizeInventory(value) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value)
  ) {
    throw new Error('Invalid size inventory');
  }

  const result = Object.create(null);
  const entries = Object.entries(value);

  if (entries.length > 100) {
    throw new Error('Maximum 100 sizes per product');
  }

  for (const [rawSize, stock] of entries) {
    const size = normalizeSize(rawSize);

    if (Object.prototype.hasOwnProperty.call(result, size)) {
      throw new Error('Duplicate clothing size');
    }

    if (
      !Number.isSafeInteger(stock) ||
      stock < 0 ||
      stock > 1000000
    ) {
      throw new Error('Invalid inventory quantity');
    }

    result[size] = stock;
  }

  return result;
}

function sanitizeSizePrices(value) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value)
  ) {
    throw new Error('Invalid size prices');
  }

  const result = Object.create(null);
  const entries = Object.entries(value);

  if (entries.length > 100) {
    throw new Error('Maximum 100 size prices per product');
  }

  for (const [rawSize, rawPrice] of entries) {
    const size = normalizeSize(rawSize);

    if (Object.prototype.hasOwnProperty.call(result, size)) {
      throw new Error('Duplicate clothing size price');
    }

    if (
      typeof rawPrice !== 'number' ||
      !Number.isFinite(rawPrice) ||
      rawPrice < 0.01 ||
      rawPrice > 1000000
    ) {
      throw new Error('Invalid price for size ' + size);
    }

    result[size] = Math.round(rawPrice * 100) / 100;
  }

  return result;
}

function validateSizeInventory(product) {
  const sizes = sanitizeSizeInventory(
    product.size_inventory ?? {}
  );

  const prices = sanitizeSizePrices(
    product.size_prices ?? {}
  );

  const keys = Object.keys(sizes);

  for (const size of Object.keys(prices)) {
    if (!Object.prototype.hasOwnProperty.call(sizes, size)) {
      throw new Error(
        'Price assigned to unknown size: ' + size
      );
    }
  }

  if (!keys.length) return;

  const department = String(
    product.department || ''
  ).trim().toLowerCase();

  if (department !== 'clothing') {
    throw new Error(
      'Size inventory is only available for clothing'
    );
  }

  if (product.unit !== 'each') {
    throw new Error(
      'Clothing with sizes must be sold by each'
    );
  }

  if (product.active !== false) {
    throw new Error(
      'Keep sized products inactive until size-aware checkout is deployed'
    );
  }

  for (const size of keys) {
    if (!Object.prototype.hasOwnProperty.call(prices, size)) {
      const basePrice = Number(product.price);

      if (
        !Number.isFinite(basePrice) ||
        basePrice < 0.01 ||
        basePrice > 1000000
      ) {
        throw new Error(
          'Enter a valid default price for size ' + size
        );
      }
    }
  }

  product.stock = Object.values(sizes).reduce(
    (total, quantity) => total + quantity, 0
  );
}

function sanitizeProduct(b) {
  const out = {};

  if (b.id !== undefined)
    out.id = Number(b.id);

  if (b.name !== undefined)
    out.name = String(b.name).slice(0, 200);

  if (b.department !== undefined)
    out.department = String(b.department).slice(0, 50);

  if (b.category !== undefined)
    out.category = String(b.category).slice(0, 100);

  if (b.subcategory !== undefined)
    out.subcategory = String(b.subcategory).slice(0, 100);

  if (b.description !== undefined)
    out.description = String(b.description).slice(0, 1000);

  if (b.is_food !== undefined)
    out.is_food = !!b.is_food;

  if (b.media !== undefined) {
    const items = Array.isArray(b.media)
      ? b.media.slice(0, 10).map(m => ({
          url: String(m.url || '').slice(0, 500),
          type: m.type === 'video' ? 'video' : 'image',
          cover: !!m.cover,
        }))
      : [];

    out.media = items;

    const cover = items.find(m => m.cover) || items[0];

    if (cover) out.image = cover.url;
  }

  if (b.price !== undefined)
    out.price = b.price === null || b.price === ''
      ? null : Number(b.price);

  if (b.unit !== undefined)
    out.unit = String(b.unit).slice(0, 20);

  if (b.image !== undefined)
    out.image = String(b.image).slice(0, 500);

  if (b.emoji !== undefined)
    out.emoji = String(b.emoji).slice(0, 10);

  if (b.brand !== undefined)
    out.brand = String(b.brand).slice(0, 100);

  if (b.active !== undefined)
    out.active = !!b.active;

  if (b.featured !== undefined)
    out.featured = !!b.featured;

  if (b.sort_order !== undefined)
    out.sort_order = Number(b.sort_order) || 0;

  if (b.stock !== undefined)
    out.stock = b.stock === null || b.stock === ''
      ? null : Number(b.stock);

  if (b.size_inventory !== undefined) {
    out.size_inventory = sanitizeSizeInventory(
      b.size_inventory
    );
  }

  if (b.size_prices !== undefined) {
    out.size_prices = sanitizeSizePrices(
      b.size_prices
    );
  }

  return out;
}
