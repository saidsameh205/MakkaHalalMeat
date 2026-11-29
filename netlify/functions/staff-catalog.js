
const {
  json,
  requireStaff,
  supabaseFetch
} = require('./_util');

exports.handler = async (event) => {

  if (event.httpMethod !== 'GET') {
    return json(405, {
      error: 'Method Not Allowed'
    });
  }

  const auth = await requireStaff(event);

  if (!auth.ok) return auth.response;

  try {

    const rows = await supabaseFetch(
      'products?select=id,name,price,unit,stock,image,emoji,department,category,size_inventory,size_prices&active=eq.true&price=not.is.null&order=name.asc&limit=1000'
    );

    // Sized clothing requires explicit size selection.
    // Exclude it from ordinary staff substitutions.

    const products = (rows || []).filter(
      product =>
        Object.keys(
          product.size_inventory || {}
        ).length === 0
    );

    return json(200, products);

  } catch (e) {

    console.error('staff-catalog', e);

    return json(500, {
      error: 'Unable to load products'
    });

  }

};
