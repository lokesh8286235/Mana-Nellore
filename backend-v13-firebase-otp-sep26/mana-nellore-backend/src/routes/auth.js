// Authentication: OTP login for customers/owners/riders, password login for admin
// and restaurant owners (restaurant-login / restaurant-change-password).
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('../db');
const { signToken, authenticate, requireRole, ah } = require('../middleware/auth');
const router = express.Router();

function normalizePhone(input) {
  const digits = String(input || '').replace(/\D/g, '');
  const ten =
    digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : digits;
  return /^\d{10}$/.test(ten) ? ten : null;
}

// Firebase Phone Auth only. Firebase gives phone_number in E.164 (+91..., +1...).
// Indian numbers keep the legacy bare 10 digits, so existing users are found
// exactly as before. Every other country is stored in full E.164 (+1...), so a
// US number can never collide with an Indian one. users.phone is text.
// Test OTP and all other login paths still use normalizePhone above, unchanged.
function normalizeFirebasePhone(input) {
  const e164 = String(input || '').trim();
  const india = e164.match(/^\+91(\d{10})$/);
  if (india) return india[1];
  if (e164.startsWith('+91')) return null; // Indian numbers are 10 digits
  if (e164.startsWith('+1')) return /^\+1\d{10}$/.test(e164) ? e164 : null;
  return /^\+[1-9]\d{6,14}$/.test(e164) ? e164 : null;
}

// Shared find-or-create used by OTP verification.
async function makeReferralCode() {
  const crypto = require('crypto');
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let attempt = 0; attempt < 5; attempt++) {
    let code = 'MN';
    for (let i = 0; i < 6; i++) code += chars[crypto.randomInt(chars.length)];
    const chk = await db.query('SELECT 1 FROM users WHERE referral_code = $1', [code]);
    if (!chk.rows[0]) return code;
  }
  return 'MN' + Date.now().toString(36).toUpperCase();
}

