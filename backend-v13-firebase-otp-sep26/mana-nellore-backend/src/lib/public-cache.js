// Public payload caches (2027-01-01 scale audit): /api/config (30s) and
// /api/banner-promotions (60s) bodies, shared so admin writes can
// invalidate them immediately instead of waiting out the TTL. Before
// this, a banner created/edited/deleted in Studio (or a support-phone /
// fee edit) stayed invisible in the customer app for up to a minute.
const caches = {
  config: { at: 0, body: null, ttlMs: 30 * 1000 },
  banners: { at: 0, body: null, ttlMs: 60 * 1000 },
};

function getCached(name) {
  const c = caches[name];
  if (c && c.body && Date.now() - c.at < c.ttlMs) return c.body;
  return null;
}

function setCached(name, body) {
  const c = caches[name];
  if (c) { c.at = Date.now(); c.body = body; }
  return body;
}

function invalidatePublicCache(name) {
  if (name && caches[name]) { caches[name].at = 0; caches[name].body = null; return; }
  for (const c of Object.values(caches)) { c.at = 0; c.body = null; }
}

module.exports = { getCached, setCached, invalidatePublicCache };
