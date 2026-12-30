// Daily moments cache (bug hunt 2026-12-21: /api/moments took 4.7s).
// One JSON value in pricing_config, edited rarely in admin. Cached in
// memory for 60s max; the admin PUT invalidates (and re-seeds) it, so
// an edit shows on the customer app immediately on this instance.
// Direct DB edits, or another Railway replica, can lag up to 60s.
const TTL_MS = 60 * 1000;
let cached = null; // { at, moments }
let busy = null;

async function getMoments(db) {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.moments;
  if (busy) return busy;
  busy = (async () => {
    const { rows } = await db.query("SELECT value FROM pricing_config WHERE key='daily_moments'");
    const moments = (rows[0] && rows[0].value) || {};
    cached = { at: Date.now(), moments };
    return moments;
  })();
  try { return await busy; } finally { busy = null; }
}

function setMoments(moments) { cached = { at: Date.now(), moments: moments || {} }; }
function invalidateMoments() { cached = null; }

module.exports = { getMoments, setMoments, invalidateMoments, TTL_MS };
