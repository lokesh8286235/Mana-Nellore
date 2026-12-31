// Restaurant owner portal. Every query is scoped to the owner's own
// restaurant — an owner can never see or touch another restaurant's data.
const express = require('express');
const db = require('../db');
const { authenticate, requireRole, ah } = require('../middleware/auth');

const router = express.Router();
router.use(authenticate, requireRole('restaurant_owner'));

const { dispatchOrder } = require('../lib/dispatch');
const { pushToUser } = require('../lib/fcm');
const bank = require('../lib/bank');

async function ownRestaurantId(userId) {
  const { rows } = await db.query('SELECT id FROM restaurants WHERE owner_id = $1', [userId]);
  return rows[0] ? rows[0].id : null;
}

async function requireRestaurant(req, res) {
  const id = await ownRestaurantId(req.user.id);
  if (!id) {
    res.status(404).json({ error: 'No restaurant registered for this account yet' });
    return null;
  }
  return id;
}

/* Meal slots are multi-select: accepts a string or an array, returns a deduped array.
   Empty selection, ['all'], or anything invalid -> ['all'] (visible in every meal tab). */
function normSlots(v) {
  const arr = Array.isArray(v) ? v : (v == null ? [] : [v]);
  const ok = [];
  for (const s of arr) {
    const t = String(s || '').toLowerCase().trim();
    if (['breakfast', 'lunch', 'dinner'].includes(t) && !ok.includes(t)) ok.push(t);
  }
  return ok.length ? ok : ['all'];
}

async function notify(dbConn, userId, title, body) {
  await dbConn.query('INSERT INTO notifications (user_id, title, body) VALUES ($1, $2, $3)', [
    userId, title, body
  ]);
}

