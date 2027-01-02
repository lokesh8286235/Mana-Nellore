// Authentication: OTP login for customers/owners/riders, password login for admin
// and restaurant owners (restaurant-login / restaurant-change-password).
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('../db');
const { signToken, authenticate, requireRole, ah } = require('../middleware/auth');
const router = express.Router();
// Precomputed bcrypt hash of a random string, used only to keep login
// timing uniform for unknown numbers (never a real credential).
const DUMMY_BCRYPT_HASH = '$2a$12$C6UzMDM.H6dfI/f/IKcEeO7ZBkJ7J7J7J7J7J7J7J7J7J7J7J7J7J7J';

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
// THE OTP API. The code is NEVER returned to a public caller (2026-12-31):
// only a caller proving the DEV_OTP_SECRET header (team testing) sees it.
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

    // SECURITY (2026-12-31, Lokesh: fix it like Play would verify):
    // DEV_OTP=true in production used to return the code in the response —
    // first for ANY number (impersonation), then only for brand-new numbers
    // (anyone could still mint fresh customer/rider accounts with the shown
    // code, no phone ownership proven). The code now leaves the server ONLY
    // to a caller proving the DEV_OTP_SECRET header (team testing; unset =
    // never, regardless of DEV_OTP). Public callers — new or existing
    // number — get no code; real login is Firebase SMS (customer) / a wired
    // SMS provider. The apps' test pill therefore stays empty in production.
    // TESTING EXCEPTION (2027-01-02, Lokesh): until production, the TEST OTP
    // block below returns the code for every number so the pill works like
    // before; TEST_OTP_ENABLED=false in Railway restores the rule above.
    if (process.env.DEV_OTP === 'true') {
      const secret = process.env.DEV_OTP_SECRET || '';
      const given = String(req.headers['x-dev-otp-secret'] || '');
      const secretOk = !!secret && given.length === secret.length &&
        require('crypto').timingSafeEqual(Buffer.from(given), Buffer.from(secret));
      if (secretOk) return res.json({ ok: true, dev_code: code });
    }
    // TEST OTP (2027-01-02, Lokesh: testing ayyedaka mundu laga prathi
    // number ki, production appudu teeseyyali): during testing EVERY number
    // gets the code back so the app's test pill ("Your Floop code is ...")
    // shows it, exactly like before. Per-phone send cap (10/hour above),
    // 5-attempt lockout and blocked-account checks stay in force.
    // REMOVAL SWITCH: set TEST_OTP_ENABLED=false in Railway (or delete this
    // block) at production — then no public caller ever sees a code again.
    if (process.env.TEST_OTP_ENABLED !== 'false') {
      return res.json({ ok: true, dev_code: code, test_otp: true });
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
    if (user.is_blocked) {
      return res.status(403).json({ error: 'Your account has been blocked. Please contact support.' });
    }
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
  if (header.alg !== 'RS256') throw new Error('Wrong algorithm');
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
  if (!claims.sub) throw new Error('No subject in token');
  if (!claims.phone_number && !claims.email) throw new Error('No phone number or email in token');
  // An email-only token must prove the address is verified: an unverified
  // email/password signup for someone else's address must never mint a
  // session for that person's account (2027-01-01 auth audit).
  if (!claims.phone_number && claims.email_verified !== true) {
    throw new Error('Email not verified');
  }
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
    if (user.is_blocked) {
      return res.status(403).json({ error: 'Your account has been blocked. Please contact support.' });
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
    // Always run a real bcrypt compare (dummy hash for unknown numbers)
    // so response timing does not reveal whether the number is an admin.
    const hashOk = await bcrypt.compare(String(password),
      (admin && admin.password_hash) || DUMMY_BCRYPT_HASH);
    if (!admin || !admin.password_hash || !hashOk) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    if (admin.is_blocked) {
      return res.status(403).json({ error: 'Your account has been blocked. Please contact support.' });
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
    const hashOk = await bcrypt.compare(String(password),
      (owner && owner.password_hash) || DUMMY_BCRYPT_HASH);
    if (!owner || !owner.password_hash || !hashOk) {
      return res.status(401).json({ error: 'Invalid phone number or password' });
    }
    if (owner.is_blocked) {
      return res.status(403).json({ error: 'Your account has been blocked. Please contact support.' });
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

// POST /api/auth/logout — server-side session revocation (2027-01-01
// session audit). Logout used to only clear the token on the device: a
// copied/stolen token stayed valid for its full 14/30 days. Bumping
// token_version revokes EVERY session for the account (all devices —
// there is no per-device session record), so a stolen token dies at
// logout instead of at expiry. Apps call this best-effort before
// clearing local storage; a 401 here (already-dead token) is harmless.
router.post(
  '/logout',
  authenticate,
  ah(async (req, res) => {
    await db.query(
      'UPDATE users SET token_version = COALESCE(token_version, 0) + 1 WHERE id = $1',
      [req.user.id]);
    res.json({ ok: true });
  })
);

module.exports = router;
