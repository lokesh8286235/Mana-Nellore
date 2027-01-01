// Dish ratings: customers rate individual dishes from their delivered orders.
// Only buyers can rate (must have ordered the dish), one rating per dish per order.
const express = require('express');
const db = require('../db');
const { authenticate, ah } = require('../middleware/auth');
const { HAS_CUSTOMIZATIONS_SQL } = require('../lib/customizations');

const router = express.Router();

// Short in-memory cache: category pages are hit repeatedly.
const byCatCache = new Map();
const BYCAT_CACHE_MS = 60 * 1000;

// GET /api/dishes/by-category?q=<query>&lat=&lng= — PUBLIC (category browsing is open).
// All dishes matching a category in ONE query. Replaces the frontend's N+1
// per-restaurant menu fetch on category pages (was 8+ sequential full-menu
// fetches at ~700ms each).
// Match: menu category name ILIKE %q% OR dish name ILIKE %q% — whole phrase,
// or all words when q has multiple words (same matcher as the frontend).
router.get(
  '/by-category',
  ah(async (req, res) => {
    const rawQ = String(req.query.q || '').toLowerCase().trim();
    if (!rawQ) return res.json({ dishes: [], total: 0, limit: 0, offset: 0 });
    const words = rawQ.split(/[^a-z0-9]+/).filter((w) => w.length > 1);
    // Pagination: limit (default 300, max 300) + offset, with a total count
    // so category pages can page instead of hitting a silent hard cap.
    const limit = Math.min(Math.max(Number(req.query.limit) || 300, 1), 300);
    const offset = Math.max(Number(req.query.offset) || 0, 0);

    const cacheKey = 'bc|' + rawQ + '|' + limit + '|' + offset;
    const hit = byCatCache.get(cacheKey);
    if (hit && Date.now() - hit.at < BYCAT_CACHE_MS) {
      return res.json({ dishes: hit.dishes, total: hit.total, limit, offset, cached: true });
    }
    if (hit) byCatCache.delete(cacheKey);

    // Escape LIKE wildcards in user input
    const escLike = (s) => s.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
    const params = [];
    const likeCol = (col, val) => {
      params.push('%' + escLike(val) + '%');
      return `LOWER(${col}) LIKE $${params.length} ESCAPE '\\'`;
    };
    const conds = [];
    // Whole-phrase match on category name or dish name
    conds.push(`(${likeCol('c.name', rawQ)} OR ${likeCol('mi.name', rawQ)})`);
    // All-words match: all words in the category name, or all in the dish name
    if (words.length > 1) {
      const catWords = words.map((w) => likeCol('c.name', w)).join(' AND ');
      const dishWords = words.map((w) => likeCol('mi.name', w)).join(' AND ');
      conds.push(`((${catWords}) OR (${dishWords}))`);
    }

    const whereSql = `mi.available = true
         AND r.status = 'approved'
         AND r.is_open = true
         AND COALESCE(r.is_coming_soon, false) = false
         AND COALESCE(r.is_demo, false) = false
         AND (${conds.join(' OR ')})`;
    const totalRes = await db.query(
      `SELECT COUNT(*)::int AS n
       FROM menu_items mi
       JOIN restaurants r ON r.id = mi.restaurant_id
       LEFT JOIN categories c ON c.id = mi.category_id
       WHERE ${whereSql}`,
      params
    );
    const total = totalRes.rows[0].n;
    const pageParams = [...params, limit, offset];
    const { rows } = await db.query(
      `SELECT mi.id, mi.name, mi.description, mi.image_url, mi.price_paise, mi.veg,
              mi.calories AS calories_kcal,
              mi.protein_g,
              mi.restaurant_id,
              COALESCE(dr.avg_rating, 0)::float AS rating_avg,
              COALESCE(dr.rating_count, 0)::int AS rating_count,
              COALESCE(po.people_ordered, 0)::int AS people_ordered,
              COALESCE(po7.people_ordered_7d, 0)::int AS people_ordered_7d,
              COALESCE(sc.search_count, 0)::int AS search_count,
              ${HAS_CUSTOMIZATIONS_SQL},
              r.name AS restaurant_name,
              r.is_open AS restaurant_open,
              COALESCE(r.rating_avg, 0)::float AS restaurant_rating
       FROM menu_items mi
       JOIN restaurants r ON r.id = mi.restaurant_id
       LEFT JOIN categories c ON c.id = mi.category_id
       LEFT JOIN (
         SELECT dish_id, AVG(rating) AS avg_rating, COUNT(*) AS rating_count
         FROM dish_ratings GROUP BY dish_id
       ) dr ON dr.dish_id = mi.id
       LEFT JOIN (
         SELECT oi.menu_item_id, COUNT(DISTINCT o.customer_id)::int AS people_ordered
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id
         WHERE o.status = 'delivered' AND oi.menu_item_id IS NOT NULL
         GROUP BY oi.menu_item_id
       ) po ON po.menu_item_id = mi.id
       LEFT JOIN (
         SELECT oi.menu_item_id, COUNT(DISTINCT o.customer_id)::int AS people_ordered_7d
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id
         WHERE o.status = 'delivered' AND oi.menu_item_id IS NOT NULL
           AND o.placed_at > now() - interval '7 days'
         GROUP BY oi.menu_item_id
       ) po7 ON po7.menu_item_id = mi.id
       LEFT JOIN (
         SELECT dish_id, COUNT(*)::int AS search_count
         FROM search_events se,
              LATERAL jsonb_array_elements_text(se.dish_ids) AS dish_id
         WHERE se.created_at > now() - interval '7 days'
           AND se.dish_ids IS NOT NULL AND jsonb_typeof(se.dish_ids) = 'array'
         GROUP BY dish_id
       ) sc ON sc.dish_id = mi.id::text
       WHERE ${whereSql}
       ORDER BY r.rating_avg DESC NULLS LAST, r.name ASC, mi.sort_order ASC, mi.name ASC
       LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`,
      pageParams
    );
    const dishes = rows.map((d) => ({
      id: d.id,
      name: d.name,
      description: d.description,
      image_url: d.image_url,
      price_paise: d.price_paise,
      veg: !!d.veg,
      calories_kcal: d.calories_kcal != null ? Number(d.calories_kcal) : null,
      protein_g: d.protein_g != null ? Number(d.protein_g) : null,
      rating_avg: d.rating_avg,
      rating_count: d.rating_count,
      people_ordered: d.people_ordered,
      people_ordered_7d: d.people_ordered_7d,
      search_count: d.search_count,
      has_customizations: !!d.has_customizations,
      restaurant_id: d.restaurant_id,
      restaurant_name: d.restaurant_name,
      restaurant_open: d.restaurant_open !== false,
      restaurant_rating: d.restaurant_rating,
    }));
    if (byCatCache.size > 50) byCatCache.clear();
    byCatCache.set(cacheKey, { at: Date.now(), dishes, total });
    res.json({ dishes, total, limit, offset });
  })
);

