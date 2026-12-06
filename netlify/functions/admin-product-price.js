const {json, requireAdmin, supabaseFetch} = require('./_util');
exports.handler = async (event) => {
  const auth = requireAdmin(event);
  if (!auth.ok) return auth.response;
  if (event.httpMethod !== 'PATCH') return json(405,{error:'Method not allowed'});
  try {
    const b=JSON.parse(event.body||'{}');
    const id=Number(b.id), price=Number(b.price), expected=Number(b.expected_price);
    if (!Number.isSafeInteger(id)||id<=0||!Number.isFinite(price)||price<=0||price>100000||Math.abs(price*100-Math.round(price*100))>0.00001||!Number.isFinite(expected)||expected<=0||typeof b.show_price_reduction!=='boolean'||typeof b.show_in_deals!=='boolean') return json(400,{error:'Invalid price or display settings'});
    const rows=await supabaseFetch(`products?id=eq.${id}&select=*`);
    const p=rows?.[0]; if(!p)return json(404,{error:'Product not found'});
    if(Number(p.price)!==expected)return json(409,{error:'Price changed. Reload the product and try again.'});
    if(price>expected)return json(400,{error:'Use the normal editor to increase prices.'});
    const sized=Object.keys(p.size_inventory||{}).length>0;
    if(sized && (price!==expected||b.show_price_reduction))return json(400,{error:'Use the existing size-price editor for clothing. You can still choose Deals placement.'});
    if(price<expected && (p.sale_price!=null || p.is_reduced===true || p.reduced_price!=null))return json(400,{error:'Clear existing sale/reduced pricing first to avoid overlapping discounts.'});
    const patch={price,reference_price:price<expected?expected:(p.reference_price??null),show_price_reduction:b.show_price_reduction,show_in_deals:b.show_in_deals};
    let filter=`products?id=eq.${id}&price=eq.${expected}`;
    for(const k of ['sale_price','reduced_price','is_reduced','reference_price','show_price_reduction','show_in_deals'])filter+=`&${k}=${p[k]==null?'is.null':'eq.'+encodeURIComponent(p[k])}`;
    const updated=await supabaseFetch(filter,{method:'PATCH',headers:{Prefer:'return=representation'},body:JSON.stringify(patch)});
    if(!updated?.length)return json(409,{error:'Product changed; reload and try again.'});
    return json(200,updated[0]);
  } catch(e) { console.error('admin-product-price',e);return json(400,{error:'Unable to update price. Verify migration and product settings.'}); }
};
