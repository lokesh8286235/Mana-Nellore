const { test } = require('node:test');
const assert = require('node:assert');
const { validImageValue } = require('../src/lib/image');

function dataUrl(type, bytes) {
  return 'data:image/' + type + ';base64,' + Buffer.from(bytes).toString('base64');
}
const pad = (head) => Buffer.concat([Buffer.from(head), Buffer.alloc(200)]);

test('accepts https URL and matching jpeg/png/webp data URLs', () => {
  assert.strictEqual(validImageValue('https://res.cloudinary.com/x/y.jpg'),
    'https://res.cloudinary.com/x/y.jpg');
  assert.ok(validImageValue(dataUrl('jpeg', pad([0xff, 0xd8, 0xff, 0xe0]))));
  assert.ok(validImageValue(dataUrl('png', pad([0x89, 0x50, 0x4e, 0x47]))));
  const webp = pad(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]));
  assert.ok(validImageValue(dataUrl('webp', webp)));
  assert.strictEqual(validImageValue(null), null);
  assert.strictEqual(validImageValue(''), null);
});

test('rejects svg, javascript:, http:, mislabelled and oversized payloads', () => {
  const svg = 'data:image/svg+xml;base64,' +
    Buffer.from('<svg onload=alert(1)>').toString('base64');
  assert.strictEqual(validImageValue(svg), undefined);
  assert.strictEqual(validImageValue('javascript:alert(1)'), undefined);
  assert.strictEqual(validImageValue('http://example.com/x.jpg'), undefined);
  assert.strictEqual(validImageValue('https://example.com/"onerror="x'), undefined);
  assert.strictEqual(validImageValue(dataUrl('jpeg', pad(Buffer.from('<html><script>')))), undefined);
  assert.strictEqual(validImageValue(dataUrl('jpeg', pad([0x89, 0x50, 0x4e, 0x47]))), undefined);
  assert.strictEqual(validImageValue(dataUrl('png', pad([0x89, 0x50, 0x4e, 0x47])), 50), undefined);
  assert.strictEqual(validImageValue({ toString: () => 'https://x/y.jpg' }), undefined);
  assert.strictEqual(validImageValue('data:image/png;base64,!!!notbase64!!!'), undefined);
});
