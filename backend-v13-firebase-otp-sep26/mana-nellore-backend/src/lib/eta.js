// ETA engine (b985, Lokesh 2026-12-19 plan, Phase 1+2 practical — no ML).
//
// Phase 1 formula, one source of truth:
//   ETA = max(prep remaining, rider assignment + travel to restaurant)
//         + delivery travel (restaurant -> customer) + buffer
// Prep is the kitchen's own (b984: average of its available dishes), or
// its measured accepted->ready average once >=5 real orders exist, else
// the global prep_lead_minutes. Assignment+pickup and the buffer are
// pricing_config rows (eta_assignment_minutes, eta_buffer_minutes,
// admin-API editable); the assignment leg is replaced by the measured
// ready->picked_up average once >=5 real orders exist, and the travel
// rate by the measured picked_up->delivered minutes per km likewise.
// Every learned value is clamped sane and needs >=5 real samples —
// rolling averages only, never a model, never a made-up number.
// Travel is haversine distance x minutes/km: Google traffic duration is
// NOT used (no new key/cost; the old Matrix override was removed in
// b951 because it disagreed with the order). Phase 3 gap, stated.
//
// HONEST CAVEAT: dispatch currently starts when the kitchen taps Ready
// (lib/dispatch.js), so in today's operation assignment is NOT parallel
// to prep the way max() assumes. The formula is Lokesh's plan; making
// it literally true means dispatching at accepted/preparing. Until
// then the learned ready->picked_up leg will grow this estimate toward
// reality, and predicted-vs-actual will show the gap in numbers.
//
// Additive by design: eta_minutes / eta_at (b984) are unchanged, so the
// live app sees nothing new. The engine rides in eta_engine_minutes +
// eta_components until Lokesh says deploy, and every order's engine
// prediction is logged in eta_predictions for the accuracy report.
const { haversineKm, validPrepMinutes } = require('./pricing');

const MIN_SAMPLES = 5;
const GPS_FRESH_MS = 3 * 60 * 1000;
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const r1 = (n) => (n == null ? null : Math.round(n * 10) / 10);

function timelineAt(timeline, statuses) {
  for (const t of Array.isArray(timeline) ? timeline : []) {
    if (statuses.includes(String(t.status || '').toLowerCase())) {
      const ms = new Date(t.at).getTime();
      if (Number.isFinite(ms)) return ms;
    }
  }
  return null;
}

// ---- learned actuals (cached 10 min; failures = config only) ----
let _learned = null;
async function etaLearned(db) {
  if (_learned && Date.now() - _learned.at < 10 * 60 * 1000) return _learned.v;
  const v = { prepByRest: {}, assignment: null, travelPerKm: null,
              samples: { prep: 0, assignment: 0, travel: 0 } };
  try {
    const ph = await db.query(
      `SELECT restaurant_id, AVG(prep_minutes)::float AS m, COUNT(*)::int AS n
         FROM restaurant_prep_history
        WHERE prep_minutes BETWEEN 1 AND 180
          AND created_at > now() - interval '60 days'
        GROUP BY restaurant_id`);
    for (const r of ph.rows) {
      v.samples.prep += Number(r.n) || 0;
      if (Number(r.n) >= MIN_SAMPLES) {
        v.prepByRest[String(r.restaurant_id)] =
          { minutes: clamp(Math.round(Number(r.m)), 5, 90), n: Number(r.n) };
      }
    }
  } catch (e) { /* table may not exist yet on an old DB */ }
  try {
    const { rows } = await db.query(
      `SELECT o.timeline, o.delivered_at, o.packed_at,
              p.components AS eta_components
         FROM orders o LEFT JOIN eta_predictions p ON p.order_id = o.id
        WHERE o.status = 'delivered' AND o.order_type = 'delivery'
          AND o.placed_at > now() - interval '60 days'
        ORDER BY o.placed_at DESC LIMIT 300`);
    const assign = [], travel = [];
    for (const o of rows) {
      const ready = timelineAt(o.timeline, ['ready']) ||
        (o.packed_at ? new Date(o.packed_at).getTime() : null);
      const picked = timelineAt(o.timeline, ['picked_up', 'on_way']);
      const done = o.delivered_at ? new Date(o.delivered_at).getTime()
        : timelineAt(o.timeline, ['delivered']);
      if (ready && picked && picked > ready) {
        const m = (picked - ready) / 60000;
        if (m >= 1 && m <= 90) assign.push(m);
      }
      const km = o.eta_components && Number(o.eta_components.distance_km);
      if (picked && done && done > picked && Number.isFinite(km) && km >= 0.3) {
        const per = (done - picked) / 60000 / km;
        if (per >= 0.5 && per <= 15) travel.push(per);
      }
    }
    v.samples.assignment = assign.length;
    v.samples.travel = travel.length;
    if (assign.length >= MIN_SAMPLES) {
      v.assignment = clamp(Math.round(assign.reduce((a, b) => a + b, 0) / assign.length), 2, 30);
    }
    if (travel.length >= MIN_SAMPLES) {
      v.travelPerKm = clamp(Math.round(travel.reduce((a, b) => a + b, 0) / travel.length * 10) / 10, 1, 8);
    }
  } catch (e) { /* config only until real deliveries exist */ }
  _learned = { at: Date.now(), v };
  return v;
}

