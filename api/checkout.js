// POST /api/checkout  { plan: "boost50" | "boost100" | "premium", serviceId?: number, username: string }
// Creates a Stripe Checkout Session and returns { url }. Nothing is charged until the customer pays on Stripe's page.
const { sbGetRow, stripe, rateLimit, clientIp, readSession } = require('./_shared');


// Each plan can use either a ready-made Stripe price (env STRIPE_PRICE_*) or a Stripe PRODUCT id
// (prod_..., not secret) plus the amount below, in which case the price is created inline at checkout.
const PLANS = {
  boost50:  { price: () => process.env.STRIPE_PRICE_BOOST50,  product: process.env.STRIPE_PRODUCT_BOOST50  || 'prod_VTAQDDQ5ULsLaX', cents: 790, label: 'Fixvice Boost +50% (30 days)', mode: 'payment',      needsService: true },
  boost100: { price: () => process.env.STRIPE_PRICE_BOOST100, product: process.env.STRIPE_PRODUCT_BOOST100 || 'prod_VTAX12msnRgA0p',                    cents: 990, label: 'Fixvice Boost +100% (30 days)', mode: 'payment',      needsService: true },
  premium:  { price: () => process.env.STRIPE_PRICE_PREMIUM,  product: process.env.STRIPE_PRODUCT_PREMIUM  || 'prod_VTASUNsqX0YREE',                    cents: 900, label: 'Fixvice Premium (weekly)', mode: 'subscription', needsService: false }
};

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if(req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  try {
    if(!process.env.STRIPE_SECRET_KEY) return res.status(503).json({ error: 'Payments are not configured yet.' });
    let { plan, serviceId, username } = req.body || {};
    const sess = await readSession(req); // signed-in session (new login): the buyer is always the session's user
    if(sess) username = sess.username;
    const def = PLANS[plan];
    const lim = await rateLimit('checkout-ip:' + clientIp(req), 20, 3600 * 1000); // max 20 checkout sessions per hour per IP
    if(!lim.ok){ res.setHeader('Retry-After', String(lim.retryAfterSec)); return res.status(429).json({ error: 'Too many attempts. Try again later.' }); }
    if(!def) return res.status(400).json({ error: 'Unknown plan.' });
    if(!username || typeof username !== 'string' || username.length > 20) return res.status(400).json({ error: 'Missing username.' });

    if(def.needsService){
      const lists = [await sbGetRow('svc2'), await sbGetRow('global')];
      const svc = lists.map(l => Array.isArray(l) ? l.find(s => s && String(s.id) === String(serviceId)) : null).find(Boolean) || null;
      if(!svc) return res.status(404).json({ error: 'Service not found.' });
      if(String(svc.ownerCode).toLowerCase() !== username.toLowerCase()) return res.status(403).json({ error: 'You can only boost your own service.' });
    }

    if(plan === 'premium'){
      const prem = (await sbGetRow('premium')) || {};
      const me = prem[username.toLowerCase()];
      const active = !!(me && me.until > Date.now());
      if(plan === 'premium' && active) return res.status(409).json({ error: 'Premium is already active on this account.' });
    }

    const origin = process.env.SITE_URL || ('https://' + req.headers.host);
    const meta = { plan, username: username.toLowerCase(), serviceId: def.needsService ? String(serviceId) : '' };
    const form = {
      mode: def.mode,
      'line_items[0][quantity]': '1',
      success_url: origin + '/?paid=1&plan=' + plan + '&sid={CHECKOUT_SESSION_ID}',
      cancel_url: origin + '/?paid=0',
      client_reference_id: meta.username,
      'metadata[plan]': meta.plan, 'metadata[username]': meta.username, 'metadata[serviceId]': meta.serviceId
    };
    if(def.price()){
      form['line_items[0][price]'] = def.price();
    } else {
      form['line_items[0][price_data][currency]'] = 'eur';
      // The product is described inline, so checkout never fails because a Stripe product id is missing or wrong.
      form['line_items[0][price_data][product_data][name]'] = def.label;
      form['line_items[0][price_data][unit_amount]'] = String(def.cents);
      if(def.mode === 'subscription'){
        form['line_items[0][price_data][recurring][interval]'] = 'week';
      }
    }
    // The buyer's receipt goes to the email on their account (Stripe sends it after payment).
    try{
      const accounts = (await sbGetRow('accounts')) || {};
      const email = accounts[meta.username] && accounts[meta.username].email;
      if(typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)){
        form.customer_email = email;
        if(def.mode === 'payment') form['payment_intent_data[receipt_email]'] = email;
      }
    }catch(e){ console.error('receipt email lookup failed', e); }
    if(def.mode === 'subscription'){
      form['subscription_data[metadata][plan]'] = meta.plan;
      form['subscription_data[metadata][username]'] = meta.username;
    }
    const session = await stripe('checkout/sessions', { method: 'POST', form });
    return res.status(200).json({ url: session.url });
  } catch(e){
    console.error('checkout error', e);
    return res.status(500).json({ error: 'Could not start checkout.' });
  }
};
