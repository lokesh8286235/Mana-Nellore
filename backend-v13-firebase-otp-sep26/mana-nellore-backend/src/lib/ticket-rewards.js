
// b952 — Nellore ticket scratch reward (Lokesh, 2026-12-18):
// "For the 10th order we give ticket as scratch off if they scratch
//  they will get 10% coupon"
//
// Rules (pricing_config key 'ticket_reward', so they can be changed
// without a deploy; defaults below are what ships):
//   * every 10th collected ticket (10th, 20th, 30th, ...) is a
//     scratch-off. A ticket is one real order row whose status is
//     placed/scheduled/accepted/confirmed/preparing/ready/picked_up/
//     on_way/on_the_way/dispatched/out_for_delivery/delivered.
//     Cancelled, rejected, failed and unknown statuses never count.
//   * scratching issues a REAL coupon through the existing coupon
//     system: 10% off the food subtotal (validateCoupon's percent
//     mechanics — delivery/platform fees are not discounted, GST is
//     then computed on the discounted food amount, exactly like every
//     other percent coupon), no minimum order, NO maximum-discount
//     cap (max_discount_paise null until Lokesh sets one), valid
//     30 days from the scratch, single use.
//   * the server decides eligibility from the real order count; the
//     client is never trusted. Issuance is idempotent —
//     UNIQUE(user_id, milestone) plus an advisory lock — so
//     re-scratching, reinstalling or a second phone can never mint a
//     second coupon for the same milestone.
//   * single use is enforced here, not by the old coupon system
//     (which never recorded redemption at all): the place-order
//     transaction marks the reward redeemed, so a failed order rolls
//     the coupon back and a second order with the same code is
//     refused. A coupon consumed by an order that is later cancelled
//     is NOT returned (flagged to Lokesh; restoring it would need
//     every cancel/reject path to agree).
const crypto = require('crypto');

const COUNTED_STATUSES = [
  'placed', 'scheduled', 'accepted', 'confirmed', 'preparing', 'ready',
  'picked_up', 'on_way', 'on_the_way', 'dispatched', 'out_for_delivery',
  'delivered'
];

const DEFAULT_RULES = {
  milestone: 10,
  percent: 10,
  expiry_days: 30,
  min_order_paise: 0,
  max_discount_paise: null
};

function sanitizeRules(raw) {
  const r = { ...DEFAULT_RULES, ...(raw && typeof raw === 'object' ? raw : {}) };
  const posInt = (v, d) => {
    const n = Math.floor(Number(v));
    return Number.isFinite(n) && n > 0 ? n : d;
  };
  return {
    milestone: posInt(r.milestone, DEFAULT_RULES.milestone),
    percent: Math.min(100, posInt(r.percent, DEFAULT_RULES.percent)),
    expiry_days: posInt(r.expiry_days, DEFAULT_RULES.expiry_days),
    min_order_paise: Math.max(0, Math.floor(Number(r.min_order_paise)) || 0),
    // null = no cap. A cap only exists if one is really configured.
    max_discount_paise:
      r.max_discount_paise == null ? null : posInt(r.max_discount_paise, null)
  };
}

async function loadRules(db) {
  const { rows } = await db.query(
    "SELECT value FROM pricing_config WHERE key = 'ticket_reward'"
  );
  return sanitizeRules(rows[0] && rows[0].value);
}