function engineInputs(config, learned, restaurantId, setPrep) {
  const lp = learned && restaurantId ? learned.prepByRest[String(restaurantId)] : null;
  const prep = lp ? lp.minutes
    : validPrepMinutes(setPrep) != null ? validPrepMinutes(setPrep)
    : (config && config.prepLeadMinutes) || null;
  return {
    prep,
    prepSource: lp ? `actuals(${lp.n})` : validPrepMinutes(setPrep) != null ? 'kitchen' : 'global',
    assignment: (learned && learned.assignment) != null ? learned.assignment
      : (config && config.etaAssignmentMinutes),
    assignmentSource: (learned && learned.assignment) != null ? 'actuals' : 'config',
    buffer: config && config.etaBufferMinutes != null ? config.etaBufferMinutes : 0,
    travelPerKm: (learned && learned.travelPerKm) != null ? learned.travelPerKm
      : (config && config.travelMinutesPerKm),
    travelSource: (learned && learned.travelPerKm) != null ? 'actuals' : 'config',
  };
}

// Pre-order / at-placement ETA. distanceKm 0 = pickup (prep only, no
// assignment, no buffer). Unknown distance or prep = null.
function etaEngineFor(config, learned, { restaurantId, setPrep, distanceKm }) {
  const i = engineInputs(config, learned, restaurantId, setPrep);
  if (i.prep == null || distanceKm == null) return null;
  const km = Number(distanceKm);
  if (!Number.isFinite(km) || km < 0) return null;
  if (km === 0) {
    return { minutes: Math.round(i.prep), components: {
      prep_minutes: i.prep, prep_source: i.prepSource, assignment_minutes: 0,
      delivery_minutes: 0, buffer_minutes: 0, distance_km: 0, pickup: true } };
  }
  if (i.assignment == null || i.travelPerKm == null) return null;
  const delivery = i.travelPerKm * km;
  const minutes = Math.round(Math.max(i.prep, i.assignment) + delivery + i.buffer);
  return { minutes, components: {
    prep_minutes: i.prep, prep_source: i.prepSource,
    assignment_minutes: i.assignment, assignment_source: i.assignmentSource,
    delivery_minutes: r1(delivery), buffer_minutes: i.buffer,
    travel_minutes_per_km: i.travelPerKm, travel_source: i.travelSource,
    distance_km: Math.round(km * 100) / 100 } };
}