let prepHistoryTableReady = false;
async function transition(orderId, status, by) {
  const { rows } = await db.query('SELECT timeline, restaurant_id FROM orders WHERE id = $1', [orderId]);
  const timeline = (rows[0] && rows[0].timeline) || [];
  const restaurantId = rows[0] && rows[0].restaurant_id;
  timeline.push({ status, at: new Date().toISOString(), by });
  // "Packed fresh" stamp: the moment the kitchen taps Ready for pickup
  // Also generate pickup OTP for the rider
  let pickupOtp = null;
  if (status === 'ready') {
    pickupOtp = String(require('crypto').randomInt(1000, 10000)); // 4-digit OTP (secure RNG)
  }
  const packed = status === 'ready' ? ', packed_at = now()' : '';
  const otpSet = status === 'ready' ? ', pickup_otp = $4' : '';
  const params = status === 'ready' 
    ? [status, JSON.stringify(timeline), orderId, pickupOtp]
    : [status, JSON.stringify(timeline), orderId];
  await db.query(`UPDATE orders SET status = $1, timeline = $2::jsonb${packed}${otpSet} WHERE id = $3`, params);
  // Log prep time for restaurant readiness predictions (Phase 5)
  if (status === 'ready' && restaurantId) {
    try {
      if (!prepHistoryTableReady) await db.query(`CREATE TABLE IF NOT EXISTS restaurant_prep_history (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        order_id UUID NOT NULL,
        restaurant_id UUID NOT NULL,
        accepted_at TIMESTAMPTZ,
        ready_at TIMESTAMPTZ DEFAULT now(),
        prep_minutes NUMERIC,
        created_at TIMESTAMPTZ DEFAULT now()
      )`);
      prepHistoryTableReady = true;
      // Find when the restaurant accepted/started preparing (from timeline)
      let acceptedAt = null;
      for (const t of timeline) {
        const s = String(t.status || '').toLowerCase();
        if ((s === 'accepted' || s === 'preparing') && !acceptedAt) acceptedAt = t.at;
      }
      let prepMinutes = null;
      if (acceptedAt) {
        prepMinutes = (Date.now() - new Date(acceptedAt).getTime()) / 60000;
        if (prepMinutes < 0 || prepMinutes > 180) prepMinutes = null; // sanity
      }
      await db.query(
        `INSERT INTO restaurant_prep_history (order_id, restaurant_id, accepted_at, prep_minutes)
         VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
        [orderId, restaurantId, acceptedAt, prepMinutes]
      );
    } catch (e) { /* prep logging must never break the order flow */ }
  }
  // Freshly ready delivery order: offer it to the nearest available rider.
  if (status === 'ready') {
    try { await dispatchOrder(orderId); } catch (e) { console.error('[dispatch] ready dispatch failed', e.message); }
  }
}

// ---- Restaurant profile ----

const { seedSuggestedCats } = require('../lib/suggested-cats');

// POST /api/owner/restaurant — register (one restaurant per owner)
router.post(
  '/restaurant',
  ah(async (req, res) => {
    const existing = await ownRestaurantId(req.user.id);
    if (existing) return res.status(409).json({ error: 'Restaurant already registered' });
    const { name, description, address, lat, lng, phone, image_url, fssai, opens_at, closes_at, opens_at_we, closes_at_we,
      account_holder_name, bank_account, ifsc, upi_id, cancelled_cheque_photo } = req.body;
    if (!name) return res.status(400).json({ error: 'Restaurant name is required' });
    // Optional bank details (settlements): validated + encrypted on write.
    const bankErr = bank.validateBankFields({ bank_account, ifsc, upi_id });
    if (bankErr) return res.status(400).json({ error: bankErr });
    const bw = bank.bankWriteValues({ account_holder_name, bank_account, ifsc, upi_id, cancelled_cheque_photo });
    const { rows } = await db.query(
      `INSERT INTO restaurants
         (owner_id, name, description, address, lat, lng, phone, image_url, fssai, opens_at, closes_at, opens_at_we, closes_at_we,
          account_holder_name, bank_account, bank_account_last4, ifsc, upi_id, cancelled_cheque_photo)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING *`,
      [req.user.id, name, description || null, address || null, lat || null, lng || null,
       phone || null, image_url || null, fssai || null, opens_at || null, closes_at || null,
       opens_at_we || null, closes_at_we || null,
       bw.account_holder_name, bw.bank_account, bw.bank_account_last4, bw.ifsc, bw.upi_id,
       bw.cancelled_cheque_photo]
    );
    await seedSuggestedCats(db, rows[0].id);
    res.status(201).json({ restaurant: bank.shapeOwnerRestaurant(rows[0]) });
  })
);

// GET /api/owner/restaurant
router.get(
  '/restaurant',
  ah(async (req, res) => {
    const id = await requireRestaurant(req, res);
    if (!id) return;
    const { rows } = await db.query('SELECT * FROM restaurants WHERE id = $1', [id]);
    // Bank account is masked to last-4 only — the full number never leaves
    // the server toward the owner app (see src/lib/bank.js).
    res.json({ restaurant: bank.shapeOwnerRestaurant(rows[0]) });
  })
);

// PUT /api/owner/restaurant
router.put(
  '/restaurant',
  ah(async (req, res) => {
    const id = await requireRestaurant(req, res);
    if (!id) return;
    const fields = ['name', 'description', 'address', 'lat', 'lng', 'phone', 'image_url', 'fssai',
      'chef_name', 'chef_photo', 'chef_story', 'gstin', 'birthday_dessert',
      'opens_at', 'closes_at', 'opens_at_we', 'closes_at_we', 'cuisines', 'is_pure_veg'];
    const sets = [];
    const params = [];
    for (const f of fields) {
      if (req.body[f] !== undefined) {
        params.push(req.body[f]);
        sets.push(`${f} = $${params.length}`);
      }
    }
    // Bank details: validated + encrypted on write. Setting a new account /
    // IFSC / UPI resets bank_verified — the new details need re-verification.
    // EXPLICIT-CLEAR semantics (2026-11-27): a bank field PRESENT in the
    // body with an empty value CLEARS the stored column (sets NULL); an
    // absent field is untouched. The old code skipped null write-values, so
    // clearing a saved field silently kept it — the fake test details on
    // Test Kitchen could not be removed from the app at all.
    if (req.body.bank_account !== undefined || req.body.ifsc !== undefined ||
        req.body.upi_id !== undefined || req.body.account_holder_name !== undefined ||
        req.body.cancelled_cheque_photo !== undefined) {
      const bankErr = bank.validateBankFields(req.body);
      if (bankErr) return res.status(400).json({ error: bankErr });
      const bw = bank.bankWriteValues(req.body);
      // body field -> stored columns (bank_account also drives last4).
      const bankColFor = {
        account_holder_name: ['account_holder_name'],
        bank_account: ['bank_account', 'bank_account_last4'],
        ifsc: ['ifsc'],
        upi_id: ['upi_id'],
        cancelled_cheque_photo: ['cancelled_cheque_photo'],
      };
      for (const [bodyField, cols] of Object.entries(bankColFor)) {
        if (req.body[bodyField] === undefined) continue;
        const cleared = req.body[bodyField] === null || req.body[bodyField] === '';
        for (const c of cols) {
          if (cleared) {
            params.push(null);
            sets.push(`${c} = $${params.length}`);
          } else if (bw[c] !== null) {
            params.push(bw[c]);
            sets.push(`${c} = $${params.length}`);
          }
        }
      }
      if (req.body.bank_account !== undefined || req.body.ifsc !== undefined || req.body.upi_id !== undefined) {
        sets.push('bank_verified = false');
      }
    }
    if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });
    params.push(id);
    const { rows } = await db.query(
      `UPDATE restaurants SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`,
      params
    );
    res.json({ restaurant: bank.shapeOwnerRestaurant(rows[0]) });
  })
);

// DELETE /api/owner/restaurant/bank — owner can remove payout details.
// Values are never returned or logged; settlements pause until new details
// are added and verified.
router.delete(
  '/restaurant/bank',
  ah(async (req, res) => {
    const id = await requireRestaurant(req, res);
    if (!id) return;
    const { rows } = await db.query(
      `UPDATE restaurants SET account_holder_name = NULL, bank_account = NULL,
         bank_account_last4 = NULL, ifsc = NULL, upi_id = NULL,
         cancelled_cheque_photo = NULL, bank_verified = false
       WHERE id = $1 RETURNING *`,
      [id]
    );
    res.json({ restaurant: bank.shapeOwnerRestaurant(rows[0]) });
  })
);

// PUT /api/owner/hours { opens_at, closes_at, opens_at_we, closes_at_we }
router.put(
  '/hours',
  ah(async (req, res) => {
    const id = await requireRestaurant(req, res);
    if (!id) return;
    const { opens_at, closes_at, opens_at_we, closes_at_we } = req.body;
    const { rows } = await db.query(
      'UPDATE restaurants SET opens_at = $1, closes_at = $2, opens_at_we = $3, closes_at_we = $4 WHERE id = $5 RETURNING *',
      [opens_at || null, closes_at || null, opens_at_we || null, closes_at_we || null, id]
    );
    res.json({ restaurant: bank.shapeOwnerRestaurant(rows[0]) });
  })
);

// PUT /api/owner/open { is_open, force? }
// Closing stops NEW orders only — active orders must still be fulfilled.
// If active orders exist and the kitchen tries to close, we refuse (409) with
// the count unless force=true, so the app can show the confirm warning.
router.put(
  '/open',
  ah(async (req, res) => {
    const id = await requireRestaurant(req, res);
    if (!id) return;
    const wantOpen = !!req.body.is_open;
    if (!wantOpen && !req.body.force) {
      const active = await db.query(
        `SELECT COUNT(*) AS n FROM orders
         WHERE restaurant_id = $1 AND status IN ('placed','accepted','preparing','ready','picked_up','on_way')`,
        [id]
      );
      const n = Number(active.rows[0].n);
      if (n > 0) {
        return res.status(409).json({
          error: 'active_orders',
          active_orders: n,
          message: `You have ${n} active order${n > 1 ? 's' : ''} — they still need to be fulfilled.`
        });
      }
    }
    const was = await db.query('SELECT is_open FROM restaurants WHERE id = $1', [id]);
    const { rows } = await db.query(
      'UPDATE restaurants SET is_open = $1 WHERE id = $2 RETURNING *',
      [wantOpen, id]
    );
    // Reopening pings everyone waiting on "notify me when open"
    if (wantOpen && was.rows[0] && !was.rows[0].is_open) {
      // Real push + in-app, claimed once (see lib/open-alerts.js).
      try { await require('../lib/open-alerts').fireOpenAlerts(id, rows[0].name); }
      catch (e) { console.error('[open-alerts] flip failed:', e.message); }
    }
    res.json({ restaurant: bank.shapeOwnerRestaurant(rows[0]) });
  })
);

// ---- Menu: categories ----
router.get(
  '/menu/categories',
  ah(async (req, res) => {
    const id = await requireRestaurant(req, res);
    if (!id) return;
    const { rows } = await db.query(
      'SELECT * FROM categories WHERE restaurant_id = $1 ORDER BY sort_order, name', [id]
    );
    res.json({ categories: rows });
  })
);

router.post(
  '/menu/categories',
  ah(async (req, res) => {
    const id = await requireRestaurant(req, res);
    if (!id) return;
    const { name, sort_order } = req.body;
    if (!name) return res.status(400).json({ error: 'Category name is required' });
    const { rows } = await db.query(
      'INSERT INTO categories (restaurant_id, name, sort_order) VALUES ($1, $2, $3) RETURNING *',
      [id, name, sort_order || 0]
    );
    res.status(201).json({ category: rows[0] });
  })
);

router.put(
  '/menu/categories/:catId',
  ah(async (req, res) => {
    const id = await requireRestaurant(req, res);
    if (!id) return;
    const { name, sort_order } = req.body;
    const { rows } = await db.query(
      `UPDATE categories SET name = COALESCE($1, name), sort_order = COALESCE($2, sort_order)
       WHERE id = $3 AND restaurant_id = $4 RETURNING *`,
      [name || null, sort_order != null ? sort_order : null, req.params.catId, id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Category not found' });
    res.json({ category: rows[0] });
  })
);

router.delete(
  '/menu/categories/:catId',
  ah(async (req, res) => {
    const id = await requireRestaurant(req, res);
    if (!id) return;
    await db.query('DELETE FROM categories WHERE id = $1 AND restaurant_id = $2', [
      req.params.catId, id
    ]);
    res.json({ ok: true });
  })
);

// ---- Menu: items ----
router.get(
  '/menu/items',
  ah(async (req, res) => {
    const id = await requireRestaurant(req, res);
    if (!id) return;
    const { rows } = await db.query(
      `SELECT mi.*, mi.calories AS calories_kcal,
              COALESCE(dr.avg_rating, 0)::float AS rating_avg,
              COALESCE(dr.rating_count, 0)::int AS rating_count,
              COALESCE(cg.group_count, 0)::int AS customization_group_count
       FROM menu_items mi
       LEFT JOIN (
         SELECT dish_id, AVG(rating) AS avg_rating, COUNT(*) AS rating_count
         FROM dish_ratings GROUP BY dish_id
       ) dr ON dr.dish_id = mi.id
       LEFT JOIN (
         SELECT g.menu_item_id, COUNT(*) AS group_count
         FROM customization_groups g
         JOIN menu_items m2 ON m2.id = g.menu_item_id
         WHERE m2.restaurant_id = $1
         GROUP BY g.menu_item_id
       ) cg ON cg.menu_item_id = mi.id
       WHERE mi.restaurant_id = $1 ORDER BY mi.sort_order, mi.name`, [id]
    );
    res.json({ items: rows });
  })
);

// PUT /api/owner/menu/reorder { kind: 'categories'|'items', ids: [...] }
// Bulk reorder in ONE update (was one sequential PUT per row from the app).
// ids are in the desired order; sort_order becomes the 0-based position.
// Scoped to the owner's restaurant: ids belonging to another restaurant
// simply do not match and are not moved (updated count reports how many
// of the submitted ids were actually reordered).
router.put(
  '/menu/reorder',
  ah(async (req, res) => {
    const id = await requireRestaurant(req, res);
    if (!id) return;
    const { kind, ids } = req.body || {};
    const table = kind === 'categories' ? 'categories'
      : kind === 'items' ? 'menu_items' : null;
    if (!table) return res.status(400).json({ error: "kind must be 'categories' or 'items'" });
    if (!Array.isArray(ids) || !ids.length || ids.length > 500) {
      return res.status(400).json({ error: 'ids must be an array of 1-500 ids' });
    }
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const seen = new Set();
    const clean = [];
    for (const raw of ids) {
      const v = String(raw || '');
      if (!uuidRe.test(v)) return res.status(400).json({ error: 'Every id must be a valid id' });
      if (!seen.has(v)) { seen.add(v); clean.push(v); }
    }
    const { rows } = await db.query(
      `UPDATE ${table} t SET sort_order = v.pos
       FROM unnest($1::uuid[], $2::int[]) AS v(id, pos)
       WHERE t.id = v.id AND t.restaurant_id = $3
       RETURNING t.id`,
      [clean, clean.map((_, i) => i), id]
    );
    res.json({ ok: true, kind, updated: rows.length });
  })
);

router.post(
  '/menu/items',
  ah(async (req, res) => {
    const id = await requireRestaurant(req, res);
    if (!id) return;
    const { category_id, name, description, image_url, price_paise, veg, available, prep_minutes, sort_order,
      meal_slot, is_combo, allergens, calories, calories_kcal, protein_g, protein } = req.body;
    if (!name || price_paise == null) {
      return res.status(400).json({ error: 'Name and price_paise are required' });
    }
    if (category_id) {
      const c = await db.query('SELECT id FROM categories WHERE id = $1 AND restaurant_id = $2', [
        category_id, id
      ]);
      if (!c.rows[0]) return res.status(400).json({ error: 'Category does not belong to this restaurant' });
    }
    // Nutrition (mirrors admin validation): calories 0-5000 int, protein 0-500.
    let cal = null;
    const calRaw = calories !== undefined ? calories : calories_kcal;
    if (calRaw !== undefined && calRaw !== null && calRaw !== '') {
      cal = parseInt(calRaw, 10);
      if (!Number.isFinite(cal) || cal < 0 || cal > 5000) {
        return res.status(400).json({ error: 'Calories must be a whole number 0-5000' });
      }
    }
    let prot = null;
    const protRaw = protein_g !== undefined ? protein_g : protein;
    if (protRaw !== undefined && protRaw !== null && protRaw !== '') {
      prot = parseFloat(protRaw);
      if (!Number.isFinite(prot) || prot < 0 || prot > 500) {
        return res.status(400).json({ error: 'Protein must be a number 0-500' });
      }
    }
    const { rows } = await db.query(
      `INSERT INTO menu_items
         (restaurant_id, category_id, name, description, image_url, price_paise, veg, available, prep_minutes, sort_order,
          meal_slot, is_combo, allergens, calories, protein_g)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15) RETURNING *`,
      [id, category_id || null, name, description || null, image_url || null,
       Math.round(Number(price_paise)), !!veg, available !== false,
       prep_minutes || 20, sort_order || 0,
       normSlots(meal_slot),
       !!is_combo, JSON.stringify(Array.isArray(allergens) ? allergens : []), cal, prot]
    );
    res.status(201).json({ item: rows[0] });
  })
);

router.put(
  '/menu/items/:itemId',
  ah(async (req, res) => {
    const id = await requireRestaurant(req, res);
    if (!id) return;
    const fields = ['category_id', 'name', 'description', 'image_url', 'price_paise', 'veg', 'available', 'prep_minutes', 'sort_order',
      'meal_slot', 'is_combo', 'allergens', 'calories', 'calories_kcal', 'protein_g', 'protein'];
    const sets = [];
    const params = [];
    for (const f of fields) {
      if (req.body[f] !== undefined) {
        // Aliases share one column: plain name wins over the alias.
        if (f === 'calories_kcal' && req.body.calories !== undefined) continue;
        if (f === 'protein' && req.body.protein_g !== undefined) continue;
        let v = req.body[f];
        const col = f === 'calories_kcal' ? 'calories' : (f === 'protein' ? 'protein_g' : f);
        if (f === 'price_paise') v = Math.round(Number(v));
        if (f === 'meal_slot') v = normSlots(v);
        if (f === 'calories' || f === 'calories_kcal') {
          if (v === null || v === '') v = null;
          else {
            v = parseInt(v, 10);
            if (!Number.isFinite(v) || v < 0 || v > 5000) {
              return res.status(400).json({ error: 'Calories must be a whole number 0-5000' });
            }
          }
        }
        if (f === 'protein_g' || f === 'protein') {
          if (v === null || v === '') v = null;
          else {
            v = parseFloat(v);
            if (!Number.isFinite(v) || v < 0 || v > 500) {
              return res.status(400).json({ error: 'Protein must be a number 0-500' });
            }
          }
        }
        params.push(v);
        sets.push(`${col} = $${params.length}`);
      }
    }
    if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });
    if (req.body.category_id) {
      const c = await db.query('SELECT id FROM categories WHERE id = $1 AND restaurant_id = $2', [
        req.body.category_id, id
      ]);
      if (!c.rows[0]) return res.status(400).json({ error: 'Category does not belong to this restaurant' });
    }
    params.push(req.params.itemId, id);
    const { rows } = await db.query(
      `UPDATE menu_items SET ${sets.join(', ')}
       WHERE id = $${params.length - 1} AND restaurant_id = $${params.length} RETURNING *`,
      params
    );
    if (!rows[0]) return res.status(404).json({ error: 'Item not found' });
    res.json({ item: rows[0] });
  })
);

router.delete(
  '/menu/items/:itemId',
  ah(async (req, res) => {
    const id = await requireRestaurant(req, res);
    if (!id) return;
    await db.query('DELETE FROM menu_items WHERE id = $1 AND restaurant_id = $2', [
      req.params.itemId, id
    ]);
    res.json({ ok: true });
  })
);

// ---- Item customizations ----
router.get(
  '/menu/items/:itemId/customizations',
  ah(async (req, res) => {
    const id = await requireRestaurant(req, res);
    if (!id) return;
    const groups = await db.query(
      `SELECT g.* FROM customization_groups g JOIN menu_items mi ON mi.id = g.menu_item_id
       WHERE g.menu_item_id = $1 AND mi.restaurant_id = $2 ORDER BY g.sort, g.name`,
      [req.params.itemId, id]
    );
    // One batched options query for ALL groups (was one per group — N+1).
    if (groups.rows.length) {
      const opts = await db.query(
        'SELECT * FROM customization_options WHERE group_id = ANY($1) ORDER BY sort, name',
        [groups.rows.map((g) => g.id)]
      );
      const byGroup = {};
      for (const o of opts.rows) (byGroup[o.group_id] = byGroup[o.group_id] || []).push(o);
      for (const g of groups.rows) g.options = byGroup[g.id] || [];
    }
    res.json({ groups: groups.rows });
  })
);
router.post(
  '/menu/items/:itemId/customizations',
  ah(async (req, res) => {
    const id = await requireRestaurant(req, res);
    if (!id) return;
    const { name, required, max_select, options } = req.body;
    if (!name) return res.status(400).json({ error: 'name is required' });
    const chk = await db.query('SELECT id FROM menu_items WHERE id = $1 AND restaurant_id = $2', [req.params.itemId, id]);
    if (!chk.rows[0]) return res.status(404).json({ error: 'Item not found' });
    const g = await db.query(
      `INSERT INTO customization_groups (menu_item_id, name, required, max_select)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [req.params.itemId, name, !!required, max_select || 1]
    );
    const group = g.rows[0];
    if (Array.isArray(options) && options.length) {
      // Bulk insert (was one INSERT per option — N+1).
      await db.query(
        `INSERT INTO customization_options (group_id, name, price_paise, sort)
         SELECT $1, n, p, s FROM unnest($2::text[], $3::int[], $4::int[]) AS t(n, p, s)`,
        [group.id, options.map((o) => o.name), options.map((o) => o.price_paise || 0), options.map((_, i) => i)]
      );
    }
    res.json({ group });
  })
);
router.delete(
  '/menu/customizations/:groupId',
  ah(async (req, res) => {
    const id = await requireRestaurant(req, res);
    if (!id) return;
    await db.query(
      `DELETE FROM customization_groups g USING menu_items mi
       WHERE g.id = $1 AND g.menu_item_id = mi.id AND mi.restaurant_id = $2`,
      [req.params.groupId, id]
    );
    res.json({ ok: true });
  })
);