// GET /api/dishes/budget — dishes under a price cap (default ₹150)
router.get(
  '/budget',
  ah(async (req, res) => {
    const maxPaise = Math.min(Number(req.query.max_paise) || 15000, 50000);
    // b1096: cap 30 hid most under-150 dishes; allow 100 + offset paging.
    const limit = Math.min(Math.max(Number(req.query.limit) || 10, 1), 100);
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    const { rows } = await db.query(
      `SELECT mi.id, mi.name, mi.image_url, mi.price_paise, mi.veg, mi.restaurant_id,
              mi.calories AS calories_kcal,
              mi.protein_g,
              r.name AS restaurant_name, r.is_open AS restaurant_open,
              COALESCE(dr.avg_rating, 0)::float AS rating_avg,
              COALESCE(dr.rating_count, 0)::int AS rating_count,
              COALESCE(po.people_ordered, 0)::int AS people_ordered,
              COALESCE(po7.people_ordered_7d, 0)::int AS people_ordered_7d,
              COALESCE(sc.search_count, 0)::int AS search_count,
              ${HAS_CUSTOMIZATIONS_SQL}
       FROM menu_items mi
       JOIN restaurants r ON r.id = mi.restaurant_id
       LEFT JOIN (SELECT dish_id, AVG(rating) AS avg_rating, COUNT(*) AS rating_count
                  FROM dish_ratings GROUP BY dish_id) dr ON dr.dish_id = mi.id
       LEFT JOIN (SELECT oi.menu_item_id, COUNT(DISTINCT o.customer_id)::int AS people_ordered
                  FROM order_items oi JOIN orders o ON o.id = oi.order_id
                  WHERE o.status = 'delivered' AND oi.menu_item_id IS NOT NULL
                  GROUP BY oi.menu_item_id) po ON po.menu_item_id = mi.id
       LEFT JOIN (SELECT oi.menu_item_id, COUNT(DISTINCT o.customer_id)::int AS people_ordered_7d
                  FROM order_items oi JOIN orders o ON o.id = oi.order_id
                  WHERE o.status = 'delivered' AND oi.menu_item_id IS NOT NULL
                    AND o.placed_at > now() - interval '7 days'
                  GROUP BY oi.menu_item_id) po7 ON po7.menu_item_id = mi.id
       LEFT JOIN (SELECT dish_id, COUNT(*)::int AS search_count
                  FROM search_events se, LATERAL jsonb_array_elements_text(se.dish_ids) AS dish_id
                  WHERE se.created_at > now() - interval '7 days'
                    AND se.dish_ids IS NOT NULL AND jsonb_typeof(se.dish_ids) = 'array'
                  GROUP BY dish_id) sc ON sc.dish_id = mi.id::text
       WHERE mi.available = true AND r.status = 'approved' AND r.is_open = true
         AND COALESCE(r.is_demo, false) = false
         AND mi.price_paise <= $1
       ORDER BY mi.price_paise ASC, mi.id ASC LIMIT $2 OFFSET $3`,
      [maxPaise, limit, offset]
    );
    res.json({ dishes: rows.map((d) => ({ ...d, has_customizations: !!d.has_customizations })), limit, offset });
  })
);