// One phone number gets a SEPARATE user profile per role (portal).
// Logging into a different portal creates (or reuses) that portal's profile
// and never changes an existing profile's role.
async function findOrCreateUserByPhone(phone, role, name) {
  let userRes = await db.query(
    'SELECT * FROM users WHERE phone = $1 AND role = $2',
    [phone, role]
  );
  let user = userRes.rows[0];
  let isNew = false;
  if (!user) {
    isNew = true;
    const created = await db.query(
      'INSERT INTO users (phone, name, role, referral_code) VALUES ($1, $2, $3, $4) RETURNING *',
      [phone, name || null, role, await makeReferralCode()]
    );
    user = created.rows[0];
    if (role === 'rider') {
      await db.query('INSERT INTO riders (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [user.id]);
    }
  }
  user._isNew = isNew;
  return user;
}

// Same shape as findOrCreateUserByPhone, for Google sign-in: one email gets a
// SEPARATE user profile per role. Google users have no phone (phone stays
// NULL); the email is stored lowercase. Phone users keep email NULL.
async function findOrCreateUserByEmail(email, role, name) {
  const clean = String(email || '').trim().toLowerCase();
  let userRes = await db.query(
    'SELECT * FROM users WHERE email = $1 AND role = $2',
    [clean, role]
  );
  let user = userRes.rows[0];
  let isNew = false;
  if (!user) {
    isNew = true;
    const created = await db.query(
      'INSERT INTO users (phone, email, name, role, referral_code) VALUES ($1, $2, $3, $4, $5) RETURNING *',
      [null, clean, name || null, role, await makeReferralCode()]
    );
    user = created.rows[0];
    if (role === 'rider') {
      await db.query('INSERT INTO riders (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [user.id]);
    }
  }
  user._isNew = isNew;
  return user;
}

// POST /api/auth/send-otp { phone }
// THE OTP API. With DEV_OTP=true the code is returned in the response for testing.
// Otherwise a real SMS provider must send the code — WIRE IT HERE (see OTP_SPEC.md):
// call the provider with `+91${phone}` and the 6-digit `code` right after the
// otp_codes INSERT below. If the provider call fails, delete the row / return 500
// so the user is never stuck with a code they did not receive.
router.post(
  '/send-otp',
  ah(async (req, res) => {
    const phone = normalizePhone(req.body.phone);
    if (!phone) return res.status(400).json({ error: 'Enter a valid 10-digit mobile number' });

    // Per-phone send cap (the IP limiter alone lets a botnet spam one number).
    const recent = await db.query(
      "SELECT count(*)::int AS n FROM otp_codes WHERE phone = $1 AND created_at > now() - interval '60 minutes'",
      [phone]
    );
    if (recent.rows[0] && recent.rows[0].n >= 10) {
      return res.status(429).json({ error: 'Too many codes requested for this number. Please try again in an hour.' });
    }

    const code = String(require('crypto').randomInt(100000, 1000000));
    const codeHash = await bcrypt.hash(code, 8);
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    await db.query('UPDATE otp_codes SET used = true WHERE phone = $1 AND used = false', [phone]);
    await db.query(
      'INSERT INTO otp_codes (phone, code_hash, expires_at) VALUES ($1, $2, $3)',
      [phone, codeHash, expiresAt.toISOString()]
    );

    // SECURITY (2026-12-31): DEV_OTP was ON in production and this returned
    // the code for ANY phone number — anyone could log in as any existing
    // customer/rider/owner. The test code is now returned ONLY when the
    // number has no existing account in any role (new-number test flow,
    // equivalent to open registration), or when the caller proves the
    // DEV_OTP_SECRET header (team testing; unset = never). Existing
    // accounts must use real SMS (Firebase) — their code never leaves here.
    // existing_name is gone too: it leaked a person's name + account
    // existence to unauthenticated callers, and no app used it.
    if (process.env.DEV_OTP === 'true') {
      const secret = process.env.DEV_OTP_SECRET || '';
      const given = String(req.headers['x-dev-otp-secret'] || '');
      const secretOk = !!secret && given.length === secret.length &&
        require('crypto').timingSafeEqual(Buffer.from(given), Buffer.from(secret));
      let mayShow = secretOk;
      if (!mayShow) {
        const { rows } = await db.query('SELECT 1 FROM users WHERE phone = $1 LIMIT 1', [phone]);
        mayShow = !rows[0];
      }
      if (mayShow) return res.json({ ok: true, dev_code: code });
    }
    res.json({ ok: true, message: 'OTP sent' });
  })
);

// POST /api/auth/verify-otp { phone, code, name?, role? }
// Creates the user on first login. role: customer | restaurant_owner | rider.
router.post(
  '/verify-otp',
  ah(async (req, res) => {
    const phone = normalizePhone(req.body.phone);
    const { code, name } = req.body;
    let role = req.body.role || 'customer';
    // restaurant_owner removed 2026-12-31: owners log in with password;
    // OTP must never mint an owner session.
    if (!['customer', 'rider'].includes(role)) {
      return res.status(400).json({ error: 'Invalid role' });
    }
    if (!phone || !code) {
      return res.status(400).json({ error: 'Phone and code are required' });
    }

    const { rows } = await db.query(
      `SELECT * FROM otp_codes
       WHERE phone = $1 AND used = false AND expires_at > now()
       ORDER BY created_at DESC LIMIT 1`,
      [phone]
    );
    const otp = rows[0];
    if (!otp) {
      return res.status(401).json({ error: 'Invalid or expired OTP' });
    }
    if (!(await bcrypt.compare(String(code), otp.code_hash))) {
      // Brute-force lockout: 5 wrong tries kill the code (2026-12-31).
      await db.query(
        'UPDATE otp_codes SET attempts = COALESCE(attempts, 0) + 1, used = (COALESCE(attempts, 0) + 1 >= 5) WHERE id = $1',
        [otp.id]
      );
      return res.status(401).json({ error: 'Invalid or expired OTP' });
    }
    await db.query('UPDATE otp_codes SET used = true WHERE id = $1', [otp.id]);

    const user = await findOrCreateUserByPhone(phone, role, name);
    const token = signToken(user);
    // For riders: tell the app if this is a brand-new registration so it can
    // show the "Register Now" full onboarding flow (2026-10-15).
    let isNewRider = false;
    if (role === 'rider' && user._isNew) {
      isNewRider = true;
    } else if (role === 'rider') {
      const { rows: rrows } = await db.query(
        'SELECT registration_completed FROM riders WHERE user_id = $1', [user.id]);
      isNewRider = rrows.length > 0 && !rrows[0].registration_completed;
    }
    res.json({
      token,
      user: { id: user.id, phone: user.phone, name: user.name, role: user.role },
      is_new_rider: isNewRider
    });
  })
);

// ---------- Firebase Auth (Phone + Google sign-in, floop-d2ffa) ----------
// Restored 2026-10-29 (was removed 2026-09-27, see OTP_SPEC.md). Rider +
// customer login ONLY (user scope 2026-10-28); restaurant/admin do not use it.
// Flow: app signs in with Firebase Phone Auth (SMS) or Google sign-in ->
// POSTs the Firebase ID token here -> backend verifies it against Google's
// certs and issues the app JWT. No firebase-admin dependency: RS256 is
// verified manually, same as the original implementation. Project comes from
// FIREBASE_PROJECT_ID (default floop-d2ffa); the Firebase web config itself
// lives in the apps, not here.
const FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'floop-d2ffa';

function b64urlDecode(str) {
  let s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Buffer.from(s, 'base64');
}

// Firebase ID tokens are signed by securetoken, whose public keys are a
// kid -> x509 certificate map at this URL. (oauth2/v3/certs is a JWK set for
// Google OAuth tokens and has no kid map, so every Firebase token failed.)
// Cached for the max-age Google sends, so login does not fetch certs each time.
let _fbCerts = null;
let _fbCertsUntil = 0;

function fetchGoogleCerts() {
  if (_fbCerts && Date.now() < _fbCertsUntil) return Promise.resolve(_fbCerts);
  return new Promise((resolve, reject) => {
    require('https').get(
      'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com',
      (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => {
          if (res.statusCode !== 200) return reject(new Error('Cert fetch failed'));
          try {
            const certs = JSON.parse(body);
            const m = String(res.headers['cache-control'] || '').match(/max-age=(\d+)/);
            _fbCerts = certs;
            _fbCertsUntil = Date.now() + (m ? Number(m[1]) * 1000 : 60 * 60 * 1000);
            resolve(certs);
          } catch (e) { reject(new Error('Bad cert response')); }
        });
      }
    ).on('error', reject);
  });
}

// Returns the decoded claims, or throws. Checks signature, audience, issuer,
// expiry, and that the token carries a phone number (Phone Auth) or an email
// (Google sign-in). At least one of the two must be present.
async function verifyFirebaseIdToken(idToken) {
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) throw new Error('Malformed token');
  const [headerB64, payloadB64, signatureB64] = parts;
  const header = JSON.parse(b64urlDecode(headerB64).toString('utf8'));
  const claims = JSON.parse(b64urlDecode(payloadB64).toString('utf8'));
  const certs = await fetchGoogleCerts();
  const cert = certs[header.kid];
  if (!cert) throw new Error('Unknown signing key');
  const ok = require('crypto').createVerify('RSA-SHA256')
    .update(headerB64 + '.' + payloadB64)
    .verify(cert, b64urlDecode(signatureB64));
  if (!ok) throw new Error('Bad signature');
  if (claims.aud !== FIREBASE_PROJECT_ID) throw new Error('Wrong project');
  if (claims.iss !== 'https://securetoken.google.com/' + FIREBASE_PROJECT_ID) throw new Error('Wrong issuer');
  if (!claims.exp || claims.exp * 1000 <= Date.now()) throw new Error('Token expired');
  if (!claims.phone_number && !claims.email) throw new Error('No phone number or email in token');
  return claims;
}