async function countTickets(db, userId) {
  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS n FROM orders
      WHERE customer_id = $1 AND lower(status) = ANY($2)`,
    [userId, COUNTED_STATUSES]
  );
  return rows[0] ? Number(rows[0].n) : 0;
}

function eligibleMilestones(count, rules) {
  const out = [];
  for (let m = rules.milestone; m <= count; m += rules.milestone) out.push(m);
  return out;
}

function rewardStatus(r, now = new Date()) {
  if (r.redeemed_at) return 'used';
  if (r.valid_to && new Date(r.valid_to) < now) return 'expired';
  if (r.active === false) return 'inactive';
  return 'usable';
}

function shapeReward(r) {
  return {
    milestone: Number(r.milestone),
    code: r.coupon_code,
    percent: r.value == null ? null : Number(r.value),
    min_order_paise: r.min_order_paise == null ? null : Number(r.min_order_paise),
    max_discount_paise: r.max_discount_paise == null ? null : Number(r.max_discount_paise),
    valid_to: r.valid_to || null,
    revealed_at: r.revealed_at || null,
    redeemed_at: r.redeemed_at || null,
    status: rewardStatus(r)
  };
}

const REWARD_SELECT = `
  SELECT tr.milestone, tr.coupon_code, tr.revealed_at, tr.redeemed_at,
         c.value, c.min_order_paise, c.max_discount_paise, c.valid_to, c.active
    FROM ticket_rewards tr
    LEFT JOIN coupons c ON c.code = tr.coupon_code`;

async function listRewards(db, userId) {
  const { rows } = await db.query(
    `${REWARD_SELECT} WHERE tr.user_id = $1 ORDER BY tr.milestone`,
    [userId]
  );
  return rows.map(shapeReward);
}

function newCode() {
  // No 0/O/1/I — the code gets read off a phone screen and typed.
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 8; i++) s += chars[crypto.randomInt(chars.length)];
  return 'NELLORE10' + s;
}

// Issue (or return) the coupon for one milestone. Runs in its own
// transaction; throws {status, message} when not eligible.
async function scratch(db, userId, milestone) {
  const rules = await loadRules(db);
  const m = Math.floor(Number(milestone));
  if (!Number.isFinite(m) || m <= 0 || m % rules.milestone !== 0) {
    throw { status: 400, message: 'That ticket is not a scratch ticket' };
  }
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    // One scratch at a time per user+milestone, however many phones tap.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `ticket_reward:${userId}:${m}`
    ]);
    const existing = await client.query(
      `${REWARD_SELECT} WHERE tr.user_id = $1 AND tr.milestone = $2`,
      [userId, m]
    );
    if (existing.rows[0]) {
      await client.query('COMMIT');
      return { reward: shapeReward(existing.rows[0]), already: true, rules };
    }
    const count = await countTickets(client, userId);
    if (count < m) {
      throw {
        status: 403,
        message: `Ticket ${m} is not collected yet`
      };
    }
    // The real order that was ticket number m when it was scratched.
    const ord = await client.query(
      `SELECT id FROM orders
        WHERE customer_id = $1 AND lower(status) = ANY($2)
        ORDER BY placed_at, id LIMIT 1 OFFSET $3`,
      [userId, COUNTED_STATUSES, m - 1]
    );
    let code = null;
    for (let attempt = 0; attempt < 8 && !code; attempt++) {
      const candidate = newCode();
      const ins = await client.query(
        `INSERT INTO coupons
           (code, discount_type, value, min_order_paise, max_discount_paise,
            valid_from, valid_to, active)
         VALUES ($1, 'percent', $2, $3, $4, now(), now() + ($5 || ' days')::interval, true)
         ON CONFLICT (code) DO NOTHING RETURNING code`,
        [candidate, rules.percent, rules.min_order_paise,
         rules.max_discount_paise, String(rules.expiry_days)]
      );
      if (ins.rows[0]) code = candidate;
    }
    if (!code) throw { status: 500, message: 'Could not issue your coupon, please retry' };
    await client.query(
      `INSERT INTO coupon_issuances (user_id, coupon_code, source)
       VALUES ($1, $2, 'nellore_ticket') ON CONFLICT (user_id, coupon_code) DO NOTHING`,
      [userId, code]
    );
    await client.query(
      `INSERT INTO ticket_rewards (user_id, milestone, coupon_code, order_id, revealed_at)
       VALUES ($1, $2, $3, $4, now())`,
      [userId, m, code, ord.rows[0] ? ord.rows[0].id : null]
    );
    const made = await client.query(
      `${REWARD_SELECT} WHERE tr.user_id = $1 AND tr.milestone = $2`,
      [userId, m]
    );
    await client.query('COMMIT');
    return { reward: shapeReward(made.rows[0]), already: false, rules };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// validateCoupon asks this so a spent scratch coupon is refused in the
// quote as well as at placement, with the same words.
async function ticketCouponSpent(db, userId, code) {
  const { rows } = await db.query(
    `SELECT redeemed_at FROM ticket_rewards
      WHERE user_id = $1 AND coupon_code = $2 LIMIT 1`,
    [userId, String(code).toUpperCase()]
  );
  return !!(rows[0] && rows[0].redeemed_at);
}

// Called inside the place-order transaction, right after the coupon
// validates: marking it redeemed here means a rolled-back order gives
// the coupon back, and two orders racing with one code cannot both win.
async function redeemTicketCoupon(client, userId, code) {
  if (!code) return;
  const c = String(code).toUpperCase();
  const upd = await client.query(
    `UPDATE ticket_rewards SET redeemed_at = now()
      WHERE user_id = $1 AND coupon_code = $2 AND redeemed_at IS NULL`,
    [userId, c]
  );
  if (upd.rowCount > 0) return;
  if (await ticketCouponSpent(client, userId, c)) {
    throw { status: 400, message: 'This coupon has already been used' };
  }
  // No reward row at all = an ordinary coupon; the old system decides.
}

module.exports = {
  COUNTED_STATUSES,
  DEFAULT_RULES,
  sanitizeRules,
  loadRules,
  countTickets,
  eligibleMilestones,
  rewardStatus,
  listRewards,
  scratch,
  ticketCouponSpent,
  redeemTicketCoupon
};