router.use(authenticate);

// POST /api/dishes/:id/rate { rating: 1-5, order_id }
// Verifies: dish exists, order belongs to the customer, order is delivered,
// the dish was in that order, and no existing rating for (dish, customer, order).
router.post(
  '/:id/rate',
  ah(async (req, res) => {
    const dishId = req.params.id;
    const rating = Number(req.body.rating);
    const orderId = req.body.order_id;

    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(dishId)) {
      return res.status(404).json({ error: 'Dish not found' });
    }
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return res.status(400).json({ error: 'Rating must be 1-5' });
    }
    if (!orderId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(orderId)) {
      return res.status(400).json({ error: 'Valid order_id is required' });
    }

    // Dish must exist
    const dish = await db.query('SELECT id, restaurant_id FROM menu_items WHERE id = $1', [dishId]);
    if (!dish.rows[0]) return res.status(404).json({ error: 'Dish not found' });

    // Order must belong to this customer and be delivered
    const order = await db.query(
      'SELECT id, status FROM orders WHERE id = $1 AND customer_id = $2',
      [orderId, req.user.id]
    );
    if (!order.rows[0]) return res.status(404).json({ error: 'Order not found' });
    if (order.rows[0].status !== 'delivered') {
      return res.status(409).json({ error: 'You can rate dishes only from delivered orders' });
    }

    // The dish must have been in that order
    const inOrder = await db.query(
      'SELECT 1 FROM order_items WHERE order_id = $1 AND menu_item_id = $2 LIMIT 1',
      [orderId, dishId]
    );
    if (!inOrder.rows[0]) {
      return res.status(403).json({ error: 'You can only rate dishes you ordered' });
    }

    // One rating per dish per order
    const existing = await db.query(
      'SELECT id FROM dish_ratings WHERE dish_id = $1 AND customer_id = $2 AND order_id = $3',
      [dishId, req.user.id, orderId]
    );
    if (existing.rows[0]) {
      return res.status(409).json({ error: 'Dish already rated for this order' });
    }

    await db.query(
      'INSERT INTO dish_ratings (dish_id, customer_id, order_id, rating) VALUES ($1, $2, $3, $4)',
      [dishId, req.user.id, orderId, rating]
    );

    // Return the fresh aggregate so the client can update instantly
    const agg = await db.query(
      `SELECT COALESCE(AVG(rating), 0)::float AS avg, COUNT(*)::int AS count
       FROM dish_ratings WHERE dish_id = $1`,
      [dishId]
    );
    res.json({
      ok: true,
      rating_avg: Math.round(agg.rows[0].avg * 10) / 10,
      rating_count: agg.rows[0].count,
    });
  })
);