// POST /api/auth/firebase { idToken, name?, role? }
// role: customer | rider only. Creates the user on first login, same as verify-otp.
// Phone Auth tokens carry phone_number; Google sign-in tokens carry email.
// Either is accepted (verifyFirebaseIdToken enforces at least one).
router.post(
  '/firebase',
  ah(async (req, res) => {
    const { idToken, name } = req.body;
    let role = req.body.role || 'customer';
    if (!['customer', 'rider'].includes(role)) {
      return res.status(400).json({ error: 'Invalid role' });
    }
    let claims;
    try {
      claims = await verifyFirebaseIdToken(idToken);
    } catch (e) {
      return res.status(401).json({ error: 'Invalid Firebase token' });
    }
    // Phone path: EXACT existing flow (unchanged).
    // Google path: find/create by email; phone stays NULL for Google users.
    let user;
    if (claims.phone_number) {
      const phone = normalizeFirebasePhone(claims.phone_number);
      if (!phone) return res.status(400).json({ error: 'Invalid phone number in token' });
      user = await findOrCreateUserByPhone(phone, role, name);
    } else {
      const email = String(claims.email || '').trim().toLowerCase();
      if (!email || !email.includes('@')) return res.status(400).json({ error: 'Invalid email in token' });
      user = await findOrCreateUserByEmail(email, role, name || claims.name || null);
    }
    const token = signToken(user);
    let isNewRider = false;
    if (role === 'rider' && user._isNew) {
      isNewRider = true;
    } else if (role === 'rider') {
      const { rows: rrows } = await db.query(
        'SELECT registration_completed FROM riders WHERE user_id = $1', [user.id]);
      isNewRider = rrows.length > 0 && !rrows[0].registration_completed;
    }
    res.json({
      token,
      user: { id: user.id, phone: user.phone || null, name: user.name, role: user.role },
      is_new_rider: isNewRider
    });
  })
);

