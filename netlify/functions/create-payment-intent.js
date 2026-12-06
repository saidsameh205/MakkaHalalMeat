const { getStripe } = require('./_stripe-payment');
const { json, supabaseFetch, restoreStock, round2, FOOD_TAX_RATE, NONFOOD_TAX_RATE, requireCustomer } = require('./_util');

const {getOffers,priceCart}=require('./_promotion-pricing');

// Release only after size-aware expiry, cancellation and refund restoration are deployed.
const SIZED_CHECKOUT_ENABLED = false;
const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj || {}, key);

const SUBSTITUTION_CHOICES = ['substitute', 'call', 'skip'];

// Runs with no token, because any customer needs to start checkout — but
// it never trusts the browser's math: the *real* per-item prices are looked
// up server-side from Supabase before anything is written, so a tampered
// client total can't under-charge or spoof an order.
//
// It also reserves inventory up front: stock is decremented the moment an
// order is placed (not when payment is captured later), using an
// optimistic-concurrency check so two customers can't both buy the last
// item. If anything fails partway, everything already reserved is rolled
// back. The order starts as "Awaiting Payment" and only becomes "New"
// (visible to the GIF staff app) once Stripe confirms the payment.
exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method Not Allowed' });

  // Keep this endpoint disabled until native verification and recovery are tested.
  if (process.env.MAKKA_NATIVE_PAYMENTS_ENABLED !== 'true') {
    return json(503, { error: 'Native payments are not enabled yet.' });
  }

  let pickupReservedCode=null;
  let stripe = null;
  let intent = null;
  let orderWriteStarted = false;
  const reserved = []; // { id, qty } successfully decremented so far, for rollback

  try {
    const body = JSON.parse(event.body || '{}');
    if (!Array.isArray(body.items) || body.items.length > 100) throw new Error('Invalid cart');
    const items = body.items;
    if (!String(body.name || '').trim() || String(body.phone || '').replace(/\D/g, '').length < 7) throw new Error('Enter your name and phone number.');
    if (!items.length) throw new Error('Your cart is empty');

    const ids = items.map((i) => Number(i.id)).filter(Number.isFinite);
    const qs = `products?id=in.(${ids.join(',')})&select=id,name,price,unit,image,emoji,active,stock,is_food,department,category,sale_price,is_reduced,reduced_price,size_inventory,size_prices`;
    const catalog = await supabaseFetch(qs);
    const byId = Object.fromEntries(catalog.map((p) => [p.id, p]));

    let subtotal = 0, foodSubtotal = 0, nonfoodSubtotal = 0;
    const lineDescriptions = [];
    const orderItems = []; // what we store on the order: a snapshot, so later price/name edits never rewrite history
    const toReserve = new Map();
    const sizedLines = [];
    const pricingLines=[];

    for (const item of items) {
      const p = byId[Number(item.id)];
      if (!p || !p.active) throw new Error('A product in your cart is no longer available.');
      const inventory = p.size_inventory || {};
      const sized = Object.keys(inventory).length > 0;
      const qty = sized ? Number(item.qty) : Math.max(0.25, Math.min(50, Number(item.qty) || 1));
      let size = null;
      let unitPrice = Number(p.price);
      if (sized) {
        if (!SIZED_CHECKOUT_ENABLED) throw new Error('Sized clothing checkout is not available yet.');
        if (String(p.department || '').trim().toLowerCase() !== 'clothing' || p.unit !== 'each') throw new Error('Invalid sized product');
        size = typeof item.size === 'string' ? item.size.trim().toUpperCase() : '';
        if (!size || !own(inventory,size)) throw new Error(`Select a valid size for ${p.name}`);
        if (!Number.isSafeInteger(qty) || qty < 1 || qty > 50) throw new Error(`Invalid quantity for ${p.name}`);
        unitPrice = Number(own(p.size_prices,size) ? p.size_prices[size] : p.price);
      } else if (item.size != null && item.size !== '') {
        throw new Error('This product does not have the selected size.');
      }
      if (!Number.isFinite(unitPrice) || unitPrice <= 0) throw new Error(`Invalid price for ${p.name}`);
      const weighted = /\/lb/i.test(String(p.unit || ''));
      const minWeight = /goat/i.test(String(p.name || '')) ? 0.25 : 1;
      if (weighted && (qty < minWeight || (/goat/i.test(String(p.name || '')) && Math.abs(qty * 4 - Math.round(qty * 4)) > 0.00001))) {
        throw new Error(`Invalid weight for ${p.name}`);
      }
      const instructions = weighted && typeof item.instructions === 'string' ? item.instructions.trim().slice(0, 300) : '';
      const lineTotal = round2(unitPrice * qty);
      if (sized) sizedLines.push({index:orderItems.length, amount:lineTotal});
      else pricingLines.push({...p,qty,orderIndex:orderItems.length});
      // is_food defaults to true (most of this catalog is food) when a product
      // predates the column or was never explicitly set either way.
      const isFood = !sized && p.is_food !== false;
      const taxRate = isFood ? FOOD_TAX_RATE : NONFOOD_TAX_RATE;
      subtotal += lineTotal;
      if (isFood) foodSubtotal += lineTotal; else nonfoodSubtotal += lineTotal;
      lineDescriptions.push(`${qty} x ${p.name}${sized ? ` (Size: ${size})` : ''}`);
      orderItems.push({
        id: p.id,
        qty,
        name: p.name,
        price: unitPrice,
        ...(sized ? {size} : {}),
        unit: p.unit || '',
        image: p.image || '',
        emoji: p.emoji || '',
        pick_status: 'pending',
        instructions,
        tax_rate: taxRate, // snapshotted so a later category change never rewrites this order's tax
      });
      if (sized || p.stock != null) {
        let r = toReserve.get(p.id);
        if (!r) {r={id:p.id,qty:0,currentStock:p.stock,product:p,sizes:Object.create(null),sized};toReserve.set(p.id,r);}
        r.qty += qty;
        if (sized) {
          r.sizes[size]=(r.sizes[size]||0)+qty;
          if (r.sizes[size] > Number(inventory[size])) throw new Error(`Not enough stock for ${p.name}, size ${size}`);
        } else if (r.qty > Number(p.stock)) throw new Error(`Only ${p.stock} of ${p.name} left in stock.`);
      }
    }
    if (subtotal <= 0) throw new Error('No valid priced items in cart');
    subtotal = round2(subtotal);

    // Server-authoritative best offer PER ITEM: department/sale OR promo code, never stacked.
    const rawCode=String(body.promo_code||body.promoCode||'').trim().slice(0,50);
    // Sized products currently use their explicit price with no promotions.
    const priced=pricingLines.length ? priceCart(pricingLines,await getOffers(rawCode),rawCode) : {code:null,discount:0,subtotal:0,lines:[]};
    const discountCode=priced.code;
    const discountAmount=priced.discount;
    subtotal=priced.subtotal;
    foodSubtotal=0; nonfoodSubtotal=0;
    priced.lines.forEach((l,i)=>{
      const amount=round2(l.netCents/100);
      if(l.is_food!==false)foodSubtotal=round2(foodSubtotal+amount);
      else nonfoodSubtotal=round2(nonfoodSubtotal+amount);
      const line=orderItems[pricingLines[i].orderIndex];
      line.discount_amount=round2(l.savingCents/100);
      line.discount_source=l.source;
      line.final_line_total=amount;
    });
    for (const l of sizedLines) {
      subtotal=round2(subtotal+l.amount);
      nonfoodSubtotal=round2(nonfoodSubtotal+l.amount);
      orderItems[l.index].discount_amount=0;
      orderItems[l.index].discount_source=null;
      orderItems[l.index].final_line_total=l.amount;
    }

    // Optional pickup time the customer asked for (blank = as soon as possible).
    let requestedPickup = null;
    if (body.requested_pickup) {
      const t = new Date(body.requested_pickup);
      const minsAhead = (t.getTime() - Date.now()) / 60000;
      if (!Number.isNaN(t.getTime()) && minsAhead > -5 && minsAhead < 60 * 24 * 4) requestedPickup = t.toISOString();
    }
    const substitutionPref = SUBSTITUTION_CHOICES.includes(body.substitution_pref) ? body.substitution_pref : 'call';

    // Guest checkout remains optional. A supplied customer token must pass
    // full account verification (including deactivation and password reset).
    let customerId = null;
    const headers = event.headers || {};
    const custToken = headers['x-customer-token'] || headers['X-Customer-Token'];
    if (custToken) {
      const auth = await requireCustomer({ ...event, headers: { ...headers, 'x-customer-token': custToken } });
      if (!auth.ok) return auth.response;
      customerId = auth.customerId;
    }

    // Atomically reserve pickup capacity, enforced server-side with a PostgreSQL advisory lock.
    const pickupTime=typeof body.requested_pickup==='string'?new Date(body.requested_pickup):null;
    if(!pickupTime||Number.isNaN(pickupTime.getTime()))throw new Error('Please select an available pickup time.');
    const orderCode = 'MHM-' + Date.now().toString(36).toUpperCase() + '-' + require('crypto').randomBytes(3).toString('hex').toUpperCase();
    const claim=await supabaseFetch('rpc/makka_reserve_pickup',{method:'POST',body:JSON.stringify({p_code:orderCode,p_start:pickupTime.toISOString()})});
    if(claim!==true)throw new Error('That pickup slot is full or unavailable. Please select another time.');
    pickupReservedCode=orderCode;

    // Reserve stock one item at a time with an optimistic-concurrency check:
    // the update only applies if stock still matches what we just read, so a
    // simultaneous purchase can't oversell the same item.
    for (const r of toReserve.values()) {
      if (r.sized) {
        const old=r.product.size_inventory;
        const next={...old};
        for(const [size,qty] of Object.entries(r.sizes)) next[size]-=qty;
        const query=`products?id=eq.${r.id}&active=eq.true&size_inventory=eq.${encodeURIComponent(JSON.stringify(old))}&size_prices=eq.${encodeURIComponent(JSON.stringify(r.product.size_prices||{}))}` + (r.product.price==null?'&price=is.null':`&price=eq.${r.product.price}`);
        const rows=await supabaseFetch(query,{method:'PATCH',headers:{Prefer:'return=representation'},body:JSON.stringify({size_inventory:next,stock:Object.values(next).reduce((a,b)=>a+Number(b),0)})});
        if(!rows||!rows.length) throw new Error('Clothing price or inventory changed. Refresh and try again.');
        reserved.push(r);
        continue;
      }
      const rows = await supabaseFetch(`products?id=eq.${r.id}&stock=eq.${r.currentStock}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({ stock: round2(Number(r.currentStock) - r.qty) }),
      });
      if (!rows || !rows.length) {
        throw new Error('Someone just bought the last of one of your items — please refresh and try again.');
      }
      reserved.push({ id: r.id, qty: r.qty });
    }

    const tax = round2(round2(foodSubtotal * FOOD_TAX_RATE) + round2(nonfoodSubtotal * NONFOOD_TAX_RATE));
    const total = round2(subtotal + tax);
    const cents = Math.round(total * 100);


    if (!Number.isSafeInteger(cents) || cents < 50 || cents > 99999999) {
      throw new Error('Invalid payment total.');
    }

    stripe = getStripe();
    intent = await stripe.paymentIntents.create({
      amount: cents,
      currency: 'usd',
      capture_method: 'manual',
      payment_method_types: ['card'],
      description: `Makka Halal Meat pickup order ${orderCode}`,
      metadata: { order_code: orderCode, checkout_source: 'native_ios' },
      ...(body.email ? { receipt_email: String(body.email).trim() } : {})
    }, { idempotencyKey: `native-create-${orderCode}` });
    if (!intent.client_secret) throw new Error('Payment could not be initialized.');

    // Do not expose a client secret until the matching order is saved.
    orderWriteStarted = true;
    await supabaseFetch('orders', {
      method: 'POST',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({
        order_code: orderCode,
        customer_name: String(body.name || '').slice(0, 200),
        customer_phone: String(body.phone || '').slice(0, 40),
        items: orderItems,
        subtotal,
        tax,
        total,
        ...(discountAmount>0 ? { discount_amount: discountAmount } : {}),
        ...(discountCode ? { discount_code: discountCode } : {}),
        ...(customerId ? { customer_id: customerId } : {}),
        stripe_session_id: intent.id,
        status: 'Awaiting Payment',
        payment_status: 'unpaid',
        requested_pickup: pickupTime.toISOString(),
        substitution_pref: substitutionPref,
        notes: lineDescriptions.join(', ').slice(0, 2000),
      }),
    });

    return json(200, {
      id: intent.id,
      clientSecret: intent.client_secret,
      amountTotal: cents
    });
  } catch (err) {
    // Never log the Stripe error object (it may contain payment secrets).
    console.error('create-payment-intent failed', err.code || err.name || 'Error', pickupReservedCode);
    // A database write may have succeeded even when the response timed out.
    // Leave any possibly committed order for reconciliation instead of
    // returning stock twice. No client secret was returned on this path.
    if (orderWriteStarted) {
      return json(503, { error: 'Payment setup could not be confirmed. Contact the store before retrying.' });
    }
    if (intent && stripe) {
      try {
        const canceled = await stripe.paymentIntents.cancel(intent.id);
        if (canceled.status !== 'canceled') throw new Error('Cancellation not confirmed');
      } catch (e) {
        console.error('native payment cleanup requires review', pickupReservedCode, intent.id);
        return json(503, { error: 'Payment setup requires store review before retrying.' });
      }
    }
    if(pickupReservedCode){try{await supabaseFetch('rpc/makka_pickup_release',{method:'POST',body:JSON.stringify({p_code:pickupReservedCode})});}catch(e){console.error('pickup rollback',e);}}
    // Give back any inventory we already reserved for this failed attempt.
    for (const r of reserved) {
      try {
        if (r.sized) await restoreSizedReservation(r);
        else await restoreStock(r.id, r.qty);
      } catch (e2) {
        console.error('create-payment-intent rollback failed', r.id, e2.message);
      }
    }
    return json(500, { error: 'Unable to start payment. Check your cart or contact the store.' });
  }
};

// Rollback for failed checkout creation only. Order lifecycle restoration must
// be implemented separately and be idempotent before enabling sized checkout.
async function restoreSizedReservation(r) {
  for(let attempt=0;attempt<5;attempt++) {
    const rows=await supabaseFetch(`products?id=eq.${r.id}&select=size_inventory`);
    if(!rows?.length) throw new Error('Product missing during stock restoration');
    const old=rows[0].size_inventory||{};
    const next={...old};
    for(const [size,qty] of Object.entries(r.sizes)) {
      if(!own(old,size)) throw new Error('Size removed during stock restoration');
      next[size]=Number(old[size])+qty;
    }
    const changed=await supabaseFetch(`products?id=eq.${r.id}&size_inventory=eq.${encodeURIComponent(JSON.stringify(old))}`,{method:'PATCH',headers:{Prefer:'return=representation'},body:JSON.stringify({size_inventory:next,stock:Object.values(next).reduce((a,b)=>a+Number(b),0)})});
    if(changed?.length) return;
  }
  throw new Error('Size stock restoration conflict');
}