// PUT /api/owner/menu/customizations/:groupId — edit a customisation group
// (name / required / max_select). When `options` is provided it REPLACES
// the group's options wholesale (delete + insert in the given order) so the
// restaurant app can edit a group in one call instead of delete + recreate.
router.put(
  '/menu/customizations/:groupId',
  ah(async (req, res) => {
    const id = await requireRestaurant(req, res);
    if (!id) return;
    const { name, required, max_select, options } = req.body || {};
    const gRes = await db.query(
      `SELECT g.* FROM customization_groups g JOIN menu_items mi ON mi.id = g.menu_item_id
       WHERE g.id = $1 AND mi.restaurant_id = $2`,
      [req.params.groupId, id]
    );
    const group = gRes.rows[0];
    if (!group) return res.status(404).json({ error: 'Customization group not found' });
    if (name !== undefined && !String(name).trim()) {
      return res.status(400).json({ error: 'name is required' });
    }
    if (max_select !== undefined) {
      const ms = Number(max_select);
      if (!Number.isInteger(ms) || ms < 1 || ms > 20) {
        return res.status(400).json({ error: 'max_select must be an integer 1-20' });
      }
    }
    if (options !== undefined) {
      if (!Array.isArray(options)) return res.status(400).json({ error: 'options must be an array' });
      for (const o of options) {
        if (!o || !String(o.name || '').trim()) {
          return res.status(400).json({ error: 'Every option needs a name' });
        }
        const p = Number(o.price_paise || 0);
        if (!Number.isFinite(p) || p < 0 || p > 100000) {
          return res.status(400).json({ error: 'Option price must be 0-100000 paise' });
        }
      }
    }
    const upd = await db.query(
      `UPDATE customization_groups SET name = COALESCE($1, name),
         required = COALESCE($2, required), max_select = COALESCE($3, max_select)
       WHERE id = $4 RETURNING *`,
      [name !== undefined ? String(name).trim() : null,
       required !== undefined ? !!required : null,
       max_select !== undefined ? Number(max_select) : null,
       req.params.groupId]
    );
    const out = upd.rows[0];
    if (options !== undefined) {
      await db.query('DELETE FROM customization_options WHERE group_id = $1', [req.params.groupId]);
      if (options.length) {
        await db.query(
          `INSERT INTO customization_options (group_id, name, price_paise, sort)
           SELECT $1, n, p, s FROM unnest($2::text[], $3::int[], $4::int[]) AS t(n, p, s)`,
          [req.params.groupId,
           options.map((o) => String(o.name).trim()),
           options.map((o) => Math.round(Number(o.price_paise || 0))),
           options.map((_, i) => i)]
        );
      }
    }
    const opts = await db.query(
      'SELECT * FROM customization_options WHERE group_id = $1 ORDER BY sort, name',
      [req.params.groupId]
    );
    out.options = opts.rows;
    res.json({ group: out });
  })
);

