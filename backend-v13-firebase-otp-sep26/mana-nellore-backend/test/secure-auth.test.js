// Tests for src/lib/secure.js (bank/Aadhaar masking+encryption) and
// src/middleware/auth.js (JWT + role guards). DB is mocked in require cache
// before auth.js loads — no network, no production data, no real tokens.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

process.env.JWT_SECRET = 'test-only-secret-not-production';
process.env.DATA_ENC_KEY = crypto.randomBytes(32).toString('base64');

// Mock DB: user 1 exists+active, user 2 blocked, others missing.
const dbPath = require.resolve('../src/db.js');
require.cache[dbPath] = {
  id: dbPath, filename: dbPath, loaded: true,
  exports: {
    initDb: async () => {},
    query: async (sql, params) => {
      const id = params && params[0];
      if (id === 1) return { rows: [{ role: 'customer', is_blocked: false, token_version: 0 }] };
      if (id === 2) return { rows: [{ role: 'customer', is_blocked: true, token_version: 0 }] };
      if (id === 3) throw new Error('db down');
      if (id === 4) return { rows: [{ role: 'customer', is_blocked: false, token_version: 5 }] };
      return { rows: [] };
    },
  },
};

const secure = require('../src/lib/secure');
const auth = require('../src/middleware/auth');

test('encrypt/decrypt round-trip; ciphertext hides plaintext; idempotent', () => {
  const enc = secure.encryptField('123456789012');
  assert.ok(secure.isEncrypted(enc));
  assert.ok(!enc.includes('123456789012'));
  assert.equal(secure.decryptField(enc), '123456789012');
  assert.equal(secure.encryptField(enc), enc); // never double-encrypt
});

test('decrypt passes through legacy plaintext (dual-read)', () => {
  assert.equal(secure.decryptField('plain-legacy'), 'plain-legacy');
  assert.equal(secure.encryptField(null), null);
  assert.equal(secure.decryptField(''), '');
});

test('maskLast4 shows only last 4', () => {
  assert.equal(secure.maskLast4('123456789012'), '••••9012');
  assert.equal(secure.maskLast4(null), null);
});

test('aadharLast4 validates 12 digits', () => {
  assert.equal(secure.aadharLast4('1234 5678 9012'), '9012');
  assert.equal(secure.aadharLast4('12345'), null);
});

test('backup buffer encrypt/decrypt round-trip; plain legacy passes through', () => {
  const buf = Buffer.from('gzip-bytes-here');
  const enc = secure.encryptBuffer(buf);
  assert.ok(!enc.equals(buf));
  assert.ok(secure.decryptBuffer(enc).equals(buf));
  assert.ok(secure.decryptBuffer(buf).equals(buf));
});

function mockRes() {
  return { statusCode: null, body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; } };
}

test('authenticate: missing token -> 401', async () => {
  const res = mockRes(); let nexted = false;
  await auth.authenticate({ headers: {} }, res, () => { nexted = true; });
  assert.equal(res.statusCode, 401); assert.equal(nexted, false);
});

test('authenticate: garbage token -> 401', async () => {
  const res = mockRes(); let nexted = false;
  await auth.authenticate({ headers: { authorization: 'Bearer garbage' } }, res, () => { nexted = true; });
  assert.equal(res.statusCode, 401); assert.equal(nexted, false);
});

test('authenticate: valid token for active user -> next, role set', async () => {
  const token = auth.signToken({ id: 1, role: 'customer' });
  const req = { headers: { authorization: 'Bearer ' + token } };
  const res = mockRes(); let nexted = false;
  await auth.authenticate(req, res, () => { nexted = true; });
  assert.equal(nexted, true);
  assert.deepEqual(req.user, { id: 1, role: 'customer' });
});

test('authenticate: blocked user -> 403, deleted user -> 401', async () => {
  for (const [id, code] of [[2, 403], [99, 401]]) {
    const token = auth.signToken({ id, role: 'customer' });
    const res = mockRes(); let nexted = false;
    await auth.authenticate({ headers: { authorization: 'Bearer ' + token } }, res, () => { nexted = true; });
    assert.equal(res.statusCode, code); assert.equal(nexted, false);
  }
});

test('requireRole: wrong role 403, right role passes', () => {
  const guard = auth.requireRole('admin');
  const res = mockRes(); let nexted = false;
  guard({ user: { id: 1, role: 'customer' } }, res, () => { nexted = true; });
  assert.equal(res.statusCode, 403); assert.equal(nexted, false);
  guard({ user: { id: 1, role: 'admin' } }, mockRes(), () => { nexted = true; });
  assert.equal(nexted, true);
});

test('optionalAuth: bad token still proceeds signed-out', async () => {
  const req = { headers: { authorization: 'Bearer garbage' } };
  let nexted = false;
  await auth.optionalAuth(req, mockRes(), () => { nexted = true; });
  assert.equal(nexted, true); assert.equal(req.user, undefined);
});

test('authenticate: DB role wins over token claim (demoted admin token)', async () => {
  const token = auth.signToken({ id: 1, role: 'admin' });
  const req = { headers: { authorization: 'Bearer ' + token } };
  let nexted = false;
  await auth.authenticate(req, mockRes(), () => { nexted = true; });
  assert.equal(nexted, true);
  assert.equal(req.user.role, 'customer');
});

test('authenticate: DB error fails closed for customer too -> 503', async () => {
  const token = auth.signToken({ id: 3, role: 'customer' });
  const res = mockRes(); let nexted = false;
  await auth.authenticate({ headers: { authorization: 'Bearer ' + token } }, res, () => { nexted = true; });
  assert.equal(res.statusCode, 503); assert.equal(nexted, false);
});

test('authenticate + optionalAuth: revoked token_version rejected / guest', async () => {
  const token = auth.signToken({ id: 4, role: 'customer', token_version: 0 });
  const res = mockRes(); let nexted = false;
  await auth.authenticate({ headers: { authorization: 'Bearer ' + token } }, res, () => { nexted = true; });
  assert.equal(res.statusCode, 401); assert.equal(nexted, false);
  const req = { headers: { authorization: 'Bearer ' + token } };
  await auth.optionalAuth(req, mockRes(), () => {});
  assert.equal(req.user, undefined);
});
