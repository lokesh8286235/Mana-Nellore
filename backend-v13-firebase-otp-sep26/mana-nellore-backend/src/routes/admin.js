// Admin / operations portal. Full platform visibility; every mutating
// action writes an audit log entry.
const express = require('express');
const bcrypt = require('bcryptjs');
const { pushToUser } = require('../lib/fcm');
const { seedSuggestedCats } = require('../lib/suggested-cats');
const db = require('../db');
const { authenticate, requireRole, ah } = require('../middleware/auth');
const crypto = require('crypto');
const secure = require('../lib/secure');
const bank = require('../lib/bank');
const { validImageValue } = require('../lib/image');
const { setMoments } = require('../lib/moments-cache');
const { invalidatePricingConfig } = require('../lib/pricing');
const { invalidatePublicCache } = require('../lib/public-cache');
const { riderAssignmentCheck } = require('../lib/dispatch');
const {
  normalizeGroupInput, fetchGroups, createGroup, updateGroup, normalizeOrderItems,
} = require('../lib/customizations');
// Confidential fields encrypted at rest (see src/lib/secure.js). Decrypted
// only for the admin's verification view of pending records.
const RESTAURANT_SECRET_FIELDS = ['aadhar', 'bank_account', 'ifsc', 'upi_id'];
const APPLICATION_SECRET_FIELDS = ['aadhar', 'bank_account', 'ifsc', 'upi_id'];
const RIDER_SECRET_FIELDS = ['aadhaar_no', 'licence_no', 'pan_no', 'bank_account', 'ifsc', 'upi_id'];
// Admin responses mask confidential values to last-4, including IFSC and
// UPI. Full payout details stay in the signed agreement / payout process,
// never in routine Admin screens. See src/lib/secure.js decryptAndMaskRow.
const RESTAURANT_MASK_FIELDS = ['aadhar', 'bank_account', 'ifsc', 'upi_id'];
const RIDER_MASK_FIELDS = ['aadhaar_no', 'licence_no', 'pan_no', 'bank_account', 'ifsc', 'upi_id'];
const AUDIT_SECRET_KEY = /(password|passwd|otp|token|secret|aadha+r|pan_no|licence|bank_account|ifsc|upi_id|cancelled_cheque|cheque_photo|_staff_name)/i;
function sanitizeAuditMeta(value) {
  if (Array.isArray(value)) return value.map(sanitizeAuditMeta);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (AUDIT_SECRET_KEY.test(key)) continue;
    out[key] = sanitizeAuditMeta(val);
  }
  return out;
}

// ---- Confidential-data scrub (approved 2026-11-27) ----
// At approval the full Aadhar is replaced by its last 4 digits + a verified
// flag, and the document photos are deleted (the approval IS the
// verification). Idempotent, and NEVER nulls a value it could not read:
// an encrypted value without a key is skipped + reported, never destroyed.
// Bank fields are intentionally NOT scrubbed here — settlements need them;
// only the cancelled cheque photo is deleted, and only when the bank is
// verified (PUT /api/admin/restaurants/:id/bank, or at approval if the
// application was already bank-verified).
async function scrubRestaurant(id) {
  const { rows } = await db.query('SELECT aadhar FROM restaurants WHERE id = $1', [id]);
  const r = rows[0];
  if (!r || !r.aadhar) return { scrubbed: false, reason: 'no aadhar stored' };
  const l4 = secure.aadharLast4(r.aadhar);
  if (!l4) {
    console.warn('[secure] skipping Aadhar scrub for restaurant ' + id + ' — value unreadable (encrypted, no key?)');
    return { scrubbed: false, reason: 'aadhar unreadable (encrypted, no key?)' };
  }
  await db.query('UPDATE restaurants SET aadhar = NULL, aadhar_last4 = $1, aadhar_verified = true WHERE id = $2', [l4, id]);
  return { scrubbed: true, last4: l4 };
}
async function scrubApplication(id) {
  const { rows } = await db.query('SELECT aadhar FROM restaurant_applications WHERE id = $1', [id]);
  const r = rows[0];
  if (!r || !r.aadhar) return { scrubbed: false, reason: 'no aadhar stored' };
  const l4 = secure.aadharLast4(r.aadhar);
  if (!l4) {
    console.warn('[secure] skipping Aadhar scrub for application ' + id + ' — value unreadable (encrypted, no key?)');
    return { scrubbed: false, reason: 'aadhar unreadable (encrypted, no key?)' };
  }
  await db.query('UPDATE restaurant_applications SET aadhar = NULL, aadhar_last4 = $1, aadhar_verified = true WHERE id = $2', [l4, id]);
  return { scrubbed: true, last4: l4 };
}
async function scrubRider(id) {
  const { rows } = await db.query('SELECT aadhaar_no, aadhaar_photo, aadhaar_front_photo, aadhaar_back_photo, licence_photo, pan_photo, cancelled_cheque_photo FROM riders WHERE id = $1', [id]);
  const r = rows[0];
  if (!r) return { scrubbed: false, reason: 'rider not found' };
  const hadPhotos = !!(r.aadhaar_photo || r.aadhaar_front_photo || r.aadhaar_back_photo || r.licence_photo || r.pan_photo || r.cancelled_cheque_photo);
  let l4 = null;
  let skipped = null;
  if (r.aadhaar_no) {
    l4 = secure.aadharLast4(r.aadhaar_no);
    if (!l4) skipped = 'aadhar unreadable (encrypted, no key?)';
  }
  if (l4) {
    await db.query('UPDATE riders SET aadhaar_no = NULL, aadhaar_last4 = $1, aadhaar_verified = true, aadhaar_photo = NULL, aadhaar_front_photo = NULL, aadhaar_back_photo = NULL, licence_photo = NULL, pan_photo = NULL, cancelled_cheque_photo = NULL WHERE id = $2', [l4, id]);
  } else {
    await db.query('UPDATE riders SET aadhaar_photo = NULL, aadhaar_front_photo = NULL, aadhaar_back_photo = NULL, licence_photo = NULL, pan_photo = NULL, cancelled_cheque_photo = NULL WHERE id = $1', [id]);
  }
  return { scrubbed: !!l4, last4: l4, photosDeleted: hadPhotos, skipped };
}

// Upload a base64 data URL to Cloudinary, return the secure URL
async function uploadToCloudinary(dataUrl, folder) {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
  const apiKey = process.env.CLOUDINARY_API_KEY;
  const apiSecret = process.env.CLOUDINARY_API_SECRET;
  if (!cloudName || !apiKey || !apiSecret || !/^[a-z0-9_-]+$/i.test(cloudName)) {
    throw new Error('Cloudinary not configured');
  }
  const timestamp = Math.floor(Date.now() / 1000);
  const safeFolder = String(folder || 'misc').replace(/[^a-z0-9_-]/gi, '').slice(0, 20) || 'misc';
  const toSign = `folder=mana-nellore/${safeFolder}&timestamp=${timestamp}${apiSecret}`;
  const signature = crypto.createHash('sha1').update(toSign).digest('hex');

  const form = new URLSearchParams();
  form.append('file', dataUrl);
  form.append('api_key', apiKey);
  form.append('timestamp', String(timestamp));
  form.append('folder', `mana-nellore/${safeFolder}`);
  form.append('signature', signature);

  const resp = await fetch(`https://api.cloudinary.com/v1_1/${cloudName}/image/upload`, {
    method: 'POST',
    body: form,
  });
  const data = await resp.json();
  if (!resp.ok || !data.secure_url) {
    throw new Error(data.error?.message || 'Cloudinary upload failed');
  }
  return data.secure_url;
}

const router = express.Router();
router.use(authenticate, requireRole('admin'));

// Per-session staff name: multiple staff may share one admin login, so every
// mutating action records WHO did it. The admin app sends x-staff-name.
async function audit(req, action, entity, entityId, meta) {
  const staffName = req.headers['x-staff-name'] || req.body._staff_name || null;
  await db.query(
    'INSERT INTO audit_logs (admin_id, staff_name, action, entity, entity_id, meta) VALUES ($1,$2,$3,$4,$5,$6::jsonb)',
    [req.user.id, staffName, action, entity || null, entityId || null, JSON.stringify(sanitizeAuditMeta(meta || {}))]
  );
}

async function notify(userId, title, body) {
  await db.query('INSERT INTO notifications (user_id, title, body) VALUES ($1, $2, $3)', [
    userId, title, body
  ]);
}

async function transition(orderId, status, by) {
  const { rows } = await db.query('SELECT timeline FROM orders WHERE id = $1', [orderId]);
  const timeline = rows[0].timeline || [];
  timeline.push({ status, at: new Date().toISOString(), by });
  await db.query('UPDATE orders SET status = $1, timeline = $2::jsonb WHERE id = $3', [
    status, JSON.stringify(timeline), orderId
  ]);
}

const ACTIVE_STATUSES = ['placed', 'accepted', 'preparing', 'ready', 'picked_up', 'on_way'];

// POST /api/admin/test-push — send a test notification.
// Body: { user_id? } — when user_id is given, the test goes to THAT user's
// registered devices (the customer app rejects the admin test number at
// login, so the admin targets the real user's id instead); when omitted it
// goes to the calling admin's own devices (the original behaviour).
// Admin-only, so targeting a user is a safe support action. This is how
// delivery is verified once FIREBASE_SERVICE_ACCOUNT is set in Railway:
// register a token from an app, then call this. Never exposes any
// credential value.
router.post(
  '/test-push',
  ah(async (req, res) => {
    const { isConfigured, configError, sendToUser } = require('../lib/fcm');
    const targetId = typeof (req.body || {}).user_id === 'string' && req.body.user_id.trim()
      ? req.body.user_id.trim()
      : req.user.id;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(targetId)) {
      return res.status(400).json({ error: 'user_id must be a UUID' });
    }
    if (targetId !== req.user.id) {
      const u = await db.query('SELECT id FROM users WHERE id = $1', [targetId]);
      if (!u.rows[0]) return res.status(404).json({ error: 'User not found' });
    }
    if (!isConfigured()) {
      const { rows } = await db.query('SELECT COUNT(*) AS n FROM push_tokens WHERE user_id = $1', [targetId]);
      return res.json({
        ok: false,
        configured: false,
        reason: configError() || 'FCM sender not configured',
        target_user_id: targetId,
        tokens: Number(rows[0].n),
        sent: 0,
        failed: 0,
        results: [],
      });
    }
    const result = await sendToUser(targetId, {
      title: 'Floop test notification',
      body: 'Push notifications are working.',
      data: { type: 'test' },
    });
    await audit(req, 'test_push', 'user', targetId, { tokens: result.tokens, sent: result.sent, failed: result.failed });
    res.json({
      ok: result.sent > 0,
      configured: true,
      target_user_id: targetId,
      tokens: result.tokens,
      sent: result.sent,
      failed: result.failed,
      results: result.results || [],
    });
  })
);

// ---- Push notifications (admin) ----
// Trending / recommendations use REAL data only: trending = dishes actually
// ordered (delivered) in the last 7 days; recommendations = the dishes in
// that user's own search history. When there is no data the send is refused
// with a clear error — never a hardcoded dish, never an invented value.

async function computeTrending(limit) {
  // Real data only, widest honest net: delivered this week, else ordered
  // this week, else most-searched this week. Copy names the real source.
  const delivered = await trendingOrdered(limit, true);
  if (delivered.length) return { dishes: delivered, source: 'ordered' };
  const ordered = await trendingOrdered(limit, false);
  if (ordered.length) return { dishes: ordered, source: 'ordered' };
  const { rows } = await db.query(
    `SELECT mi.id, mi.name, r.name AS restaurant_name, COUNT(*)::int AS searches
     FROM search_events se,
          LATERAL jsonb_array_elements_text(se.dish_ids) AS dish_id
     JOIN menu_items mi ON mi.id = dish_id::uuid
     JOIN restaurants r ON r.id = mi.restaurant_id
     WHERE se.created_at > now() - interval '7 days'
       AND se.dish_ids IS NOT NULL AND jsonb_typeof(se.dish_ids) = 'array'
       AND COALESCE(r.is_coming_soon, false) = false
     GROUP BY mi.id, mi.name, r.name
     ORDER BY searches DESC, mi.name ASC
     LIMIT $1`, [limit]);
  return { dishes: rows, source: 'searched' };
}

async function trendingOrdered(limit, deliveredOnly) {
  const { rows } = await db.query(
    `SELECT mi.id, mi.name, r.name AS restaurant_name,
            COUNT(DISTINCT o.customer_id)::int AS people_ordered_7d
     FROM order_items oi
     JOIN orders o ON o.id = oi.order_id
     JOIN menu_items mi ON mi.id = oi.menu_item_id
     JOIN restaurants r ON r.id = mi.restaurant_id
     WHERE o.status ${deliveredOnly ? "= 'delivered'" : "NOT IN ('cancelled','rejected')"} AND oi.menu_item_id IS NOT NULL
       AND o.placed_at > now() - interval '7 days'
       AND COALESCE(r.is_coming_soon, false) = false
     GROUP BY mi.id, mi.name, r.name
     ORDER BY people_ordered_7d DESC, mi.name ASC
     LIMIT $1`,
    [limit]
  );
  return rows;
}

function trendingCopy(dishes, source) {
  const bits = dishes.map((d) => `${d.name} at ${d.restaurant_name}`);
  const lead = source === 'searched' ? 'Most searched this week' : 'Most ordered this week';
  return {
    title: 'Trending in Nellore 🔥',
    body: `${lead}: ${bits.join(', ')}.`,
  };
}

async function computeRecommendations(userId, limit) {
  const { rows } = await db.query(
    `SELECT mi.id, mi.name, r.name AS restaurant_name, COUNT(*)::int AS searches
     FROM search_events se,
          LATERAL jsonb_array_elements_text(se.dish_ids) AS dish_id
     JOIN menu_items mi ON mi.id = dish_id::uuid
     JOIN restaurants r ON r.id = mi.restaurant_id
     WHERE se.user_id = $1 AND se.created_at > now() - interval '30 days'
       AND se.dish_ids IS NOT NULL AND jsonb_typeof(se.dish_ids) = 'array'
       AND COALESCE(r.is_coming_soon, false) = false
     GROUP BY mi.id, mi.name, r.name
     ORDER BY searches DESC, mi.name ASC
     LIMIT $2`,
    [userId, limit]
  );
  return rows;
}

function recommendationsCopy(dishes, source) {
  return {
    title: 'Recommended for you 🍽️',
    body: source === 'orders'
      ? `Your favourites are waiting: ${dishes.map((d) => d.name).join(', ')}.`
      : `Based on your recent searches: ${dishes.map((d) => d.name).join(', ')}.`,
  };
}

async function computeRecommendationsAny(userId, limit) {
  const searched = await computeRecommendations(userId, limit);
  if (searched.length) return { dishes: searched, source: 'searches' };
  const { rows } = await db.query(
    `SELECT mi.id, mi.name, r.name AS restaurant_name, COUNT(*)::int AS times_ordered
     FROM order_items oi
     JOIN orders o ON o.id = oi.order_id
     JOIN menu_items mi ON mi.id = oi.menu_item_id
     JOIN restaurants r ON r.id = mi.restaurant_id
     WHERE o.customer_id = $1 AND oi.menu_item_id IS NOT NULL
       AND o.status NOT IN ('cancelled','rejected')
       AND COALESCE(r.is_coming_soon, false) = false
     GROUP BY mi.id, mi.name, r.name
     ORDER BY times_ordered DESC, mi.name ASC
     LIMIT $2`, [userId, limit]);
  return { dishes: rows, source: 'orders' };
}