// ---- Orders ----
// Strip fields the restaurant must never see (customer delivery OTP, hashes)
function sanitizeOwnerOrder(o) {
  if (!o) return o;
  delete o.delivery_otp_hash;
  delete o.delivery_otp_plain;
  // Restaurants see item prices only — never the customer bill.
  delete o.subtotal_paise;
  delete o.discount_paise;
  delete o.delivery_fee_paise;
  delete o.platform_fee_paise;
  delete o.tax_paise;
  delete o.commission_paise;
  delete o.total_paise;
  delete o.tip_paise;
  return o;
}
// Batch 3 (Minor 7): the owner list was unbounded — customer caps at 200,
// rider at 50, admin at 100. Same limit/offset/total shape as GET /api/orders.
function orderDetailQuery(where, params, limit, offset) {
  const pageParams = [...params, limit, offset];
  return db.query(
    `SELECT o.*, r.name AS restaurant_name,
            (SELECT r2.name FROM orders o2 JOIN restaurants r2 ON r2.id = o2.restaurant_id
              WHERE o2.trip_id = o.trip_id AND o2.is_primary ORDER BY o2.placed_at LIMIT 1) AS trip_primary_name,
            COALESCE(o.customer_name, u.name) AS customer_name, COALESCE(o.customer_phone, u.phone) AS customer_phone,
            a.line1, a.line2, a.city, a.lat AS addr_lat, a.lng AS addr_lng,
            ru.name AS rider_name, ru.phone AS rider_phone
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     JOIN users u ON u.id = o.customer_id
     LEFT JOIN addresses a ON a.id = o.address_id
     LEFT JOIN riders rd ON rd.id = o.rider_id
     LEFT JOIN users ru ON ru.id = rd.user_id
     WHERE ${where}
     ORDER BY o.placed_at DESC
     LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`,
    pageParams
  );
}

