// JWT authentication + role guards. Every protected route uses these,
// and every query additionally scopes by req.user.id / role (role isolation).
const jwt = require('jsonwebtoken');
const db = require('../db');

function signToken(user) {
  // Owner/admin sessions are shorter (14d) and carry a token version:
  // bumping users.token_version (password change / admin reset) revokes
  // every previously issued token for that account. Customer/rider keep
  // 30d so existing apps are not logged out by this change.
  const privileged = user.role === 'restaurant_owner' || user.role === 'admin';
  return jwt.sign(
    { sub: user.id, role: user.role, tv: user.token_version || 0 },
    process.env.JWT_SECRET,
    { expiresIn: privileged ? '14d' : '30d' }
  );
}

async function authenticate(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Missing Authorization token' });
  let payload;
  try {
    payload = jwt.verify(token, process.env.JWT_SECRET);
  } catch (e) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
  req.user = { id: payload.sub, role: payload.role };
  // A valid signature is not enough: the account must still exist, not be
  // blocked, and the token version must still match (password change /
  // admin reset bumps it, revoking older tokens). Legacy tokens without a
  // tv claim count as version 0. Owner/admin fail CLOSED on a DB error —
  // a blocked or revoked privileged account must not slip through during
  // DB trouble; customer/rider keep the old fail-open behaviour.
  try {
    const { rows } = await db.query(
      'SELECT is_blocked, COALESCE(token_version, 0) AS token_version FROM users WHERE id = $1',
      [payload.sub]);
    if (!rows[0]) return res.status(401).json({ error: 'Account no longer exists' });
    if (rows[0].is_blocked) {
      return res.status(403).json({ error: 'Your account has been blocked. Please contact support.' });
    }
    if ((payload.tv || 0) !== Number(rows[0].token_version || 0)) {
      return res.status(401).json({ error: 'Session expired. Please log in again.' });
    }
  } catch (e) {
    if (payload.role === 'restaurant_owner' || payload.role === 'admin') {
      console.error('[auth] privileged user lookup failed, failing closed:', e.message);
      return res.status(503).json({ error: 'Service temporarily unavailable. Please try again.' });
    }
    console.error('[auth] user lookup failed, proceeding with JWT claims:', e.message);
  }
  next();
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Forbidden for this role' });
    }
    next();
  };
}

// Async route wrapper so thrown errors reach the error handler.
function ah(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

// Optional auth: for public endpoints that personalize when the caller is
// signed in (e.g. search logging) but must keep working signed-out. A valid
// Bearer token sets req.user; a missing/invalid token leaves req.user
// undefined and the request proceeds — never rejects. No blocked-account
// lookup here: attribution only, the endpoint stays public and fast.
async function optionalAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return next();
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    req.user = { id: payload.sub, role: payload.role };
  } catch (e) {
    // Signed-out behaviour: ignore a stale/bad token on a public endpoint.
  }
  next();
}

module.exports = { signToken, authenticate, requireRole, optionalAuth, ah };
