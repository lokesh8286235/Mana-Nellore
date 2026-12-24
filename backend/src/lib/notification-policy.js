// Floop notification discipline (Lokesh, 2026-12-20): ONE silent live card
// per order + golden ticket at delivered + calm. Max 3 sounds per order
// (kitchen accepted, almost here, delivered; cancelled/rejected always
// replaces; pickup-ready is the pickup order's "almost here"). Everything
// else is a silent data-only live-card sync. Offers are opt-in, max 2 in a
// rolling 7 days, never 22:00-08:00 IST, never while an order is live.
// Pure functions only — unit tested without a database or FCM.
const CHANNELS = { live: 'floop_live_v2', order: 'floop_order', offers: 'floop_offers', general: 'floop_general', work: 'floop_work' };
const MARKETING = ['trending', 'recommendations', 'offer', 'offers', 'promo']; // admin 'announcement' is a direct broadcast, not offers marketing: it must reach customers who never opted into offers (2026-12-21, admin send silently suppressed for everyone)
const SOUND_STATUSES = ['accepted', 'almost_here', 'delivered', 'cancelled', 'rejected', 'refunded'];
const TERMINAL = ['delivered', 'cancelled', 'rejected', 'refunded'];
const LIVE_STATUSES = ['placed','scheduled','accepted','preparing','ready','rider_assigned','at_kitchen','rider_cancelled','picked_up','on_way','almost_here'];

function categoryFor(data, opts) {
  const d = data || {}; const t = String(d.type || '');
  if (t === 'order_status') return 'order';
  // Admin explicitly pressing Send (trending / recommendations / broadcast)
  // is announcement-class and must deliver (2026-12-22: Lokesh sent both
  // from admin and they silently suppressed under the offers gate).
  // AUTOMATIC marketing (no adminInitiated flag) keeps full discipline:
  // opt-in, quiet hours, weekly cap, live-order suppression.
  if (opts && opts.adminInitiated && MARKETING.includes(t)) return 'general';
  if (MARKETING.includes(t)) return 'offers';
  if (t === 'restaurant_open') return 'restaurant_open';
  if (t === 'scratch_ready' || t === 'coupon_scratch' || t === 'reward') return 'rewards';
  if (t === 'group_order') return 'group_orders';
  if (t === 'new_order' || t === 'rider_offer') return 'work';
  return 'general';
}
function policyFor(payload, opts) {
  const d = (payload && payload.data) || {};
  const type = String(d.type || ''); const status = String(d.status || '');
  const category = categoryFor(d, opts);
  const orderId = d.order_id ? String(d.order_id) : '';
  const pickupReady = status === 'ready' && String(d.order_type || '') === 'pickup';
  let sound = true, channel = CHANNELS.general, silentLive = false;
  if (category === 'order') {
    sound = SOUND_STATUSES.includes(status) || pickupReady;
    silentLive = !sound;
    channel = sound ? CHANNELS.order : CHANNELS.live;
  } else if (category === 'offers') channel = CHANNELS.offers;
  else if (category === 'work') channel = CHANNELS.work;
  else if (category === 'restaurant_open' || category === 'rewards' || category === 'group_orders') channel = CHANNELS.order;
  if (type === 'welcome') channel = CHANNELS.general;
  return { type, status, category, sound, silentLive, channel,
    terminal: TERMINAL.includes(status),
    // Alerts for one order replace each other; the live card is separate
    // and silent (native ongoing card), so a phone never stacks 8 buzzes.
    tag: orderId ? 'floop-order-' + orderId : (category === 'offers' ? 'floop-offers' : undefined),
    collapseKey: orderId ? 'floop-order-' + orderId : (category === 'offers' ? 'floop-offers' : undefined) };
}
function istHour(date) { // IST = UTC+5:30, no DST
  const t = new Date((date ? new Date(date).getTime() : Date.now()) + 330 * 60000);
  return t.getUTCHours();
}
function isQuietHours(date) { const h = istHour(date); return h >= 22 || h < 8; }
// Returns null when allowed, else the honest suppression reason.
function marketingGate({ prefs, now, hasLiveOrder, sentLast7Days }) {
  if (!prefs || prefs.offers !== true) return 'offers_not_opted_in';
  if (isQuietHours(now)) return 'quiet_hours_ist';
  if (hasLiveOrder) return 'live_order';
  if (Number(sentLast7Days || 0) >= 2) return 'weekly_cap_2';
  return null;
}
function preferenceGate(category, status, prefs) {
  if (!prefs) return null;
  if (category === 'order') {
    // Cancelled/rejected always reach the customer; in-app rows always stay.
    if (status === 'cancelled' || status === 'rejected' || status === 'refunded') return null;
    return prefs.order_updates === false ? 'order_updates_off' : null;
  }
  if (category === 'restaurant_open') return prefs.restaurant_open === false ? 'restaurant_open_off' : null;
  if (category === 'rewards') return prefs.rewards === false ? 'rewards_off' : null;
  if (category === 'group_orders') return prefs.group_orders === false ? 'group_orders_off' : null;
  return null;
}
function routeFor(data) {
  const d = data || {};
  // An order notification must open THAT order (2026-12-22): live orders
  // go to their tracking map, finished orders (delivered / cancelled /
  // rejected / refunded) go to that order's detail page — never the
  // orders list, never home. A generic '#/orders'/'#/home' route riding
  // along on an order payload (e.g. scheduled-order tells) must not
  // override the order either.
  if (d.order_id && (d.type === 'order_status' || !d.route ||
      d.route === '#/orders' || d.route === '#/home')) {
    return TERMINAL.includes(String(d.status || ''))
      ? '#/order/' + d.order_id
      : '#/tracking/' + d.order_id;
  }
  if (d.route) return String(d.route);
  if (d.type === 'restaurant_open' && d.restaurant_id) return '#/restaurant/' + d.restaurant_id;
  if (d.type === 'scratch_ready' || d.type === 'coupon_scratch') return '#/profile/tickets';
  if (d.type === 'group_order' && d.group_code) return '#/group/' + d.group_code;
  if (d.order_id) return TERMINAL.includes(String(d.status || ''))
    ? '#/order/' + d.order_id : '#/tracking/' + d.order_id;
  if (MARKETING.includes(String(d.type || ''))) return '#/home';
  return '#/home';
}
module.exports = { CHANNELS, MARKETING, SOUND_STATUSES, TERMINAL, LIVE_STATUSES,
  categoryFor, policyFor, istHour, isQuietHours, marketingGate, preferenceGate, routeFor };