// GET /api/owner/orders?status=
router.get(
  '/orders',
  ah(async (req, res) => {
    const id = await requireRestaurant(req, res);
    if (!id) return;
    const params = [id];
    let where = 'o.restaurant_id = $1';
    if (req.query.status) {
      params.push(req.query.status);
      where += ` AND o.status = $${params.length}`;
    }
    const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), 200);
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    const totalRes = await db.query(
      `SELECT COUNT(*)::int AS n FROM orders o WHERE ${where}`,
      params
    );
    const { rows } = await orderDetailQuery(where, params, limit, offset);
    // Batch: single query for all order items instead of N+1
    if (rows.length) {
      const orderIds = rows.map((o) => o.id);
      const { rows: allItems } = await db.query(
        'SELECT * FROM order_items WHERE order_id = ANY($1)',
        [orderIds]
      );
      const byOrder = {};
      for (const it of allItems) {
        (byOrder[it.order_id] = byOrder[it.order_id] || []).push(it);
      }
      for (const o of rows) {
        o.items = byOrder[o.id] || [];
        sanitizeOwnerOrder(o);
      }
    }
    res.json({ orders: rows, total: totalRes.rows[0].n, limit, offset });
  })
);

const OWNER_TRANSITIONS = {
  accept: { from: ['placed'], to: 'accepted' },
  reject: { from: ['placed'], to: 'rejected' },
  preparing: { from: ['accepted'], to: 'preparing' },
  ready: { from: ['preparing'], to: 'ready' },
  // Owner cancel is ONLY from 'placed' (before accept) — once the restaurant
  // has accepted an order, NOBODY can cancel it: not the restaurant, not the
  // customer (customer cancel is 409 unless placed, orders.js). Reject covers
  // turning down a placed order; cancel covers calling off a placed order
  // before the kitchen starts. After accept the order must run to completion.
  cancel: { from: ['placed'], to: 'cancelled' },
  // Dine-in orders finish at the table and pickup orders at the counter,
  // not at a doorstep — no rider ever marks these delivered.
  served: { from: ['ready'], to: 'delivered', counterOnly: true }
};

