// Mana Nellore backend — single source of truth for the four apps
// (customer, restaurant, rider, admin). Node.js + Express + PostgreSQL.
require('dotenv').config();

const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const { ipKeyGenerator } = require('express-rate-limit');
const crypto = require('crypto');
const { initDb } = require('./db');

const app = express();
app.disable('x-powered-by'); // never advertise the stack
// Railway sits in front of us: trust ONE proxy hop so rate limiting sees
// the real client IP (without this every user shares one IP bucket).
app.set('trust proxy', 1);

/* Security headers, hand-rolled (helmet is not installed; no new
   dependency for five headers). No Cross-Origin-Resource-Policy:
   /img pictures are embedded by the apps on other origins. */
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (req.headers['x-forwarded-proto'] === 'https')
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});

/* CORS: Floop's own surfaces only, exact origins pinned
   (2026-12-31 Play fix: the old preview regex let ANYONE register a
   frontend-restaurant*.vercel.app project and be allowed, and
   Origin: null was allowed — both are gone). No Origin header at all
   (native apps' server calls, curl, health checks) is allowed; auth
   is a Bearer token, never a cookie, so credentials stay off.
   Capacitor WebViews (Android https://localhost, iOS
   capacitor://localhost) are the native apps themselves. Localhost
   http stays for local development only. */
const CORS_ORIGINS = new Set([
  'https://frontend-customer-omega.vercel.app',
  'https://frontend-customer-zeta.vercel.app',
  'https://floop-customer-preview.vercel.app',
  'https://frontend-rider-theta.vercel.app',
  'https://frontend-restaurant-gamma.vercel.app',
  'https://restaurant.floop.co.in',
  'https://rider.floop.co.in',
  'https://customer.floop.co.in',
  'https://admin.floop.co.in',
  'https://mana-nellore-admin.vercel.app',
  'https://floop.co.in',
  'https://www.floop.co.in',
  'https://localhost', // Capacitor Android WebView
  'capacitor://localhost', // Capacitor iOS WebView
]);
const CORS_LOCAL = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
app.use(cors({
  origin(origin, cb) {
    if (!origin) return cb(null, true);
    cb(null, CORS_ORIGINS.has(origin) || CORS_LOCAL.test(origin));
  },
}));
const path = require('path');
app.use('/img', express.static(path.join(__dirname, '../uploads')));
app.use(express.json({ limit: '2mb' }));

// Rate limiting (2026-12-31 Play fix): authenticated traffic is limited
// PER TOKEN, not per IP — four staff phones polling orders on one
// restaurant Wi-Fi/NAT share one IP and used to 429 each other
// mid-service. Anonymous traffic stays per-IP. The token itself is
// never stored: the bucket key is its SHA-256.
function tokenOrIpKey(req) {
  const h = req.headers.authorization || '';
  if (h.startsWith('Bearer ') && h.length > 27) {
    return 't:' + crypto.createHash('sha256').update(h.slice(7)).digest('hex');
  }
  return 'ip:' + ipKeyGenerator(req.ip);
}
const apiLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  limit: (req) => ((req.headers.authorization || '').startsWith('Bearer ') ? 300 : 120),
  keyGenerator: tokenOrIpKey,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: 'Too many requests, please slow down' }
});
// Partner application spam + bcrypt cost: a real applicant submits once.
const applyLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 10,
  keyGenerator: (req) => 'ip:' + ipKeyGenerator(req.ip),
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: 'Too many applications from this connection. Please try again later.' }
});
// The check endpoint answers registered/applied for a number (the apply
// form needs the booleans), so it gets a strict per-IP cap instead of
// being an unlimited enumeration oracle.
const applyCheckLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  keyGenerator: (req) => 'ip:' + ipKeyGenerator(req.ip),
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: 'Too many requests, please slow down' }
});
// Uploads burn Cloudinary quota (5MB each): cap per token/IP.
const uploadLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  keyGenerator: tokenOrIpKey,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: 'Too many uploads, please slow down' }
});
const authLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10, // 10 OTP/login attempts per minute per IP
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: 'Too many attempts, please try again in a minute' }
});
app.use('/api/', apiLimiter);
app.use('/api/auth/', authLimiter);
app.use('/api/applications', (req, res, next) =>
  (req.method === 'POST' && req.path === '/' ? applyLimiter(req, res, next) : next()));
app.use('/api/applications/check', applyCheckLimiter);
app.use('/api/upload/', uploadLimiter);
// Quota-burning endpoints get a stricter cap: maps directions (Google
// quota) and the Floopi planner (model quota) are reachable signed-out
// for guest browsing, so per-IP volume is the abuse brake.
const quotaLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: 'Too many requests, please slow down' }
});
app.use('/api/maps/', quotaLimiter);
app.use('/api/skydive/', quotaLimiter);

app.get('/api/health', (req, res) => {
  // Public health: ready or not, nothing internal (no phase/error text).
  res.json({ ok: !dbStatus.error, service: 'mana-nellore-backend', db: { ready: dbStatus.ready }, time: new Date().toISOString() });
});

app.use('/api/auth', require('./routes/auth'));
app.use('/api/restaurants', require('./routes/restaurants'));
app.use('/api/owner', require('./routes/owner'));
app.use('/api/customer', require('./routes/customer'));
app.use('/api/orders', require('./routes/orders'));
app.use('/api/group-orders', require('./routes/group-orders'));
app.use('/api/dishes', require('./routes/dishes'));
app.use('/api/rider', require('./routes/rider'));
app.use('/api/admin', require('./routes/admin'));
app.use('/api/upload', require('./routes/upload'));
app.use('/api/maps', require('./routes/maps'));
app.use('/api', require('./routes/public'));
app.use('/api/backup', require('./routes/backup'));
app.use('/api/push', require('./routes/push'));
app.use('/api/skydive', require('./routes/skydive'));

app.use((req, res) => res.status(404).json({ error: 'Not found' }));

// Central error handler
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error(err);
  // Malformed JSON: generic message, never the parser's own text.
  if (err.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400)) {
    return res.status(400).json({ error: 'Invalid JSON' });
  }
  // Don't leak raw DB errors (e.g. invalid UUID syntax) to clients
  if (err.code === '22P02') {
    return res.status(404).json({ error: 'Not found' });
  }
  // 5xx details stay in the server log; clients get a generic message.
  const status = err.status || 500;
  res.status(status).json({ error: status >= 500 ? 'Internal server error' : (err.message || 'Request failed') });
});

const PORT = process.env.PORT || 8080;

// Tracks DB init state for /api/health. The server always starts so a bad
// migration shows up as a diagnosable degraded state instead of a silent
// crash loop.
const dbStatus = { ready: false, phase: null, error: null };

if (!process.env.JWT_SECRET) {
  console.error('FATAL: JWT_SECRET is not set');
  process.exit(1);
}

initDb()
  .then(() => {
    dbStatus.ready = true;
    try { require('./lib/open-alerts').startOpenAlertScheduler(); } catch (e) { console.error('[open-alerts] scheduler', e.message); }
    try { require('./lib/notification-studio').startNotificationStudioScheduler(); } catch (e) { console.error('[notif-studio] scheduler', e.message); }
  })
  .catch((e) => {
    dbStatus.phase = e.phase || 'unknown';
    dbStatus.error = e.message;
    console.error(`Database init failed in phase [${dbStatus.phase}]:`, e.message);
  })
  .finally(() => {
    app.listen(PORT, () => console.log(`mana-nellore-backend listening on ${PORT} (db ready: ${dbStatus.ready})`));
  });
