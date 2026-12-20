// Server-side geocoding of a restaurant's typed address (b862).
//
// A restaurant without a pin (lat/lng null) still needs a real distance-based
// delivery fee — so when the pin is missing, its typed `address` is geocoded
// via the Google Geocoding API (same GOOGLE_MAPS_KEY the server already uses
// for Distance Matrix) and the result is cached in memory.
//
// Rules:
// - Pin wins: a restaurant WITH lat/lng never geocodes.
// - A failed, timed-out, denied or too-coarse geocode returns null and the
//   caller keeps the existing base-fee fallback. The quote/place NEVER 500s
//   because geocoding failed.
// - Coarse results are rejected, mirroring the app's client-side rule
//   (co10RestGeo): APPROXIMATE + postal_code, or APPROXIMATE + locality
//   without a sublocality, is not precise enough for a delivery fee.
// - Nothing is persisted: geocoded coords are a read-time fallback only.
//   Filling the restaurant's pin is a separate admin action.
// - No fee, distance or coordinate is hardcoded here — the fee comes from
//   pricing_config and the real geocoded distance, exactly as the pinned
//   path does.

const GEOCODE_TTL_MS = 24 * 60 * 60 * 1000; // successful geocodes: 24h
const GEOCODE_FAIL_TTL_MS = 10 * 60 * 1000; // failures: 10 min (address may be fixed)
const GEOCODE_TIMEOUT_MS = 5000;
const GEOCODE_CACHE_MAX = 500;

// address (normalized) -> { lat, lng, at, ok }
const cache = new Map();

function cacheKey(address) {
  return String(address || '').trim().toLowerCase();
}

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return undefined;
  const ttl = hit.ok ? GEOCODE_TTL_MS : GEOCODE_FAIL_TTL_MS;
  if (Date.now() - hit.at > ttl) {
    cache.delete(key);
    return undefined;
  }
  return hit;
}

function cacheSet(key, value) {
  if (cache.size >= GEOCODE_CACHE_MAX) {
    // Evict the oldest entry (Map preserves insertion order).
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

function isCoarse(result) {
  const locType = result && result.geometry && result.geometry.location_type;
  if (locType !== 'APPROXIMATE') return false;
  const types = (result && result.types) || [];
  if (types.indexOf('postal_code') >= 0) return true;
  if (types.indexOf('locality') >= 0 && types.indexOf('sublocality') < 0 &&
      types.indexOf('sublocality_level_1') < 0) return true;
  return false;
}

// b1014 money bug (Lokesh's screenshot, 2026-12-20): a Rs 657 cart at
// "Abc fast foods" showed "first 3 km free, distance 2.3 km" and was
// still charged the Rs 20 base fee (total Rs 721.71 proves it was in the
// bill, not just the sheet). The pricing math was right; the DISTANCE
// was missing here. That kitchen has no pin and its typed address is a
// bare area name ("Venkateswarapuram"). The phone geocodes it the b944
// way — bare area names get the city they were listed under, Nellore
// bounds, country IN, and the result must land within 25 km of Nellore
// centre — so the app knew 2.3 km. This server sent the bare name with
// no context, got nothing usable, and computeQuote fell back to the
// unknown-distance base fee. Mirror the phone exactly, so the distance
// the customer sees is the distance the fee is charged on. Fee values,
// tiers, the unknown-distance fallback and GST are unchanged.
const NELLORE_LAT = 14.4426;
const NELLORE_LNG = 79.9865;
const GEOCODE_MAX_KM = 25; // same 25 km acceptance as the app (b944)

function nelloreText(t) {
  return /nellore/i.test(String(t || '')) || /524\d{3}/.test(String(t || ''));
}
function geocodeQuery(address) {
  let q = String(address || '').trim();
  // Their real typed address only. A bare area name gets the city it was
  // listed under; an address that already names somewhere (a comma, or
  // Nellore / a 524 PIN) is left exactly as written.
  if (q && !nelloreText(q) && q.indexOf(',') < 0) q += ', Nellore, Andhra Pradesh, India';
  return q;
}
function kmFromNellore(lat, lng) {
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat - NELLORE_LAT);
  const dLng = toRad(lng - NELLORE_LNG);
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(NELLORE_LAT)) * Math.cos(toRad(lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(a));
}
// First precise result that lands within 25 km of Nellore centre (b944).
function pickGeocode(results) {
  for (const r of results || []) {
    if (!r || !r.geometry || !r.geometry.location || isCoarse(r)) continue;
    const lat = Number(r.geometry.location.lat);
    const lng = Number(r.geometry.location.lng);
    if (Number.isFinite(lat) && Number.isFinite(lng) && !(lat === 0 && lng === 0) &&
        kmFromNellore(lat, lng) <= GEOCODE_MAX_KM) return { lat, lng };
  }
  return null;
}

// Geocode a free-text address. Returns { lat, lng } or null.
async function geocodeAddress(address) {
  const key = cacheKey(address);
  if (!key) return null;
  const hit = cacheGet(key);
  if (hit) return hit.ok ? { lat: hit.lat, lng: hit.lng } : null;

  const gkey = process.env.GOOGLE_MAPS_KEY;
  if (!gkey) {
    cacheSet(key, { at: Date.now(), ok: false });
    return null;
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), GEOCODE_TIMEOUT_MS);
  try {
    const bounds = (NELLORE_LAT - 0.25) + ',' + (NELLORE_LNG - 0.25) + '|' +
      (NELLORE_LAT + 0.25) + ',' + (NELLORE_LNG + 0.25);
    const url =
      'https://maps.googleapis.com/maps/api/geocode/json?address=' +
      encodeURIComponent(geocodeQuery(address)) +
      '&bounds=' + encodeURIComponent(bounds) +
      '&components=' + encodeURIComponent('country:IN') +
      '&key=' +
      encodeURIComponent(gkey);
    const resp = await fetch(url, { signal: ctrl.signal });
    const body = await resp.json();
    if (body.status !== 'OK' || !Array.isArray(body.results) || !body.results[0]) {
      cacheSet(key, { at: Date.now(), ok: false });
      return null;
    }
    const picked = pickGeocode(body.results);
    if (!picked) {
      cacheSet(key, { at: Date.now(), ok: false });
      return null;
    }
    cacheSet(key, { lat: picked.lat, lng: picked.lng, at: Date.now(), ok: true });
    return picked;
  } catch (e) {
    cacheSet(key, { at: Date.now(), ok: false });
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Resolve a restaurant row to coordinates: its pin when present, otherwise
// the geocoded typed address. Returns { lat, lng, src: 'pin'|'geocode' }
// or null when neither is available.
async function resolveRestaurantCoords(restaurant) {
  if (!restaurant) return null;
  const lat = Number(restaurant.lat);
  const lng = Number(restaurant.lng);
  if (Number.isFinite(lat) && Number.isFinite(lng) && !(lat === 0 && lng === 0)) {
    return { lat, lng, src: 'pin' };
  }
  const addr = String(restaurant.address || '').trim();
  if (!addr) return null;
  const g = await geocodeAddress(addr);
  if (!g) return null;
  return { lat: g.lat, lng: g.lng, src: 'geocode' };
}

module.exports = { geocodeAddress, resolveRestaurantCoords, geocodeQuery, pickGeocode };
