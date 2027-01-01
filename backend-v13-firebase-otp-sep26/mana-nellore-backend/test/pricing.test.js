// Characterization tests for the money math (src/lib/pricing.js).
// Config is passed explicitly: live values come from pricing_config rows in
// the DB, so these tests pin the FUNCTION behaviour, not today's prices.
// Run: npm test   (node --test, no extra dependencies, no DB, no network)
const test = require('node:test');
const assert = require('node:assert/strict');
const p = require('../src/lib/pricing');

const feeCfg = {
  base_paise: 2000, base_km: 2, per_km_paise: 800,
  tiers: [
    { min_order_paise: 50100, free_km: 2 },
    { min_order_paise: 80100, free_km: 3 },
    { min_order_paise: 120100, free_km: 5 },
  ],
};

test('haversine: same point = 0, Nellore->~1km north ≈ 1km', () => {
  assert.equal(p.haversineKm(14.4426, 79.9865, 14.4426, 79.9865), 0);
  const d = p.haversineKm(14.4426, 79.9865, 14.4516, 79.9865);
  assert.ok(d > 0.95 && d < 1.05, `got ${d}`);
});

test('delivery fee below first tier: base covers base_km, then per-km', () => {
  assert.equal(p.customerDeliveryFeePaise(feeCfg, 1.5, 30000).fee_paise, 2000);
  assert.equal(p.customerDeliveryFeePaise(feeCfg, 4, 30000).fee_paise, 2000 + 2 * 800);
});

test('delivery fee free-km tiers by cart value', () => {
  assert.equal(p.customerDeliveryFeePaise(feeCfg, 2, 50100).fee_paise, 0);
  assert.equal(p.customerDeliveryFeePaise(feeCfg, 4, 50100).fee_paise, 2 * 800);
  assert.equal(p.customerDeliveryFeePaise(feeCfg, 3, 80100).fee_paise, 0);
  assert.equal(p.customerDeliveryFeePaise(feeCfg, 5, 120100).fee_paise, 0);
  assert.equal(p.customerDeliveryFeePaise(feeCfg, 6, 120100).fee_paise, 800);
});

test('delivery fee next_tier upsell hint', () => {
  const r = p.customerDeliveryFeePaise(feeCfg, 4, 40000);
  assert.equal(r.next_tier.min_order_paise, 50100);
  assert.equal(r.next_tier.amount_needed_paise, 10100);
  assert.equal(p.customerDeliveryFeePaise(feeCfg, 4, 200000).next_tier, null);
});

test('trip payout: base + per-km beyond base + per intermediate stop', () => {
  const cfg = { base_paise: 2000, base_km: 2, per_km_paise: 800, per_intermediate_stop_paise: 999 };
  assert.equal(p.tripPayoutPaise(cfg, 1.5, 0).payout_paise, 2000);
  assert.equal(p.tripPayoutPaise(cfg, 5, 0).payout_paise, 2000 + 3 * 800);
  assert.equal(p.tripPayoutPaise(cfg, 5, 2).payout_paise, 2000 + 3 * 800 + 2 * 999);
});

test('GST component-wise: food 5%, delivery 18%, platform 18%', () => {
  const t = p.computeTax({ food_pct: 5, delivery_pct: 18, platform_pct: 18 }, 10000, 2000, 700);
  assert.equal(t.breakdown.food_paise, 500);
  assert.equal(t.breakdown.delivery_paise, 360);
  assert.equal(t.breakdown.platform_paise, 126);
  assert.equal(t.taxPaise, 986);
});

test('tax rates normalize legacy *_gst_pct names, default 5/18/18', () => {
  assert.deepEqual(p.normalizeTaxRates(null), { food_pct: 5, delivery_pct: 18, platform_pct: 18 });
  assert.deepEqual(
    p.normalizeTaxRates({ food_gst_pct: 5, delivery_gst_pct: 18, platform_gst_pct: 18 }),
    { food_pct: 5, delivery_pct: 18, platform_pct: 18 });
});

test('computeQuote: total = net + delivery + platform + tax (tip excluded)', () => {
  const config = {
    customerFee: feeCfg, platformFeePaise: 700, defaultCommissionPct: 12,
    riderPayout: { slab1_up_to_km: 5, slab1_rate_paise_per_km: 800, slab2_up_to_km: 8, slab2_rate_paise_per_km: 900, slab3_base_km: 8, slab3_base_rate_paise_per_km: 800, slab3_extra_rate_paise_per_km: 800 },
    taxRates: { food_pct: 5, delivery_pct: 18, platform_pct: 18 },
  };
  const q = p.computeQuote({ config, distanceKm: 4, subtotalPaise: 30000, discountPaise: 0 });
  assert.equal(q.deliveryFeePaise, 3600);
  assert.equal(q.totalPaise, 30000 + q.deliveryFeePaise + 700 + q.taxPaise);
  assert.equal(q.commissionPaise, 3600);
});

test('computeQuote: unknown distance charges base fee, never null; payout null', () => {
  const config = {
    customerFee: feeCfg, platformFeePaise: 700, defaultCommissionPct: 12,
    riderPayout: { slab1_up_to_km: 5, slab1_rate_paise_per_km: 800, slab2_up_to_km: 8, slab2_rate_paise_per_km: 900, slab3_base_km: 8, slab3_base_rate_paise_per_km: 800, slab3_extra_rate_paise_per_km: 800 },
    taxRates: { food_pct: 5, delivery_pct: 18, platform_pct: 18 },
  };
  const q = p.computeQuote({ config, distanceKm: null, subtotalPaise: 30000 });
  assert.equal(q.deliveryFeePaise, 2000);
  assert.equal(q.riderPayoutPaise, null);
});

test('computeQuote: fee overrides (pickup=0) also zero their GST', () => {
  const config = {
    customerFee: feeCfg, platformFeePaise: 700, defaultCommissionPct: 12,
    riderPayout: { slab1_up_to_km: 5, slab1_rate_paise_per_km: 800, slab2_up_to_km: 8, slab2_rate_paise_per_km: 900, slab3_base_km: 8, slab3_base_rate_paise_per_km: 800, slab3_extra_rate_paise_per_km: 800 },
    taxRates: { food_pct: 5, delivery_pct: 18, platform_pct: 18 },
  };
  const q = p.computeQuote({ config, distanceKm: 4, subtotalPaise: 10000, deliveryFeePaiseOverride: 0, platformFeePaiseOverride: 0 });
  assert.equal(q.taxBreakdown.delivery_paise, 0);
  assert.equal(q.taxBreakdown.platform_paise, 0);
  assert.equal(q.totalPaise, 10500);
});

test('on-the-way secondary fee: flat from config, null stays null', () => {
  assert.equal(p.otwSecondaryFeePaise(3600, { otwFlatFeePaise: 999 }), 999);
  assert.equal(p.otwSecondaryFeePaise(null, { otwFlatFeePaise: 999 }), null);
});