// POST /api/auth/admin-login { phone, password }
router.post(
  '/admin-login',
  ah(async (req, res) => {
    const phone = normalizePhone(req.body.phone);
    const { password } = req.body;
    if (!phone || !password) {
      return res.status(400).json({ error: 'Phone and password are required' });
    }
    const { rows } = await db.query(
      "SELECT * FROM users WHERE phone = $1 AND role = 'admin'",
      [phone]
    );
    const admin = rows[0];
    if (!admin || !(await bcrypt.compare(password, admin.password_hash || ''))) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    const token = signToken(admin);
    res.json({
      token,
      user: { id: admin.id, phone: admin.phone, name: admin.name, role: admin.role }
    });
  })
);

// POST /api/auth/restaurant-login { phone, password }
// Password login for restaurant owners. Role restaurant_owner ONLY; no
// auto-create — an unknown phone, a non-owner role, a missing hash, or a
// wrong password all return the same generic 401. Same { token, user }
// shape as verify-otp / admin-login. OTP login is untouched.
router.post(
  '/restaurant-login',
  ah(async (req, res) => {
    const phone = normalizePhone(req.body.phone);
    const { password } = req.body;
    if (!phone || !password) {
      return res.status(400).json({ error: 'Phone and password are required' });
    }
    const { rows } = await db.query(
      "SELECT * FROM users WHERE phone = $1 AND role = 'restaurant_owner'",
      [phone]
    );
    const owner = rows[0];
    if (!owner || !owner.password_hash || !(await bcrypt.compare(password, owner.password_hash))) {
      return res.status(401).json({ error: 'Invalid phone number or password' });
    }
    const token = signToken(owner);
    res.json({
      token,
      user: { id: owner.id, phone: owner.phone, name: owner.name, role: owner.role }
    });
  })
);

// POST /api/auth/restaurant-change-password { old_password, new_password }
// Signed-in restaurant owners only. New password must be at least 8 chars.
router.post(
  '/restaurant-change-password',
  authenticate,
  requireRole('restaurant_owner'),
  ah(async (req, res) => {
    const { old_password, new_password } = req.body || {};
    if (!old_password || !new_password) {
      return res.status(400).json({ error: 'Old and new passwords are required' });
    }
    if (String(new_password).length < 8) {
      return res.status(400).json({ error: 'New password must be at least 8 characters' });
    }
    const { rows } = await db.query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
    const user = rows[0];
    if (!user || !user.password_hash || !(await bcrypt.compare(old_password, user.password_hash))) {
      return res.status(401).json({ error: 'Current password is incorrect' });
    }
    const hash = await bcrypt.hash(new_password, 12);
    // Bump token_version: every other session for this account is
    // revoked. The fresh token in the response keeps THIS session
    // signed in — the app must store it (older builds ignore it and
    // simply ask for one fresh login).
    const upd = await db.query(
      `UPDATE users SET password_hash = $1,
         token_version = COALESCE(token_version, 0) + 1
       WHERE id = $2 RETURNING id, phone, name, role, token_version`,
      [hash, req.user.id]);
    res.json({ ok: true, token: signToken(upd.rows[0]) });
  })
);

module.exports = router;
