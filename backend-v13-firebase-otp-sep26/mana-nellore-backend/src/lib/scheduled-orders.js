// Floopi scheduled orders (Lokesh 2026-12-21: "if a user wants to order
// roti @10:00pm can floopi make it" / "if resturant opened @10 order me
// a roti @10:00").
//
// The user pre-confirms ONE exact order on a confirm card (items, kitchen,
// address, cash on delivery, exact Nellore date+time, estimated total).
// At that time this scheduler rechecks everything against the real
// database and, only if the kitchen is really open and every item is
// really available, places the order through the SAME POST /api/orders
// code path as normal checkout (an internal call with a short-lived
// server-minted token for that customer) — same validation, fees, GST,
// COD and notifications. Money maths is never forked here: estimates use
// the shared pricing engine, the real total is whatever checkout itself
// computes.
//
// Time is Nellore time (Asia/Kolkata, UTC+5:30, no DST) whatever the
// server timezone is. Claiming is an atomic status transition and the
// orders table carries a unique scheduled_order_id, so two ticks (or a
// crash and a retry) can never place the same schedule twice.
const db = require('../db');
const { haversineKm, loadPricingConfig, computeQuote } = require('./pricing');
const { resolveRestaurantCoords } = require('./geocode');
const { pushToUser } = require('./fcm');

const IST_MS = 330 * 60000;
const MAX_PENDING = 10;
const HORIZON_DAYS = 7;
const PRICE_ASK_MINUTES = 30;
// Price safety: a rechecked total more than Rs 20 AND more than 5% above
// what the user confirmed is never placed quietly — Floopi asks first.
const priceRoseTooMuch = (confirmed, now) =>
  now - confirmed > 2000 && now - confirmed > confirmed * 0.05;

const rs = (p) => { const v = Number(p) / 100;
  return '₹' + (Number.isInteger(v) ? String(v) : v.toFixed(2).replace(/0$/, '')); };

/* ---------------- Nellore time, in code only ---------------- */
// An IST wall-clock moment as a real Date. IST has no DST, so this is exact.
const istDate = (y, mo, d, h, mi) => new Date(Date.UTC(y, mo, d, h, mi || 0) - IST_MS);
function istParts(date) {
  const t = new Date(new Date(date).getTime() + IST_MS);
  return { y: t.getUTCFullYear(), mo: t.getUTCMonth(), d: t.getUTCDate(),
    h: t.getUTCHours(), mi: t.getUTCMinutes(), day: t.getUTCDay() };
}
function fmtTimeIST(date) {
  const p = istParts(date); const ap = p.h >= 12 ? 'PM' : 'AM';
  return (p.h % 12 || 12) + ':' + String(p.mi).padStart(2, '0') + ' ' + ap;
}
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// "Tonight, 10:00 PM" / "Tomorrow, 1:00 PM" / "Friday 26 Dec, 8:30 PM"
function fmtWhenIST(date, now) {
  const p = istParts(date), n = istParts(now || new Date());
  const dayMs = 86400000;
  const d0 = Date.UTC(n.y, n.mo, n.d), d1 = Date.UTC(p.y, p.mo, p.d);
  const diff = Math.round((d1 - d0) / dayMs);
  const when = diff === 0 ? (p.h >= 17 ? 'Tonight' : 'Today')
    : diff === 1 ? 'Tomorrow' : DAYS[p.day] + ' ' + p.d + ' ' + MONTHS[p.mo];
  return when + ', ' + fmtTimeIST(date);
}

const HOUR_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7,
  eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };

// Parse a schedule time from plain English. Returns:
//   { at }                  a real future moment inside the horizon
//   { error, suggestion }   a time was meant but it cannot be used
//   null                    no time in the sentence at all
// The model never does this maths. A bare "at 10" means the NEXT 10
// (morning or night, whichever comes first); the confirm card always
// shows the exact date and time, so nobody confirms a guess blind.
function parseScheduleTime(raw, now) {
  now = now ? new Date(now) : new Date();
  let q = ' ' + String(raw || '').toLowerCase().replace(/[’']/g, '')
    .replace(/\bo\s*clock\b/g, 'oclock').replace(/\s+/g, ' ') + ' ';
  const dayRel = q.match(/\bin\s+(\d{1,2})\s+days?\b/);
  const extraDays = dayRel ? Number(dayRel[1]) : 0;
  if (dayRel) q = q.replace(dayRel[0], ' ');
  // "in 30 minutes", "in 2 hours", "after 1 hour"
  const rel = q.match(/\b(?:in|after)\s+(\d{1,3}|one|two|three|four|five|six|half|an?)\s*(minutes?|mins?|hours?|hrs?)\b/);
  if (rel) {
    const n = rel[1] === 'half' ? 0.5 : (HOUR_WORDS[rel[1]] || Number(rel[1]) || 1);
    const mins = /hour|hr/.test(rel[2]) ? n * 60 : n;
    if (mins < 1) return { error: 'too-soon' };
    const at = new Date(now.getTime() + mins * 60000);
    at.setSeconds(0, 0);
    return checkHorizon(at, now);
  }
  // A clock time needs a time context, so "2 chicken biryani" and
  // "paneer 65" and "under 200" can never become a time.
  // "for 10 friends / for ten biryanis" is people/quantity, never a
  // clock — strip it so a real clock later in the sentence ("...at
  // 10 PM") still parses, and no clock is invented from the count.
  q = q.replace(/\b(?:at|for|by|around)\s*(?:\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+(?:friends?|people|persons?|members?|guests?|mandi|biryanis?|dishes|plates?|items?|rotis?|dosas?|idlis?|meals?|orders?|rupees?|rs)\b/g, ' ');
  q = q.replace(/\b(half|quarter)\s+(past|to)\s+(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b/g,
    (whole, part, dir, hw) => {
      const h = HOUR_WORDS[hw] || Number(hw);
      const mins = part === 'half' ? 30 : 15;
      return dir === 'past' ? ' at ' + h + ':' + String(mins).padStart(2, '0') + ' '
        : ' at ' + ((h + 11) % 12 || 12) + ':' + String(60 - mins).padStart(2, '0') + ' ';
    });
  const m = q.match(/(?:\b(?:at|for|by|around|@)\s*|@\s*)(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|oclock)?\b/) ||
    q.match(/\b(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)\b/) ||
    q.match(/\b(\d{1,2}):(\d{2})\b()/) ||
    q.match(/\b(?:at|for)\s+(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s*(am|pm|oclock)?\b/);
  if (!m) {
    if (/\b(tomorrow|tonight)\b/.test(q) && /\b(schedule|order|send|deliver|bring)\b/.test(q))
      return { error: 'no-time' };
    return null;
  }
  let hour = HOUR_WORDS[m[1]] || Number(m[1]);
  const minute = Number(m[2] || 0);
  let ap = m[3] === 'am' || m[3] === 'pm' ? m[3] : null;
  if (minute > 59 || hour > 24) return { error: 'no-time' };
  if (hour > 12) { ap = '24h'; } // "at 22:00"
  if (hour === 24) hour = 0;
  if (!ap) {
    if (/\b(morning|breakfast)\b/.test(q)) ap = 'am';
    else if (/\b(tonight|evening|night|afternoon|lunch|dinner)\b/.test(q)) ap = 'pm';
  }
  const p = istParts(now);
  let dayOffset = null, weekdayNamed = false; // null = no day named
  if (/\btomorrow\b/.test(q)) dayOffset = 1;
  else if (/\b(today|tonight)\b/.test(q)) dayOffset = 0;
  else {
    const wd = DAYS.findIndex((d) => new RegExp('\\b' + d.toLowerCase() + '\\b').test(q));
    if (wd >= 0) { dayOffset = (wd - p.day + 7) % 7; weekdayNamed = true; }
  }
  const hoursFor = (a) => a === '24h' ? [hour]
    : a === 'am' ? [hour % 12]
    : a === 'pm' ? [(hour % 12) + 12]
    : [hour % 12, (hour % 12) + 12]; // bare: both, next one wins
  const candidates = [];
  const offsets = dayOffset == null ? [0, 1] : [dayOffset, dayOffset + (weekdayNamed ? 7 : 1)];
  offsets.forEach((off) => hoursFor(ap).forEach((h) =>
    candidates.push(istDate(p.y, p.mo, p.d + off + extraDays, h, minute))));
  candidates.sort((a, b) => a - b);
  // A named day that is already past (tonight 9 PM at 11 PM, Friday
  // morning on Friday night) is said plainly, never silently moved.
  const named = dayOffset != null && dayOffset < 7;
  const first = candidates[0];
  if (named && first <= now && !(!ap && candidates.some((c) => c > now &&
      istParts(c).d === istParts(first).d))) {
    const next = candidates.find((c) => c > now) ||
      istDate(p.y, p.mo, p.d + 1, hoursFor(ap)[0], minute);
    return { error: 'past', suggestion: next };
  }
  const at = candidates.find((c) => c > now);
  if (!at) return { error: 'past', suggestion: candidates[candidates.length - 1] };
  // An explicit clock time today that already passed, with no day named
  // ("at 9pm" said at 11 PM): honest, with tomorrow as the option,
  // instead of quietly ordering tomorrow.
  if (!extraDays && dayOffset == null && ap) {
    const today = istDate(p.y, p.mo, p.d, hoursFor(ap)[0], minute);
    if (today <= now) return { error: 'past', suggestion: at };
  }
  return checkHorizon(at, now);
}
function checkHorizon(at, now) {
  if (at.getTime() - now.getTime() > HORIZON_DAYS * 86400000 + 60000)
    return { error: 'too-far' };
  if (at <= now) return { error: 'past', suggestion: new Date(at.getTime() + 86400000) };
  return { at };
}

/* ---------------- is the kitchen really open? ---------------- */
// The same rule the customer app uses to enable ADD, and the same one
// Floopi answers with: the kitchen's own open toggle first, then its
// listed hours in Nellore time. No hours listed = the toggle decides
// (never an invented closing time); normal checkout then applies its
// own checks on top.
function kitchenOpenAt(r, when) {
  if (!r || r.status !== 'approved' || r.is_coming_soon || r.is_open === false) return false;
  const hm = (t) => { const x = String(t || '').match(/^(\d{1,2}):(\d{2})/);
    return x ? Number(x[1]) * 60 + Number(x[2]) : null; };
  const a = hm(r.opens_at), b = hm(r.closes_at);
  if (a == null || b == null) return true;
  const p = istParts(when || new Date()); const i = p.h * 60 + p.mi;
  return b > a ? (i >= a && i < b) : (i >= a || i < b);
}
const hoursKnown = (r) => !!(r && r.opens_at && r.closes_at);

/* ---------------- the estimate (shared pricing engine) ---------------- */
// Re-reads the kitchen, items and address from the database and prices
// them exactly the way checkout prices a delivery order (same distance
// rule, same computeQuote, no coupon, no tip, cash on delivery).
// Returns { error } in plain words, or the full priced picture.
async function priceSchedule(userId, restaurantId, addressId, items, opts) {
  opts = opts || {};
  const r = (await db.query(
    `SELECT id, name, lat, lng, address, commission_pct, is_open, status,
            COALESCE(is_coming_soon,false) AS is_coming_soon,
            opens_at::text AS opens_at, closes_at::text AS closes_at
       FROM restaurants WHERE id = $1`, [restaurantId])).rows[0];
  if (!r || r.status !== 'approved' || r.is_coming_soon)
    return { error: 'kitchen-gone', restaurant: r || null };
  const addr = (await db.query(
    'SELECT id,label,line1,line2,city,lat,lng,is_default FROM addresses WHERE id=$1 AND user_id=$2',
    [addressId, userId])).rows[0];
  if (!addr) return { error: 'address-gone', restaurant: r };
  const ids = items.map((i) => i.menu_item_id);
  const { rows } = await db.query(
    'SELECT id,name,price_paise,available FROM menu_items WHERE id = ANY($1) AND restaurant_id = $2',
    [ids, restaurantId]);
  const byId = Object.fromEntries(rows.map((x) => [x.id, x]));
  const priced = [];
  for (const it of items) {
    const d = byId[it.menu_item_id];
    const qty = Math.max(1, Math.min(20, Math.round(Number(it.qty) || 1)));
    if (!d) return { error: 'item-gone', restaurant: r, address: addr, item: it.name || 'A dish' };
    if (opts.requireAvailable && !d.available)
      return { error: 'item-unavailable', restaurant: r, address: addr, item: d.name };
    priced.push({ menu_item_id: d.id, name: d.name, qty,
      unit_price_paise: d.price_paise, available: !!d.available,
      note: String(it.note || '').slice(0, 80) || null });
  }
  const subtotal = priced.reduce((t, i) => t + i.unit_price_paise * i.qty, 0);
  let distanceKm = null;
  if (addr.lat != null && addr.lng != null) {
    const c = await resolveRestaurantCoords(r).catch(() => null);
    if (c) distanceKm = haversineKm(c.lat, c.lng, Number(addr.lat), Number(addr.lng));
  }
  const config = await loadPricingConfig(db);
  const quote = computeQuote({ config, distanceKm, subtotalPaise: subtotal,
    discountPaise: 0, commissionPct: r.commission_pct });
  return { restaurant: r, address: addr, items: priced, subtotal_paise: subtotal,
    delivery_fee_paise: quote.deliveryFeePaise, platform_fee_paise: quote.platformFeePaise,
    tax_paise: quote.taxPaise, total_paise: quote.totalPaise,
    distance_km: distanceKm == null ? null : Math.round(distanceKm * 100) / 100 };
}

/* ---------------- telling the customer ---------------- */
// A person's own scheduled order always tells them: an in-app
// notification row, a push (existing discipline decides the channel;
// this is their own order, never marketing), and a Floopi message in
// their remembered chat, so opening Floopi explains itself.
async function tellCustomer(userId, title, body, data) {
  await db.query('INSERT INTO notifications (user_id, title, body) VALUES ($1,$2,$3)',
    [userId, title, body]).catch(() => {});
  try { pushToUser(userId, { title, body,
    data: Object.assign({ type: 'scheduled_order', route: '#/orders' }, data || {}) }); } catch (e) { /* push never breaks an order */ }
  await db.query('INSERT INTO floopi_messages (user_id, role, body) VALUES ($1,$2,$3)',
    [userId, 'assistant', JSON.stringify({ reply: body, cards: [],
      actions: [{ type: 'link', hash: '#/orders', label: 'My orders' }], suggestions: [] })]).catch(() => {});
}

const itemsWords = (items) => (items || []).map((i) => i.qty + ' × ' + i.name).join(', ');

/* ---------------- placing, through real checkout ---------------- */
// Internal call to this same server's POST /api/orders with a
// short-lived token minted here for this customer. The token never
// leaves the process. scheduled_order_id rides along so the unique
// index makes a second placement impossible.
async function placeThroughCheckout(row) {
  const jwt = require('jsonwebtoken');
  const token = jwt.sign({ sub: row.user_id, role: 'customer' },
    process.env.JWT_SECRET, { expiresIn: '2m' });
  const port = process.env.PORT || 8080;
  const res = await fetch('http://127.0.0.1:' + port + '/api/orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify({
      restaurant_id: row.restaurant_id, address_id: row.address_id,
      payment_method: 'cod', scheduled_order_id: row.id,
      items: (row.items || []).map((i) => ({ menu_item_id: i.menu_item_id, qty: i.qty,
        instructions: i.note || undefined }))
    })
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

// One claimed row -> placed / failed / price_ask. Never a substitute,
// never a quiet price rise, never an order to a closed kitchen.
async function fireScheduled(row, opts) {
  opts = opts || {};
  const done = async (status, fields) => {
    const f = fields || {};
    await db.query(
      `UPDATE scheduled_orders SET status=$1, failure_reason=$2, order_id=$3,
              placed_total_paise=$4, new_total_paise=$5, price_ask_until=$6, updated_at=now()
        WHERE id=$7`,
      [status, f.reason || null, f.order_id || null, f.placed_total_paise || null,
       f.new_total_paise || null, f.price_ask_until || null, row.id]);
    if (status === 'placed' || status === 'failed')
      await spawnNextOccurrence(row).catch((e) => console.error('[scheduled] repeat:', e.message));
    return { status, reason: f.reason || null, order_id: f.order_id || null };
  };
  // Already placed by an earlier attempt that crashed before marking?
  const existing = (await db.query(
    'SELECT id, order_number, total_paise FROM orders WHERE scheduled_order_id = $1', [row.id])).rows[0];
  if (existing) return done('placed', { order_id: existing.id, placed_total_paise: existing.total_paise });

  const priced = await priceSchedule(row.user_id, row.restaurant_id, row.address_id,
    row.items, { requireAvailable: true });
  const kitchen = (priced.restaurant && priced.restaurant.name) || row.restaurant_name || 'The kitchen';
  const fail = async (reason, words) => {
    const out = await done('failed', { reason });
    await tellCustomer(row.user_id, 'Scheduled order not placed', words,
      { scheduled_order_id: String(row.id) });
    return out;
  };
  if (priced.error === 'kitchen-gone')
    return fail('kitchen_gone', 'I did not order your ' + itemsWords(row.items) + ': ' + kitchen +
      ' is not taking orders on Floop right now. Nothing was charged — cash on delivery was the plan, and no order went in.');
  if (priced.error === 'address-gone')
    return fail('address_gone', 'I did not order your ' + itemsWords(row.items) +
      ': the address you scheduled it to is no longer saved. Nothing was charged. Save an address and ask me again.');
  if (priced.error)
    return fail('item_unavailable', 'I did not order your ' + itemsWords(row.items) + ' from ' + kitchen +
      ': ' + (priced.item || 'a dish') + ' is not available right now, and I never substitute food. Nothing was charged.');
  if (!kitchenOpenAt(priced.restaurant, new Date()))
    return fail('kitchen_closed', 'I did not order your ' + itemsWords(row.items) + ': ' + kitchen +
      ' is closed right now' + (hoursKnown(priced.restaurant) ? ' by its own listed hours' : '') +
      '. That was the deal — only if they are open. Nothing was charged. Want me to find who is open?');

  const confirmed = Number(opts.acceptedPaise || row.estimated_total_paise);
  if (priceRoseTooMuch(confirmed, priced.total_paise)) {
    const until = new Date(Date.now() + PRICE_ASK_MINUTES * 60000);
    const out = await done('price_ask', { new_total_paise: priced.total_paise, price_ask_until: until });
    await tellCustomer(row.user_id, 'Price changed — your call',
      'Your scheduled ' + itemsWords(row.items) + ' from ' + kitchen + ' was about ' + rs(confirmed) +
      ' when you confirmed, and it is ' + rs(priced.total_paise) + ' now. I have NOT ordered. ' +
      'If that is fine, tap "Order at ' + rs(priced.total_paise) + '" in Orders within ' + PRICE_ASK_MINUTES +
      ' minutes, or tell me "yes, order at the new price". Otherwise it simply expires and nothing is charged.',
      { scheduled_order_id: String(row.id) });
    return out;
  }

  const placed = await placeThroughCheckout(row);
  if (placed.status === 201 && placed.body.order) {
    const o = placed.body.order;
    const out = await done('placed', { order_id: o.id, placed_total_paise: o.total_paise });
    // Checkout itself already notified customer + kitchen. One Floopi
    // line in the remembered chat closes the loop; no second push.
    await db.query('INSERT INTO floopi_messages (user_id, role, body) VALUES ($1,$2,$3)',
      [row.user_id, 'assistant', JSON.stringify({
        reply: 'Done, as promised: your scheduled ' + itemsWords(row.items) + ' from ' + kitchen +
          ' is ordered (' + (o.order_number || '') + '), ' + rs(o.total_paise) +
          ', cash on delivery. The live map takes over from here.',
        cards: [], actions: [{ type: 'link', hash: '#/orders', label: 'My orders' }], suggestions: [] })]).catch(() => {});
    return out;
  }
  // Checkout refused (closed between check and call, blocked account,
  // item just sold out...). Its word is final; say so plainly.
  const why = String((placed.body && placed.body.error) || 'checkout could not take it');
  return fail('checkout_refused', 'I tried your scheduled ' + itemsWords(row.items) + ' from ' + kitchen +
    ', and checkout said: ' + why + '. No order went in and nothing was charged.');
}

/* ---------------- repeats: one row per occurrence ----------------
   Daily/weekly is the same pre-confirmed order, rechecked exactly the
   same way at every occurrence. The next occurrence is created only
   when this one finishes (placed, failed or price-ask expired), the
   unique (series_id, scheduled_for) index makes a duplicate occurrence
   impossible, and cancelling or pausing the waiting row stops the
   series because nothing then finishes. Missed days are skipped, never
   caught up in a burst. IST has no DST, so +24h/+7d is the same
   Nellore clock time. */
async function spawnNextOccurrence(row) {
  if (!row || !row.repeat_rule) return null;
  const step = row.repeat_rule === 'weekly' ? 7 * 86400000 : 86400000;
  let at = new Date(new Date(row.scheduled_for).getTime() + step);
  while (at <= new Date()) at = new Date(at.getTime() + step);
  let estimate = row.estimated_total_paise, items = row.items;
  try {
    const priced = await priceSchedule(row.user_id, row.restaurant_id, row.address_id, row.items, {});
    if (!priced.error) { estimate = priced.total_paise; items = priced.items; }
  } catch (e) { /* keep the confirmed estimate; fire time rechecks anyway */ }
  const { rows } = await db.query(
    `INSERT INTO scheduled_orders (user_id, restaurant_id, restaurant_name, address_id, items,
            scheduled_for, estimated_total_paise, repeat_rule, series_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (series_id, scheduled_for) WHERE series_id IS NOT NULL DO NOTHING
     RETURNING id`,
    [row.user_id, row.restaurant_id, row.restaurant_name, row.address_id, JSON.stringify(items),
     at.toISOString(), estimate, row.repeat_rule, row.series_id || row.id]);
  return rows[0] || null;
}

/* ---------------- reminders (same tick, same honesty) ---------------- */
async function sweepReminders(now) {
  const { rows } = await db.query(
    `UPDATE floopi_reminders SET status='sent'
      WHERE id IN (SELECT id FROM floopi_reminders WHERE status='pending' AND remind_at <= $1
                    ORDER BY remind_at LIMIT 20 FOR UPDATE SKIP LOCKED)
      RETURNING *`, [now || new Date()]).catch(() => ({ rows: [] }));
  for (const r of rows)
    await tellCustomer(r.user_id, 'Floopi reminder',
      'You asked me to remind you: ' + r.text + '. Hungry? Tell me what you are craving and I will find it for real.',
      { type: 'floopi_reminder', route: '#/floopi' });
  return rows.length;
}

/* ---------------- the tick ---------------- */
async function sweepScheduledOrders(now) {
  now = now || new Date();
  // Price asks nobody answered expire honestly.
  const stale = await db.query(
    `UPDATE scheduled_orders SET status='failed', failure_reason='price_not_confirmed', updated_at=now()
      WHERE status='price_ask' AND price_ask_until < $1
      RETURNING *`, [now]);
  for (const r of stale.rows)
    await tellCustomer(r.user_id, 'Scheduled order expired',
      'Your scheduled ' + itemsWords(r.items) + ' from ' + (r.restaurant_name || 'the kitchen') +
      ' went up to ' + rs(r.new_total_paise) + ' and I never heard back, so I did not order it. Nothing was charged.',
      { scheduled_order_id: String(r.id) });
  for (const r of stale.rows) await spawnNextOccurrence(r).catch(() => {});
  await sweepReminders(now).catch((e) => console.error('[reminders]', e.message));
  // A row stuck in 'placing' (crash mid-fire) goes back to pending; the
  // unique scheduled_order_id on orders makes the retry safe.
  await db.query(
    `UPDATE scheduled_orders SET status='pending', updated_at=now()
      WHERE status='placing' AND updated_at < now() - interval '10 minutes'`);
  // Atomic claim: only the tick that flips pending -> placing owns a row.
  const claimed = await db.query(
    `UPDATE scheduled_orders SET status='placing', updated_at=now()
      WHERE id IN (SELECT id FROM scheduled_orders
                    WHERE status='pending' AND scheduled_for <= $1
                    ORDER BY scheduled_for LIMIT 20 FOR UPDATE SKIP LOCKED)
      RETURNING *`, [now]);
  const results = [];
  for (const row of claimed.rows) {
    try { results.push({ id: row.id, ...(await fireScheduled(row)) }); }
    catch (e) {
      console.error('[scheduled] fire failed:', e.message);
      await db.query("UPDATE scheduled_orders SET status='pending', updated_at=now() WHERE id=$1 AND status='placing'",
        [row.id]).catch(() => {});
    }
  }
  return results;
}
function startScheduledOrderScheduler() {
  const tick = () => sweepScheduledOrders().catch((e) => console.error('[scheduled]', e.message));
  setTimeout(tick, 5000).unref();
  setInterval(tick, 30000).unref(); // every 30s: a 10:00 order goes in at 10:00
}

module.exports = { parseScheduleTime, fmtWhenIST, fmtTimeIST, istParts, istDate,
  kitchenOpenAt, hoursKnown, priceSchedule, fireScheduled, sweepScheduledOrders,
  startScheduledOrderScheduler, tellCustomer, itemsWords, priceRoseTooMuch,
  MAX_PENDING, HORIZON_DAYS, PRICE_ASK_MINUTES, rs, spawnNextOccurrence, sweepReminders };