// GET /api/dishes/:id/ratings/aggregate — customer-safe aggregate only
// (average + count, no individual rater names). GATED: customers get 403
// until the owner opens it (pricing_config 'dish_ratings_customer_visible').
// Owners of the dish's restaurant and admins always see the aggregate.
router.get(
  '/:id/ratings/aggregate',
  ah(async (req, res) => {
    const dishId = req.params.id;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(dishId)) {
      return res.status(404).json({ error: 'Dish not found' });
    }
    const dish = await db.query(
      `SELECT mi.id, mi.restaurant_id, r.owner_id FROM menu_items mi
       JOIN restaurants r ON r.id = mi.restaurant_id WHERE mi.id = $1`,
      [dishId]
    );
    if (!dish.rows[0]) return res.status(404).json({ error: 'Dish not found' });
    const isOwner = req.user.role === 'restaurant_owner'
      && String(dish.rows[0].owner_id) === String(req.user.id);
    const isAdmin = req.user.role === 'admin';
    if (!isOwner && !isAdmin) {
      // Customers: gated behind the config flag (default false = 403).
      const flag = await db.query(
        "SELECT value FROM pricing_config WHERE key = 'dish_ratings_customer_visible'"
      );
      if (!(flag.rows[0] && flag.rows[0].value === true)) {
        return res.status(403).json({ error: 'Dish ratings are not public yet' });
      }
    }
    const agg = await db.query(
      `SELECT COALESCE(AVG(rating), 0)::float AS avg, COUNT(*)::int AS count
       FROM dish_ratings WHERE dish_id = $1`,
      [dishId]
    );
    res.json({
      dish_id: dishId,
      rating_avg: Math.round(agg.rows[0].avg * 10) / 10,
      rating_count: agg.rows[0].count,
    });
  })
);

// GET /api/dishes/:id/ratings — recent ratings for a dish (for the restaurant app feed)
router.get(
  '/:id/ratings',
  ah(async (req, res) => {
    const dishId = req.params.id;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(dishId)) {
      return res.status(404).json({ error: 'Dish not found' });
    }
    // Restaurant owners see their own dishes' ratings; customers see aggregates only.
    const dish = await db.query(
      `SELECT mi.id, mi.restaurant_id, r.owner_id FROM menu_items mi
       JOIN restaurants r ON r.id = mi.restaurant_id WHERE mi.id = $1`,
      [dishId]
    );
    if (!dish.rows[0]) return res.status(404).json({ error: 'Dish not found' });

    const isOwner = req.user.role === 'owner' && String(dish.rows[0].owner_id) === String(req.user.id);
    const isAdmin = req.user.role === 'admin';
    if (!isOwner && !isAdmin) {
      return res.status(403).json({ error: 'Only the restaurant can see individual ratings' });
    }

    const { rows } = await db.query(
      `SELECT dr.rating, dr.created_at, u.name AS customer_name
       FROM dish_ratings dr
       LEFT JOIN users u ON u.id = dr.customer_id
       WHERE dr.dish_id = $1
       ORDER BY dr.created_at DESC LIMIT 50`,
      [dishId]
    );
    res.json({ ratings: rows });
  })
);

module.exports = router;