// PUT /api/owner/orders/:id/accept|reject|preparing|ready|cancel
router.put(
  '/orders/:id/:action',
  ah(async (req, res) => {
    const id = await requireRestaurant(req, res);
    if (!id) return;
    const rule = OWNER_TRANSITIONS[req.params.action];
    if (!rule) return res.status(400).json({ error: 'Invalid action' });

    const { rows } = await db.query(
      `SELECT o.*, (SELECT name FROM restaurants WHERE id = o.restaurant_id) AS restaurant_name
       FROM orders o WHERE o.id = $1 AND o.restaurant_id = $2`,
      [req.params.id, id]
    );
    const order = rows[0];
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (!rule.from.includes(order.status)) {
      return res.status(409).json({ error: `Cannot ${req.params.action} an order in status ${order.status}` });
    }
    if (rule.counterOnly && !['dinein', 'pickup'].includes(order.order_type)) {
      return res.status(409).json({ error: 'Only dine-in and pickup orders can be marked served' });
    }
    // Pickup handover: the customer shows a 4-digit code; verify it like the
    // rider pickup OTP (rider.js) — a bare tap must never mark it collected.
    // Dine-in has no code, so it stays a bare tap.
    if (req.params.action === 'served' && order.order_type === 'pickup') {
      const code = String(req.body.pickup_otp || '').trim();
      if (!/^\d{4}$/.test(code)) {
        return res.status(400).json({ error: 'Enter the 4-digit pickup code from the customer' });
      }
      if (!order.pickup_otp || code !== String(order.pickup_otp)) {
        return res.status(400).json({ error: 'Wrong pickup code. Ask the customer for the correct code.' });
      }
    }

    await transition(order.id, rule.to, 'restaurant_owner');

    // Owner cancel (placed only — see OWNER_TRANSITIONS): COD-only today, so
    // nothing was ever paid and there is NO refund to process. Paid orders
    // (once Cashfree goes live) go to 'refund_pending' — never 'refunded',
    // which is only set once a real refund has actually happened (see
    // customer cancel in orders.js). The assigned rider (if any) is released
    // and told, so a cancelled order never sits in a rider's active list —
    // defensive only now (a placed order has no rider yet).
    // Cancelled/rejected + never paid = terminal non-payable ('void').
    // 'pending' must not survive a terminal state — it reads as an
    // outstanding payment to every other consumer. Paid value differs per
    // branch: cancel -> 'refund_pending', reject -> 'refunded'.
    const terminalPayment = (ps, paidValue) => (ps === 'paid' ? paidValue : ps === 'pending' ? 'void' : ps);
    let refundPending = false;
    if (rule.to === 'cancelled') {
      const reason = req.body.reason || 'Cancelled by the restaurant';
      refundPending = order.payment_status === 'paid';
      await db.query(
        "UPDATE orders SET cancel_reason = $1, payment_status = $2, rider_id = NULL, offered_to_rider_id = NULL WHERE id = $3",
        [reason, terminalPayment(order.payment_status, 'refund_pending'), order.id]
      );
      const cancelBody = `Your order #${order.order_number || order.id} was cancelled by the restaurant.${refundPending ? ' Your refund is being processed.' : ''}`;
      await notify(db, order.customer_id, 'Order cancelled', cancelBody);
      pushToUser(order.customer_id, {
        title: 'Order cancelled',
        body: cancelBody,
        data: { type: 'order_status', order_id: order.id, status: 'cancelled' },
      });
      if (order.rider_id) {
        try {
          const r = await db.query('SELECT user_id FROM riders WHERE id = $1', [order.rider_id]);
          if (r.rows[0]) {
            const riderBody = `Order #${order.order_number || order.id} was cancelled by the restaurant. You no longer need to pick it up.`;
            await notify(db, r.rows[0].user_id, 'Order cancelled', riderBody);
            pushToUser(r.rows[0].user_id, {
              title: 'Order cancelled',
              body: riderBody,
              data: { type: 'order_status', order_id: order.id, status: 'cancelled' },
            });
          }
        } catch (e) { console.error('[owner-cancel] rider notify failed', e.message); }
      }
    } else if (rule.to === 'rejected') {
      const reason = req.body.reason || 'Restaurant rejected the order';
      const refunded = order.payment_status === 'paid';
      await db.query(
        "UPDATE orders SET cancel_reason = $1, payment_status = $2 WHERE id = $3",
        [reason, terminalPayment(order.payment_status, 'refunded'), order.id]
      );
      await notify(db, order.customer_id, 'Order rejected',
        `Your order was rejected by the restaurant.${refunded ? ' Your payment will be refunded.' : ''}`);
      pushToUser(order.customer_id, {
        title: 'Order rejected',
        body: `Your order was rejected by the restaurant.${refunded ? ' Your payment will be refunded.' : ''}`,
        data: { type: 'order_status', order_id: order.id, status: 'rejected' },
      });
    } else if (rule.to === 'delivered') {
      // Batch 3 (Major 3): a served pickup/dine-in order is handed over at
      // the counter/table, so COD cash is collected then — set the terminal
      // payment value instead of leaving 'pending' forever (live #760981,
      // pickup COD Rs 10.50 delivered with payment pending). Prepaid orders
      // keep 'paid'; anything else keeps its value. 'collected' is already
      // in the payment_status CHECK list, so no constraint change is needed.
      const servedPayment = order.payment_method === 'cod' && order.payment_status === 'pending'
        ? 'collected' : order.payment_status;
      await db.query('UPDATE orders SET delivered_at = now(), payment_status = $1 WHERE id = $2', [servedPayment, order.id]);
      const servedTitle = order.order_type === 'pickup' ? 'Picked up! Enjoy your meal! 🍽️' : 'Enjoy your meal! 🍽️';
      const servedBody = order.order_type === 'pickup'
        ? 'Your order has been handed over at the counter. Loved it? Tap to rate ⭐'
        : 'Your food is served fresh at your table. Loved it? Tap to rate ⭐';
      await notify(db, order.customer_id, servedTitle, servedBody);
      pushToUser(order.customer_id, {
        title: servedTitle,
        body: servedBody,
        data: { type: 'order_status', order_id: order.id, status: 'delivered' },
      });
    } else {
      let copy = {
        accepted: ['Order accepted ✅', `is firing up the kitchen for you! 🔥`],
        preparing: ['On the flame! 👨‍🍳', 'is preparing your food fresh right now.'],
        ready: ['Packed fresh! 📦', 'packed your order fresh — a rider is on the way to pick it up. 🛵']
      }[rule.to];
      if (order.order_type === 'pickup' && rule.to === 'ready') {
        copy = ['Packed fresh! 📦', 'packed your order fresh — ready for pickup! Show your order code at the counter.'];
      }
      const restName = order.restaurant_name;
      await notify(db, order.customer_id, copy[0], `${restName} ${copy[1]}`);
      pushToUser(order.customer_id, {
        title: copy[0],
        body: `${restName} ${copy[1]}`,
        data: { type: 'order_status', order_id: order.id, status: rule.to },
      });
    }
    res.json({ ok: true, status: rule.to, ...(rule.to === 'cancelled' ? { refund_pending: refundPending } : {}) });
  })
);