// Phase 2 live ETA for an existing order. Real rider GPS only when its
// timestamp is <=3 min old; stale GPS never moves the number (the
// order's own eta_at remaining is used and labelled). Returns null
// when nothing honest can be said.
function etaEngineLive(config, learned, o, nowMs) {
  const now = nowMs || Date.now();
  const status = String(o.status || '').toLowerCase();
  if (['delivered', 'cancelled', 'rejected'].includes(status)) return null;
  const i = engineInputs(config, learned, o.restaurant_id,
    o.eta_components && o.eta_components.prep_minutes != null
      ? o.eta_components.prep_minutes : o.prep_minutes);
  const distKm = o.eta_components && o.eta_components.distance_km != null
    ? Number(o.eta_components.distance_km)
    : (o.rest_lat != null && o.addr_lat != null
        ? haversineKm(Number(o.rest_lat), Number(o.rest_lng), Number(o.addr_lat), Number(o.addr_lng))
        : null);
  const gpsAt = o.rider_location_at ? new Date(o.rider_location_at).getTime() : null;
  const gpsFresh = !!(gpsAt && now - gpsAt <= GPS_FRESH_MS &&
    o.rider_lat != null && o.rider_lng != null);
  const out = (minutes, source, extra) => minutes == null || !Number.isFinite(minutes) ? null
    : { minutes: clamp(Math.round(minutes), 1, 240),
        components: { source, gps_fresh: gpsFresh,
          gps_age_minutes: gpsAt ? Math.round((now - gpsAt) / 60000) : null,
          status, ...(extra || {}) } };
  const etaAtRemaining = () => {
    if (!o.eta_at) return null;
    const m = (new Date(o.eta_at).getTime() - now) / 60000;
    return Number.isFinite(m) && m > 0 ? m : null;
  };
  if (o.order_type === 'pickup') {
    if (i.prep == null) return null;
    const start = timelineAt(o.timeline, ['accepted', 'preparing']) ||
      (o.placed_at ? new Date(o.placed_at).getTime() : null);
    const remain = status === 'ready' ? 0
      : start ? Math.max(0, i.prep - (now - start) / 60000) : i.prep;
    return out(Math.max(1, remain), 'pickup-prep-remaining', { prep_remaining: r1(remain) });
  }
  if (['picked_up', 'on_way'].includes(status)) {
    if (gpsFresh && o.addr_lat != null && i.travelPerKm != null) {
      const km = haversineKm(Number(o.rider_lat), Number(o.rider_lng),
        Number(o.addr_lat), Number(o.addr_lng));
      return out(km * i.travelPerKm + i.buffer, 'rider-gps-to-customer',
        { rider_distance_km: Math.round(km * 100) / 100, buffer_minutes: i.buffer });
    }
    const r = etaAtRemaining();
    return r == null ? null : out(r, gpsAt ? 'stale-gps-order-eta' : 'order-eta');
  }
  // placed / accepted / preparing / ready
  if (i.prep == null || distKm == null || !Number.isFinite(distKm) ||
      i.travelPerKm == null || i.assignment == null) {
    const r = etaAtRemaining();
    return r == null ? null : out(r, 'order-eta');
  }
  const start = timelineAt(o.timeline, ['accepted', 'preparing']) ||
    (o.placed_at ? new Date(o.placed_at).getTime() : null);
  const prepRemain = status === 'ready' ? 0
    : start ? Math.max(0, i.prep - (now - start) / 60000) : i.prep;
  let riderLeg = i.assignment, legSource = i.assignmentSource;
  if (gpsFresh && o.rest_lat != null) {
    const km = haversineKm(Number(o.rider_lat), Number(o.rider_lng),
      Number(o.rest_lat), Number(o.rest_lng));
    riderLeg = km * i.travelPerKm; legSource = 'rider-gps-to-restaurant';
  } else if (status === 'ready' && o.rider_id) {
    legSource = 'assignment-estimate-rider-assigned';
  }
  const delivery = distKm * i.travelPerKm;
  return out(Math.max(prepRemain, riderLeg) + delivery + i.buffer, 'engine-live', {
    prep_remaining: r1(prepRemain), rider_leg_minutes: r1(riderLeg),
    rider_leg_source: legSource, delivery_minutes: r1(delivery),
    buffer_minutes: i.buffer, distance_km: Math.round(distKm * 100) / 100 });
}

// Prediction log: written at placement, actual filled from delivered_at
// by the accuracy report (self-healing, no delivery-path changes).
async function recordEtaPrediction(db, orderId, engine, placedAtMs) {
  if (!orderId || !engine || engine.minutes == null) return;
  const placed = placedAtMs || Date.now();
  await db.query(
    `INSERT INTO eta_predictions (order_id, predicted_minutes, predicted_delivery_at, components)
     VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT (order_id) DO NOTHING`,
    [orderId, engine.minutes, new Date(placed + engine.minutes * 60000).toISOString(),
     JSON.stringify(engine.components || {})]);
}

async function etaAccuracy(db) {
  await db.query(
    `UPDATE eta_predictions p
        SET actual_minutes = ROUND(EXTRACT(EPOCH FROM (o.delivered_at - o.placed_at)) / 60)::int,
            error_minutes = ROUND(EXTRACT(EPOCH FROM (o.delivered_at - o.placed_at)) / 60)::int - p.predicted_minutes
       FROM orders o
      WHERE o.id = p.order_id AND o.delivered_at IS NOT NULL AND p.actual_minutes IS NULL`);
  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS predictions,
            COUNT(actual_minutes)::int AS completed,
            ROUND(AVG(error_minutes)::numeric, 1)::float AS avg_error_minutes,
            ROUND(AVG(ABS(error_minutes))::numeric, 1)::float AS avg_abs_error_minutes,
            PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY error_minutes) AS median_error_minutes,
            COUNT(*) FILTER (WHERE ABS(error_minutes) <= 5)::int AS within_5_min
       FROM eta_predictions`);
  const recent = await db.query(
    `SELECT p.order_id, o.order_number, p.predicted_minutes, p.actual_minutes,
            p.error_minutes, p.components, p.created_at
       FROM eta_predictions p JOIN orders o ON o.id = p.order_id
      ORDER BY p.created_at DESC LIMIT 20`);
  return { ...rows[0], note: 'error = actual - predicted; positive means we promised too fast',
           recent: recent.rows };
}

module.exports = { etaLearned, etaEngineFor, etaEngineLive, recordEtaPrediction,
                   etaAccuracy, MIN_SAMPLES, GPS_FRESH_MS };
