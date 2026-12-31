// Notification Studio (Lokesh, 2026-12-22): total-customization admin
// notifications — audience, schedule/repeat (IST), deep link, sound, image,
// templates, honest sent/suppressed results, history.
//
// Admin pressing Send is announcement-class (adminInitiated): it delivers
// and never consumes the offers weekly cap. AUTOMATIC marketing elsewhere
// keeps full discipline (opt-in, quiet hours, cap, live-order suppression)
// — nothing here changes that path.
//
// One row in notification_campaigns is both the schedule and the history
// record: immediate sends land as status 'sent'/'failed' with real counts,
// scheduled/repeating sends stay 'scheduled' with next_run_at and the last
// run's real counts. Claiming a due row is an atomic status transition, so
// two ticks can never send the same run twice.
const db = require('../db');

const AUDIENCES = ['all', 'students', 'ordered', 'never_ordered', 'user'];
const SOUNDS = ['ding', 'silent', 'default'];
const REPEATS = ['none', 'daily', 'weekly'];
const TEMPLATES = ['', 'trending', 'recommendations', 'rain', 'new_restaurant', 'offer'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Deep links the customer app really routes (hash router). Anything else is
// refused — a notification must never tap into a dead screen.
// Customer dish pages are #/dish/<restaurant_id>/<dish_id> (two ids) —
// a single-id dish route falls through the customer router to home.
const ROUTE_RE = /^#\/(home|offers|search(\?q=[^#\s]{1,80})?|restaurant\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|dish\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

// Validate + normalize a studio payload. Returns { value } or { error }.
function validateStudioInput(body) {
  const b = body || {};
  const title = String(b.title || '').trim();
  const text = String(b.body || '').trim();
  if (!title || !text) return { error: 'title and body are required' };
  if (title.length > 100 || text.length > 300) return { error: 'title max 100 chars, body max 300 chars' };

  const audience = String(b.audience || 'all');
  if (!AUDIENCES.includes(audience)) return { error: 'audience must be one of ' + AUDIENCES.join(', ') };
  let targetUserId = null;
  if (audience === 'user') {
    targetUserId = String(b.user_id || '');
    if (!UUID_RE.test(targetUserId)) return { error: 'user_id is required for a one-phone send' };
  }

  const route = String(b.route || '#/home').trim();
  if (!ROUTE_RE.test(route)) return { error: 'route must be a real app screen (#/home, #/offers, #/search?q=…, #/restaurant/<id>, #/dish/<restaurant_id>/<dish_id>)' };

  const sound = String(b.sound || 'ding');
  if (!SOUNDS.includes(sound)) return { error: 'sound must be ding, silent or default' };

  let imageUrl = b.image_url ? String(b.image_url).trim() : null;
  if (imageUrl) {
    if (!/^https:\/\/[^\s]{4,500}$/.test(imageUrl)) return { error: 'image_url must be an https URL' };
  } else imageUrl = null;

  const template = String(b.template || '');
  if (!TEMPLATES.includes(template)) return { error: 'unknown template' };

  const repeat = String(b.repeat || 'none');
  if (!REPEATS.includes(repeat)) return { error: 'repeat must be none, daily or weekly' };

  let scheduleAt = null;
  if (b.schedule_at) {
    scheduleAt = new Date(b.schedule_at);
    if (isNaN(scheduleAt.getTime())) return { error: 'schedule_at must be a valid date/time' };
    if (scheduleAt.getTime() < Date.now() - 60000) return { error: 'schedule_at is in the past (times are Nellore IST)' };
    if (scheduleAt.getTime() > Date.now() + 366 * 86400000) return { error: 'schedule_at is more than a year away' };
  }
  if (repeat !== 'none' && !scheduleAt) return { error: 'a repeating notification needs a first date/time' };

  return { value: { title, body: text, audience, target_user_id: targetUserId,
    route, sound, image_url: imageUrl, template: template || null,
    repeat_rule: repeat, schedule_at: scheduleAt } };
}

// Real audience: distinct users who actually have a customer-app device.
// Admin-role tokens count for 'all' only (owner's own phone in the customer
// app — excluding it made broadcast report tokens 0, 2026-12-21); the
// customer segments are customers only.
const AUDIENCE_WHERE = {
  all: "pt.role IN ('customer', 'admin')",
  students: "pt.role = 'customer' AND u.is_student = true",
  ordered: `pt.role = 'customer' AND EXISTS (
    SELECT 1 FROM orders o WHERE o.customer_id = u.id
      AND o.status NOT IN ('cancelled', 'rejected'))`,
  never_ordered: `pt.role = 'customer' AND NOT EXISTS (
    SELECT 1 FROM orders o WHERE o.customer_id = u.id
      AND o.status NOT IN ('cancelled', 'rejected'))`,
};

async function audienceUserIds(audience, targetUserId) {
  if (audience === 'user') return [targetUserId];
  const where = AUDIENCE_WHERE[audience] || AUDIENCE_WHERE.all;
  const { rows } = await db.query(
    `SELECT DISTINCT pt.user_id FROM push_tokens pt
     JOIN users u ON u.id = pt.user_id WHERE ${where}`);
  return rows.map((r) => r.user_id);
}

// Reach per audience for the panel: phones (tokens) + people (users).
async function audienceReach() {
  const out = {};
  for (const a of ['all', 'students', 'ordered', 'never_ordered']) {
    const { rows } = await db.query(
      `SELECT COUNT(*)::int AS tokens, COUNT(DISTINCT pt.user_id)::int AS users
       FROM push_tokens pt JOIN users u ON u.id = pt.user_id
       WHERE ${AUDIENCE_WHERE[a]}`);
    out[a] = { tokens: rows[0].tokens, users: rows[0].users };
  }
  return out;
}

function payloadFor(c) {
  return {
    title: c.title,
    body: c.body,
    image: c.image_url || undefined,
    sound: c.sound || 'ding',
    data: {
      type: 'announcement',
      route: c.route || '#/home',
      ...(c.template ? { template: c.template } : {}),
      ...(c.id ? { campaign_id: String(c.id) } : {}),
    },
  };
}

// Send one campaign now to its real audience. Honest aggregate result.
async function deliverCampaign(c) {
  const { isConfigured, configError, sendToUser } = require('./fcm');
  if (!isConfigured()) {
    return { configured: false, reason: configError(), tokens: 0, users: 0,
      sent: 0, failed: 0, suppressed: 0, suppressed_reasons: {}, results: [] };
  }
  // Campaigns scheduled before the two-id dish route may hold a legacy
  // single-id '#/dish/<dish_id>' that the customer router cannot open:
  // resolve its restaurant now so the tap lands on that dish, not home.
  const legacyDish = String(c.route || '').match(/^#\/dish\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
  if (legacyDish) {
    try {
      const { rows } = await db.query(
        'SELECT restaurant_id FROM menu_items WHERE id = $1', [legacyDish[1]]);
      c = { ...c, route: rows[0] ? '#/dish/' + rows[0].restaurant_id + '/' + legacyDish[1] : '#/home' };
    } catch (_) { c = { ...c, route: '#/home' }; }
  }
  const userIds = await audienceUserIds(c.audience, c.target_user_id);
  let sent = 0, failed = 0, tokens = 0, suppressed = 0;
  const suppressed_reasons = {}; const results = [];
  // Bounded-parallel (10 at a time) instead of one user at a time.
  for (let i = 0; i < userIds.length; i += 10) {
    const batch = await Promise.all(userIds.slice(i, i + 10).map((uid) =>
      sendToUser(uid, payloadFor(c), { adminInitiated: true })));
    for (const res of batch) {
      sent += res.sent || 0; failed += res.failed || 0; tokens += res.tokens || 0;
      if (res.suppressed) {
        suppressed++;
        suppressed_reasons[res.suppressed] = (suppressed_reasons[res.suppressed] || 0) + 1;
      }
      for (const x of res.results || []) if (results.length < 20) results.push(x);
    }
  }
  return { configured: true, tokens, users: userIds.length, sent, failed,
    suppressed, suppressed_reasons, results };
}

async function recordResult(id, result, nextRunAt) {
  const repeating = !!nextRunAt;
  await db.query(
    `UPDATE notification_campaigns SET
       status = $2, next_run_at = $3, last_run_at = now(),
       run_count = run_count + 1,
       tokens = $4, sent = $5, failed = $6, suppressed = $7::jsonb,
       updated_at = now()
     WHERE id = $1`,
    [id, repeating ? 'scheduled' : (result.sent > 0 ? 'sent' : 'failed'),
     nextRunAt || null, result.tokens || 0, result.sent || 0, result.failed || 0,
     JSON.stringify(result.suppressed_reasons || {})]);
}

// Create a campaign: send now, or store it scheduled/repeating.
async function createCampaign(value, createdBy) {
  const scheduled = !!value.schedule_at;
  const { rows } = await db.query(
    `INSERT INTO notification_campaigns
       (title, body, audience, target_user_id, route, sound, image_url,
        template, repeat_rule, status, next_run_at, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
    [value.title, value.body, value.audience, value.target_user_id, value.route,
     value.sound, value.image_url, value.template, value.repeat_rule,
     scheduled ? 'scheduled' : 'sending',
     scheduled ? value.schedule_at.toISOString() : null, createdBy || null]);
  const campaign = rows[0];
  if (scheduled) return { campaign, result: null };
  const result = await deliverCampaign(campaign);
  await recordResult(campaign.id, result, null);
  const fresh = (await db.query('SELECT * FROM notification_campaigns WHERE id = $1', [campaign.id])).rows[0];
  return { campaign: fresh, result };
}

function nextRepeat(from, repeat) {
  const step = repeat === 'daily' ? 86400000 : repeat === 'weekly' ? 7 * 86400000 : 0;
  if (!step) return null;
  let t = new Date(from).getTime() + step;
  // If the server was down past several runs, send once and jump to the
  // next future slot — never a burst of missed repeats.
  while (t <= Date.now()) t += step;
  return new Date(t);
}

// Worker tick: claim due scheduled campaigns atomically and deliver.
let ticking = false;
async function tickNotificationStudio() {
  if (ticking) return;
  ticking = true;
  try {
    const { rows } = await db.query(
      `UPDATE notification_campaigns SET status = 'sending', updated_at = now()
        WHERE id IN (SELECT id FROM notification_campaigns
                      WHERE status = 'scheduled' AND next_run_at <= now()
                      ORDER BY next_run_at LIMIT 20)
        RETURNING *`);
    for (const c of rows) {
      try {
        const result = await deliverCampaign(c);
        await recordResult(c.id, result, nextRepeat(c.next_run_at, c.repeat_rule));
        console.log('[notif-studio] campaign', c.id, 'sent', result.sent, 'of', result.tokens, 'tokens');
      } catch (e) {
        console.error('[notif-studio] campaign failed', c.id, e.message);
        // Put it back for the next tick rather than losing it; a repeating
        // one still advances so a broken row cannot spin every 30s.
        await db.query(
          `UPDATE notification_campaigns SET status = $2, next_run_at = $3, updated_at = now()
            WHERE id = $1`,
          [c.id, c.repeat_rule !== 'none' ? 'scheduled' : 'failed',
           c.repeat_rule !== 'none' ? nextRepeat(c.next_run_at, c.repeat_rule).toISOString() : null]
        ).catch(() => {});
      }
    }
  } catch (e) {
    console.error('[notif-studio] tick failed:', e.message);
  } finally {
    ticking = false;
  }
}

function startNotificationStudioScheduler() {
  setTimeout(() => tickNotificationStudio().catch(() => {}), 15000).unref();
  setInterval(() => tickNotificationStudio().catch(() => {}), 30000).unref();
}

module.exports = {
  AUDIENCES, SOUNDS, REPEATS, TEMPLATES,
  validateStudioInput, audienceUserIds, audienceReach,
  deliverCampaign, createCampaign, nextRepeat,
  tickNotificationStudio, startNotificationStudioScheduler,
};