// GET /api/owner/settlements
router.get(
  '/settlements',
  ah(async (req, res) => {
    const id = await requireRestaurant(req, res);
    if (!id) return;
    const { rows } = await db.query(
      `SELECT id, period_start, period_end, net_paise, status, paid_at, created_at
       FROM settlements WHERE restaurant_id = $1 ORDER BY period_start DESC`, [id]
    );
    res.json({ settlements: rows });
  })
);


// GET /api/owner/sales?days=30
// Lokesh 2026-12-27 correction: Restaurant Sales tab shows total sales
// per day (real time) and settlements/payouts given only. How much Floop
// takes is never sent to the restaurant app (it varies per restaurant);
// that stays in Admin. Own restaurant only. Daily delivered net food
// sales (subtotal - discount; delivery/platform/GST/tip excluded,
// refunded/void excluded). Every day in range incl. real 0 days.
router.get(
  '/sales',
  ah(async (req, res) => {
    const id = await requireRestaurant(req, res);
    if (!id) return;
    const days = Math.min(90, Math.max(1, parseInt(req.query.days, 10) || 30));
    const { rows: todayRows } = await db.query(
      "SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date::text AS d, now() AS at");
    const end = todayRows[0].d;
    const { rows: agg } = await db.query(
      `SELECT (placed_at AT TIME ZONE 'Asia/Kolkata')::date::text AS day,
              COUNT(*)::int AS orders,
              COALESCE(SUM(GREATEST(subtotal_paise - discount_paise, 0)),0)::bigint AS sales_paise
       FROM orders
       WHERE restaurant_id = $1 AND status = 'delivered'
         AND payment_status NOT IN ('refunded','void','refund_pending')
         AND (placed_at AT TIME ZONE 'Asia/Kolkata')::date
             BETWEEN ($2::date - ($3::int - 1)) AND $2::date
       GROUP BY day`,
      [id, end, days]
    );
    const byDay = {};
    for (const a of agg) byDay[a.day] = a;
    const dayRows = [];
    for (let i = 0; i < days; i++) {
      const d = new Date(end + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() - i);
      const day = d.toISOString().slice(0, 10);
      const a = byDay[day];
      dayRows.push({
        date: day, is_today: i === 0,
        orders: a ? a.orders : 0,
        sales_paise: a ? Number(a.sales_paise) : 0
      });
    }
    const sum = (k) => dayRows.reduce((t, d) => t + (d[k] || 0), 0);
    const { rows: settlements } = await db.query(
      `SELECT id, period_start, period_end, net_paise, status, paid_at, created_at
       FROM settlements WHERE restaurant_id = $1
       ORDER BY period_start DESC, created_at DESC`, [id]);
    const paidTotal = settlements.filter((x) => x.status === 'paid')
      .reduce((t, x) => t + (Number(x.net_paise) || 0), 0);
    const pendingTotal = settlements.filter((x) => x.status !== 'paid')
      .reduce((t, x) => t + (Number(x.net_paise) || 0), 0);
    res.json({
      restaurant_id: id, end_date: end, days, updated_at: todayRows[0].at,
      base: 'net_food_sales_excl_delivery_platform_gst_tip',
      today: dayRows[0], day_rows: dayRows,
      totals: { orders: sum('orders'), sales_paise: sum('sales_paise') },
      settlements,
      settlements_paid_paise: paidTotal,
      settlements_pending_paise: pendingTotal
    });
  })
);

