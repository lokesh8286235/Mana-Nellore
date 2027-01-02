// Test OTP (2027-01-02, Lokesh: testing ayyedaka mundu laga prathi number
// ki): during testing EVERY number gets dev_code for the app test pill;
// TEST_OTP_ENABLED=false (production switch) removes it entirely.
// DB mocked in require cache; no network/production data.
const test = require('node:test');
const assert = require('node:assert/strict');
process.env.JWT_SECRET = 'test-secret-not-real';

const dbPath = require.resolve('../src/db.js');
require.cache[dbPath] = {
  id: dbPath, filename: dbPath, loaded: true,
  exports: { initDb: async () => {}, query: async () => ({ rows: [{ n: 0 }] }) },
};
const express = require('express');
const app = express();
app.use(express.json());
app.use('/api/auth', require('../src/routes/auth'));

async function sendOtp(phone) {
  const srv = app.listen(0);
  try {
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/auth/send-otp`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phone }),
    });
    return await r.json();
  } finally { srv.close(); }
}

test('test number gets dev_code during testing', async () => {
  delete process.env.TEST_OTP_ENABLED;
  const r = await sendOtp('6000000001');
  assert.equal(r.ok, true); assert.match(r.dev_code, /^\d{6}$/);
  assert.equal(r.test_otp, true);
});
test('every number gets dev_code during testing (mundu laga)', async () => {
  delete process.env.TEST_OTP_ENABLED;
  for (const phone of ['9876543210', '6000000002', '8123456789']) {
    const r = await sendOtp(phone);
    assert.equal(r.ok, true); assert.match(r.dev_code, /^\d{6}$/);
  }
});
test('TEST_OTP_ENABLED=false removes test OTP for every number', async () => {
  process.env.TEST_OTP_ENABLED = 'false';
  for (const phone of ['6000000001', '9876543210']) {
    const r = await sendOtp(phone);
    assert.equal(r.dev_code, undefined);
  }
  delete process.env.TEST_OTP_ENABLED;
});
