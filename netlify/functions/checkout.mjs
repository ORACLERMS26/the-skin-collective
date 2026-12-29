// The Skin Collective: online shop checkout through Square.
//
// POST /api/checkout  { items: [[productId, qty], ...], ful: "pickup" | "ship", name, email, phone }
//   → { url }  (Square's secure checkout page for exactly those products)
// GET  /api/checkout  → { ready, mode }   (add ?check=1 to test the Square key)
//
// Prices always come from the website's own data/shop.json, never from the browser.
//
// Netlify environment variables (Project configuration → Environment variables):
//   SQUARE_ACCESS_TOKEN  required. Production access token from developer.squareup.com
//   SQUARE_LOCATION_ID   optional. Square location to record sales under (default: first active location)
//   SQUARE_ENV           optional. "sandbox" to test with a Square sandbox token

const SQUARE_VERSION = '2025-01-23';
const TAX = { uid: 'hst', name: 'HST', percentage: '13', scope: 'ORDER', type: 'ADDITIVE' };
const MAX_LINES = 30, MAX_QTY = 20;

const env = k => (process.env[k] || '').trim();
const mode = () => (env('SQUARE_ENV').toLowerCase() === 'sandbox' ? 'sandbox' : 'production');
const api = () => (mode() === 'sandbox' ? 'https://connect.squareupsandbox.com' : 'https://connect.squareup.com');
const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
});
const txt = v => (v == null ? '' : String(v).trim());
const isEmail = v => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);

// "$1,050.00", "54", "$54" → cents; anything else (e.g. "Ask in clinic") → null
export function cents(v) {
  const t = txt(v), m = t.replace(/[$,\s]/g, '');
  if (!/^\$?\s*[\d,]+(\.\d{1,2})?$/.test(t) || !/^\d+(\.\d{1,2})?$/.test(m)) return null;
  const c = Math.round(Number(m) * 100);
  return c > 0 ? c : null;
}

async function square(path, init) {
  const r = await fetch(api() + path, {
    ...init,
    headers: {
      'Square-Version': SQUARE_VERSION,
      Authorization: 'Bearer ' + env('SQUARE_ACCESS_TOKEN'),
      'Content-Type': 'application/json'
    }
  });
  let body = {};
  try { body = await r.json(); } catch (e) {}
  if (!r.ok) {
    const err = new Error((body.errors && body.errors[0] && (body.errors[0].detail || body.errors[0].code)) || 'HTTP ' + r.status);
    err.status = r.status; err.square = body.errors;
    throw err;
  }
  return body;
}

let cachedLocation = null;
async function location() {
  if (env('SQUARE_LOCATION_ID')) return { id: env('SQUARE_LOCATION_ID'), name: '' };
  if (cachedLocation) return cachedLocation;
  const { locations = [] } = await square('/v2/locations', { method: 'GET' });
  const active = locations.filter(l => l.status === 'ACTIVE');
  const loc = active.find(l => l.country === 'CA') || active[0];
  if (!loc) throw Object.assign(new Error('No active Square location'), { status: 400 });
  cachedLocation = { id: loc.id, name: loc.name || '' };
  return cachedLocation;
}

async function siteJSON(base, path) {
  const r = await fetch(base + '/' + path + '?v=' + Date.now(), { cache: 'no-store' });
  if (!r.ok) throw new Error('Could not read ' + path);
  return r.json();
}

