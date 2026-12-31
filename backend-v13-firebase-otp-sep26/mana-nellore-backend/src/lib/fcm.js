// FCM push sender (HTTP v1) — no firebase-admin, no new dependencies.
//
// Auth: the service-account JSON is read from FIREBASE_SERVICE_ACCOUNT
// (set in Railway by the user). An OAuth access token is minted with a
// manually-signed RS256 JWT (same no-dependency approach as the Firebase
// ID-token verification in src/routes/auth.js) and cached until shortly
// before expiry.
//
// Behaviour without a key: every send is a silent no-op. The sender NEVER
// throws into a request path — trigger sites call pushToUser() without
// awaiting it, and the module swallows/logs all errors internally.
// On FCM UNREGISTERED the dead token is deleted from push_tokens so we
// stop trying it. No credential value is ever logged or returned.
const crypto = require('crypto');
const db = require('../db');
const { policyFor, marketingGate, preferenceGate, routeFor } = require('./notification-policy');

const FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'floop-d2ffa';
const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FETCH_TIMEOUT_MS = 10000; // never hang a request on Google

function b64url(input) {
  return Buffer.from(input).toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// ---- service-account config (parsed once, cached on SUCCESS only) ----
// { email, privateKey, keyId, projectId } | { error: string }
// A failed parse is NOT cached: if FIREBASE_SERVICE_ACCOUNT is fixed without
// a process restart, the next send re-reads it and pushes resume. A good
// parse is cached forever (the key itself never changes under a process).
let saCache = null;
let warnedFor = null;

function loadServiceAccount() {
  if (saCache && !saCache.error) return saCache;
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  let parsed_sa;
  if (!raw || !String(raw).trim()) {
    parsed_sa = { error: 'FIREBASE_SERVICE_ACCOUNT is not set' };
  } else {
    try {
      const parsed = JSON.parse(raw);
      if (!parsed.client_email || !parsed.private_key) {
        throw new Error('service account is missing client_email or private_key');
      }
      parsed_sa = {
        email: parsed.client_email,
        privateKey: parsed.private_key,
        keyId: parsed.private_key_id || null,
        projectId: parsed.project_id || FIREBASE_PROJECT_ID,
      };
    } catch (e) {
      parsed_sa = { error: 'FIREBASE_SERVICE_ACCOUNT is not valid JSON: ' + e.message };
    }
  }
  if (!parsed_sa.error) {
    saCache = parsed_sa;
    warnedFor = null;
    return saCache;
  }
  // Error path: warn once per distinct error, but never cache the failure.
  if (warnedFor !== parsed_sa.error) {
    warnedFor = parsed_sa.error;
    // One line per distinct error. Never log the credential itself.
    console.warn('[fcm] Sender not configured: ' + parsed_sa.error + ' — pushes will be skipped.');
  }
  return parsed_sa;
}

function isConfigured() {
  return !loadServiceAccount().error;
}

function configError() {
  const sa = loadServiceAccount();
  return sa.error || null;
}

function fcmSendUrl() {
  const sa = loadServiceAccount();
  const projectId = (sa && sa.projectId) || FIREBASE_PROJECT_ID;
  return `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`;
}

// ---- HTTP with a hard timeout ----
async function fetchWithTimeout(url, opts, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

// ---- OAuth access token (cached until 60s before expiry) ----
let accessToken = null; // { token, expiresAtMs }

async function getAccessToken() {
  const sa = loadServiceAccount();
  if (sa.error) return null;
  const now = Date.now();
  if (accessToken && accessToken.expiresAtMs > now + 60000) return accessToken.token;

  const iat = Math.floor(now / 1000);
  const header = b64url(JSON.stringify({
    alg: 'RS256', typ: 'JWT', ...(sa.keyId ? { kid: sa.keyId } : {}),
  }));
  const claims = b64url(JSON.stringify({
    iss: sa.email,
    sub: sa.email,
    aud: TOKEN_URL,
    scope: FCM_SCOPE,
    iat,
    exp: iat + 3600,
  }));
  const signingInput = header + '.' + claims;
  const signature = crypto.createSign('RSA-SHA256').update(signingInput).sign(sa.privateKey);
  const jwt = signingInput + '.' + b64url(signature);

  const res = await fetchWithTimeout(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
  }, FETCH_TIMEOUT_MS);
  const text = await res.text().catch(() => '');
  if (!res.ok) throw new Error('OAuth token exchange failed (' + res.status + '): ' + text.slice(0, 200));
  let data;
  try { data = JSON.parse(text); } catch (e) { throw new Error('Bad OAuth token response'); }
  if (!data.access_token) throw new Error('OAuth token response had no access_token');
  accessToken = { token: data.access_token, expiresAtMs: now + (Number(data.expires_in) || 3600) * 1000 };
  return accessToken.token;
}

// ---- message shapes (2026-12-20 notification discipline) ----
// An order event is TWO things at most: (1) a data-only live-card sync the
// Android service turns into the ONE silent ongoing card (or removes it at
// delivered/cancelled), and (2) only for the sound moments (accepted,
// almost here, delivered, cancelled/rejected, pickup-ready) a tray alert
// whose tag replaces the previous alert for that order. Silent statuses
// never buzz and never stack. Offers live on their own channel.
function cleanDataOf(payload, pol) {
  const out = {};
  for (const [k, v] of Object.entries((payload && payload.data) || {})) {
    if (v != null && v !== '') out[String(k)] = String(v);
  }
  out.route = routeFor(out);
  out.channel = pol.channel;
  out.sound = pol.sound ? '1' : '0';
  return out;
}
function fcmMessages(token, payload, opts) {
  const pol = policyFor(payload, opts);
  const data = cleanDataOf(payload, pol);
  // Notification Studio sound choice (admin broadcasts): 'silent' never
  // buzzes, 'ding' is the loud Floop alert (sound + vibrate + high
  // priority on the Floop channel), 'default' is the calm channel sound.
  // Order/work policy sound always wins — studio choices only apply to
  // general/offers alerts.
  const choice = ['ding', 'silent', 'default'].includes(payload.sound) ? payload.sound : null;
  const studioSound = choice && pol.category !== 'order' && pol.category !== 'work';
  const sound = studioSound ? choice !== 'silent' : pol.sound;
  if (studioSound) data.sound = sound ? '1' : '0';
  const image = typeof payload.image === 'string' && /^https:\/\//.test(payload.image)
    ? payload.image : null;
  if (image) data.image = image;
  const alert = {
    token,
    notification: { title: payload.title, body: payload.body, ...(image ? { image } : {}) },
    data,
    android: {
      priority: (pol.category === 'order' || pol.category === 'work' || (studioSound && choice === 'ding')) ? 'high' : 'normal',
      ...(pol.collapseKey ? { collapse_key: pol.collapseKey } : {}),
      ttl: pol.category === 'offers' ? '86400s' : '3600s',
      notification: {
        channel_id: pol.channel,
        icon: 'ic_floop_notif', // white chef-hat silhouette in the app res (Android small-icon rule)
        ...(image ? { image } : {}),
        ...(pol.tag ? { tag: pol.tag } : {}),
        color: '#F4510B',
        default_sound: sound,
        default_vibrate_timings: studioSound ? choice === 'ding' : pol.sound,
        notification_priority: sound ? 'PRIORITY_HIGH' : 'PRIORITY_LOW',
        visibility: 'PUBLIC',
        sticky: false,
      },
    },
    apns: { payload: { aps: sound ? { sound: 'default' } : {} },
      ...(image ? { fcm_options: { image } } : {}) },
  };
  // Refund is a tray alert only: no live-card sync, so phones on an older
  // APK (whose service does not know 'refunded') cannot start a live card
  // for a refunded order. The card was already stopped at delivered/cancelled.
  if (pol.category === 'order' && data.order_id && pol.status === 'refunded') return [alert];
  if (pol.category === 'order' && data.order_id) {
    const live = {
      token,
      data: { ...data, floop_live_sync: '1', title: String(payload.title || ''), body: String(payload.body || '') },
      android: { priority: 'high', collapse_key: 'floop-live-' + data.order_id, ttl: '3600s' },
    };
    return pol.sound ? [live, alert] : [live];
  }
  if (pol.silentLive) { // order update with no id: never a tray buzz
    return [{ token, data: { ...data, floop_live_sync: '1', title: String(payload.title || ''), body: String(payload.body || '') },
      android: { priority: 'high', ttl: '3600s' } }];
  }
  return [alert];
}

async function sendOneMessage(access, token, message) {
  let res;
  try {
    res = await fetchWithTimeout(fcmSendUrl(), {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + access, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message }),
    }, FETCH_TIMEOUT_MS);
  } catch (e) {
    console.error('[fcm] send failed:', e.message);
    return { ok: false, error: e.message };
  }
  if (res.ok) return { ok: true };
  const errText = await res.text().catch(() => '');
  let detail = errText.slice(0, 300);
  let fcmStatus = null;
  try {
    const j = JSON.parse(errText);
    detail = JSON.stringify(j.error || j).slice(0, 300);
    fcmStatus = (j.error && j.error.status) || null;
  } catch (_) { /* keep raw text */ }
  const permanent = ['UNREGISTERED', 'INVALID_ARGUMENT', 'SENDER_ID_MISMATCH'];
  if (permanent.includes(fcmStatus) || /UNREGISTERED/.test(errText)) {
    try { await db.query('DELETE FROM push_tokens WHERE token = $1', [token]); }
    catch (e) { console.error('[fcm] dead-token cleanup failed:', e.message); }
    return { ok: false, unregistered: fcmStatus === 'UNREGISTERED' || /UNREGISTERED/.test(errText), error: detail };
  }
  console.error('[fcm] send error:', res.status, detail);
  return { ok: false, error: detail };
}

