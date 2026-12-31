// Pricing engine — the single source of truth for all money math.
// Everything is driven by pricing_config rows so admin edits apply instantly.
// All money in paise (integers). No floats anywhere.

function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371; // earth radius in km
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

function positiveOrNull(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// Pricing config changes rarely (admin edits) but is read on nearly
// every request (list, quote, order, dispatch). 30s in-memory cache;
// the admin pricing route invalidates it on write so edits still apply
// immediately. Callers must not mutate the returned object.
let _pricingCache = null; // { at, value }
const PRICING_CACHE_MS = 30 * 1000;
function invalidatePricingConfig() { _pricingCache = null; }

async function loadPricingConfig(db) {
  if (_pricingCache && Date.now() - _pricingCache.at < PRICING_CACHE_MS) {
    return _pricingCache.value;
  }
  const { rows } = await db.query('SELECT key, value FROM pricing_config');
  const m = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  const cfg = {
    deliveryTiers:
      (m.delivery_tiers && m.delivery_tiers.tiers) || [
        { up_to_km: 3, rate_paise_per_km: 1000 },
        { up_to_km: null, rate_paise_per_km: 900 }
      ],
    riderPayout: m.rider_payout_tiers || {
      slab1_up_to_km: 5,
      slab1_rate_paise_per_km: 800,
      slab2_up_to_km: 8,
      slab2_rate_paise_per_km: 900,
      slab3_base_km: 8,
      slab3_base_rate_paise_per_km: 800,
      slab3_extra_rate_paise_per_km: 800
    },
    // Trip-based rider payout (user 2026-10-15): flat base + per-km + per intermediate stop
    tripPayout: m.trip_payout || {
      base_paise: 2000,           // Rs 20 for first 2km
      base_km: 2,
      per_km_paise: 800,          // Rs 8/km beyond base
      per_intermediate_stop_paise: 999  // Rs 9.99 per intermediate restaurant (user 2026-12-04)
    },
    // Customer delivery fee (Lokesh 2026-12-27): chargeable km slabbed
    // first 3 @ Rs10/km, then Rs9/km; free-km tiers 501/2, 801/3, 1201/5.
    // Free km come off first, remaining km charge like the first km.
    customerFee: m.customer_fee || {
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
    },
    platformFeePaise: Number(m.platform_fee_paise != null ? m.platform_fee_paise : 700),
    defaultCommissionPct: Number(
      m.default_commission_pct != null ? m.default_commission_pct : 12
    ),
    commissionTiers: (m.commission_tiers && Array.isArray(m.commission_tiers.tiers)) ? m.commission_tiers.tiers : null,
    // ETA inputs (b951): kitchen prep lead + travel minutes per km, both
    // pricing_config rows. Missing/invalid = null, and etaMinutesFor then
    // returns null — a time is never invented. The old flat 'eta_minutes'
    // row (one 30 for every order, whatever the distance) is retired.
    prepLeadMinutes: positiveOrNull(m.prep_lead_minutes),
    travelMinutesPerKm: positiveOrNull(m.travel_minutes_per_km),
    // ETA engine (b985): finding a rider + rider reaching the kitchen,
    // and the honest buffer. Config rows, admin-API editable; missing
    // assignment = the engine says nothing, missing buffer = 0.
    etaAssignmentMinutes: m.eta_assignment_minutes != null && Number(m.eta_assignment_minutes) >= 0
      ? Number(m.eta_assignment_minutes) : null,
    etaBufferMinutes: m.eta_buffer_minutes != null && Number(m.eta_buffer_minutes) >= 0
      ? Number(m.eta_buffer_minutes) : null,
    // On-the-way secondary fee: flat amount in paise (user-dictated 2026-10-13).
    otwFlatFeePaise: Number(m.otw_flat_fee_paise != null ? m.otw_flat_fee_paise : 500),
    // Tip caps (user 2026-10-20): backend-driven via pricing_config keys
    // 'tip_min_paise' / 'tip_max_paise', same values GET /api/config exposes.
    // Order placement clamps the client-sent tip to tipMaxPaise.
    tipMinPaise: Number(m.tip_min_paise != null ? m.tip_min_paise : 1000),
    tipMaxPaise: Number(m.tip_max_paise != null ? m.tip_max_paise : 50000),
    // GST rates (user rule: food 5%, delivery 18%, platform 18%) — backend-driven
    // via pricing_config key 'tax_rates', admin-editable, exposed on GET /api/config.
    // Accepts both food_pct and food_gst_pct namings (the live row predates this
    // change and uses *_gst_pct); always normalized to food/delivery/platform_pct.
    taxRates: normalizeTaxRates(m.tax_rates),
    // Offer quality thresholds (Rs/km) the rider app shows on offers:
    // payout/km >= good = "good offer", >= ok = "ok offer". Admin-editable
    // via pricing_config keys 'offer_good_per_km' / 'offer_ok_per_km'.
    offerGoodPerKm: m.offer_good_per_km != null ? Number(m.offer_good_per_km) : 15,
    offerOkPerKm: m.offer_ok_per_km != null ? Number(m.offer_ok_per_km) : 10,
    // Ready-order expiry (minutes a ready, unassigned delivery order may sit
    // before it is cancelled). NULL = DISABLED (no expiry) until the owner
    // sets a value — the threshold is the user's call, never guessed here.
    readyOrderExpiryMinutes: m.ready_order_expiry_minutes != null
      ? Number(m.ready_order_expiry_minutes) : null,
    // Dish-ratings aggregate visibility for customers. false = the customer
    // aggregate endpoint stays 403 (gated) until the owner opens it.
    dishRatingsCustomerVisible: m.dish_ratings_customer_visible === true,
  };
  _pricingCache = { at: Date.now(), value: cfg };
  return cfg;
}

// Marginal tiers: 0-3 km @ Rs 10/km, beyond @ Rs 9/km.
// Legacy list fee only (on-the-way normal-fee reference). The customer delivery
// fee is customerDeliveryFeePaise (same slabs on chargeable km + free-km tiers).
function deliveryFeePaise(tiers, distanceKm) {
  let fee = 0;
  let prev = 0;
  for (const t of tiers) {
    const upTo = t.up_to_km == null ? Infinity : Number(t.up_to_km);
    const kmInTier = Math.max(0, Math.min(distanceKm, upTo) - prev);
    fee += kmInTier * Number(t.rate_paise_per_km);
    prev = upTo;
    if (distanceKm <= upTo) break;
  }
  return Math.round(fee);
}

// Rider payout: 0-5 km Rs 8/km; 5-8 km Rs 9/km on full distance;
// 8+ km: first 8 km @ Rs 8/km + extra km @ Rs 10/km.
function riderPayoutPaise(cfg, distanceKm) {
  const d = Number(distanceKm);
  if (d <= Number(cfg.slab1_up_to_km)) {
    return Math.round(d * Number(cfg.slab1_rate_paise_per_km));
  }
  if (d <= Number(cfg.slab2_up_to_km)) {
    return Math.round(d * Number(cfg.slab2_rate_paise_per_km));
  }
  const baseKm = Number(cfg.slab3_base_km);
  return Math.round(
    baseKm * Number(cfg.slab3_base_rate_paise_per_km) +
      (d - baseKm) * Number(cfg.slab3_extra_rate_paise_per_km)
  );
}

// Customer delivery fee (Lokesh 2026-12-27).
// Chargeable km = max(0, distance - free_km). Chargeable km are slabbed
// like the first km: first 3 chargeable km @ Rs10/km, remaining @ Rs9/km.
// Rs501+: 2km free; Rs801+: 3km free; Rs1201+: 5km free.
// Tier basis is CART value before coupon/checkout discount (Lokesh 2026-12-27).
// Example Rs501+, 4km: 2 free + 2 chargeable x Rs10 = Rs20.
// Config: customerFee { slabs:[{up_to_km,rate_paise_per_km}],
//   tiers:[{min_order_paise,free_km}], legacy base_*/per_km_paise }.
// Legacy config without slabs keeps the old base+per-km behaviour.
function slabFeePaise(slabs, chargeableKm) {
  let fee = 0, prev = 0;
  for (const t of slabs) {
    const upTo = t.up_to_km == null ? Infinity : Number(t.up_to_km);
    fee += Math.max(0, Math.min(chargeableKm, upTo) - prev) * Number(t.rate_paise_per_km);
    prev = upTo;
    if (chargeableKm <= upTo) break;
  }
  return Math.round(fee);
}
function customerDeliveryFeePaise(cfg, distanceKm, cartValuePaise) {
  const km = Number(distanceKm) || 0;
  const orderPaise = Number(cartValuePaise) || 0;
  const tiers = Array.isArray(cfg.tiers) ? cfg.tiers : [];
  let freeKm = 0;
  let nextTier = null;
  const sorted = tiers.slice().sort((a, b) => Number(a.min_order_paise) - Number(b.min_order_paise));
  for (const t of sorted) {
    if (orderPaise >= Number(t.min_order_paise)) freeKm = Number(t.free_km);
    else if (!nextTier) nextTier = t;
  }
  const chargeableKm = Math.max(0, km - freeKm);
  let fee;
  if (Array.isArray(cfg.slabs) && cfg.slabs.length) {
    fee = slabFeePaise(cfg.slabs, chargeableKm);
  } else if (freeKm > 0) {
    fee = Math.round(chargeableKm * Number(cfg.per_km_paise));
  } else {
    fee = Number(cfg.base_paise) + Math.round(Math.max(0, km - Number(cfg.base_km)) * Number(cfg.per_km_paise));
  }
  return {
    fee_paise: fee,
    free_km: freeKm,
    chargeable_km: Math.round(chargeableKm * 100) / 100,
    next_tier: nextTier ? {
      min_order_paise: Number(nextTier.min_order_paise),
      free_km: Number(nextTier.free_km),
      amount_needed_paise: Math.max(0, Number(nextTier.min_order_paise) - orderPaise)
    } : null
  };
}

// Trip-based rider payout (user 2026-10-15, FINAL).
// Formula: base_paise (first base_km) + per_km_paise * max(0, totalKm - base_km) + per_intermediate_stop_paise * intermediateStops
// Returns { payout_paise, breakdown } where breakdown has base, distance, stops components.
function tripPayoutPaise(cfg, totalKm, intermediateStops) {
  const basePaise = Number(cfg.base_paise);
  const baseKm = Number(cfg.base_km);
  const perKmPaise = Number(cfg.per_km_paise);
  const perStopPaise = Number(cfg.per_intermediate_stop_paise);
  const km = Number(totalKm) || 0;
  const stops = Math.max(0, Math.floor(Number(intermediateStops) || 0));
  const extraKm = Math.max(0, km - baseKm);
  const basePart = basePaise;
  const distancePart = Math.round(extraKm * perKmPaise);
  const stopsPart = stops * perStopPaise;
  const total = basePart + distancePart + stopsPart;
  return {
    payout_paise: total,
    breakdown: {
      base_paise: basePart,
      base_km: baseKm,
      extra_km: Math.round(extraKm * 100) / 100,
      distance_paise: distancePart,
      per_km_paise: perKmPaise,
      intermediate_stops: stops,
      stops_paise: stopsPart,
      per_stop_paise: perStopPaise,
      total_km: Math.round(km * 100) / 100
    }
  };
}

// On-the-way secondary delivery fee (user-dictated 2026-10-13).
// Flat fee from config (otw_flat_fee_paise, default 500 paise = Rs 5).
// "On the way" = within 500m of the primary→customer route line — enforced by
// the caller (discovery only lists ≤500m; order placement removes the rest).
// Restaurants beyond 500m are never offered as on-the-way options.
// Free-delivery rules never apply to secondaries — no silent freebies.
function otwSecondaryFeePaise(normalFeePaise, config) {
  if (normalFeePaise == null) return null;
  const flat = Number(config && config.otwFlatFeePaise != null ? config.otwFlatFeePaise : 500);
  return Math.round(flat);
}

// Normalize a tax_rates value to { food_pct, delivery_pct, platform_pct }.
function normalizeTaxRates(t) {
  const r = t || {};
  const pick = (a, b, d) => Number(r[a] != null ? r[a] : r[b] != null ? r[b] : d);
  return {
    food_pct: pick('food_pct', 'food_gst_pct', 5),
    delivery_pct: pick('delivery_pct', 'delivery_gst_pct', 18),
    platform_pct: pick('platform_pct', 'platform_gst_pct', 18)
  };
}

// GST (user rule, component-wise): food 5% on net items, delivery 18% on the
// delivery fee, platform 18% on the platform fee. Per-component rounding to
// paise, then summed. Rates come from config.taxRates (pricing_config key
// 'tax_rates'); defaults match the user rule.
function computeTax(taxRates, netPaise, deliveryFeePaise, platformFeePaise) {
  const rates = taxRates || {};
  const foodPct = Number(rates.food_pct != null ? rates.food_pct : 5);
  const deliveryPct = Number(rates.delivery_pct != null ? rates.delivery_pct : 18);
  const platformPct = Number(rates.platform_pct != null ? rates.platform_pct : 18);
  const foodPaise = Math.round((Math.max(0, Number(netPaise) || 0) * foodPct) / 100);
  const deliveryTaxPaise = Math.round(((Number(deliveryFeePaise) || 0) * deliveryPct) / 100);
  const platformTaxPaise = Math.round(((Number(platformFeePaise) || 0) * platformPct) / 100);
  return {
    taxPaise: foodPaise + deliveryTaxPaise + platformTaxPaise,
    breakdown: { food_paise: foodPaise, delivery_paise: deliveryTaxPaise, platform_paise: platformTaxPaise }
  };
}

// Flat commission tier for one day's sales (poster model): the whole day
// takes ONE rate based on that day's total, not marginal slabs.
function commissionTierFor(salesPaise, tiers) {
  if (!Array.isArray(tiers) || !tiers.length) return null;
  const sales = Math.max(0, Number(salesPaise) || 0);
  for (const t of tiers) {
    if (t.up_to_paise == null || sales <= Number(t.up_to_paise)) return t;
  }
  return tiers[tiers.length - 1];
}

function computeQuote({ config, distanceKm, subtotalPaise, discountPaise = 0, commissionPct, deliveryFeePaiseOverride, platformFeePaiseOverride }) {
  const net = subtotalPaise - discountPaise;
  // If distance unknown, use base fee from config (never null — DB requires it)
  const baseFee = Number(config.customerFee && (config.customerFee.unknown_distance_paise != null ? config.customerFee.unknown_distance_paise : config.customerFee.base_paise)) || 2000;
  // Fee model (Lokesh 2026-12-27): free-km tiers use CART value
  // (subtotal before coupon), never checkout/net value. Coupon still
  // reduces food total, GST food base and commission via net below.
  // deliveryFeePaiseOverride (e.g. 0 for dine-in / pickup) and
  // platformFeePaiseOverride (e.g. 0 for pickup) charge GST on the fees
  // actually charged, never on a fee that was waived.
  const deliveryFee =
    deliveryFeePaiseOverride != null
      ? deliveryFeePaiseOverride
      : distanceKm == null
        ? baseFee
        : customerDeliveryFeePaise(config.customerFee, distanceKm, subtotalPaise).fee_paise;
  const platformFeePaise = platformFeePaiseOverride != null ? platformFeePaiseOverride : config.platformFeePaise;
  const pct = commissionPct != null ? Number(commissionPct) : config.defaultCommissionPct;
  const commissionPaise = Math.round((net * pct) / 100);
  const payout =
    distanceKm == null ? null : riderPayoutPaise(config.riderPayout, distanceKm);
  const tax = computeTax(config.taxRates, net, deliveryFee, platformFeePaise);
  return {
    deliveryFeePaise: deliveryFee,
    platformFeePaise,
    taxPaise: tax.taxPaise,
    taxBreakdown: tax.breakdown,
    commissionPaise,
    riderPayoutPaise: payout,
    // NOTE: totalPaise deliberately EXCLUDES tip. The tip is a rider gratuity
    // added on top, not part of the priced quote: the quote-bill and the
    // place-breakdown totals add tipPaise to this value themselves
    // (total_paise = totalPaise + tipPaise). Do not "fix" this by adding tip
    // here — it would double-count the tip in every bill.
    totalPaise: net + deliveryFee + platformFeePaise + tax.taxPaise
  };
}

// b984 (Lokesh 2026-12-19: "I set preparation time for 10m and distance
// is 0.8km showing 32min"): the preparation time a kitchen sets in the
// restaurant app is per DISH (menu_items.prep_minutes, required there,
// 1-600) and nothing ever read it — every ETA used the global
// prep_lead_minutes (30), so 30 + 2*0.8 = 32 whatever the kitchen set.
// A restaurant's prep is now the rounded average of its AVAILABLE
// dishes' preparation times, and that one number is used by the list,
// the quote and every order path, so the card and the ticket can never
// disagree (the b951 lesson). No available dish with a valid prep =
// null, and etaMinutesFor then falls back to the global prep_lead.
function validPrepMinutes(v) {
  const n = positiveOrNull(v);
  return n != null && n <= 600 ? n : null;
}

async function restaurantPrepMinutes(db, restaurantId) {
  if (!restaurantId) return null;
  const { rows } = await db.query(
    `SELECT ROUND(AVG(prep_minutes))::int AS prep FROM menu_items
      WHERE restaurant_id = $1 AND available = true
        AND prep_minutes BETWEEN 1 AND 600`,
    [restaurantId]
  );
  return rows[0] ? validPrepMinutes(rows[0].prep) : null;
}

// THE one ETA model (b951, prep fixed b984), used by the restaurant
// list, the quote and every order path, and mirrored by the customer
// card: (the kitchen's own prep, else global prep_lead_minutes) +
// travel_minutes_per_km * distance. distanceKm 0 = pickup/dine-in
// (prep only). Unknown distance, or no prep and no global config,
// returns null — callers store/show no time, never a made-up one.
function etaMinutesFor(config, distanceKm, prepMinutes) {
  const prep = validPrepMinutes(prepMinutes) != null
    ? validPrepMinutes(prepMinutes)
    : positiveOrNull(config && config.prepLeadMinutes);
  if (prep == null || distanceKm == null) return null;
  const km = Number(distanceKm);
  if (!Number.isFinite(km) || km < 0) return null;
  if (km === 0) return Math.round(prep);
  const rate = positiveOrNull(config && config.travelMinutesPerKm);
  if (rate == null) return null;
  return Math.round(prep + rate * km);
}

module.exports = {
  haversineKm,
  loadPricingConfig,
  deliveryFeePaise,
  customerDeliveryFeePaise,
  riderPayoutPaise,
  tripPayoutPaise,
  otwSecondaryFeePaise,
  computeTax,
  normalizeTaxRates,
  computeQuote,
  commissionTierFor,
  etaMinutesFor,
  validPrepMinutes,
  restaurantPrepMinutes,
  invalidatePricingConfig
};
