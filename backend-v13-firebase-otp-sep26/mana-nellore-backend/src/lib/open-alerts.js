// Real "Notify me" (2026-12-20): a stored alert now REALLY pushes, once.
// Claiming is DELETE ... RETURNING, so two triggers can never double-send.
// Triggers: (1) owner flips is_open off->on (owner route calls this), and
// (2) a minute scheduler for hours-based opening — only inside the first
// 2 hours after today's real backend opening time (IST), only for alerts
// created before that opening, so a deploy can never blast stale alerts
// in the middle of the day. Restaurants with no hours rely on the flip.
const db = require('../db');
const { pushToUser } = require('./fcm');

async function fireOpenAlerts(restaurantId, name) {
  const claimed = await db.query(
    'DELETE FROM restaurant_open_alerts WHERE restaurant_id = $1 RETURNING user_id', [restaurantId]);
  const title = name + ' is open now';
  const body = 'You asked Floop to tell you. The kitchen is taking orders.';
  if (claimed.rows.length) {
    // One bulk notifications insert (was one INSERT per subscriber — N+1).
    await db.query(
      `INSERT INTO notifications (user_id, title, body)
       SELECT unnest($1::uuid[]), $2, $3`,
      [claimed.rows.map((s) => s.user_id), title, body]
    ).catch(() => {});
  }
  for (const sub of claimed.rows) {
    pushToUser(sub.user_id, { title, body,
      data: { type: 'restaurant_open', restaurant_id: restaurantId, restaurant_name: name } });
  }
  return claimed.rows.length;
}
function minutesOf(t) { // 'HH:MM:SS' -> minutes, null when absent
  if (!t) return null;
  const m = String(t).match(/^(\d{1,2}):(\d{2})/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}
// Pure decision, unit tested: is now inside [opening, opening+2h) IST?
function inOpeningWindow(r, now) {
  const ist = new Date((now ? new Date(now).getTime() : Date.now()) + 330 * 60000);
  const weekend = [0, 6].includes(ist.getUTCDay());
  const open = minutesOf(weekend && r.opens_at_we ? r.opens_at_we : r.opens_at);
  const close = minutesOf(weekend && r.closes_at_we ? r.closes_at_we : r.closes_at);
  if (open == null) return false;
  const cur = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  if (cur < open || cur >= open + 120) return false;
  if (close != null && close > open && cur >= close) return false;
  return true;
}
async function sweepOpenAlerts(now) {
  const { rows } = await db.query(
    `SELECT DISTINCT r.id, r.name, r.opens_at, r.closes_at, r.opens_at_we, r.closes_at_we
       FROM restaurants r JOIN restaurant_open_alerts a ON a.restaurant_id = r.id
      WHERE r.is_open = true AND r.status = 'approved' AND COALESCE(r.is_demo, false) = false
        AND COALESCE(r.is_coming_soon, false) = false
        AND a.created_at < now() - interval '5 minutes'`);
  let fired = 0;
  for (const r of rows) if (inOpeningWindow(r, now)) fired += await fireOpenAlerts(r.id, r.name);
  return fired;
}
function startOpenAlertScheduler() {
  const tick = () => sweepOpenAlerts().catch((e) => console.error('[open-alerts]', e.message));
  setInterval(tick, 60000).unref();
}
module.exports = { fireOpenAlerts, inOpeningWindow, sweepOpenAlerts, startOpenAlertScheduler };