// ---- single-token send (awaited; returns a plain result, never throws) ----
async function sendToToken(token, payload, opts) {
  const sa = loadServiceAccount();
  if (sa.error) return { ok: false, skipped: true, reason: sa.error };
  let access;
  try { access = await getAccessToken(); }
  catch (e) { console.error('[fcm] access token failed:', e.message); return { ok: false, error: e.message }; }
  if (!access) return { ok: false, skipped: true, reason: 'no access token' };
  let last = { ok: false, error: 'no message' };
  for (const m of fcmMessages(token, payload, opts)) {
    last = await sendOneMessage(access, token, m);
    if (!last.ok && (last.unregistered || /INVALID_ARGUMENT|SENDER_ID_MISMATCH/.test(last.error || ''))) break;
  }
  return last;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Real order fields for the customer's own card — never invented: ETA only
// when eta_at is in the future, rider name/photo only when really assigned.
// COD cancelled says plainly that no money was taken; a refund line is only
// ever the exact backend payment_status.
async function enrichOrder(userId, payload) {
  const d = (payload && payload.data) || {};
  if (!d.order_id || !UUID_RE.test(String(d.order_id))) return payload;
  try {
    const { rows } = await db.query(
      `SELECT o.customer_id, o.order_number, o.order_type, o.status AS db_status,
              o.eta_at, o.payment_method, o.payment_status, o.restaurant_id,
              r.name AS restaurant_name, ru.name AS rider_name, rd.profile_photo AS rider_photo
         FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
         LEFT JOIN riders rd ON rd.id = o.rider_id
         LEFT JOIN users ru ON ru.id = rd.user_id
        WHERE o.id = $1`, [d.order_id]);
    const o = rows[0];
    if (!o || String(o.customer_id) !== String(userId)) return payload;
    const etaMin = o.eta_at ? Math.ceil((new Date(o.eta_at).getTime() - Date.now()) / 60000) : null;
    let itemSummary = '';
    try {
      const items = (await db.query(
        'SELECT name_snapshot FROM order_items WHERE order_id = $1 ORDER BY id LIMIT 4', [d.order_id])).rows;
      if (items.length) itemSummary = items[0].name_snapshot + (items.length > 1 ? ' +' + (items.length - 1) + ' more' : '');
    } catch (_) {}
    let body = payload.body;
    const st = String(d.status || '');
    if ((st === 'cancelled' || st === 'rejected') && !/no money was taken/i.test(body || '')) {
      if (o.payment_method === 'cod' || o.payment_status === 'void' || o.payment_status === 'pending') {
        body = String(body || '').replace(/\s*Your (payment will be refunded|refund is being processed)\.?/i, '') + ' No money was taken.';
      } else if (o.payment_status === 'refunded' && !/refunded/i.test(body || '')) body += ' Your payment was refunded.';
      else if (o.payment_status === 'refund_pending' && !/refund/i.test(body || '')) body += ' Your refund is pending.';
    }
    return { ...payload, body, data: { ...d,
      order_number: o.order_number || '', order_type: o.order_type || '',
      restaurant_id: o.restaurant_id || '', restaurant_name: o.restaurant_name || '',
      rider_name: o.rider_name || '', rider_photo: o.rider_photo || '',
      eta_minutes: etaMin != null && etaMin > 0 ? String(etaMin) : '',
      eta_at: o.eta_at ? new Date(o.eta_at).toISOString() : '',
      payment_method: o.payment_method || '', payment_status: o.payment_status || '',
      item_summary: itemSummary } };
  } catch (e) { console.error('[fcm] enrich failed:', e.message); return payload; }
}

async function prefsFor(userId) {
  try {
    const { rows } = await db.query('SELECT * FROM notification_preferences WHERE user_id = $1', [userId]);
    return rows[0] || { order_updates: true, offers: false, restaurant_open: true, rewards: true, group_orders: true };
  } catch (_) { return null; } // table not migrated yet: order pushes fail open
}

// Scratch-ready: when a delivered order completes a real milestone, say so
// once (dedupe row), with the real rules from pricing_config. Best-effort.
async function maybeScratchReady(userId) {
  try {
    const tr = require('./ticket-rewards');
    const [rules, count] = await Promise.all([tr.loadRules(db), tr.countTickets(db, userId)]);
    const m = Math.floor(count / rules.milestone) * rules.milestone;
    if (!m) return;
    const claimed = await db.query(
      `INSERT INTO notification_dedupe (user_id, key) VALUES ($1, $2)
       ON CONFLICT (user_id, key) DO NOTHING RETURNING key`, [userId, 'scratch_ready_' + m]);
    if (!claimed.rows[0]) return;
    const title = 'Your Nellore ticket is ready to scratch';
    const body = 'Order ' + m + ' collected. Scratch it in Your tickets.';
    await db.query('INSERT INTO notifications (user_id, title, body) VALUES ($1, $2, $3)', [userId, title, body]).catch(() => {});
    pushToUser(userId, { title, body, data: { type: 'scratch_ready', milestone: String(m) } });
  } catch (e) { console.error('[fcm] scratch-ready failed:', e.message); }
}

// ---- send to all of one user's tokens (awaited) ----
// Customer preferences and the offers discipline are enforced HERE, so no
// call site (admin included) can bypass them. Work pushes (new order, rider
// offer) and non-customers are never gated.
async function sendToUser(userId, payloadIn, opts) {
  const sa = loadServiceAccount();
  if (sa.error) return { configured: false, reason: sa.error, tokens: 0, sent: 0, failed: 0, results: [] };
  let payload = await enrichOrder(userId, payloadIn);
  const pol = policyFor(payload, opts);
  try {
    const u = (await db.query('SELECT role FROM users WHERE id = $1', [userId])).rows[0];
    if (u && u.role === 'customer' && pol.category !== 'work' && !(opts && opts.adminInitiated)) {
      const prefs = await prefsFor(userId);
      let reason = preferenceGate(pol.category, pol.status, prefs);
      if (!reason && pol.category === 'offers') {
        const live = (await db.query(
          `SELECT 1 FROM orders WHERE customer_id = $1 AND status IN
           ('placed','accepted','preparing','ready','picked_up','on_way') LIMIT 1`, [userId])).rows[0];
        const sent = (await db.query(
          `SELECT COUNT(*)::int AS n FROM push_send_log
            WHERE user_id = $1 AND category = 'offers' AND created_at > now() - interval '7 days'`,
          [userId])).rows[0];
        reason = marketingGate({ prefs: prefs || { offers: false }, now: new Date(),
          hasLiveOrder: !!live, sentLast7Days: sent ? sent.n : 0 });
      }
      if (reason) return { configured: true, tokens: 0, sent: 0, failed: 0, suppressed: reason, results: [] };
    }
  } catch (e) {
    // Offers fail CLOSED (never spam on a broken check); order pushes open.
    if (pol.category === 'offers') return { configured: true, tokens: 0, sent: 0, failed: 0, suppressed: 'check_failed', results: [] };
    console.error('[fcm] preference check failed:', e.message);
  }
  let rows;
  try { rows = (await db.query('SELECT token FROM push_tokens WHERE user_id = $1', [userId])).rows; }
  catch (e) {
    console.error('[fcm] token lookup failed:', e.message);
    return { configured: true, tokens: 0, sent: 0, failed: 0, error: e.message, results: [] };
  }
  let sent = 0; let failed = 0; const results = [];
  // All of one user's devices in parallel (was one token at a time).
  const sends = await Promise.all(rows.map((r) => sendToToken(r.token, payload, opts)));
  for (const res of sends) {
    if (res.ok) sent++;
    else { failed++; results.push({ error: res.unregistered ? 'unregistered (token removed)' : (res.error || 'send failed') }); }
  }
  if (sent > 0 && pol.category === 'offers') {
    await db.query('INSERT INTO push_send_log (user_id, category, type) VALUES ($1, $2, $3)',
      [userId, 'offers', pol.type]).catch(() => {});
  }
  if (pol.category === 'order' && pol.status === 'delivered') maybeScratchReady(userId);
  return { configured: true, tokens: rows.length, sent, failed, results };
}

// ---- fire-and-forget entry point for trigger sites ----
// Never throws, never rejects: safe to call without await in a request path.
function pushToUser(userId, payload) {
  if (!userId) return;
  sendToUser(userId, payload).catch((e) => console.error('[fcm] push failed:', e.message));
}

module.exports = { isConfigured, configError, sendToToken, sendToUser, pushToUser, fcmMessages };