export default async (req) => {
  const ready = !!env('SQUARE_ACCESS_TOKEN');
  const reqUrl = new URL(req.url);
  const base = (env('URL') || reqUrl.origin).replace(/\/+$/, '');

  if (req.method === 'GET') {
    if (!ready || !reqUrl.searchParams.has('check')) return json({ ready, mode: ready ? mode() : 'off' });
    try { const loc = await location(); return json({ ready: true, mode: mode(), location: loc.name || loc.id }); }
    catch (e) { return json({ ready: false, mode: mode(), error: e.status === 401 ? 'The Square key was refused.' : e.message }); }
  }
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  if (!ready) return json({ error: 'not_ready', message: 'Online payments aren’t set up yet.' }, 503);

  let body;
  try { body = await req.json(); } catch (e) { return json({ error: 'bad_request' }, 400); }
  const name = txt(body.name).slice(0, 80), email = txt(body.email).slice(0, 120), phone = txt(body.phone).slice(0, 30);
  const ful = body.ful === 'ship' ? 'ship' : 'pickup';
  if (!name || !isEmail(email)) return json({ error: 'bad_request', message: 'Please add your name and a valid email.' }, 400);
  if (!Array.isArray(body.items) || !body.items.length || body.items.length > MAX_LINES) return json({ error: 'empty', message: 'Your bag is empty.' }, 400);

  let shop, settings;
  try { [shop, settings] = await Promise.all([siteJSON(base, 'data/shop.json'), siteJSON(base, 'data/settings.json').catch(() => ({}))]); }
  catch (e) { console.error(e); return json({ error: 'shop_unavailable', message: 'The shop couldn’t be loaded. Please try again.' }, 502); }
  const opts = shop.settings || {}, products = Array.isArray(shop.products) ? shop.products : [];
  const pickupOn = opts.pickup !== false, shipOn = opts.shipping === true;
  if ((ful === 'pickup' && !pickupOn) || (ful === 'ship' && !shipOn)) return json({ error: 'fulfillment', message: 'That delivery option isn’t available.' }, 400);

  const lines = [], seen = new Set();
  let subtotal = 0;
  for (const it of body.items) {
    const id = txt(Array.isArray(it) ? it[0] : it && it.id), qty = Number(Array.isArray(it) ? it[1] : it && it.qty);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const p = products.find(x => txt(x.id) === id);
    const price = p && p.show !== false && p.online !== false ? cents(p.price) : null;
    if (!price) return json({ error: 'unavailable', id, message: (p ? txt(p.name) : 'A product in your bag') + ' isn’t available online right now.' }, 409);
    if (!Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) return json({ error: 'qty', message: 'Please check the quantities in your bag.' }, 400);
    subtotal += price * qty;
    lines.push({
      name: [txt(p.brand), txt(p.name)].filter(Boolean).join(' ').slice(0, 500) || 'Product',
      ...(txt(p.size) ? { variation_name: txt(p.size).slice(0, 255) } : {}),
      quantity: String(qty),
      base_price_money: { amount: price, currency: 'CAD' }
    });
  }
  if (!lines.length) return json({ error: 'empty', message: 'Your bag is empty.' }, 400);

  try {
    const loc = await location();
    const order = { location_id: loc.id, line_items: lines, taxes: [TAX] };
    if (ful === 'pickup') {
      order.fulfillments = [{
        type: 'PICKUP', state: 'PROPOSED',
        pickup_details: {
          recipient: { display_name: name, email_address: email, ...(phone ? { phone_number: phone } : {}) },
          schedule_type: 'ASAP',
          note: 'Website order: pick up at the clinic'
        }
      }];
    }
    const checkout = { redirect_url: base + '/?order=complete', allow_tipping: false, ask_for_shipping_address: ful === 'ship' };
    const support = txt(settings.email);
    if (isEmail(support)) checkout.merchant_support_email = support;
    if (ful === 'ship') {
      const fee = cents(opts.shipping_fee), freeOver = cents(opts.free_shipping_over);
      if (fee && !(freeOver && subtotal >= freeOver)) checkout.shipping_fee = { name: 'Shipping', charge: { amount: fee, currency: 'CAD' } };
    }
    const { payment_link: link } = await square('/v2/online-checkout/payment-links', {
      method: 'POST',
      body: JSON.stringify({
        idempotency_key: crypto.randomUUID(),
        order,
        checkout_options: checkout,
        pre_populated_data: { buyer_email: email },
        payment_note: 'Website shop order (' + (ful === 'ship' ? 'shipping' : 'pickup') + ')'
      })
    });
    if (!link || !link.url) throw new Error('Square returned no checkout link');
    return json({ url: link.url, order: link.order_id || '' });
  } catch (e) {
    console.error('Square checkout failed:', e.status || '', e.message, JSON.stringify(e.square || ''));
    return json({ error: 'square', message: 'Square couldn’t start the checkout. Please try again, or call the clinic.' }, 502);
  }
};

export const config = { path: '/api/checkout' };