// Send to every CUSTOMER device token (the broadcast audience). Riders and
// owners get operational pushes, not broadcasts. Admin-role tokens ARE
// included: there is no admin app registering push, so an admin token can
// only be the owner's own phone running the customer app — excluding it
// made test-push arrive while broadcast reported tokens 0 (2026-12-21).
async function sendToAllCustomers(payload, opts) {
  const { isConfigured, configError, sendToToken } = require('../lib/fcm');
  if (!isConfigured()) {
    return { configured: false, reason: configError(), tokens: 0, sent: 0, failed: 0, results: [] };
  }
  // Per USER through sendToUser, never raw tokens. Automatic marketing
  // keeps offers opt-in / cap / quiet / live-order discipline; an admin
  // explicitly pressing Send passes adminInitiated and delivers.
  const { sendToUser } = require('../lib/fcm');
  const { rows } = await db.query("SELECT DISTINCT user_id FROM push_tokens WHERE role IN ('customer', 'admin')");
  let sent = 0; let failed = 0; let tokens = 0; let suppressed = 0;
  const suppressed_reasons = {}; const results = [];
  // Bounded-parallel (10 at a time): per-user policy checks stay intact,
  // but a broadcast no longer waits on one user at a time.
  for (let i = 0; i < rows.length; i += 10) {
    const batch = await Promise.all(rows.slice(i, i + 10).map((r) => sendToUser(r.user_id, payload, opts)));
    for (const res of batch) {
      sent += res.sent || 0; failed += res.failed || 0; tokens += res.tokens || 0;
      if (res.suppressed) {
        suppressed++;
        suppressed_reasons[res.suppressed] = (suppressed_reasons[res.suppressed] || 0) + 1;
      }
      for (const x of res.results || []) results.push(x);
    }
  }
  return { configured: true, tokens, users: rows.length, sent, failed, suppressed, suppressed_reasons, results };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// GET /api/admin/push/stats — how many phones a broadcast would reach.
router.get(
  '/push/stats',
  ah(async (req, res) => {
    const { rows } = await db.query(
      `SELECT COUNT(*)::int AS tokens,
              COUNT(DISTINCT user_id)::int AS users
       FROM push_tokens WHERE role IN ('customer', 'admin')`
    );
    let audiences = {};
    try { audiences = await require('../lib/notification-studio').audienceReach(); } catch (_) {}
    res.json({ customer_tokens: rows[0].tokens, customer_users: rows[0].users, audiences });
  })
);

// GET /api/admin/push/preview-trending — the real trending dishes, no send.
router.get(
  '/push/preview-trending',
  ah(async (req, res) => {
    const { dishes, source } = await computeTrending(3);
    if (!dishes.length) {
      return res.json({ dishes: [], title: null, body: null, message: 'No orders or searches in the last 7 days — nothing trending to send yet.' });
    }
    const copy = trendingCopy(dishes, source);
    res.json({ dishes, source, title: copy.title, body: copy.body });
  })
);

// POST /api/admin/push/send-trending — broadcast the real trending dishes.
router.post(
  '/push/send-trending',
  ah(async (req, res) => {
    const { dishes, source } = await computeTrending(3);
    if (!dishes.length) {
      return res.status(400).json({ error: 'No orders or searches in the last 7 days — nothing trending to send yet.' });
    }
    const copy = trendingCopy(dishes, source);
    const result = await sendToAllCustomers({ ...copy, data: { type: 'trending' } }, { adminInitiated: true });
    await audit(req, 'push_trending', 'broadcast', null, { dishes: dishes.map((d) => d.name), tokens: result.tokens, sent: result.sent, failed: result.failed });
    res.json({ ok: result.sent > 0, ...result, dishes });
  })
);

// GET /api/admin/push/preview-recommendations?user_id= — real dishes from that user's searches.
router.get(
  '/push/preview-recommendations',
  ah(async (req, res) => {
    const userId = String(req.query.user_id || '');
    if (!UUID_RE.test(userId)) return res.status(400).json({ error: 'user_id is required' });
    const u = await db.query('SELECT id, phone, name FROM users WHERE id = $1', [userId]);
    if (!u.rows[0]) return res.status(404).json({ error: 'User not found' });
    const { dishes, source } = await computeRecommendationsAny(userId, 3);
    if (!dishes.length) {
      return res.json({ user: u.rows[0], dishes: [], title: null, body: null, message: 'This user has no recent searches or past orders — nothing to recommend yet.' });
    }
    const copy = recommendationsCopy(dishes, source);
    res.json({ user: u.rows[0], dishes, source, title: copy.title, body: copy.body });
  })
);

// POST /api/admin/push/send-recommendations { user_id }
router.post(
  '/push/send-recommendations',
  ah(async (req, res) => {
    const { sendToUser } = require('../lib/fcm');
    const userId = String((req.body || {}).user_id || '');
    if (!UUID_RE.test(userId)) return res.status(400).json({ error: 'user_id is required' });
    const u = await db.query('SELECT id, phone, name FROM users WHERE id = $1', [userId]);
    if (!u.rows[0]) return res.status(404).json({ error: 'User not found' });
    const { dishes, source } = await computeRecommendationsAny(userId, 3);
    if (!dishes.length) {
      return res.status(400).json({ error: 'This user has no recent searches or past orders — nothing to recommend yet.' });
    }
    const copy = recommendationsCopy(dishes, source);
    const result = await sendToUser(userId, { ...copy, data: { type: 'recommendations' } }, { adminInitiated: true });
    await audit(req, 'push_recommendations', 'user', userId, { dishes: dishes.map((d) => d.name), tokens: result.tokens, sent: result.sent, failed: result.failed });
    res.json({ ok: result.sent > 0, ...result, user: u.rows[0], dishes });
  })
);

// POST /api/admin/push/send { title, body, audience: 'all' | 'user', user_id? }
router.post(
  '/push/send',
  ah(async (req, res) => {
    const { sendToUser } = require('../lib/fcm');
    const title = String((req.body || {}).title || '').trim();
    const body = String((req.body || {}).body || '').trim();
    const audience = (req.body || {}).audience || 'all';
    if (!title || !body) return res.status(400).json({ error: 'title and body are required' });
    if (title.length > 100 || body.length > 300) return res.status(400).json({ error: 'title max 100 chars, body max 300 chars' });
    if (audience === 'user') {
      const userId = String((req.body || {}).user_id || '');
      if (!UUID_RE.test(userId)) return res.status(400).json({ error: 'user_id is required for a single-user send' });
      const u = await db.query('SELECT id FROM users WHERE id = $1', [userId]);
      if (!u.rows[0]) return res.status(404).json({ error: 'User not found' });
      const result = await sendToUser(userId, { title, body, data: { type: 'announcement' } }, { adminInitiated: true });
      await audit(req, 'push_send', 'user', userId, { title, tokens: result.tokens, sent: result.sent, failed: result.failed });
      return res.json({ ok: result.sent > 0, audience: 'user', target_user_id: userId, ...result });
    }
    if (audience !== 'all') return res.status(400).json({ error: "audience must be 'all' or 'user'" });
    const result = await sendToAllCustomers({ title, body, data: { type: 'announcement' } }, { adminInitiated: true });
    await audit(req, 'push_send', 'broadcast', null, { title, tokens: result.tokens, sent: result.sent, failed: result.failed });
    res.json({ ok: result.sent > 0, audience: 'all', ...result });
  })
);

// ---- Notification Studio (Lokesh, 2026-12-22) ----
// Total customization: audience segments, schedule/repeat (IST), deep
// link, sound, image, templates, honest results, history. Admin-initiated
// sends deliver (announcement-class); automatic marketing discipline is
// untouched. Logic lives in lib/notification-studio.js.

// POST /api/admin/push/studio — send now or schedule.
// { title, body, audience, user_id?, route, sound, image_url?, template?,
//   schedule_at? (ISO, IST wall time converted by the panel), repeat? }
router.post(
  '/push/studio',
  ah(async (req, res) => {
    const studio = require('../lib/notification-studio');
    const { value, error } = studio.validateStudioInput(req.body || {});
    if (error) return res.status(400).json({ error });
    if (value.audience === 'user') {
      const u = await db.query('SELECT id FROM users WHERE id = $1', [value.target_user_id]);
      if (!u.rows[0]) return res.status(404).json({ error: 'User not found' });
    }
    const { campaign, result } = await studio.createCampaign(value, req.user.id);
    await audit(req, value.schedule_at ? 'push_studio_schedule' : 'push_studio_send',
      'broadcast', campaign.id,
      { title: value.title, audience: value.audience, repeat: value.repeat_rule,
        tokens: result ? result.tokens : null, sent: result ? result.sent : null,
        failed: result ? result.failed : null });
    res.json({ ok: result ? result.sent > 0 : true, scheduled: !!value.schedule_at,
      campaign, ...(result || {}) });
  })
);

// POST /api/admin/push/studio/test — the exact studio notification, to the
// admin's own phone only. Never recorded as a broadcast.
router.post(
  '/push/studio/test',
  ah(async (req, res) => {
    const studio = require('../lib/notification-studio');
    const { sendToUser } = require('../lib/fcm');
    const { value, error } = studio.validateStudioInput({ ...(req.body || {}), audience: 'all', schedule_at: null, repeat: 'none' });
    if (error) return res.status(400).json({ error });
    const result = await sendToUser(req.user.id, {
      title: value.title, body: value.body,
      image: value.image_url || undefined, sound: value.sound,
      data: { type: 'announcement', route: value.route, studio_test: '1' },
    }, { adminInitiated: true });
    await audit(req, 'push_studio_test', 'user', req.user.id,
      { title: value.title, tokens: result.tokens, sent: result.sent, failed: result.failed });
    res.json({ ok: result.sent > 0, test: true, ...result });
  })
);

// GET /api/admin/push/history — scheduled + past studio sends with results.
router.get(
  '/push/history',
  ah(async (req, res) => {
    const { rows } = await db.query(
      `SELECT c.*, u.name AS target_name, u.phone AS target_phone
         FROM notification_campaigns c
         LEFT JOIN users u ON u.id = c.target_user_id
        ORDER BY (c.status = 'scheduled') DESC,
                 COALESCE(c.next_run_at, c.last_run_at, c.created_at) DESC
        LIMIT 50`);
    res.json({ campaigns: rows });
  })
);

// POST /api/admin/push/history/:id/cancel — stop a scheduled/repeating send.
router.post(
  '/push/history/:id/cancel',
  ah(async (req, res) => {
    if (!UUID_RE.test(String(req.params.id))) return res.status(400).json({ error: 'id must be a UUID' });
    const { rows } = await db.query(
      `UPDATE notification_campaigns
          SET status = 'cancelled', next_run_at = NULL, updated_at = now()
        WHERE id = $1 AND status = 'scheduled' RETURNING *`, [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'No scheduled notification with that id' });
    await audit(req, 'push_studio_cancel', 'broadcast', req.params.id, { title: rows[0].title });
    res.json({ ok: true, campaign: rows[0] });
  })
);

// GET /api/admin/push/dishes?q= — real dishes for the image/deep-link picker.
router.get(
  '/push/dishes',
  ah(async (req, res) => {
    const q = String(req.query.q || '').trim();
    const { rows } = await db.query(
      `SELECT mi.id, mi.restaurant_id, mi.name, mi.image_url, mi.price_paise, r.name AS restaurant_name
         FROM menu_items mi JOIN restaurants r ON r.id = mi.restaurant_id
        WHERE mi.available = true AND COALESCE(r.is_coming_soon, false) = false
          AND ($1 = '' OR mi.name ILIKE '%' || $1 || '%')
        ORDER BY (mi.image_url IS NOT NULL) DESC, mi.name ASC LIMIT 20`, [q]);
    res.json({ dishes: rows });
  })
);

// GET /api/admin/dashboard
router.get(
  '/dashboard',
  ah(async (req, res) => {
    // "Today" in IST (Asia/Kolkata), since the business operates in India
    const now = new Date();
    const istOffsetMs = 5.5 * 60 * 60 * 1000;
    const istNow = new Date(now.getTime() + istOffsetMs);
    istNow.setUTCHours(0, 0, 0, 0);
    const iso = new Date(istNow.getTime() - istOffsetMs).toISOString();

    const q = async (text, params = []) => (await db.query(text, params)).rows[0];
    const qr = async (text, params = []) => (await db.query(text, params)).rows;

    // All independent counts run in parallel — sequential awaits made this
    // endpoint ~9x slower than the database actually needs.
    const [
      ordersToday,
      salesToday,
      activeOrders,
      onlineRiders,
      cancellationsToday,
      refundsToday,
      openTickets,
      contribution,
      counts,
      activeOrdersToday,
      nonCancelledToday,
      topRestaurants
    ] = await Promise.all([
      q("SELECT COUNT(*) AS c FROM orders WHERE placed_at >= $1", [iso]),
      q("SELECT COALESCE(SUM(total_paise),0) AS s FROM orders WHERE placed_at >= $1 AND status != 'cancelled'", [iso]),
      q(`SELECT COUNT(*) AS c FROM orders WHERE status = ANY($1)`, [ACTIVE_STATUSES]),
      q("SELECT COUNT(*) AS c FROM riders WHERE online = true AND status = 'approved'"),
      q("SELECT COUNT(*) AS c FROM orders WHERE placed_at >= $1 AND status = 'cancelled'", [iso]),
      q("SELECT COUNT(*) AS c, COALESCE(SUM(total_paise),0) AS s FROM orders WHERE placed_at >= $1 AND payment_status = 'refunded'", [iso]),
      q("SELECT COUNT(*) AS c FROM support_tickets WHERE status IN ('open','in_progress')"),
      q(`SELECT COALESCE(SUM(o.platform_fee_paise + o.commission_paise - COALESCE(rp.amount_paise, 0)), 0) AS s
         FROM orders o LEFT JOIN rider_payouts rp ON rp.order_id = o.id
         WHERE o.status = 'delivered' AND o.placed_at >= $1`, [iso]),
      q(`SELECT
           (SELECT COUNT(*) FROM restaurants WHERE status = 'approved') AS restaurants,
           (SELECT COUNT(*) FROM riders WHERE status = 'approved') AS riders,
           (SELECT COUNT(DISTINCT customer_id) FROM orders) AS customers`),
      // (18) Full-table IST-today figures — the frontend used to derive these
      // from GET /api/admin/orders, which is LIMIT 100, so they went silently
      // wrong once today exceeded 100 orders. Same definitions the frontend
      // used: active = ACTIVE_STATUSES placed today; top-5 by non-cancelled
      // orders today (revenue breaks ties); avg = revenue / non-cancelled.
      q("SELECT COUNT(*) AS c FROM orders WHERE placed_at >= $1 AND status = ANY($2)", [iso, ACTIVE_STATUSES]),
      q("SELECT COUNT(*) AS n, COALESCE(SUM(total_paise),0) AS s FROM orders WHERE placed_at >= $1 AND status != 'cancelled'", [iso]),
      qr(`SELECT r.id AS restaurant_id, r.name AS restaurant_name,
                 COUNT(*) AS orders, COALESCE(SUM(o.total_paise), 0) AS revenue_paise
          FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
          WHERE o.placed_at >= $1 AND o.status != 'cancelled'
          GROUP BY r.id, r.name
          ORDER BY COUNT(*) DESC, SUM(o.total_paise) DESC
          LIMIT 5`, [iso])
    ]);

    res.json({
      orders_today: Number(ordersToday.c),
      sales_today_paise: Number(salesToday.s),
      active_orders: Number(activeOrders.c),
      active_orders_today: Number(activeOrdersToday.c),
      top_restaurants_today: topRestaurants.map((r) => ({ restaurant_id: r.restaurant_id, restaurant_name: r.restaurant_name, orders: Number(r.orders), revenue_paise: Number(r.revenue_paise) })),
      avg_order_paise: Number(nonCancelledToday.n) ? Math.round(Number(nonCancelledToday.s) / Number(nonCancelledToday.n)) : 0,
      online_riders: Number(onlineRiders.c),
      cancellations_today: Number(cancellationsToday.c),
      refunds_today: { count: Number(refundsToday.c), total_paise: Number(refundsToday.s) },
      open_tickets: Number(openTickets.c),
      contribution_today_paise: Number(contribution.s),
      ...Object.fromEntries(Object.entries(counts).map(([k, v]) => [k, Number(v)]))
    });
  })
);

// ---- Restaurants ----
router.get(
  '/alerts',
  ah(async (req, res) => {
    const q = async (text, params = []) => Number((await db.query(text, params)).rows[0].c);
    // IST start of today for "today" counts
    const now = new Date();
    const istOffsetMs = 5.5 * 60 * 60 * 1000;
    const istNow = new Date(now.getTime() + istOffsetMs);
    istNow.setUTCHours(0, 0, 0, 0);
    const todayIso = new Date(istNow.getTime() - istOffsetMs).toISOString();
    const [newOrders, pendingRestaurants, pendingRiders, openTickets, pendingRefunds] = await Promise.all([
      q("SELECT COUNT(*) AS c FROM orders WHERE status IN ('placed','accepted')"),
      q("SELECT COUNT(*) AS c FROM restaurants WHERE status = 'pending'"),
      q("SELECT COUNT(*) AS c FROM riders WHERE status = 'pending'"),
      q("SELECT COUNT(*) AS c FROM support_tickets WHERE status IN ('open','in_progress')"),
      q("SELECT COUNT(*) AS c FROM orders WHERE payment_status = 'refunded' AND placed_at >= $1", [todayIso])
    ]);
    const openSos = await q("SELECT COUNT(*) AS c FROM sos_alerts WHERE status = 'open'");
    res.json({ newOrders, pendingRestaurants, pendingRiders, openTickets, pendingRefunds, openSos });
  })
);

router.get(
  '/restaurants',
  ah(async (req, res) => {
    const params = [];
    let where = '';
    if (req.query.status) {
      params.push(req.query.status);
      where = `WHERE r.status = $${params.length}`;
    }
    if (req.query.q) {
      params.push(`%${req.query.q}%`);
      where += `${where ? ' AND' : 'WHERE'} r.name ILIKE $${params.length}`;
    }
    const { rows } = await db.query(
      `SELECT r.*, u.name AS owner_name, u.phone AS owner_phone,
              (SELECT COUNT(*) FROM orders o WHERE o.restaurant_id = r.id) AS total_orders
       FROM restaurants r LEFT JOIN users u ON u.id = r.owner_id
       ${where} ORDER BY r.created_at DESC`,
      params
    );
    res.json({ restaurants: rows.map((r) => secure.decryptAndMaskRow(r, RESTAURANT_SECRET_FIELDS, RESTAURANT_MASK_FIELDS)) });
  })
);

router.get(
  '/restaurants/:id',
  ah(async (req, res) => {
    const { rows } = await db.query(
      `SELECT r.*, u.name AS owner_name, u.phone AS owner_phone,
              (SELECT COUNT(*) FROM orders o WHERE o.restaurant_id = r.id) AS total_orders,
              (SELECT COUNT(*) FROM categories c WHERE c.restaurant_id = r.id) AS category_count,
              (SELECT COUNT(*) FROM menu_items m WHERE m.restaurant_id = r.id) AS item_count
       FROM restaurants r
       LEFT JOIN users u ON u.id = r.owner_id WHERE r.id = $1`,
      [req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Restaurant not found' });
    res.json({ restaurant: { ...secure.decryptAndMaskRow(rows[0], RESTAURANT_SECRET_FIELDS, RESTAURANT_MASK_FIELDS), rating_avg: Number(rows[0].rating_avg) } });
  })
);

// PUT /api/admin/restaurants/:id/details - update restaurant details
router.put(
  '/restaurants/:id/details',
  ah(async (req, res) => {
    const b = req.body || {};
    // Empty strings -> null (so time columns don't get invalid "")
    const clean = v => (v === '' || v === undefined ? null : v);
    const name = clean(b.name), address = clean(b.address);
    const fssai = clean(b.fssai_license) != null ? clean(b.fssai_license) : clean(b.fssai);
    const opens_at = clean(b.opens_at), closes_at = clean(b.closes_at);
    const opens_at_we = clean(b.opens_at_we), closes_at_we = clean(b.closes_at_we);
    const lat = clean(b.lat), lng = clean(b.lng);
    // Description/cuisines/pure-veg (2026-12-31): only touched when the
    // caller sends them, so existing Admin saves keep working unchanged.
    const hasDesc = b.description !== undefined;
    const description = hasDesc ? clean(String(b.description || '').trim()) : null;
    const hasCuisines = Array.isArray(b.cuisines);
    const cuisines = hasCuisines
      ? b.cuisines.map((c) => String(c).trim()).filter(Boolean).slice(0, 8) : null;
    const hasPureVeg = b.is_pure_veg !== undefined;
    const { rows } = await db.query(
      `UPDATE restaurants SET 
        name = COALESCE($1, name),
        address = COALESCE($2, address),
        fssai_license = COALESCE($3, fssai_license),
        opens_at = COALESCE($4, opens_at),
        closes_at = COALESCE($5, closes_at),
        lat = COALESCE($6, lat),
        lng = COALESCE($7, lng),
        opens_at_we = COALESCE($8, opens_at_we),
        closes_at_we = COALESCE($9, closes_at_we),
        description = CASE WHEN $11 THEN $12 ELSE description END,
        cuisines = CASE WHEN $13 THEN $14::text[] ELSE cuisines END,
        is_pure_veg = CASE WHEN $15 THEN $16 ELSE is_pure_veg END,
        updated_at = NOW()
       WHERE id = $10 RETURNING *`,
      [name, address, fssai, opens_at, closes_at, lat, lng, opens_at_we, closes_at_we,
       req.params.id, hasDesc, description, hasCuisines, cuisines,
       hasPureVeg, hasPureVeg ? !!b.is_pure_veg : null]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Restaurant not found' });
    await audit(req, 'restaurant_update', 'restaurant', req.params.id, req.body);
    res.json({ restaurant: secure.decryptAndMaskRow(rows[0], RESTAURANT_SECRET_FIELDS, RESTAURANT_MASK_FIELDS) });
  })
);

// PUT /api/admin/restaurants/:id/coming-soon - set coming soon status
router.put(
  '/restaurants/:id/coming-soon',
  ah(async (req, res) => {
    const { is_coming_soon } = req.body;
    const { rows } = await db.query(
      'UPDATE restaurants SET is_coming_soon = $1, updated_at = NOW() WHERE id = $2 RETURNING *',
      [!!is_coming_soon, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Restaurant not found' });
    await audit(req, 'restaurant_coming_soon', 'restaurant', req.params.id, { is_coming_soon: !!is_coming_soon });
    res.json({ restaurant: secure.decryptAndMaskRow(rows[0], RESTAURANT_SECRET_FIELDS, RESTAURANT_MASK_FIELDS) });
  })
);

// PUT /api/admin/restaurants/:id/photo - update restaurant photo
router.put(
  '/restaurants/:id/photo',
  ah(async (req, res) => {
    const image_url = validImageValue(req.body && req.body.image_url, 2000000);
    if (image_url === undefined) {
      return res.status(400).json({ error: 'Invalid restaurant photo' });
    }
    const { rows } = await db.query(
      'UPDATE restaurants SET image_url = $1, updated_at = NOW() WHERE id = $2 RETURNING *',
      [image_url, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Restaurant not found' });
    await audit(req, 'restaurant_photo', 'restaurant', req.params.id, { image_url });
    res.json({ restaurant: secure.decryptAndMaskRow(rows[0], RESTAURANT_SECRET_FIELDS, RESTAURANT_MASK_FIELDS) });
  })
);

// PUT /api/admin/restaurants/:id/status { status: approved|suspended|rejected|pending }
router.put(
  '/restaurants/:id/status',
  ah(async (req, res) => {
    const { status } = req.body;
    if (!['approved', 'suspended', 'rejected', 'pending'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }
    const { rows } = await db.query(
      'UPDATE restaurants SET status = $1 WHERE id = $2 RETURNING *', [status, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Restaurant not found' });
    await audit(req, `restaurant_${status}`, 'restaurant', req.params.id, {});
    // Approving verifies the Aadhar — keep only last 4 digits + flag.
    let restaurant = rows[0];
    if (status === 'approved') {
      const scrub = await scrubRestaurant(req.params.id);
      if (scrub.reason) console.warn('[secure] restaurant ' + req.params.id + ' Aadhar scrub skipped: ' + scrub.reason);
      const fresh = await db.query('SELECT * FROM restaurants WHERE id = $1', [req.params.id]);
      if (fresh.rows[0]) restaurant = fresh.rows[0];
    }
    if (restaurant.owner_id) {
      await notify(restaurant.owner_id, 'Restaurant status update',
        `Your restaurant "${restaurant.name}" is now ${status}.`);
    }
    res.json({ restaurant: secure.decryptAndMaskRow(restaurant, RESTAURANT_SECRET_FIELDS, RESTAURANT_MASK_FIELDS) });
  })
);

// POST /api/admin/restaurants/:id/reset-password { password }
// Admin sets (or resets) the restaurant owner's login password. Finds the
// owner via restaurants.owner_id — the same linkage the approval flow
// creates. Password must be at least 8 chars; the password is never
// returned. (Admin auth is enforced by router.use at the top of this file.)
router.post(
  '/restaurants/:id/reset-password',
  ah(async (req, res) => {
    const { password } = req.body || {};
    if (!password || String(password).length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters' });
    }
    const { rows } = await db.query('SELECT owner_id FROM restaurants WHERE id = $1', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Restaurant not found' });
    if (!rows[0].owner_id) return res.status(404).json({ error: 'Restaurant has no owner account' });
    const hash = await bcrypt.hash(password, 12);
    await db.query(
      'UPDATE users SET password_hash = $1, token_version = COALESCE(token_version, 0) + 1 WHERE id = $2',
      [hash, rows[0].owner_id]);
    await audit(req, 'restaurant_password_reset', 'restaurant', req.params.id, {});
    res.json({ ok: true });
  })
);

// PUT /api/admin/restaurants/:id/bank { bank_verified: boolean }
// Verifying the bank deletes the cancelled cheque photo (minimize rule —
// the cheque was only needed to verify the account). Unverifying just
// clears the flag; the (already deleted) photo is not restored.
router.put(
  '/restaurants/:id/bank',
  ah(async (req, res) => {
    const verified = req.body.bank_verified;
    if (typeof verified !== 'boolean') {
      return res.status(400).json({ error: 'bank_verified must be true or false' });
    }
    const { rows } = await db.query(
      verified
        ? 'UPDATE restaurants SET bank_verified = true, cancelled_cheque_photo = NULL, updated_at = NOW() WHERE id = $1 RETURNING *'
        : 'UPDATE restaurants SET bank_verified = false, updated_at = NOW() WHERE id = $1 RETURNING *',
      [req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Restaurant not found' });
    await audit(req, 'restaurant_bank_verified', 'restaurant', req.params.id, { bank_verified: verified });
    res.json({ restaurant: secure.decryptAndMaskRow(rows[0], RESTAURANT_SECRET_FIELDS, RESTAURANT_MASK_FIELDS) });
  })
);

// DELETE /api/admin/restaurants/:id/bank-details — remove payout details
// on request. Audit records only that deletion happened, never the values.
router.delete(
  '/restaurants/:id/bank-details',
  ah(async (req, res) => {
    const { rows } = await db.query(
      `UPDATE restaurants SET account_holder_name = NULL, bank_account = NULL,
         bank_account_last4 = NULL, ifsc = NULL, upi_id = NULL,
         cancelled_cheque_photo = NULL, bank_verified = false, updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Restaurant not found' });
    await audit(req, 'restaurant_bank_details_deleted', 'restaurant', req.params.id, {});
    res.json({ restaurant: secure.decryptAndMaskRow(rows[0], RESTAURANT_SECRET_FIELDS, RESTAURANT_MASK_FIELDS) });
  })
);

// ---- Riders ----
router.get(
  '/riders',
  ah(async (req, res) => {
    const params = [];
    let where = '';
    if (req.query.status) {
      params.push(req.query.status);
      where = `WHERE rd.status = $${params.length}`;
    }
    const { rows } = await db.query(
      `SELECT rd.*, u.name, u.phone,
              (SELECT COUNT(*) FROM orders o WHERE o.rider_id = rd.id) AS total_deliveries
       FROM riders rd JOIN users u ON u.id = rd.user_id
       ${where} ORDER BY rd.created_at DESC`,
      params
    );
    res.json({ riders: rows.map((r) => ({ ...secure.decryptAndMaskRow(r, RIDER_SECRET_FIELDS, RIDER_MASK_FIELDS), rating_avg: Number(r.rating_avg) })) });
  })
);

// Single rider detail — used by the rider drawer (avoids downloading the full list).
router.get(
  '/riders/:id',
  ah(async (req, res) => {
    const { rows } = await db.query(
      `SELECT rd.*, u.name, u.phone,
              (SELECT COUNT(*) FROM orders o WHERE o.rider_id = rd.id) AS total_deliveries
       FROM riders rd JOIN users u ON u.id = rd.user_id
       WHERE rd.id = $1`,
      [req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Rider not found' });
    const r = rows[0];
    r.rating_avg = Number(r.rating_avg);
    res.json({ rider: secure.decryptAndMaskRow(r, RIDER_SECRET_FIELDS, RIDER_MASK_FIELDS) });
  })
);

router.put(
  '/riders/:id/status',
  ah(async (req, res) => {
    const { status } = req.body;
    if (!['approved', 'suspended', 'rejected', 'pending'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }
    const { rows } = await db.query(
      'UPDATE riders SET status = $1 WHERE id = $2 RETURNING *', [status, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Rider not found' });
    await audit(req, `rider_${status}`, 'rider', req.params.id, {});
    // Approving verifies the documents — keep only last 4 Aadhar digits +
    // flag, delete the document photos.
    let rider = rows[0];
    if (status === 'approved') {
      const scrub = await scrubRider(req.params.id);
      if (scrub.skipped) console.warn('[secure] rider ' + req.params.id + ' Aadhar scrub skipped: ' + scrub.skipped);
      const fresh = await db.query('SELECT * FROM riders WHERE user_id = $1', [rider.user_id]);
      if (fresh.rows[0]) rider = fresh.rows[0];
    }
    await notify(rider.user_id, 'Rider account update', `Your rider account is now ${status}.`);
    res.json({ rider: secure.decryptAndMaskRow(rider, RIDER_SECRET_FIELDS, RIDER_MASK_FIELDS) });
  })
);

// ---- Orders ----
router.get(
  '/orders',
  ah(async (req, res) => {
    const params = [];
    const conds = [];
    if (req.query.status) {
      params.push(req.query.status);
      conds.push(`o.status = $${params.length}`);
    }
    if (req.query.q) {
      params.push(`%${req.query.q}%`);
      const qp = params.length;
      conds.push(`(r.name ILIKE $${qp} OR o.order_number::text ILIKE $${qp} OR COALESCE(o.customer_name, u.name) ILIKE $${qp} OR COALESCE(o.customer_phone, u.phone) ILIKE $${qp})`);
    }
    if (req.query.restaurant_id) {
      params.push(req.query.restaurant_id);
      conds.push(`o.restaurant_id = $${params.length}`);
    }
    if (req.query.rider_id) {
      params.push(req.query.rider_id);
      conds.push(`o.rider_id = $${params.length}`);
    }
    if (req.query.active === '1') {
      params.push(ACTIVE_STATUSES);
      conds.push(`o.status = ANY($${params.length})`);
    }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const { rows } = await db.query(
      // (20261127d) Customer + delivery address for the ops console (N1), the
      // numeric order_number (N2), and restaurant/rider ids (M9 fallbacks).
      `SELECT o.id, o.order_number, o.status, o.total_paise, o.payment_method, o.payment_status, o.placed_at,
              o.order_type, o.restaurant_id, o.rider_id, r.name AS restaurant_name,
              COALESCE(o.customer_name, u.name) AS customer_name,
              COALESCE(o.customer_phone, u.phone) AS customer_phone,
              COALESCE(o.customer_address, NULLIF(CONCAT_WS(', ', COALESCE(o.delivery_label, a.line1), a.line2, a.city), '')) AS delivery_address
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       LEFT JOIN users u ON u.id = o.customer_id
       LEFT JOIN addresses a ON a.id = o.address_id
       ${where} ORDER BY o.placed_at DESC LIMIT 100`,
      params
    );
    res.json({ orders: rows });
  })
);

// GET /api/admin/orders/live-count?restaurant_id=&rider_id= — full-table
// count of live (active-status) orders, for suspend warnings (20261127d,
// M9). The LIMIT-100 /orders list undercounts on busy days.
router.get(
  '/orders/live-count',
  ah(async (req, res) => {
    const params = [ACTIVE_STATUSES];
    const conds = ['o.status = ANY($1)'];
    if (req.query.restaurant_id) {
      params.push(req.query.restaurant_id);
      conds.push(`o.restaurant_id = $${params.length}`);
    }
    if (req.query.rider_id) {
      params.push(req.query.rider_id);
      conds.push(`o.rider_id = $${params.length}`);
    }
    const { rows } = await db.query(
      `SELECT COUNT(*) AS c FROM orders o WHERE ${conds.join(' AND ')}`,
      params
    );
    res.json({ count: Number(rows[0].c) });
  })
);

router.get(
  '/orders/:id',
  ah(async (req, res) => {
    const { rows } = await db.query(
      // (20261127d) Customer + delivery address included: the ops console
      // shows who the order is for and where it is going.
      `SELECT o.id, o.order_number, o.status, o.subtotal_paise, o.discount_paise, o.delivery_fee_paise,
              o.platform_fee_paise, o.tax_paise, o.total_paise, o.payment_method,
              o.payment_status, o.order_type, o.tip_paise, o.no_cutlery, o.delivery_note,
              o.packed_at, o.placed_at, o.delivered_at, o.eta_at, o.timeline,
              r.name AS restaurant_name,
              COALESCE(o.customer_name, cu.name) AS customer_name,
              COALESCE(o.customer_phone, cu.phone) AS customer_phone,
              COALESCE(o.customer_address, NULLIF(CONCAT_WS(', ', COALESCE(o.delivery_label, a.line1), a.line2, a.city), '')) AS delivery_address,
              ru.name AS rider_name, ru.phone AS rider_phone
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       LEFT JOIN users cu ON cu.id = o.customer_id
       LEFT JOIN addresses a ON a.id = o.address_id
       LEFT JOIN riders rd ON rd.id = o.rider_id
       LEFT JOIN users ru ON ru.id = rd.user_id
       WHERE o.id = $1`,
      [req.params.id]
    );
    const order = rows[0];
    if (!order) return res.status(404).json({ error: 'Order not found' });
    delete order.delivery_otp_hash;
    delete order.pickup_otp_hash;
    delete order.pickup_otp_attempts;
    delete order.rider_pickup_attempts;
    const items = await db.query('SELECT * FROM order_items WHERE order_id = $1', [order.id]);
    res.json({ order: { ...order, items: normalizeOrderItems(items.rows) } });
  })
);

// POST /api/admin/orders/:id/assign-rider { rider_id } — live ops intervention
router.post(
  '/orders/:id/assign-rider',
  ah(async (req, res) => {
    const { rider_id } = req.body;
    const oRes = await db.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
    const order = oRes.rows[0];
    if (!order) return res.status(404).json({ error: 'Order not found' });
    const rRes = await db.query("SELECT * FROM riders WHERE id = $1 AND status = 'approved'", [rider_id]);
    if (!rRes.rows[0]) return res.status(400).json({ error: 'Rider not available' });
    if (order.status !== 'ready' || order.rider_id || order.order_type !== 'delivery')
      return res.status(409).json({ error: 'Order is not available for assignment' });
    const rest = await db.query('SELECT lat,lng FROM restaurants WHERE id=$1',[order.restaurant_id]);
    const chk = await riderAssignmentCheck(rRes.rows[0], rest.rows[0]?.lat, rest.rows[0]?.lng, order.trip_id);
    if (!chk.ok) return res.status(409).json({ error: chk.error, reason: chk.reason });
    if (order.trip_id) await db.query("UPDATE orders SET rider_id=$1, offered_to_rider_id=NULL, offer_expires_at=NULL WHERE trip_id=$2 AND status='ready' AND rider_id IS NULL",[rider_id,order.trip_id]);
    else await db.query('UPDATE orders SET rider_id = $1, offered_to_rider_id=NULL, offer_expires_at=NULL WHERE id = $2', [rider_id, order.id]);
    const timeline = order.timeline || [];
    timeline.push({ status: 'rider_assigned', at: new Date().toISOString(), by: 'admin' });
    await db.query('UPDATE orders SET timeline = $1::jsonb WHERE id = $2', [
      JSON.stringify(timeline), order.id
    ]);
    await audit(req, 'assign_rider', 'order', order.id, { rider_id });
    await notify(rRes.rows[0].user_id, 'Delivery assigned',
      `Order from ${order.id.slice(0, 8)} was assigned to you by operations.`);
    res.json({ ok: true });
  })
);

// POST /api/admin/orders/:id/cancel { reason } — live ops intervention
router.post(
  '/orders/:id/cancel',
  ah(async (req, res) => {
    const oRes = await db.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
    const order = oRes.rows[0];
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (['delivered', 'cancelled'].includes(order.status)) {
      return res.status(409).json({ error: `Order already ${order.status}` });
    }
    await transition(order.id, 'cancelled', 'admin');
    // Batch 3 (Minor 1): a paid order cancelled by ops goes to
    // 'refund_pending' like customer/owner cancels — 'refunded' is only set
    // once a real refund has actually happened (admin refund action), so
    // the old immediate 'refunded' both lied in reports and made
    // POST /api/admin/refunds 409 (it requires payment_status 'paid').
    const refundPending = order.payment_status === 'paid';
    // Same 'void' rule as customer/owner cancels: a cancelled order that was
    // never paid must store a terminal non-payable value, not 'pending'.
    const paymentAfterCancel = refundPending ? 'refund_pending' : order.payment_status === 'pending' ? 'void' : order.payment_status;
    await db.query(
      'UPDATE orders SET cancel_reason = $1, payment_status = $2, rider_id = NULL, offered_to_rider_id = NULL WHERE id = $3',
      [req.body.reason || 'Cancelled by operations', paymentAfterCancel, order.id]
    );
    await audit(req, 'cancel_order', 'order', order.id, { reason: req.body.reason });
    const cancelBody = `Your order was cancelled by operations.${refundPending ? ' Your payment will be refunded.' : ''}`;
    await notify(order.customer_id, 'Order cancelled', cancelBody);
    pushToUser(order.customer_id, {
      title: 'Order cancelled',
      body: cancelBody,
      data: { type: 'order_status', order_id: order.id, status: 'cancelled' },
    });
    // Release the rider (parity with owner cancel): the order must not sit
    // in a rider's active list, and the rider must be told, not left to
    // discover it on the next poll.
    if (order.rider_id) {
      try {
        const r = await db.query('SELECT user_id FROM riders WHERE id = $1', [order.rider_id]);
        if (r.rows[0]) {
          const riderBody = `Order #${order.order_number || order.id} was cancelled by operations. You no longer need to pick it up.`;
          await notify(r.rows[0].user_id, 'Order cancelled', riderBody);
          pushToUser(r.rows[0].user_id, {
            title: 'Order cancelled',
            body: riderBody,
            data: { type: 'order_status', order_id: order.id, status: 'cancelled' },
          });
        }
      } catch (e) { console.error('[admin-cancel] rider notify failed', e.message); }
    }
    // 'refunded' kept for the admin app's toast (it reads data.refunded);
    // it means "a refund is due", same boolean as refund_pending.
    res.json({ ok: true, refund_pending: refundPending, refunded: refundPending });
  })
);

// ---- Pricing ----
// Server-side range validation (2026-11-27): an admin typo must never set
// a ₹1,00,000 platform fee or a -50% commission. Returns an error string
// or null. Bounds are sanity limits, not business policy.
function validatePricingValue(key, value) {
  const intIn = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
  const numIn = (v, lo, hi) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
  switch (key) {
    case 'platform_fee_paise': return intIn(value, 0, 10000) ? null : 'platform_fee_paise must be an integer 0-10000 paise';
    case 'default_commission_pct': return numIn(value, 0, 100) ? null : 'default_commission_pct must be 0-100';
    case 'commission_tiers': {
      if (!value || typeof value !== 'object' || !Array.isArray(value.tiers) || !value.tiers.length) return 'commission_tiers.tiers must be a non-empty array';
      let prev = -1;
      for (const t of value.tiers) {
        if (!t || typeof t !== 'object') return 'commission_tiers entries must be objects';
        if (!numIn(t.pct, 0, 100)) return 'commission_tiers pct must be 0-100';
        if (t.up_to_paise !== null && t.up_to_paise !== undefined) {
          if (!intIn(t.up_to_paise, 0, 100000000)) return 'commission_tiers up_to_paise must be an integer >= 0 or null';
          if (t.up_to_paise <= prev) return 'commission_tiers up_to_paise must increase';
          prev = t.up_to_paise;
        }
      }
      return null;
    }
    case 'eta_minutes': return intIn(value, 1, 240) ? null : 'eta_minutes must be an integer 1-240'; // retired b951 (flat ETA), kept settable only
    case 'prep_lead_minutes': return intIn(value, 1, 240) ? null : 'prep_lead_minutes must be an integer 1-240';
    case 'travel_minutes_per_km': return numIn(value, 0.1, 30) ? null : 'travel_minutes_per_km must be 0.1-30';
    case 'eta_assignment_minutes': return intIn(value, 0, 60) ? null : 'eta_assignment_minutes must be an integer 0-60';
    case 'eta_buffer_minutes': return intIn(value, 0, 30) ? null : 'eta_buffer_minutes must be an integer 0-30';
    case 'otw_flat_fee_paise': return intIn(value, 0, 10000) ? null : 'otw_flat_fee_paise must be an integer 0-10000 paise';
    case 'offer_good_per_km': return numIn(value, 0, 100) ? null : 'offer_good_per_km must be 0-100';
    case 'offer_ok_per_km': return numIn(value, 0, 100) ? null : 'offer_ok_per_km must be 0-100';
    case 'ready_order_expiry_minutes':
      return value === null || intIn(value, 5, 1440) ? null : 'ready_order_expiry_minutes must be null or an integer 5-1440';
    case 'dish_ratings_customer_visible':
      return typeof value === 'boolean' ? null : 'dish_ratings_customer_visible must be a boolean';
    case 'support_phone':
    case 'call_to_order_phone':
      return typeof value === 'string' && value.length <= 20 ? null : 'call_to_order_phone must be a string of at most 20 characters';
    case 'tax_rates': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return 'tax_rates must be an object';
      for (const k of Object.keys(value)) {
        if (!numIn(value[k], 0, 100)) return `tax_rates.${k} must be 0-100`;
      }
      return null;
    }
    case 'customer_fee': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return 'customer_fee must be an object';
      if (value.base_paise !== undefined && !intIn(value.base_paise, 0, 10000)) return 'customer_fee.base_paise must be an integer 0-10000';
      if (value.free_km !== undefined && !numIn(value.free_km, 0, 50)) return 'customer_fee.free_km must be 0-50';
      if (value.per_km_paise !== undefined && !intIn(value.per_km_paise, 0, 10000)) return 'customer_fee.per_km_paise must be an integer 0-10000';
      if (value.unknown_distance_paise !== undefined && !intIn(value.unknown_distance_paise, 0, 10000)) return 'customer_fee.unknown_distance_paise must be an integer 0-10000';
      if (value.slabs !== undefined) {
        if (!Array.isArray(value.slabs) || !value.slabs.length) return 'customer_fee.slabs must be a non-empty array';
        for (const t of value.slabs) {
          if (!t || typeof t !== 'object') return 'customer_fee.slabs entries must be objects';
          if (t.up_to_km !== null && t.up_to_km !== undefined && !numIn(t.up_to_km, 0, 1000)) return 'customer_fee.slabs.up_to_km must be 0-1000 or null';
          if (!intIn(t.rate_paise_per_km, 0, 10000)) return 'customer_fee.slabs.rate_paise_per_km must be an integer 0-10000';
        }
      }
      if (value.tiers !== undefined) {
        if (!Array.isArray(value.tiers)) return 'customer_fee.tiers must be an array';
        for (const t of value.tiers) {
          if (!t || typeof t !== 'object') return 'customer_fee.tiers entries must be objects';
          if (t.min_paise !== undefined && !intIn(t.min_paise, 0, 10000000)) return 'customer_fee.tiers.min_paise must be an integer >= 0';
          if (t.min_order_paise !== undefined && !intIn(t.min_order_paise, 0, 10000000)) return 'customer_fee.tiers.min_order_paise must be an integer >= 0';
          if (t.free_km !== undefined && !numIn(t.free_km, 0, 50)) return 'customer_fee.tiers.free_km must be 0-50';
        }
      }
      return null;
    }
    case 'delivery_tiers':
    case 'rider_payout_tiers': {
      if (!Array.isArray(value)) return `${key} must be an array`;
      for (const t of value) {
        if (!t || typeof t !== 'object') return `${key} entries must be objects`;
        if (t.upto_km !== undefined && !numIn(t.upto_km, 0, 1000)) return `${key}.upto_km must be 0-1000`;
        if (t.rate_paise !== undefined && !intIn(t.rate_paise, 0, 10000)) return `${key}.rate_paise must be an integer 0-10000`;
      }
      return null;
    }
    case 'budget_threshold_paise': return intIn(value, 100, 1000000) ? null : 'budget_threshold_paise must be an integer 100-1000000 paise';
    default: return 'Unknown pricing key';
  }
}

// GET /api/admin/eta-accuracy — b985 predicted vs actual (no UI yet).
// Fills actuals from delivered_at first, then reports count, average and
// median error, and the last 20 predictions with their components.
router.get(
  '/eta-accuracy',
  ah(async (req, res) => {
    const { etaAccuracy, etaLearned } = require('../lib/eta');
    const report = await etaAccuracy(db);
    const learned = await etaLearned(db);
    res.json({ ...report, learned: { assignment_minutes: learned.assignment,
      travel_minutes_per_km: learned.travelPerKm,
      restaurants_with_learned_prep: Object.keys(learned.prepByRest).length,
      samples: learned.samples } });
  })
);

router.get(
  '/pricing',
  ah(async (req, res) => {
    const { rows } = await db.query('SELECT key, value FROM pricing_config ORDER BY key');
    res.json({ pricing: Object.fromEntries(rows.map((r) => [r.key, r.value])) });
  })
);

// PUT /api/admin/pricing { key, value } — changes apply to new orders instantly
router.put(
  '/pricing',
  ah(async (req, res) => {
    const { key, value } = req.body;
    const allowed = ['delivery_tiers', 'rider_payout_tiers', 'platform_fee_paise', 'default_commission_pct', 'commission_tiers', 'eta_minutes', 'prep_lead_minutes', 'travel_minutes_per_km', 'eta_assignment_minutes', 'eta_buffer_minutes', 'call_to_order_phone', 'support_phone', 'tax_rates', 'otw_flat_fee_paise', 'customer_fee', 'offer_good_per_km', 'offer_ok_per_km', 'ready_order_expiry_minutes', 'dish_ratings_customer_visible', 'budget_threshold_paise'];
    if (!allowed.includes(key)) return res.status(400).json({ error: 'Unknown pricing key' });
    const err = validatePricingValue(key, value);
    if (err) return res.status(400).json({ error: err });
    // Upsert: new keys (offer_*, ready_order_expiry_minutes, dish_ratings_*)
    // must be settable even though they were only just seeded.
    const { rows } = await db.query(
      `INSERT INTO pricing_config (key, value) VALUES ($2, $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value RETURNING *`,
      [JSON.stringify(value), key]
    );
    invalidatePricingConfig(); // admin edit applies now, not after the 30s cache
    invalidatePublicCache('config'); // /api/config shows the edit now too
    await audit(req, 'pricing_update', 'pricing_config', key, { value });
    res.json({ pricing: rows[0] });
  })
);

// ---- Coupons ----
// Server-side coupon validation (2026-11-27): bounds on value/min/max and
// a valid_from < valid_to window. `merged` is the create body or the
// existing row merged with the update body.
// Admin date inputs send date-only strings ("2026-12-31"). Stored raw, a
// valid_to lands at midnight at the START of that day, so the coupon reads
// expired on its last day. Pin date-only values to IST day bounds:
// valid_from = start of day, valid_to = end of day (Nellore time).
function couponDate(value, endOfDay) {
  if (!value) return null;
  const s = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s + (endOfDay ? 'T23:59:59+05:30' : 'T00:00:00+05:30');
  return s;
}
function validateCoupon(merged) {
  if (merged.code !== undefined && (typeof merged.code !== 'string' || !merged.code.trim() || merged.code.trim().length > 30)) {
    return 'code must be 1-30 characters';
  }
  if (merged.discount_type !== undefined && !['flat', 'percent'].includes(merged.discount_type)) {
    return 'discount_type must be flat or percent';
  }
  if (merged.value !== undefined) {
    const v = Number(merged.value);
    if (!Number.isInteger(v) || v < 1) return 'value must be an integer >= 1';
    if (merged.discount_type === 'percent' && v > 100) return 'percent value must be 1-100';
    if (merged.discount_type === 'flat' && v > 100000) return 'flat value must be 1-100000 paise';
  }
  if (merged.min_order_paise !== undefined && merged.min_order_paise !== null) {
    const v = Number(merged.min_order_paise);
    if (!Number.isInteger(v) || v < 0) return 'min_order_paise must be an integer >= 0';
  }
  if (merged.max_discount_paise !== undefined && merged.max_discount_paise !== null) {
    const v = Number(merged.max_discount_paise);
    if (!Number.isInteger(v) || v < 0) return 'max_discount_paise must be an integer >= 0';
  }
  if (merged.valid_from && merged.valid_to && new Date(merged.valid_from) >= new Date(merged.valid_to)) {
    return 'valid_from must be before valid_to';
  }
  return null;
}
router.get(
  '/coupons',
  ah(async (req, res) => {
    const { rows } = await db.query('SELECT * FROM coupons ORDER BY created_at DESC');
    res.json({ coupons: rows });
  })
);

router.post(
  '/coupons',
  ah(async (req, res) => {
    const { code, discount_type, value, min_order_paise, max_discount_paise, valid_from, valid_to, active, requires_student, is_public } = req.body;
    if (!code || !discount_type || value == null) {
      return res.status(400).json({ error: 'code, discount_type and value are required' });
    }
    if (!['flat', 'percent'].includes(discount_type)) {
      return res.status(400).json({ error: 'discount_type must be flat or percent' });
    }
    const couponErr = validateCoupon({ code, discount_type, value, min_order_paise, max_discount_paise, valid_from, valid_to });
    if (couponErr) return res.status(400).json({ error: couponErr });
    const { rows } = await db.query(
      `INSERT INTO coupons (code, discount_type, value, min_order_paise, max_discount_paise, valid_from, valid_to, active, requires_student, is_public)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [String(code).trim().toUpperCase(), discount_type, Math.round(Number(value)),
       min_order_paise || 0, max_discount_paise != null ? Math.round(Number(max_discount_paise)) : null,
       couponDate(valid_from, false), couponDate(valid_to, true), active !== false, !!requires_student,
       is_public !== false]
    );
    await audit(req, 'coupon_create', 'coupon', rows[0].id, { code });
    res.status(201).json({ coupon: rows[0] });
  })
);

router.put(
  '/coupons/:id',
  ah(async (req, res) => {
    const fields = ['code', 'discount_type', 'value', 'min_order_paise', 'max_discount_paise', 'valid_from', 'valid_to', 'active', 'requires_student', 'is_public'];
    const existing = await db.query('SELECT * FROM coupons WHERE id = $1', [req.params.id]);
    if (!existing.rows[0]) return res.status(404).json({ error: 'Coupon not found' });
    // Validate the merged row so a partial update (e.g. value only) is
    // still checked against the coupon's real discount_type.
    const merged = { ...existing.rows[0] };
    for (const f of fields) if (req.body[f] !== undefined) merged[f] = req.body[f];
    const couponErr = validateCoupon(merged);
    if (couponErr) return res.status(400).json({ error: couponErr });
    const sets = [];
    const params = [];
    for (const f of fields) {
      if (req.body[f] !== undefined) {
        let v = req.body[f];
        if (f === 'code') v = String(v).trim().toUpperCase();
        if (f === 'valid_from') v = couponDate(v, false);
        if (f === 'valid_to') v = couponDate(v, true);
        params.push(v);
        sets.push(`${f} = $${params.length}`);
      }
    }
    if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });
    params.push(req.params.id);
    const { rows } = await db.query(
      `UPDATE coupons SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`, params);
    if (!rows[0]) return res.status(404).json({ error: 'Coupon not found' });
    await audit(req, 'coupon_update', 'coupon', req.params.id, req.body);
    res.json({ coupon: rows[0] });
  })
);

router.delete(
  '/coupons/:id',
  ah(async (req, res) => {
    await db.query('DELETE FROM coupons WHERE id = $1', [req.params.id]);
    await audit(req, 'coupon_delete', 'coupon', req.params.id, {});
    res.json({ ok: true });
  })
);


// ---- Restaurant payouts (poster commission model, Lokesh 2026-12-25) ----
// GET /api/admin/payouts?end=YYYY-MM-DD&days=3
// Read-only: computes what Floop owes each restaurant, moves no money.
// Base = delivered orders' net food sales (subtotal - discount), excluding
// delivery fee, platform fee, GST and tip (existing computeQuote truth:
// commission is on net items). Refunded/void orders excluded. Each IST
// day takes ONE flat tier rate from pricing_config commission_tiers.
// Payable = sales - commission. COD cash sits with rider/Floop, so this
// payable is what Floop transfers; GST collected is shown separately and
// is NOT added to payable (restaurant GST handling unchanged).
router.get(
  '/payouts',
  ah(async (req, res) => {
    const days = Math.min(31, Math.max(1, parseInt(req.query.days, 10) || 3));
    let end = String(req.query.end || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(end)) {
      const r = await db.query("SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date::text AS d");
      end = r.rows[0].d;
    }
    const { loadPricingConfig, commissionTierFor } = require('../lib/pricing');
    const config = await loadPricingConfig(db);
    const tiers = config.commissionTiers;
    const { rows: rests } = await db.query(
      `SELECT id, name, status, bank_account_last4, bank_verified
       FROM restaurants ORDER BY name`);
    const { rows: agg } = await db.query(
      `SELECT restaurant_id,
              (placed_at AT TIME ZONE 'Asia/Kolkata')::date::text AS day,
              COUNT(*)::int AS orders,
              COALESCE(SUM(GREATEST(subtotal_paise - discount_paise, 0)),0)::bigint AS sales_paise,
              COALESCE(SUM(tax_paise),0)::bigint AS tax_paise,
              COALESCE(SUM(CASE WHEN payment_method='cod' THEN total_paise ELSE 0 END),0)::bigint AS cod_total_paise
       FROM orders
       WHERE status = 'delivered'
         AND payment_status NOT IN ('refunded','void','refund_pending')
         AND (placed_at AT TIME ZONE 'Asia/Kolkata')::date
             BETWEEN ($1::date - ($2::int - 1)) AND $1::date
       GROUP BY restaurant_id, day`,
      [end, days]
    );
    const byKey = {};
    for (const a of agg) byKey[a.restaurant_id + '|' + a.day] = a;
    const dates = [];
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(end + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() - i);
      dates.push(d.toISOString().slice(0, 10));
    }
    const restaurants = rests.map((r) => {
      const dayRows = dates.map((day) => {
        const a = byKey[r.id + '|' + day];
        const sales = a ? Number(a.sales_paise) : 0;
        const tier = commissionTierFor(sales, tiers);
        const pct = tier ? Number(tier.pct) : null;
        const commission = pct == null ? null : Math.round((sales * pct) / 100);
        return {
          date: day,
          orders: a ? a.orders : 0,
          sales_paise: sales,
          commission_pct: pct,
          commission_paise: commission,
          payable_paise: commission == null ? null : sales - commission,
          tax_paise: a ? Number(a.tax_paise) : 0,
          cod_total_paise: a ? Number(a.cod_total_paise) : 0
        };
      });
      const sum = (k) => dayRows.reduce((t, d) => t + (d[k] || 0), 0);
      return {
        id: r.id, name: r.name, status: r.status,
        bank_last4: r.bank_account_last4 || null,
        bank_verified: !!r.bank_verified,
        days: dayRows,
        total_orders: sum('orders'),
        total_sales_paise: sum('sales_paise'),
        total_commission_paise: tiers ? sum('commission_paise') : null,
        total_payable_paise: tiers ? sum('payable_paise') : null
      };
    }).sort((a, b2) => (b2.total_payable_paise || 0) - (a.total_payable_paise || 0));
    res.json({
      end_date: end, days, dates,
      commission_tiers: tiers,
      base: 'net_food_sales_excl_delivery_platform_gst_tip',
      restaurants,
      grand_total_payable_paise: tiers
        ? restaurants.reduce((t, r) => t + (r.total_payable_paise || 0), 0) : null
    });
  })
);

// ---- Settlements ----
router.get(
  '/settlements',
  ah(async (req, res) => {
    const params = [];
    let where = '';
    if (req.query.restaurant_id) {
      params.push(req.query.restaurant_id);
      where = `WHERE s.restaurant_id = $${params.length}`;
    }
    const { rows } = await db.query(
      `SELECT s.*, r.name AS restaurant_name FROM settlements s
       JOIN restaurants r ON r.id = s.restaurant_id
       ${where} ORDER BY s.period_start DESC`,
      params
    );
    res.json({ settlements: rows });
  })
);

// POST /api/admin/settlements { restaurant_id, period_start, period_end }
router.post(
  '/settlements',
  ah(async (req, res) => {
    const { restaurant_id, period_start, period_end } = req.body;
    if (!restaurant_id || !period_start || !period_end) {
      return res.status(400).json({ error: 'restaurant_id, period_start and period_end are required' });
    }
    const agg = await db.query(
      `SELECT COALESCE(SUM(total_paise),0) AS gross,
              COALESCE(SUM(commission_paise),0) AS commission,
              COALESCE(SUM(CASE WHEN payment_status='refunded' THEN total_paise ELSE 0 END),0) AS refunds
       FROM orders
       WHERE restaurant_id = $1 AND status = 'delivered'
         AND placed_at::date BETWEEN $2 AND $3`,
      [restaurant_id, period_start, period_end]
    );
    const gross = Number(agg.rows[0].gross);
    const commission = Number(agg.rows[0].commission);
    const refunds = Number(agg.rows[0].refunds);
    const net = gross - commission - refunds;
    const { rows } = await db.query(
      `INSERT INTO settlements (restaurant_id, period_start, period_end, gross_paise, commission_paise, refunds_paise, net_paise)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [restaurant_id, period_start, period_end, gross, commission, refunds, net]
    );
    await audit(req, 'settlement_create', 'settlement', rows[0].id, { restaurant_id, period_start, period_end });
    res.status(201).json({ settlement: rows[0] });
  })
);

router.post(
  '/settlements/:id/pay',
  ah(async (req, res) => {
    const { rows } = await db.query(
      "UPDATE settlements SET status = 'paid', paid_at = now() WHERE id = $1 RETURNING *",
      [req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Settlement not found' });
    await audit(req, 'settlement_paid', 'settlement', req.params.id, {});
    res.json({ settlement: rows[0] });
  })
);

// ---- Refunds ----
router.get(
  '/refunds/history',
  ah(async (req, res) => {
    const { rows } = await db.query(
      `SELECT o.id, o.total_paise, o.payment_status, o.placed_at, o.customer_id,
              COALESCE(o.customer_phone, u.phone) AS customer_phone,
              COALESCE(o.customer_name, u.name) AS customer_name,
              r.name AS restaurant_name
       FROM orders o
       LEFT JOIN users u ON u.id = o.customer_id
       LEFT JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.payment_status = 'refunded'
       ORDER BY o.placed_at DESC LIMIT 100`
    );
    res.json({ refunds: rows });
  })
);

router.post(
  '/refunds',
  ah(async (req, res) => {
    const { order_id, reason } = req.body;
    const oRes = await db.query('SELECT * FROM orders WHERE id = $1', [order_id]);
    const order = oRes.rows[0];
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (order.payment_status !== 'paid') {
      return res.status(409).json({ error: `Cannot refund an order with payment status ${order.payment_status}` });
    }
    await db.query("UPDATE orders SET payment_status = 'refunded' WHERE id = $1", [order.id]);
    const tl = (await db.query('SELECT timeline FROM orders WHERE id = $1', [order.id])).rows[0].timeline || [];
    tl.push({ status: 'refunded', at: new Date().toISOString(), by: 'admin' });
    await db.query('UPDATE orders SET timeline = $1::jsonb WHERE id = $2', [JSON.stringify(tl), order.id]);
    await audit(req, 'refund', 'order', order.id, { reason, amount_paise: order.total_paise });
    await notify(order.customer_id, 'Refund issued',
      `Rs ${(order.total_paise / 100).toFixed(2)} has been refunded for your order.`);
    pushToUser(order.customer_id, {
      title: 'Refund issued',
      body: `Rs ${(order.total_paise / 100).toFixed(2)} has been refunded for your order.`,
      data: { type: 'order_status', order_id: order.id, status: 'refunded' },
    });
    res.json({ ok: true, refunded_paise: order.total_paise });
  })
);

// ---- Support tickets ----
router.get(
  '/tickets',
  ah(async (req, res) => {
    const params = [];
    const conds = [];
    if (req.query.status) {
      params.push(req.query.status);
      conds.push(`t.status = $${params.length}`);
    }
    if (req.query.category) {
      params.push(req.query.category);
      conds.push(`t.category = $${params.length}`);
    }
    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    const { rows } = await db.query(
      // No customer PII in admin: ticket list shows no names or phone numbers.
      // (Ticket detail shows the customer's orders as transaction context.)
      `SELECT t.* FROM support_tickets t
       ${where} ORDER BY t.created_at DESC LIMIT 100`,
      params
    );
    res.json({ tickets: rows });
  })
);

router.put(
  '/tickets/:id',
  ah(async (req, res) => {
    const { status, resolution_note } = req.body;
    if (!['open', 'in_progress', 'resolved', 'closed'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }
    // Closing a ticket REQUIRES a resolution note explaining refunded / not refunded.
    if ((status === 'resolved' || status === 'closed') && !(resolution_note || '').trim()) {
      return res.status(400).json({ error: 'A resolution note is required to close a ticket (refunded or not, and why)' });
    }
    const { rows } = await db.query(
      `UPDATE support_tickets SET status = $1,
         resolution_note = COALESCE($2, resolution_note)
       WHERE id = $3 RETURNING *`,
      [status, (resolution_note || '').trim() || null, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Ticket not found' });
    await audit(req, 'ticket_update', 'support_ticket', req.params.id, { status });
    if (status === 'resolved' || status === 'closed') {
      await notify(rows[0].user_id, 'Support ticket resolved ✅',
        `Resolution: ${rows[0].resolution_note}`);
    }
    res.json({ ticket: rows[0] });
  })
);

// POST /api/admin/tickets/:id/resolve-action { action: 'refund'|'reorder', resolution_note }
// "Food never arrived" unhappy path: admin picks refund or fresh reorder.
// Resolution note is required (same rule as closing a ticket).
router.post(
  '/tickets/:id/resolve-action',
  ah(async (req, res) => {
    const { action, resolution_note } = req.body;
    if (!['refund', 'reorder'].includes(action)) {
      return res.status(400).json({ error: 'Action must be refund or reorder' });
    }
    if (!(resolution_note || '').trim()) {
      return res.status(400).json({ error: 'A resolution note is required' });
    }
    const t = await db.query('SELECT * FROM support_tickets WHERE id = $1', [req.params.id]);
    const ticket = t.rows[0];
    if (!ticket) return res.status(404).json({ error: 'Ticket not found' });
    if (!ticket.order_id) return res.status(400).json({ error: 'Ticket has no order attached' });
    const o = await db.query('SELECT * FROM orders WHERE id = $1', [ticket.order_id]);
    const order = o.rows[0];
    if (!order) return res.status(404).json({ error: 'Order not found' });

    let note = (resolution_note || '').trim();
    if (action === 'refund') {
      if (!['paid', 'collected'].includes(order.payment_status)) {
        return res.status(409).json({ error: `Order payment is '${order.payment_status}' — nothing to refund` });
      }
      await db.query("UPDATE orders SET payment_status = 'refunded' WHERE id = $1", [order.id]);
      note = `Refunded Rs ${(order.total_paise / 100).toFixed(2)}. ${note}`;
      await notify(order.customer_id, 'Refund issued 💸',
        `Rs ${(order.total_paise / 100).toFixed(2)} has been refunded for your order. ${note}`);
      pushToUser(order.customer_id, {
        title: 'Refund issued 💸',
        body: `Rs ${(order.total_paise / 100).toFixed(2)} has been refunded for your order. ${note}`,
        data: { type: 'order_status', order_id: order.id, status: 'refunded' },
      });
    } else {
      // Reorder: clone the order fresh (no discount carried over) and let the
      // restaurant + rider flow pick it up as a new 'placed' order.
      // Every order gets its own number + delivery OTP, same as customer placement.
      let cloneNumber = null;
      for (let i = 0; i < 12; i++) {
        const num = 'MN-' + String(require('crypto').randomInt(100000, 1000000));
        const chk = await db.query('SELECT 1 FROM orders WHERE order_number = $1', [num]);
        if (!chk.rows.length) { cloneNumber = num; break; }
      }
      if (!cloneNumber) cloneNumber = 'MN-' + String(Date.now()).slice(-6);
      const cloneOtp = String(require('crypto').randomInt(1000, 10000));
      const cloneOtpHash = await bcrypt.hash(cloneOtp, 8);
      const { rows } = await db.query(
        `INSERT INTO orders (customer_id, restaurant_id, address_id, order_type, table_id,
            subtotal_paise, delivery_fee_paise, platform_fee_paise, tax_paise, tip_paise,
            total_paise, payment_method, delivery_note, no_cutlery,
            recipient_name, recipient_phone, order_number, delivery_otp_hash)
         SELECT customer_id, restaurant_id, address_id, order_type, table_id,
            subtotal_paise, delivery_fee_paise, platform_fee_paise, tax_paise, tip_paise,
            (subtotal_paise + delivery_fee_paise + platform_fee_paise + tax_paise + tip_paise),
            payment_method, delivery_note, no_cutlery,
            recipient_name, recipient_phone, $2, $3
         FROM orders WHERE id = $1 RETURNING id`,
        [order.id, cloneNumber, cloneOtpHash]
      );
      const newId = rows[0].id;
      await db.query(
        `INSERT INTO order_items (order_id, menu_item_id, name_snapshot, unit_price_paise, qty, instructions, person_name, customizations)
         SELECT $1, menu_item_id, name_snapshot, unit_price_paise, qty, instructions, person_name, customizations
         FROM order_items WHERE order_id = $2`,
        [newId, order.id]
      );
      note = `Fresh reorder placed for you. ${note}`;
      await notify(order.customer_id, 'Your reorder is on its way 🍱',
        `We've placed a fresh order (${cloneNumber}) for you at no extra charge. Your delivery OTP is ${cloneOtp} — share it with your rider. ${note}`);
    }
    await db.query(
      `UPDATE support_tickets SET status = 'resolved', resolution_note = $1 WHERE id = $2`,
      [note, ticket.id]
    );
    await audit(req, 'ticket_resolve_action', 'support_ticket', ticket.id, { action });
    res.json({ ok: true, action });
  })
);

// GET /api/admin/tickets/:id — ticket + the customer's orders as transaction context (no customer PII)
router.get(
  '/tickets/:id',
  ah(async (req, res) => {
    const t = await db.query('SELECT * FROM support_tickets WHERE id = $1', [req.params.id]);
    if (!t.rows[0]) return res.status(404).json({ error: 'Ticket not found' });
    const ticket = t.rows[0];
    const orders = await db.query(
      `SELECT o.id, o.status, o.total_paise, o.payment_status, o.placed_at,
              r.name AS restaurant_name
       FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.customer_id = $1 ORDER BY o.placed_at DESC LIMIT 20`,
      [ticket.user_id]
    );
    res.json({ ticket, customer_orders: orders.rows });
  })
);

// ---- Reports ----
router.get(
  '/reports/summary',
  ah(async (req, res) => {
    const from = req.query.from ? new Date(req.query.from) : new Date(Date.now() - 30 * 864e5);
    const to = req.query.to ? new Date(req.query.to) : new Date();
    // A date-only "to" parses as midnight; extend to end of day so the whole day is included
    to.setHours(23, 59, 59, 999);
    const f = from.toISOString();
    const t = to.toISOString();

    const totals = await db.query(
      `SELECT COUNT(*) AS orders, COALESCE(SUM(total_paise),0) AS sales,
              COALESCE(AVG(total_paise),0) AS avg_order
       FROM orders WHERE placed_at BETWEEN $1 AND $2 AND status != 'cancelled'`,
      [f, t]
    );
    const byDay = await db.query(
      `SELECT placed_at::date AS day, COUNT(*) AS orders, COALESCE(SUM(total_paise),0) AS sales
       FROM orders WHERE placed_at BETWEEN $1 AND $2 AND status != 'cancelled'
       GROUP BY day ORDER BY day`,
      [f, t]
    );
    const topRestaurants = await db.query(
      `SELECT r.name, COUNT(o.id) AS orders, COALESCE(SUM(o.total_paise),0) AS sales
       FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.placed_at BETWEEN $1 AND $2 AND o.status != 'cancelled'
       GROUP BY r.name ORDER BY sales DESC LIMIT 10`,
      [f, t]
    );
    const byStatus = await db.query(
      `SELECT status, COUNT(*) AS orders FROM orders
       WHERE placed_at BETWEEN $1 AND $2 GROUP BY status`,
      [f, t]
    );
    res.json({
      totals: {
        orders: Number(totals.rows[0].orders),
        sales_paise: Number(totals.rows[0].sales),
        avg_order_paise: Math.round(Number(totals.rows[0].avg_order))
      },
      by_day: byDay.rows,
      top_restaurants: topRestaurants.rows,
      by_status: byStatus.rows
    });
  })
);

// ---- Restaurant sales report ----
router.get(
  '/reports/restaurant-sales',
  ah(async (req, res) => {
    const from = req.query.from ? new Date(req.query.from) : new Date(Date.now() - 30 * 864e5);
    const to = req.query.to ? new Date(req.query.to) : new Date();
    to.setHours(23, 59, 59, 999);
    const f = from.toISOString();
    const t = to.toISOString();
    const { rows } = await db.query(
      `SELECT r.id, r.name, r.status,
              COUNT(o.id) AS orders,
              COALESCE(SUM(o.total_paise), 0) AS sales_paise,
              COALESCE(AVG(o.total_paise), 0) AS avg_order_paise
       FROM restaurants r
       LEFT JOIN orders o ON o.restaurant_id = r.id
         AND o.placed_at BETWEEN $1 AND $2
         AND o.status != 'cancelled'
       GROUP BY r.id, r.name, r.status
       ORDER BY sales_paise DESC, r.name ASC`,
      [f, t]
    );
    const list = rows.map(x => ({
      id: x.id,
      name: x.name,
      status: x.status,
      orders: Number(x.orders),
      sales_paise: Number(x.sales_paise),
      avg_order_paise: Math.round(Number(x.avg_order_paise))
    }));
    res.json({ restaurants: list });
  })
);

// ---- SOS alerts ----
// GET /api/admin/sos-alerts — open/acknowledged rider SOS alerts, newest first
router.get(
  '/sos-alerts',
  ah(async (req, res) => {
    const { rows } = await db.query(
      `SELECT s.*, u.name AS rider_name, u.phone AS rider_phone
       FROM sos_alerts s
       JOIN riders r ON r.id = s.rider_id
       JOIN users u ON u.id = r.user_id
       WHERE s.status IN ('open','acknowledged')
       ORDER BY s.created_at DESC LIMIT 50`
    );
    res.json({ alerts: rows });
  })
);

// PUT /api/admin/sos-alerts/:id { status: 'acknowledged' | 'resolved' }
router.put(
  '/sos-alerts/:id',
  ah(async (req, res) => {
    const status = req.body.status;
    if (!['acknowledged', 'resolved'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }
    const { rows } = await db.query(
      'UPDATE sos_alerts SET status = $1 WHERE id = $2 RETURNING id',
      [status, req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'SOS alert not found' });
    await audit(req, 'sos_' + status, 'sos_alert', req.params.id, {});
    res.json({ ok: true });
  })
);

// ---- Quests ----
// GET /api/admin/quests — all quests, newest first
router.get(
  '/quests',
  ah(async (req, res) => {
    const { rows } = await db.query('SELECT * FROM quests ORDER BY created_at DESC');
    res.json({ quests: rows });
  })
);

// POST /api/admin/quests { name, target_deliveries, bonus_paise, starts_at, ends_at, active? }
router.post(
  '/quests',
  ah(async (req, res) => {
    const b = req.body || {};
    if (!b.name || !b.target_deliveries || b.bonus_paise == null || !b.starts_at || !b.ends_at) {
      return res.status(400).json({ error: 'name, target_deliveries, bonus_paise, starts_at and ends_at are required' });
    }
    const { rows } = await db.query(
      `INSERT INTO quests (name, target_deliveries, bonus_paise, starts_at, ends_at, active)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [b.name, b.target_deliveries, b.bonus_paise, b.starts_at, b.ends_at, b.active !== false]
    );
    await audit(req, 'quest_create', 'quest', rows[0].id, { name: b.name });
    res.json({ quest: rows[0] });
  })
);

// PUT /api/admin/quests/:id { name?, target_deliveries?, bonus_paise?, starts_at?, ends_at?, active? }
router.put(
  '/quests/:id',
  ah(async (req, res) => {
    const b = req.body || {};
    const fields = [];
    const vals = [];
    const allowed = ['name', 'target_deliveries', 'bonus_paise', 'starts_at', 'ends_at', 'active'];
    for (const k of allowed) {
      if (b[k] !== undefined) { fields.push(k + ' = $' + (vals.length + 1)); vals.push(b[k]); }
    }
    if (!fields.length) return res.status(400).json({ error: 'Nothing to update' });
    vals.push(req.params.id);
    const { rows } = await db.query(
      `UPDATE quests SET ${fields.join(', ')} WHERE id = $${vals.length} RETURNING *`, vals
    );
    if (!rows.length) return res.status(404).json({ error: 'Quest not found' });
    await audit(req, 'quest_update', 'quest', req.params.id, b);
    res.json({ quest: rows[0] });
  })
);

// DELETE /api/admin/quests/:id
router.delete(
  '/quests/:id',
  ah(async (req, res) => {
    const { rows } = await db.query('DELETE FROM quests WHERE id = $1 RETURNING id', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Quest not found' });
    await audit(req, 'quest_delete', 'quest', req.params.id, {});
    res.json({ ok: true });
  })
);

router.get(
  '/audit-logs',
  ah(async (req, res) => {
    const { rows } = await db.query(
      `SELECT al.*, u.name AS admin_name FROM audit_logs al
       LEFT JOIN users u ON u.id = al.admin_id
       ORDER BY al.created_at DESC LIMIT 100`
    );
    res.json({ logs: rows.map((row) => ({ ...row, meta: sanitizeAuditMeta(row.meta || {}) })) });
  })
);

// GET /api/admin/encryption-status — proves the DATA_ENC_KEY is live.
// Returns ONLY { keySet: boolean } — no key material ever leaves the server.
router.get(
  '/encryption-status',
  ah(async (req, res) => {
    res.json({ keySet: !!secure.getKey() });
  })
);

// ---- Restaurant onboarding applications ----
router.get(
  '/applications',
  ah(async (req, res) => {
    const { rows } = await db.query(
      "SELECT * FROM restaurant_applications ORDER BY created_at DESC"
    );
    res.json({ applications: rows.map((r) => {
      const shaped = secure.decryptAndMaskRow(r, APPLICATION_SECRET_FIELDS, RESTAURANT_MASK_FIELDS);
      delete shaped.password_hash;
      return shaped;
    }) });
  })
);

// PUT /api/admin/applications/:id { status: approved|rejected, admin_note? }
// Approving creates the owner profile (separate role profile), the restaurant
// (verified=true), and notifies the applicant.
router.put(
  '/applications/:id',
  ah(async (req, res) => {
    const { status, admin_note } = req.body;
    if (!['approved', 'rejected'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }
    const aRes = await db.query('SELECT * FROM restaurant_applications WHERE id = $1', [req.params.id]);
    const app = aRes.rows[0];
    if (!app) return res.status(404).json({ error: 'Application not found' });
    if (app.status !== 'pending') return res.status(409).json({ error: `Application already ${app.status}` });

    await db.query('UPDATE restaurant_applications SET status = $1, admin_note = $2 WHERE id = $3',
      [status, admin_note || null, app.id]);

    if (status === 'approved') {
      // Find or create the owner's restaurant_owner profile (same phone, own
      // profile). The login password chosen at apply time was held as a
      // hash on the application (no unverified credential existed before
      // approval); it becomes the account password now. An existing
      // account keeps its current password — approval never overwrites it.
      let uRes = await db.query(
        "SELECT * FROM users WHERE phone = $1 AND role = 'restaurant_owner'", [app.phone]
      );
      let owner = uRes.rows[0];
      if (!owner) {
        const c = await db.query(
          "INSERT INTO users (phone, name, role, password_hash) VALUES ($1, $2, 'restaurant_owner', $3) RETURNING *",
          [app.phone, app.owner_name, app.password_hash || null]
        );
        owner = c.rows[0];
      } else if (!owner.password_hash && app.password_hash) {
        await db.query('UPDATE users SET password_hash = $1 WHERE id = $2',
          [app.password_hash, owner.id]);
      }
      await db.query('UPDATE restaurant_applications SET password_hash = NULL WHERE id = $1', [app.id]);
      // Confidential storage: the restaurant keeps only the last 4 Aadhar
      // digits + a verified flag — never the full number. If the number
      // cannot be read (encrypted, no key yet) the original value is
      // preserved as-is so the migration can scrub it later.
      // Bank details are NOT scrubbed at approval — settlements need them.
      // They are copied verbatim (already encrypted with the same key).
      // If the bank was already verified, the cheque photo is deleted now
      // (minimize rule); otherwise it is kept until PUT .../bank verifies it.
      const appLast4 = secure.aadharLast4(app.aadhar);
      const rRes = await db.query(
        `INSERT INTO restaurants (owner_id, name, address, lat, lng, phone, image_url, fssai, aadhar, aadhar_last4, aadhar_verified, verified, status,
           account_holder_name, bank_account, bank_account_last4, ifsc, upi_id, cancelled_cheque_photo, bank_verified,
           description, cuisines, opens_at, closes_at, opens_at_we, closes_at_we)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,true,'approved',$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24) RETURNING *`,
        [owner.id, app.restaurant_name, app.address, app.lat, app.lng, app.phone || null, app.photo_url, app.fssai,
         appLast4 ? null : (app.aadhar || null), appLast4, !!appLast4,
         app.account_holder_name || null, app.bank_account || null, app.bank_account_last4 || null,
         app.ifsc || null, app.upi_id || null,
         app.bank_verified ? null : (app.cancelled_cheque_photo || null), !!app.bank_verified,
         app.description || null, app.cuisines || [], app.opens_at || null, app.closes_at || null,
         app.opens_at_we || null, app.closes_at_we || null]
      );
      await scrubApplication(app.id);
      await seedSuggestedCats(db, rRes.rows[0].id);
      await notify(owner.id, '🎉 Your restaurant is live!',
        `"${app.restaurant_name}" is verified and open for business on Mana Nellore!`);
      await audit(req, 'application_approved', 'restaurant', rRes.rows[0].id, { application_id: app.id });
    } else {
      await db.query('UPDATE restaurant_applications SET password_hash = NULL WHERE id = $1', [app.id]);
      await audit(req, 'application_rejected', 'restaurant_application', app.id, { admin_note });
    }
    res.json({ ok: true, status });
  })
);

// POST /api/admin/restaurants/onboard — admin onboards a restaurant directly
// (for busy owners who can't fill the application themselves).
// Creates the owner profile + a live, verified restaurant in one step.
router.post(
  '/restaurants/onboard',
  ah(async (req, res) => {
    const { restaurant_name, owner_name, phone, address, lat, lng, fssai, aadhar, photo_url,
      account_holder_name, bank_account, ifsc, upi_id, cancelled_cheque_photo } = req.body || {};
    if (!restaurant_name || !String(restaurant_name).trim() ||
        !owner_name || !String(owner_name).trim()) {
      return res.status(400).json({ error: 'Restaurant name and owner name are required' });
    }
    const cleanPhone = String(phone || '').replace(/\D/g, '').slice(-10);
    if (!/^[6-9]\d{9}$/.test(cleanPhone)) {
      return res.status(400).json({ error: 'A valid 10-digit mobile number is required' });
    }
    if (!address || !String(address).trim()) {
      return res.status(400).json({ error: 'Restaurant address is required' });
    }
    // FSSAI optional at onboarding (collected later); null/empty -> null.
    const cleanAadhar = String(aadhar || '').replace(/\D/g, '');
    if (cleanAadhar && !secure.validAadhar(cleanAadhar)) {
      return res.status(400).json({ error: 'Enter a valid 12-digit Aadhar number' });
    }
    // Optional bank details (settlements): validated + encrypted on write.
    const bankErr = bank.validateBankFields({ bank_account, ifsc, upi_id });
    if (bankErr) return res.status(400).json({ error: bankErr });
    const bw = bank.bankWriteValues({ account_holder_name, bank_account, ifsc, upi_id, cancelled_cheque_photo });
    if (photo_url && validImageValue(photo_url, 2000000) === undefined) {
      return res.status(400).json({ error: 'Invalid restaurant photo' });
    }
    // Find or create the owner's restaurant_owner profile (same phone, own profile)
    let uRes = await db.query(
      "SELECT * FROM users WHERE phone = $1 AND role = 'restaurant_owner'", [cleanPhone]
    );
    let owner = uRes.rows[0];
    if (!owner) {
      const c = await db.query(
        "INSERT INTO users (phone, name, role) VALUES ($1, $2, 'restaurant_owner') RETURNING *",
        [cleanPhone, String(owner_name).trim()]
      );
      owner = c.rows[0];
    }
    // Confidential storage: the admin just verified the Aadhar — keep only
    // the last 4 digits + a verified flag, never the full number.
    const onboardLast4 = /^\d{12}$/.test(cleanAadhar) ? cleanAadhar.slice(-4) : null;
    const rRes = await db.query(
      `INSERT INTO restaurants (owner_id, name, address, lat, lng, phone, image_url, fssai, aadhar, aadhar_last4, aadhar_verified, verified, status,
         account_holder_name, bank_account, bank_account_last4, ifsc, upi_id, cancelled_cheque_photo)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,true,'approved',$12,$13,$14,$15,$16,$17) RETURNING *`,
      [owner.id, String(restaurant_name).trim(), String(address).trim(),
       lat || null, lng || null, cleanPhone,
       (photo_url ? validImageValue(photo_url, 2000000) : null), (fssai && String(fssai).trim() ? String(fssai).trim() : null), null, onboardLast4, !!onboardLast4,
       bw.account_holder_name, bw.bank_account, bw.bank_account_last4, bw.ifsc, bw.upi_id,
       bw.cancelled_cheque_photo]
    );
    await seedSuggestedCats(db, rRes.rows[0].id);
    await notify(owner.id, '🎉 Your restaurant is live!',
      `"${String(restaurant_name).trim()}" is verified and open for business on Mana Nellore!`);
    await audit(req, 'restaurant_onboarded_by_admin', 'restaurant', rRes.rows[0].id,
      { restaurant_name: String(restaurant_name).trim(), phone: cleanPhone });
    res.status(201).json({ restaurant: secure.decryptAndMaskRow(rRes.rows[0], RESTAURANT_SECRET_FIELDS, RESTAURANT_MASK_FIELDS) });
  })
);

// Restaurants missing a photo — chase list
router.get(
  '/restaurants-missing-photo',
  ah(async (req, res) => {
    const { rows } = await db.query(
      `SELECT id, name, status FROM restaurants
       WHERE image_url IS NULL OR image_url = ''
       ORDER BY created_at DESC`
    );
    res.json({ restaurants: rows.map((r) => secure.decryptAndMaskRow(r, RESTAURANT_SECRET_FIELDS, RESTAURANT_MASK_FIELDS)) });
  })
);

// ---- Call-me-back requests ----
router.get(
  '/callbacks',
  ah(async (req, res) => {
    const { rows } = await db.query(
      // Phone only: the customer explicitly asked for a call back.
      // No name join — admin does not need customer identities here.
      `SELECT c.id, c.phone, c.order_id, c.reason, c.status, c.created_at
       FROM callback_requests c
       WHERE c.status = 'open' ORDER BY c.created_at ASC`
    );
    res.json({ callbacks: rows });
  })
);

router.put(
  '/callbacks/:id',
  ah(async (req, res) => {
    const { rows } = await db.query(
      "UPDATE callback_requests SET status = 'done' WHERE id = $1 RETURNING *", [req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Callback not found' });
    await audit(req, 'callback_done', 'callback_request', req.params.id, {});
    await notify(rows[0].user_id, 'We called you back 📞',
      'Thanks for your patience — our team has closed your callback request.');
    res.json({ ok: true });
  })
);

// ---- Rider COD cash settlement ----
router.get(
  '/rider-cod',
  ah(async (req, res) => {
    const { rows } = await db.query(
      `SELECT rd.id AS rider_id, u.name AS rider_name, u.phone AS rider_phone,
              COALESCE(SUM(l.amount_paise) FILTER (WHERE l.settled = false), 0) AS cash_in_hand_paise,
              COALESCE(SUM(p.amount_paise) FILTER (WHERE p.status = 'pending'), 0) AS pending_earnings_paise
       FROM riders rd
       JOIN users u ON u.id = rd.user_id
       LEFT JOIN rider_cod_ledger l ON l.rider_id = rd.id
       LEFT JOIN rider_payouts p ON p.rider_id = rd.id
       GROUP BY rd.id, u.name, u.phone
       HAVING COALESCE(SUM(l.amount_paise) FILTER (WHERE l.settled = false), 0) > 0
       ORDER BY cash_in_hand_paise DESC`
    );
    res.json({
      riders: rows.map((r) => ({
        rider_id: r.rider_id,
        rider_name: r.rider_name,
        rider_phone: r.rider_phone,
        cash_in_hand_paise: Number(r.cash_in_hand_paise),
        pending_earnings_paise: Number(r.pending_earnings_paise),
        owes_paise: Number(r.cash_in_hand_paise) - Number(r.pending_earnings_paise)
      }))
    });
  })
);

// POST /api/admin/rider-cod/:riderId/settle — mark all unsettled COD as settled (cash received)
router.post(
  '/rider-cod/:riderId/settle',
  ah(async (req, res) => {
    const r = await db.query(
      `UPDATE rider_cod_ledger SET settled = true, settled_at = now()
       WHERE rider_id = $1 AND settled = false RETURNING amount_paise`,
      [req.params.riderId]
    );
    const total = r.rows.reduce((a, x) => a + Number(x.amount_paise), 0);
    await audit(req, 'cod_settled', 'rider', req.params.riderId, { amount_paise: total });
    res.json({ ok: true, settled_paise: total, entries: r.rows.length });
  })
);

// ---- Student applications ----
router.get(
  '/student-applications',
  ah(async (req, res) => {
    const { rows } = await db.query(
      // No name/phone join: admin verifies the college ID photo only.
      `SELECT s.id, s.id_photo, s.college, s.status, s.created_at
       FROM student_applications s
       WHERE s.status = 'pending' ORDER BY s.created_at ASC`
    );
    res.json({ applications: rows });
  })
);

router.put(
  '/student-applications/:id',
  ah(async (req, res) => {
    const { status } = req.body;
    if (!['approved', 'rejected'].includes(status)) return res.status(400).json({ error: 'Invalid status' });
    const { rows } = await db.query(
      'UPDATE student_applications SET status = $1 WHERE id = $2 RETURNING *', [status, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Application not found' });
    if (status === 'approved') {
      await db.query('UPDATE users SET is_student = true WHERE id = $1', [rows[0].user_id]);
      await notify(rows[0].user_id, '🎓 Student discount unlocked!',
        'Your student status is verified — look for the STUDENT10 coupon at checkout!');
    }
    await audit(req, 'student_' + status, 'student_application', req.params.id, {});
    res.json({ ok: true });
  })
);

// ---- Collections (Taste of Nellore, festival specials) ----
router.get(
  '/collections',
  ah(async (req, res) => {
    const { rows } = await db.query('SELECT * FROM collections ORDER BY sort_order, name');
    // One batched member query for ALL collections (was one query per
    // collection — N+1; mirrors the public collections route).
    if (rows.length) {
      const rs = await db.query(
        `SELECT cr.collection_id, r.id, r.name FROM collection_restaurants cr
         JOIN restaurants r ON r.id = cr.restaurant_id WHERE cr.collection_id = ANY($1)`,
        [rows.map((c) => c.id)]
      );
      const byCollection = {};
      for (const m of rs.rows) (byCollection[m.collection_id] = byCollection[m.collection_id] || []).push({ id: m.id, name: m.name });
      for (const c of rows) c.restaurants = byCollection[c.id] || [];
    }
    res.json({ collections: rows });
  })
);

router.post(
  '/collections',
  ah(async (req, res) => {
    const { name, description, restaurant_ids, sort_order } = req.body;
    const image_url = validImageValue(req.body.image_url, 2000000);
    if (image_url === undefined) return res.status(400).json({ error: 'Invalid collection picture' });
    if (!name || String(name).length > 120 || String(description || '').length > 500) {
      return res.status(400).json({ error: 'name is required (max 120 chars)' });
    }
    const { rows } = await db.query(
      `INSERT INTO collections (name, description, image_url, sort_order)
       VALUES ($1,$2,$3,$4) RETURNING *`,
      [name, description || null, image_url || null, sort_order || 0]
    );
    if (Array.isArray(restaurant_ids) && restaurant_ids.length) {
      // Bulk insert (was one INSERT per restaurant — N+1).
      await db.query(
        `INSERT INTO collection_restaurants (collection_id, restaurant_id)
         SELECT $1, unnest($2::uuid[]) ON CONFLICT DO NOTHING`,
        [rows[0].id, restaurant_ids]
      );
    }
    await audit(req, 'collection_create', 'collection', rows[0].id, { name });
    res.status(201).json({ collection: rows[0] });
  })
);

router.put(
  '/collections/:id',
  ah(async (req, res) => {
    const { name, description, active, sort_order, restaurant_ids } = req.body;
    const image_url = req.body.image_url === undefined
      ? null : validImageValue(req.body.image_url, 2000000);
    if (image_url === undefined) return res.status(400).json({ error: 'Invalid collection picture' });
    const { rows } = await db.query(
      `UPDATE collections SET name = COALESCE($1, name), description = COALESCE($2, description),
         image_url = COALESCE($3, image_url), active = COALESCE($4, active),
         sort_order = COALESCE($5, sort_order)
       WHERE id = $6 RETURNING *`,
      [name || null, description || null, image_url || null,
       active != null ? !!active : null, sort_order != null ? sort_order : null, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Collection not found' });
    if (Array.isArray(restaurant_ids)) {
      await db.query('DELETE FROM collection_restaurants WHERE collection_id = $1', [req.params.id]);
      if (restaurant_ids.length) {
        await db.query(
          `INSERT INTO collection_restaurants (collection_id, restaurant_id)
           SELECT $1, unnest($2::uuid[]) ON CONFLICT DO NOTHING`,
          [req.params.id, restaurant_ids]
        );
      }
    }
    await audit(req, 'collection_update', 'collection', req.params.id, {});
    res.json({ collection: rows[0] });
  })
);

router.delete(
  '/collections/:id',
  ah(async (req, res) => {
    await db.query('DELETE FROM collections WHERE id = $1', [req.params.id]);
    await audit(req, 'collection_delete', 'collection', req.params.id, {});
    res.json({ ok: true });
  })
);

// ---- Banner promotions (customer-app hero banners, managed no-code) ----
router.get(
  '/banner-promotions',
  ah(async (req, res) => {
    const { rows } = await db.query(
      `SELECT bp.*, r.name AS restaurant_name
       FROM banner_promotions bp JOIN restaurants r ON r.id = bp.restaurant_id
       ORDER BY bp.created_at DESC`
    );
    res.json({ promotions: rows });
  })
);

router.post(
  '/banner-promotions',
  ah(async (req, res) => {
    const { restaurant_id, title, image_url, starts_at, ends_at } = req.body || {};
    if (!restaurant_id) return res.status(400).json({ error: 'restaurant_id is required' });
    if (!title || !String(title).trim()) return res.status(400).json({ error: 'title is required' });
    const rest = await db.query('SELECT id, image_url FROM restaurants WHERE id = $1', [restaurant_id]);
    if (!rest.rows[0]) return res.status(404).json({ error: 'Restaurant not found' });
    const start = starts_at ? new Date(starts_at) : new Date();
    if (isNaN(start.getTime())) return res.status(400).json({ error: 'Invalid starts_at' });
    // No end date given -> runs 1 week from the start (the admin presets
    // always send one; this is only a safety default).
    const end = ends_at ? new Date(ends_at) : new Date(start.getTime() + 7 * 86400000);
    if (isNaN(end.getTime())) return res.status(400).json({ error: 'Invalid ends_at' });
    if (end <= start) return res.status(400).json({ error: 'ends_at must be after starts_at' });
    // No picture given -> fall back to the restaurant's own photo so the
    // banner always has an image.
    const cleanImg = image_url ? validImageValue(String(image_url).trim(), 2000000) : null;
    if (image_url && !cleanImg) return res.status(400).json({ error: 'Invalid banner picture' });
    const img = cleanImg || rest.rows[0].image_url || null;
    const { rows } = await db.query(
      `INSERT INTO banner_promotions (restaurant_id, title, image_url, starts_at, ends_at)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [restaurant_id, String(title).trim(), img, start.toISOString(), end.toISOString()]
    );
    await audit(req, 'banner_promotion_create', 'banner_promotion', rows[0].id, { restaurant_id, title: rows[0].title });
    invalidatePublicCache('banners'); // customer hero updates now, not after 60s
    res.status(201).json({ promotion: rows[0] });
  })
);

router.put(
  '/banner-promotions/:id',
  ah(async (req, res) => {
    const { restaurant_id, title, image_url, starts_at, ends_at } = req.body || {};
    if (image_url && validImageValue(String(image_url).trim(), 2000000) === undefined) {
      return res.status(400).json({ error: 'Invalid banner picture' });
    }
    const cur = await db.query('SELECT * FROM banner_promotions WHERE id = $1', [req.params.id]);
    if (!cur.rows[0]) return res.status(404).json({ error: 'Promotion not found' });
    if (restaurant_id) {
      const rest = await db.query('SELECT id FROM restaurants WHERE id = $1', [restaurant_id]);
      if (!rest.rows[0]) return res.status(404).json({ error: 'Restaurant not found' });
    }
    const start = starts_at ? new Date(starts_at) : new Date(cur.rows[0].starts_at);
    const end = ends_at ? new Date(ends_at) : (cur.rows[0].ends_at ? new Date(cur.rows[0].ends_at) : null);
    if (isNaN(start.getTime())) return res.status(400).json({ error: 'Invalid starts_at' });
    if (end && isNaN(end.getTime())) return res.status(400).json({ error: 'Invalid ends_at' });
    if (end && end <= start) return res.status(400).json({ error: 'ends_at must be after starts_at' });
    const { rows } = await db.query(
      `UPDATE banner_promotions SET restaurant_id = COALESCE($1, restaurant_id), title = COALESCE($2, title),
         image_url = COALESCE($3, image_url), starts_at = COALESCE($4, starts_at), ends_at = $5
       WHERE id = $6 RETURNING *`,
      [restaurant_id || null, title ? String(title).trim().slice(0, 160) : null,
       (image_url ? validImageValue(String(image_url).trim(), 2000000) : null) || null,
       starts_at ? start.toISOString() : null, end ? end.toISOString() : null, req.params.id]
    );
    await audit(req, 'banner_promotion_update', 'banner_promotion', req.params.id, {});
    invalidatePublicCache('banners'); // customer hero updates now, not after 60s
    res.json({ promotion: rows[0] });
  })
);

router.delete(
  '/banner-promotions/:id',
  ah(async (req, res) => {
    await db.query('DELETE FROM banner_promotions WHERE id = $1', [req.params.id]);
    await audit(req, 'banner_promotion_delete', 'banner_promotion', req.params.id, {});
    invalidatePublicCache('banners'); // customer hero updates now, not after 60s
    res.json({ ok: true });
  })
);

// ---- Verify a restaurant (✓ badge) ----
router.put(
  '/restaurants/:id/verify',
  ah(async (req, res) => {
    const { rows } = await db.query(
      'UPDATE restaurants SET verified = $1 WHERE id = $2 RETURNING id, verified',
      [req.body.verified !== false, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Restaurant not found' });
    await audit(req, 'restaurant_verify', 'restaurant', req.params.id, { verified: rows[0].verified });
    res.json({ ok: true, verified: rows[0].verified });
  })
);


// ---- Customer management ----
// GET /api/admin/customers — list customers with order stats
router.get(
  '/customers',
  ah(async (req, res) => {
    const q = (req.query.q || '').trim();
    const params = [];
    let where = "u.role = 'customer'";
    if (q) {
      params.push('%' + q + '%');
      where += ' AND (u.name ILIKE $1 OR u.phone ILIKE $1)';
    }
    const { rows } = await db.query(
      `SELECT u.id, u.phone, u.name, u.is_blocked, u.created_at,
              COUNT(o.id) AS order_count,
              COALESCE(SUM(CASE WHEN o.status = 'delivered' THEN o.total_paise ELSE 0 END), 0) AS spent_paise,
              MAX(o.placed_at) AS last_order_at
       FROM users u
       LEFT JOIN orders o ON o.customer_id = u.id
       WHERE ${where}
       GROUP BY u.id, u.phone, u.name, u.is_blocked, u.created_at
       ORDER BY MAX(o.placed_at) DESC NULLS LAST, u.created_at DESC
       LIMIT 100`,
      params
    );
    res.json({ customers: rows });
  })
);

// GET /api/admin/customers/:id — customer detail with order history
router.get(
  '/customers/:id',
  ah(async (req, res) => {
    const { rows: urows } = await db.query(
      `SELECT u.id, u.phone, u.name, u.is_blocked, u.created_at, u.referral_code,
              (SELECT name FROM users r WHERE r.id = u.referred_by) AS referred_by_name
       FROM users u WHERE u.id = $1 AND u.role = 'customer'`,
      [req.params.id]
    );
    if (!urows[0]) return res.status(404).json({ error: 'Customer not found' });
    const { rows: orders } = await db.query(
      `SELECT o.id, o.order_number, o.status, o.total_paise, o.placed_at,
              r.name AS restaurant_name
       FROM orders o
       LEFT JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.customer_id = $1
       ORDER BY o.placed_at DESC LIMIT 50`,
      [req.params.id]
    );
    res.json({ customer: urows[0], orders });
  })
);

// PUT /api/admin/customers/:id/block — block/unblock a customer
router.put(
  '/customers/:id/block',
  ah(async (req, res) => {
    const blocked = !!req.body.blocked;
    const { rows } = await db.query(
      `UPDATE users SET is_blocked = $1 WHERE id = $2 AND role = 'customer' RETURNING id, is_blocked`,
      [blocked, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Customer not found' });
    await audit(req, blocked ? 'customer_block' : 'customer_unblock', 'customer', req.params.id, { blocked });
    res.json({ ok: true, is_blocked: rows[0].is_blocked });
  })
);

module.exports = router;// ---- Menu items (admin) ----
// GET /api/admin/restaurants/:id/menu/items - list all menu items
router.get(
  '/restaurants/:id/menu/items',
  ah(async (req, res) => {
    const { rows } = await db.query(
      'SELECT * FROM menu_items WHERE restaurant_id = $1 ORDER BY sort_order, name',
      [req.params.id]
    );
    res.json({ items: rows });
  })
);

// POST /api/admin/restaurants/:id/menu/items - create menu item
router.post(
  '/restaurants/:id/menu/items',
  ah(async (req, res) => {
    const b = req.body || {};
    // Resolve category name to category_id
    let categoryId = b.category_id || null;
    if (!categoryId && b.category) {
      const c = await db.query(
        'SELECT id FROM categories WHERE restaurant_id = $1 AND LOWER(name) = LOWER($2) LIMIT 1',
        [req.params.id, b.category.trim()]
      );
      if (c.rows[0]) categoryId = c.rows[0].id;
    }
    if (!b.name || !String(b.name).trim() || String(b.name).length > 120 ||
        String(b.description || '').length > 1000) {
      return res.status(400).json({ error: 'Dish name is required (max 120 chars)' });
    }
    const pricePaise = Number(b.price_paise);
    if (!Number.isFinite(pricePaise) || pricePaise < 0 || pricePaise > 10000000) {
      return res.status(400).json({ error: 'Invalid dish price' });
    }
    let imageUrl = b.image_url || null;
    if (imageUrl && validImageValue(imageUrl, 2000000) === undefined) {
      return res.status(400).json({ error: 'Invalid dish photo' });
    }
    // If base64 data URL, upload to Cloudinary
    if (imageUrl && imageUrl.startsWith('data:image/')) {
      imageUrl = await uploadToCloudinary(imageUrl, 'menu');
    }
    let calories = null;
    if (b.calories !== undefined && b.calories !== null && b.calories !== '') {
      calories = parseInt(b.calories, 10);
      if (!Number.isFinite(calories) || calories < 0 || calories > 5000) {
        return res.status(400).json({ error: 'Calories must be a whole number 0–5000' });
      }
    }
    let protein = null;
    if (b.protein !== undefined && b.protein !== null && b.protein !== '') {
      protein = parseFloat(b.protein);
      if (!Number.isFinite(protein) || protein < 0 || protein > 500) {
        return res.status(400).json({ error: 'Protein must be a number 0–500' });
      }
    }
    const { rows } = await db.query(
      `INSERT INTO menu_items (restaurant_id, name, price_paise, category_id, description, veg, available, image_url, calories, protein_g)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
      [req.params.id, String(b.name).trim(), Math.round(pricePaise), categoryId, b.description || null,
       b.veg !== false, b.available !== false, imageUrl, calories, protein]
    );
    await audit(req, 'menu_item_create', 'menu_item', rows[0].id, { restaurant_id: req.params.id });
    res.json({ item: rows[0] });
  })
);

// PUT /api/admin/restaurants/:id/menu/items/:itemId - update menu item
router.put(
  '/restaurants/:id/menu/items/:itemId',
  ah(async (req, res) => {
    const b = req.body || {};
    // Resolve category name to category_id
    let categoryId = b.category_id;
    if (categoryId === undefined && b.category !== undefined) {
      if (b.category) {
        const c = await db.query(
          'SELECT id FROM categories WHERE restaurant_id = $1 AND LOWER(name) = LOWER($2) LIMIT 1',
          [req.params.id, b.category.trim()]
        );
        categoryId = c.rows[0] ? c.rows[0].id : null;
      } else {
        categoryId = null;
      }
    }
    let imageUrl = b.image_url;
    if (imageUrl && validImageValue(imageUrl, 2000000) === undefined) {
      return res.status(400).json({ error: 'Invalid dish photo' });
    }
    if (b.name !== undefined && (!String(b.name).trim() || String(b.name).length > 120)) {
      return res.status(400).json({ error: 'Dish name is required (max 120 chars)' });
    }
    if (b.price_paise !== undefined &&
        (!Number.isFinite(Number(b.price_paise)) || Number(b.price_paise) < 0 ||
         Number(b.price_paise) > 10000000)) {
      return res.status(400).json({ error: 'Invalid dish price' });
    }
    // If base64 data URL, upload to Cloudinary
    if (imageUrl && imageUrl.startsWith('data:image/')) {
      imageUrl = await uploadToCloudinary(imageUrl, 'menu');
    }
    const fields = [], params = [];
    let i = 1;
    if (b.name !== undefined) { fields.push(`name = $${i++}`); params.push(b.name); }
    if (b.price_paise !== undefined) { fields.push(`price_paise = $${i++}`); params.push(b.price_paise); }
    if (categoryId !== undefined) { fields.push(`category_id = $${i++}`); params.push(categoryId); }
    if (b.description !== undefined) { fields.push(`description = $${i++}`); params.push(b.description); }
    if (b.veg !== undefined) { fields.push(`veg = $${i++}`); params.push(b.veg); }
    if (b.available !== undefined) { fields.push(`available = $${i++}`); params.push(b.available); }
    if (imageUrl !== undefined) { fields.push(`image_url = $${i++}`); params.push(imageUrl); }
    if (b.calories !== undefined) {
      let cal = null;
      if (b.calories !== null && b.calories !== '') {
        cal = parseInt(b.calories, 10);
        if (!Number.isFinite(cal) || cal < 0 || cal > 5000) {
          return res.status(400).json({ error: 'Calories must be a whole number 0–5000' });
        }
      }
      fields.push(`calories = $${i++}`); params.push(cal);
    }
    if (b.protein !== undefined) {
      let prot = null;
      if (b.protein !== null && b.protein !== '') {
        prot = parseFloat(b.protein);
        if (!Number.isFinite(prot) || prot < 0 || prot > 500) {
          return res.status(400).json({ error: 'Protein must be a number 0–500' });
        }
      }
      fields.push(`protein_g = $${i++}`); params.push(prot);
    }
    if (!fields.length) return res.status(400).json({ error: 'No fields to update' });
    params.push(req.params.itemId, req.params.id);
    const { rows } = await db.query(
      `UPDATE menu_items SET ${fields.join(', ')} WHERE id = $${i++} AND restaurant_id = $${i} RETURNING *`,
      params
    );
    if (!rows[0]) return res.status(404).json({ error: 'Menu item not found' });
    await audit(req, 'menu_item_update', 'menu_item', req.params.itemId, b);
    res.json({ item: rows[0] });
  })
);

// DELETE /api/admin/restaurants/:id/menu/items/:itemId - delete menu item
router.delete(
  '/restaurants/:id/menu/items/:itemId',
  ah(async (req, res) => {
    const { rows } = await db.query(
      'DELETE FROM menu_items WHERE id = $1 AND restaurant_id = $2 RETURNING id',
      [req.params.itemId, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Menu item not found' });
    await audit(req, 'menu_item_delete', 'menu_item', req.params.itemId, {});
    res.json({ ok: true });
  })
);


// POST /api/admin/migrate/aadhar-scrub — one-time Aadhar minimization for
// already-approved records. NOT automatic: run ONLY after a verified
// backup exists (the scrub is irreversible). Idempotent and safe — a
// record whose Aadhar cannot be read (encrypted, no key) is skipped and
// reported, never destroyed. Returns a per-record report.
router.post(
  '/migrate/aadhar-scrub',
  ah(async (req, res) => {
    const report = { restaurants: [], applications: [], riders: [], skipped: [] };
    const rest = await db.query("SELECT id, name FROM restaurants WHERE status = 'approved' AND aadhar IS NOT NULL");
    for (const r of rest.rows) {
      const sc = await scrubRestaurant(r.id);
      (sc.scrubbed ? report.restaurants : report.skipped).push({ id: r.id, name: r.name, kind: 'restaurant', last4: sc.last4 || null, reason: sc.reason || null });
    }
    const apps = await db.query("SELECT id, restaurant_name FROM restaurant_applications WHERE status = 'approved' AND aadhar IS NOT NULL");
    for (const a of apps.rows) {
      const sc = await scrubApplication(a.id);
      (sc.scrubbed ? report.applications : report.skipped).push({ id: a.id, name: a.restaurant_name, kind: 'application', last4: sc.last4 || null, reason: sc.reason || null });
    }
    const riders = await db.query("SELECT id FROM riders WHERE status = 'approved' AND (aadhaar_no IS NOT NULL OR aadhaar_photo IS NOT NULL OR aadhaar_front_photo IS NOT NULL OR aadhaar_back_photo IS NOT NULL OR licence_photo IS NOT NULL OR pan_photo IS NOT NULL OR cancelled_cheque_photo IS NOT NULL)");
    for (const rd of riders.rows) {
      const sc = await scrubRider(rd.id);
      const entry = { id: rd.id, kind: 'rider', last4: sc.last4 || null, photosDeleted: !!sc.photosDeleted, reason: sc.reason || sc.skipped || null };
      (sc.scrubbed || sc.photosDeleted ? report.riders : report.skipped).push(entry);
    }
    await audit(req, 'aadhar_scrub_migration', 'system', 'all', { restaurants: report.restaurants.length, applications: report.applications.length, riders: report.riders.length, skipped: report.skipped.length });
    res.json({ ok: true, ...report });
  })
);

// ---- Daily moments (2026-12-19, Lokesh: "add an option in our admin
// panel for those so we can change it accordingly") ----
// One JSON value in pricing_config. Only the five known slots, short
// text, https picture URLs (Cloudinary upload reuses /api/upload/image).
// Missing slot/field = customer app bundled default. Windows stay in
// the app (morning 7-10, afternoon 12-3, night 7-10 IST) on purpose.
router.get('/moments', ah(async (req, res) => {
  const { rows } = await db.query("SELECT value FROM pricing_config WHERE key='daily_moments'");
  res.json({ moments: (rows[0] && rows[0].value) || {} });
}));
router.put('/moments', ah(async (req, res) => {
  const slots = ['morning','foggy','rainy','lunch','dinner'];
  const incoming = (req.body && req.body.moments) || {};
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return res.status(400).json({ error: 'moments must be an object' });
  const clean = {};
  for (const k of slots) {
    const v = incoming[k]; if (v == null) continue;
    if (typeof v !== 'object' || Array.isArray(v)) return res.status(400).json({ error: k + ' must be an object' });
    const o = {};
    if (v.headline != null && String(v.headline).trim()) { o.headline = String(v.headline).trim(); if (o.headline.length > 90) return res.status(400).json({ error: k + ' headline too long (90)' }); }
    if (v.sub != null && String(v.sub).trim()) { o.sub = String(v.sub).trim(); if (o.sub.length > 110) return res.status(400).json({ error: k + ' sub too long (110)' }); }
    if (v.image_url) { const u = String(v.image_url).trim(); if (!/^https:\/\/[^\s"'<>]+$/.test(u) || u.length > 600) return res.status(400).json({ error: k + ' picture must be an https URL' }); o.image_url = u; }
    if (v.enabled === false) o.enabled = false;
    if (Object.keys(o).length) clean[k] = o;
  }
  await db.query(`INSERT INTO pricing_config (key, value) VALUES ('daily_moments', $1::jsonb)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(clean)]);
  await audit(req, 'moments_update', 'pricing_config', 'daily_moments', { slots: Object.keys(clean) });
  setMoments(clean); // customer app sees the edit now, not after the 60s cache
  res.json({ moments: clean });
}));


// ---- Dish customizations (admin mirror of the owner editor) ----
// Studio configures the same option groups the Restaurant app does, for
// onboarding restaurants not on the Partner app yet. Same shared
// validation/writes (src/lib/customizations.js), every query scoped to
// the restaurant in the path, option ids preserved across edits, and an
// audit entry per mutation. Admin auth is the router-level wall above.
router.get(
  '/restaurants/:id/menu/items/:itemId/customizations',
  ah(async (req, res) => {
    const chk = await db.query('SELECT id FROM menu_items WHERE id = $1 AND restaurant_id = $2',
      [req.params.itemId, req.params.id]);
    if (!chk.rows[0]) return res.status(404).json({ error: 'Item not found' });
    const groups = await fetchGroups(db, req.params.itemId, req.params.id);
    res.json({ groups });
  })
);
router.post(
  '/restaurants/:id/menu/items/:itemId/customizations',
  ah(async (req, res) => {
    const { error, value } = normalizeGroupInput(req.body, false);
    if (error) return res.status(400).json({ error });
    const chk = await db.query('SELECT id FROM menu_items WHERE id = $1 AND restaurant_id = $2',
      [req.params.itemId, req.params.id]);
    if (!chk.rows[0]) return res.status(404).json({ error: 'Item not found' });
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const group = await createGroup(client, req.params.itemId, value);
      await client.query('COMMIT');
      await audit(req, 'customization_group_create', 'customization_group', group.id,
        { restaurant_id: req.params.id, menu_item_id: req.params.itemId, name: group.name });
      res.json({ group });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      if (e.status) return res.status(e.status).json({ error: e.message });
      throw e;
    } finally {
      client.release();
    }
  })
);
router.put(
  '/restaurants/:id/menu/customizations/:groupId',
  ah(async (req, res) => {
    const { error, value } = normalizeGroupInput(req.body, true);
    if (error) return res.status(400).json({ error });
    const gRes = await db.query(
      `SELECT g.* FROM customization_groups g JOIN menu_items mi ON mi.id = g.menu_item_id
       WHERE g.id = $1 AND mi.restaurant_id = $2`,
      [req.params.groupId, req.params.id]
    );
    const group = gRes.rows[0];
    if (!group) return res.status(404).json({ error: 'Customization group not found' });
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const out = await updateGroup(client, group, value);
      await client.query('COMMIT');
      await audit(req, 'customization_group_update', 'customization_group', group.id,
        { restaurant_id: req.params.id, menu_item_id: group.menu_item_id, name: out.name });
      res.json({ group: out });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      if (e.status) return res.status(e.status).json({ error: e.message });
      throw e;
    } finally {
      client.release();
    }
  })
);
router.delete(
  '/restaurants/:id/menu/customizations/:groupId',
  ah(async (req, res) => {
    const del = await db.query(
      `DELETE FROM customization_groups g USING menu_items mi
       WHERE g.id = $1 AND g.menu_item_id = mi.id AND mi.restaurant_id = $2
       RETURNING g.id, g.menu_item_id, g.name`,
      [req.params.groupId, req.params.id]
    );
    if (!del.rows[0]) return res.status(404).json({ error: 'Customization group not found' });
    await audit(req, 'customization_group_delete', 'customization_group', req.params.groupId,
      { restaurant_id: req.params.id, menu_item_id: del.rows[0].menu_item_id, name: del.rows[0].name });
    res.json({ ok: true });
  })
);

module.exports = router;
