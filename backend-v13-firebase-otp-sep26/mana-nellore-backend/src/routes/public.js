// Public (unauthenticated) endpoints: dine-in QR lookup, restaurant
// applications, and shareable order tracking links.
const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../db');
const { ah, optionalAuth } = require('../middleware/auth');
const { normalizeTaxRates } = require('../lib/pricing');
const secure = require('../lib/secure');
const bank = require('../lib/bank');
const { getMoments } = require('../lib/moments-cache');
const { getCached, setCached } = require('../lib/public-cache');

const router = express.Router();


// Rarely-changing public payloads, cached in memory (2026-12-31):
// /config (pricing rows) 30s, banner promotions 60s. Admin pricing
// edits invalidate the pricing cache; config/banner staleness is
// bounded by these TTLs and never affects order math (quote/order
// read pricing through loadPricingConfig, invalidated on write).
// Bodies live in lib/public-cache so admin writes invalidate instantly.

// GET /api/tables/:token — resolve a dine-in QR code to restaurant + table
router.get(
  '/tables/:token',
  ah(async (req, res) => {
    const { rows } = await db.query(
      `SELECT t.id AS table_id, t.label, r.id AS restaurant_id, r.name AS restaurant_name,
              r.image_url, r.is_open
       FROM tables t JOIN restaurants r ON r.id = t.restaurant_id
            AND COALESCE(r.is_demo, false) = false
       WHERE t.qr_token = $1 AND r.status = 'approved'`,
      [req.params.token]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Table not found' });
    res.json({ table: rows[0] });
  })
);

// GET /api/applications/check?phone= — does this number already have a
// restaurant account, a restaurant, or a pending application? Lets the
// "new restaurant" form warn before the user fills everything in.
router.get(
  '/applications/check',
  ah(async (req, res) => {
    let digits = String(req.query.phone || '').replace(/\D/g, '');
    if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
    if (!/^\d{10}$/.test(digits)) return res.json({ registered: false, applied: false });
    const { rows } = await db.query(
      `SELECT 'registered' AS kind FROM users WHERE RIGHT(phone, 10) = $1 AND role = 'restaurant_owner'
       UNION ALL
       SELECT 'registered' FROM restaurants WHERE RIGHT(phone, 10) = $1
       UNION ALL
       SELECT 'applied' FROM restaurant_applications WHERE RIGHT(phone, 10) = $1 AND status = 'pending'
       LIMIT 1`,
      [digits]
    );
    const kind = rows[0] && rows[0].kind;
    res.json({ registered: kind === 'registered', applied: kind === 'applied' });
  })
);

// POST /api/applications — restaurant onboarding application.
// A photo is MANDATORY: the application cannot be submitted without one.
// Address and owner Aadhar are also mandatory. FSSAI is optional at
// application time (collected later during onboarding); null/empty
// is stored as null, a provided value is trimmed and stored.
// Optional `password` (>= 8 chars): the bcrypt hash is held ON THE
// APPLICATION only (2026-12-31 Play fix). No owner login is created for
// an unverified phone number — approval creates the account with this
// hash; rejection deletes it. Nobody can squat a restaurant's number
// by applying with it first.
router.post(
  '/applications',
  ah(async (req, res) => {
    const { restaurant_name, owner_name, phone, address, lat, lng, fssai, aadhar, photo_url,
      account_holder_name, bank_account, ifsc, upi_id, cancelled_cheque_photo, password,
      description, cuisines, opens_at, closes_at, opens_at_we, closes_at_we } = req.body || {};
    if (!restaurant_name || !owner_name || !phone) {
      return res.status(400).json({ error: 'Restaurant name, owner name and phone are required' });
    }
    // Normalize to 10 digits so duplicates are caught regardless of formatting.
    let digits = String(phone).replace(/\D/g, '');
    if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
    if (!/^\d{10}$/.test(digits)) {
      return res.status(400).json({ error: 'Enter a valid 10-digit mobile number' });
    }
    // Duplicate guard: a number that already has a restaurant account, an
    // approved restaurant, or a pending application cannot apply again as "new".
    const dupe = await db.query(
      `SELECT 'registered' AS kind FROM users WHERE RIGHT(phone, 10) = $1 AND role = 'restaurant_owner'
       UNION ALL
       SELECT 'registered' FROM restaurants WHERE RIGHT(phone, 10) = $1
       UNION ALL
       SELECT 'applied' FROM restaurant_applications WHERE RIGHT(phone, 10) = $1 AND status = 'pending'
       LIMIT 1`,
      [digits]
    );
    if (dupe.rows[0]) {
      const already = dupe.rows[0].kind === 'registered';
      return res.status(409).json({
        code: already ? 'already_registered' : 'already_applied',
        error: already
          ? 'There is already an account with this mobile number. Please go back and log in.'
          : 'You have already applied with this mobile number. Your application is under review.'
      });
    }
    if (String(restaurant_name).length > 120 || String(owner_name).length > 100) {
      return res.status(400).json({ error: 'Name is too long' });
    }
    if (!address || !String(address).trim()) {
      return res.status(400).json({ error: 'Restaurant address is required' });
    }
    if (String(address).length > 500) {
      return res.status(400).json({ error: 'Address is too long' });
    }
    const aadharDigits = String(aadhar || '').replace(/\D/g, '');
    if (!secure.validAadhar(aadharDigits)) {
      return res.status(400).json({ error: 'Enter a valid 12-digit Aadhar number' });
    }
    if (!photo_url) {
      return res.status(400).json({ error: 'A restaurant photo is required to apply' });
    }
    const photoStr = String(photo_url);
    const photoOk = /^https:\/\/[^\s]{1,2000}$/.test(photoStr) ||
      (/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(photoStr) && photoStr.length <= 2000000);
    if (!photoOk) {
      return res.status(400).json({ error: 'Invalid restaurant photo' });
    }
    const appLat = lat == null || lat === '' ? null : Number(lat);
    const appLng = lng == null || lng === '' ? null : Number(lng);
    if ((appLat !== null && (!Number.isFinite(appLat) || appLat < -90 || appLat > 90)) ||
        (appLng !== null && (!Number.isFinite(appLng) || appLng < -180 || appLng > 180))) {
      return res.status(400).json({ error: 'Invalid restaurant location' });
    }
    // Optional login password: when present it must be at least 8 chars.
    if (password != null && String(password).length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters' });
    }
    // Optional bank details (settlements): validated + encrypted on write.
    const bankErr = bank.validateBankFields({ bank_account, ifsc, upi_id });
    if (bankErr) return res.status(400).json({ error: bankErr });
    const bw = bank.bankWriteValues({ account_holder_name, bank_account, ifsc, upi_id, cancelled_cheque_photo });
    const _time = (v) => (typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : null);
    const _hrs = { opens_at: _time(opens_at), closes_at: _time(closes_at), opens_at_we: _time(opens_at_we), closes_at_we: _time(closes_at_we) };
    if ((_hrs.opens_at && !_hrs.closes_at) || (!_hrs.opens_at && _hrs.closes_at) ||
        (_hrs.opens_at_we && !_hrs.closes_at_we) || (!_hrs.opens_at_we && _hrs.closes_at_we) ||
        (_hrs.opens_at && _hrs.opens_at >= _hrs.closes_at) || (_hrs.opens_at_we && _hrs.opens_at_we >= _hrs.closes_at_we)) {
      return res.status(400).json({ error: 'Set both opening and closing times, opening before closing' });
    }
    const _cuisines = (Array.isArray(cuisines) ? cuisines : String(cuisines || '').split(','))
      .map((c) => String(c).trim()).filter(Boolean).slice(0, 12);
    const _desc = description ? String(description).trim().slice(0, 500) : null;
    // Password hash waits on the application until approval (see header).
    const passwordHash = password != null ? await bcrypt.hash(String(password), 12) : null;
    const { rows } = await db.query(
      `INSERT INTO restaurant_applications
         (restaurant_name, owner_name, phone, address, lat, lng, fssai, aadhar, photo_url,
          account_holder_name, bank_account, bank_account_last4, ifsc, upi_id, cancelled_cheque_photo,
          description, cuisines, opens_at, closes_at, opens_at_we, closes_at_we, password_hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22) RETURNING id, status`,
      [String(restaurant_name).trim(), String(owner_name).trim(), digits,
       String(address).trim(), appLat, appLng,
       (fssai && String(fssai).trim() ? String(fssai).trim().slice(0, 30) : null),
       secure.encryptField(aadharDigits), photoStr,
       bw.account_holder_name, bw.bank_account, bw.bank_account_last4, bw.ifsc, bw.upi_id,
       bw.cancelled_cheque_photo, _desc, _cuisines, _hrs.opens_at, _hrs.closes_at, _hrs.opens_at_we, _hrs.closes_at_we,
       passwordHash]
    );
    res.status(201).json({ application: rows[0] });
  })
);

// GET /api/track/:token — shareable live tracking link (no login needed).
// Exposes only the minimum needed to follow the order.
router.get(
  '/track/:token',
  ah(async (req, res) => {
    const { rows } = await db.query(
      `SELECT o.id, o.order_number, o.status, o.placed_at, o.packed_at, o.eta_at, o.timeline,
              r.name AS restaurant_name,
              ru.name AS rider_name, rd.profile_photo AS rider_photo
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       LEFT JOIN riders rd ON rd.id = o.rider_id
       LEFT JOIN users ru ON ru.id = rd.user_id
       WHERE o.share_token = $1`,
      [req.params.token]
    );
    const order = rows[0];
    if (!order) return res.status(404).json({ error: 'Order not found' });
    res.json({ order });
  })
);

// GET /api/config — public app config.
// maps_key / razorpay_key are public-by-design browser keys. SECURITY
// (2026-12-31): maps_key must be the SEPARATE browser key
// (GOOGLE_MAPS_BROWSER_KEY), HTTP-referrer-restricted to the Floop domains
// and API-restricted to Maps JavaScript + Places in Google Cloud — never
// the server GOOGLE_MAPS_KEY (geocode/directions/distance-matrix), which
// must stay server-only. Live probe 2026-12-31: the single shared key was
// fully unrestricted (geocode + JS API worked from a foreign referrer), so
// anyone could burn the quota/billing. Fallback to GOOGLE_MAPS_KEY keeps
// maps working until the browser key is set in Railway; once set, restrict
// the server key to its server APIs in Google Cloud. Empty string = not
// configured yet; the apps hide the Maps UI until the owner adds the keys.
router.get(
  '/config',
  ah(async (req, res) => {
    const cachedConfig = getCached('config');
    if (cachedConfig) return res.json(cachedConfig);
    const { rows } = await db.query(
      "SELECT key, value FROM pricing_config WHERE key IN ('call_to_order_phone', 'support_phone', 'customer_fee', 'budget_threshold_paise', 'referral_reward_paise', 'tip_min_paise', 'tip_max_paise', 'prep_lead_minutes', 'travel_minutes_per_km', 'eta_assignment_minutes', 'eta_buffer_minutes', 'tax_rates', 'otw_flat_fee_paise', 'offer_good_per_km', 'offer_ok_per_km', 'ready_order_expiry_minutes', 'dish_ratings_customer_visible', 'platform_fee_paise')"
    );
    const m = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    // Customer delivery fee (Lokesh 2026-12-27): backend-configurable, nothing hardcoded in apps
    const customerFee = m.customer_fee || {
      slabs: [
        { up_to_km: 3, rate_paise_per_km: 1000 },
        { up_to_km: null, rate_paise_per_km: 900 }
      ],
      base_paise: 3000,
      base_km: 3,
      per_km_paise: 900,
      unknown_distance_paise: 2000,
      tiers: [
        { min_order_paise: 50100, free_km: 2 },
        { min_order_paise: 80100, free_km: 3 },
        { min_order_paise: 120100, free_km: 5 }
      ]
    };
    // Budget section threshold (user 2026-10-19): backend-driven, nothing hardcoded in apps
    const budgetThreshold = m.budget_threshold_paise ? parseInt(m.budget_threshold_paise, 10) : 15000;
    // Referral reward (user 2026-10-20): backend-driven, nothing hardcoded in apps
    const referralReward = m.referral_reward_paise ? parseInt(m.referral_reward_paise, 10) : 5000;
    // Tip limits (user 2026-10-20): backend-driven, nothing hardcoded in apps
    const tipMin = m.tip_min_paise ? parseInt(m.tip_min_paise, 10) : 1000;
    const tipMax = m.tip_max_paise ? parseInt(m.tip_max_paise, 10) : 50000;
    // Prep lead + travel rate (b951): the two ETA inputs, backend-driven.
    // Missing = null and the apps show no time — never a hardcoded 30.
    const prepLead = m.prep_lead_minutes != null && Number(m.prep_lead_minutes) > 0 ? Number(m.prep_lead_minutes) : null;
    const travelMinPerKm = m.travel_minutes_per_km != null && Number(m.travel_minutes_per_km) > 0 ? Number(m.travel_minutes_per_km) : null;
    // GST rates (user rule: food 5%, delivery 18%, platform 18%) + on-the-way
    // flat fee — backend-driven, admin-editable, single source of truth.
    const taxRates = normalizeTaxRates(m.tax_rates);
    const otwFlatFeePaise = m.otw_flat_fee_paise != null ? Number(m.otw_flat_fee_paise) : 500;
    // Offer quality thresholds (Rs/km) for rider offer cards. Defaults 15/10.
    const offerGoodPerKm = m.offer_good_per_km != null ? Number(m.offer_good_per_km) : 15;
    const offerOkPerKm = m.offer_ok_per_km != null ? Number(m.offer_ok_per_km) : 10;
    // Ready-order expiry (minutes). null = DISABLED — no expiry until the
    // owner sets a value; the threshold is the user's call, never guessed.
    const readyOrderExpiryMinutes = m.ready_order_expiry_minutes != null
      ? Number(m.ready_order_expiry_minutes) : null;
    // Batch 3 (Minor 4): the Rs 7 platform fee was backend-driven and correct
    // in every bill but unreadable from config — the bill was the only place
    // it surfaced. pricing.js already defaults it to 700 when unset.
    const platformFeePaise = m.platform_fee_paise != null ? Number(m.platform_fee_paise) : 700;
    const body = {
      call_to_order_phone: (m.call_to_order_phone) || '',
      support_phone: (m.support_phone) || '',
      maps_key: process.env.GOOGLE_MAPS_BROWSER_KEY || process.env.GOOGLE_MAPS_KEY || '',
      razorpay_key: process.env.RAZORPAY_KEY_ID || '',
      customer_fee: customerFee,
      budget_threshold_paise: budgetThreshold,
      referral_reward_paise: referralReward,
      tip_min_paise: tipMin,
      tip_max_paise: tipMax,
      prep_lead_minutes: prepLead,
      travel_minutes_per_km: travelMinPerKm,
      eta_assignment_minutes: m.eta_assignment_minutes != null && Number(m.eta_assignment_minutes) >= 0 ? Number(m.eta_assignment_minutes) : null,
      eta_buffer_minutes: m.eta_buffer_minutes != null && Number(m.eta_buffer_minutes) >= 0 ? Number(m.eta_buffer_minutes) : null,
      tax_rates: taxRates,
      otw_flat_fee_paise: otwFlatFeePaise,
      offer_good_per_km: offerGoodPerKm,
      offer_ok_per_km: offerOkPerKm,
      ready_order_expiry_minutes: readyOrderExpiryMinutes,
      platform_fee_paise: platformFeePaise,
      dish_ratings_customer_visible: m.dish_ratings_customer_visible === true
    };
    setCached('config', body);
    res.json(body);
  })
);

// GET /api/banner-promotions — active banner promotions only. A promotion
// is active while now is between starts_at and ends_at (ends_at null =
// no expiry). Expired promotions stop appearing on their own — no code,
// no manual removal. The customer app renders these as hero banner slides.
router.get(
  '/banner-promotions',
  ah(async (req, res) => {
    const cachedBanners = getCached('banners');
    if (cachedBanners) return res.json(cachedBanners);
    const { rows } = await db.query(
      `SELECT bp.id, bp.restaurant_id, r.name AS restaurant_name, bp.title, bp.image_url,
              bp.starts_at, bp.ends_at
       FROM banner_promotions bp JOIN restaurants r ON r.id = bp.restaurant_id
       WHERE bp.starts_at <= now() AND (bp.ends_at IS NULL OR bp.ends_at > now())
         AND r.status = 'approved' AND COALESCE(r.is_demo, false) = false
       ORDER BY bp.starts_at DESC, bp.created_at DESC`
    );
    const body = { promotions: rows };
    setCached('banners', body);
    res.json(body);
  })
);

// POST /api/search-events — log one submitted search for trending.
// Public (searches happen signed-out too); logging failures must never
// break search. Body: { query: string (required, non-empty),
// dish_ids: string[] (optional, max 50, UUIDs only — others dropped) }.
router.post(
  '/search-events',
  optionalAuth,
  ah(async (req, res) => {
    const body = req.body || {};
    const query = typeof body.query === 'string' ? body.query.trim().slice(0, 200) : '';
    if (!query) {
      return res.status(400).json({ error: 'query is required' });
    }
    if (body.dish_ids !== undefined && !Array.isArray(body.dish_ids)) {
      return res.status(400).json({ error: 'dish_ids must be an array' });
    }
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const ids = [...new Set(
      (Array.isArray(body.dish_ids) ? body.dish_ids : [])
        .filter((d) => typeof d === 'string' && uuidRe.test(d))
    )].slice(0, 50);
    await db.query(
      'INSERT INTO search_events (query, dish_ids, user_id) VALUES ($1, $2::jsonb, $3)',
      [query, JSON.stringify(ids), (req.user && req.user.id) || null]
    );
    res.status(201).json({ ok: true });
  })
);

// GET /api/moments - admin-edited daily moments (2026-12-19, Lokesh).
// Empty object when never edited: customer app uses its bundled pictures
// and captions, so this can never blank a moment.
router.get('/moments', ah(async (req, res) => {
  // 60s in-memory cache (lib/moments-cache); admin edits re-seed it.
  res.json({ moments: await getMoments(db) });
}));

module.exports = router;