// GET /api/owner/ratings
router.get(
  '/ratings',
  ah(async (req, res) => {
    const id = await requireRestaurant(req, res);
    if (!id) return;
    const { rows } = await db.query(
      `SELECT rt.*, u.name AS rater_name FROM ratings rt
       JOIN users u ON u.id = rt.rater_id
       WHERE rt.ratee_type = 'restaurant' AND rt.ratee_id = $1
       ORDER BY rt.created_at DESC`,
      [id]
    );
    res.json({ ratings: rows });
  })
);

// GET /api/owner/dish-ratings — recent per-dish ratings for this restaurant's menu
router.get(
  '/dish-ratings',
  ah(async (req, res) => {
    const id = await requireRestaurant(req, res);
    if (!id) return;
    const { rows } = await db.query(
      `SELECT dr.id, dr.rating, dr.created_at, dr.dish_id,
              mi.name AS dish_name, u.name AS customer_name
       FROM dish_ratings dr
       JOIN menu_items mi ON mi.id = dr.dish_id
       LEFT JOIN users u ON u.id = dr.customer_id
       WHERE mi.restaurant_id = $1
       ORDER BY dr.created_at DESC LIMIT 50`,
      [id]
    );
    res.json({ dish_ratings: rows });
  })
);

// ---- Dine-in tables (QR ordering) ----
router.get(
  '/tables',
  ah(async (req, res) => {
    const id = await requireRestaurant(req, res);
    if (!id) return;
    const { rows } = await db.query('SELECT * FROM tables WHERE restaurant_id = $1 ORDER BY label', [id]);
    res.json({ tables: rows });
  })
);

router.post(
  '/tables',
  ah(async (req, res) => {
    const id = await requireRestaurant(req, res);
    if (!id) return;
    const { label } = req.body;
    if (!label) return res.status(400).json({ error: 'Table label is required' });
    const qrToken = require('crypto').randomBytes(8).toString('hex');
    const { rows } = await db.query(
      'INSERT INTO tables (restaurant_id, label, qr_token) VALUES ($1, $2, $3) RETURNING *',
      [id, label, qrToken]
    );
    res.status(201).json({ table: rows[0] });
  })
);

router.delete(
  '/tables/:tableId',
  ah(async (req, res) => {
    const id = await requireRestaurant(req, res);
    if (!id) return;
    await db.query('DELETE FROM tables WHERE id = $1 AND restaurant_id = $2', [req.params.tableId, id]);
    res.json({ ok: true });
  })
);

// GET /api/owner/riders-approaching — active deliveries: rider distance + ETA to restaurant
router.get(
  '/riders-approaching',
  ah(async (req, res) => {
    const id = await requireRestaurant(req, res);
    if (!id) return;
    const { rows } = await db.query(
      `SELECT o.id AS order_id, u.name AS rider_name, rd.lat AS rider_lat, rd.lng AS rider_lng,
              r.lat AS rest_lat, r.lng AS rest_lng, o.status
       FROM orders o
       JOIN riders rd ON rd.id = o.rider_id
       JOIN users u ON u.id = rd.user_id
       JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.restaurant_id = $1 AND o.status IN ('ready','picked_up','on_way')`,
      [id]
    );
    const { haversineKm } = require('../lib/pricing');
    const list = rows.map((x) => {
      let etaMin = null;
      if (x.rider_lat != null && x.rider_lng != null && x.rest_lat != null && x.rest_lng != null) {
        const km = haversineKm(Number(x.rider_lat), Number(x.rider_lng), Number(x.rest_lat), Number(x.rest_lng));
        etaMin = Math.max(1, Math.round(km * 3)); // ~20 km/h city average
      }
      return { order_id: x.order_id, rider_name: x.rider_name, status: x.status, eta_minutes: etaMin,
               rider_lat: x.rider_lat, rider_lng: x.rider_lng, rest_lat: x.rest_lat, rest_lng: x.rest_lng };
    });
    res.json({ approaching: list });
  })
);


// ---- Restaurant gallery photos ----
router.get(
  '/restaurants/:id/photos',
  ah(async (req, res) => {
    const id = await requireRestaurant(req, res);
    if (!id) return;
    if (id !== req.params.id) return res.status(403).json({ error: 'Not your restaurant' });
    const { rows } = await db.query(
      'SELECT id, photo_url, created_at FROM restaurant_photos WHERE restaurant_id = $1 ORDER BY created_at DESC',
      [id]
    );
    res.json({ photos: rows });
  })
);

router.post(
  '/restaurants/:id/photos',
  ah(async (req, res) => {
    const id = await requireRestaurant(req, res);
    if (!id) return;
    if (id !== req.params.id) return res.status(403).json({ error: 'Not your restaurant' });
    const { photo_url } = req.body;
    if (!photo_url) return res.status(400).json({ error: 'photo_url is required' });
    const { rows } = await db.query(
      'INSERT INTO restaurant_photos (restaurant_id, photo_url) VALUES ($1, $2) RETURNING id, photo_url, created_at',
      [id, photo_url]
    );
    res.status(201).json({ photo: rows[0] });
  })
);

router.delete(
  '/restaurants/:id/photos/:photoId',
  ah(async (req, res) => {
    const id = await requireRestaurant(req, res);
    if (!id) return;
    if (id !== req.params.id) return res.status(403).json({ error: 'Not your restaurant' });
    await db.query('DELETE FROM restaurant_photos WHERE id = $1 AND restaurant_id = $2', [req.params.photoId, id]);
    res.json({ ok: true });
  })
);

module.exports = router;
