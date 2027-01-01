// Shared image-field validation (2027-01-01 web-vulns audit).
// One rule everywhere a photo/image value is stored or uploaded:
//   - an https URL (no whitespace/quotes/angle brackets, <=2000 chars), or
//   - a data:image/(jpeg|png|webp);base64 URL whose decoded magic bytes
//     MATCH the declared type, within the caller's length cap.
// This rejects data:image/svg+xml (script-bearing), javascript:/http:
// URLs, and mislabelled payloads (e.g. HTML declared as jpeg) that the
// old startsWith('data:image/') / startsWith('http') checks accepted.
const DATA_RE = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/;
const HTTPS_RE = /^https:\/\/[^\s"'<>]{1,2000}$/;

function magicMatches(type, buf) {
  if (!buf || buf.length < 12) return false;
  if (type === 'jpeg') return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (type === 'png') {
    return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  }
  if (type === 'webp') {
    return buf.slice(0, 4).toString('ascii') === 'RIFF' &&
      buf.slice(8, 12).toString('ascii') === 'WEBP';
  }
  return false;
}

// Returns the value to store (string), null for absent/empty, or
// undefined when invalid. maxLen caps the whole data-URL string.
function validImageValue(v, maxLen) {
  if (v == null || v === '') return null;
  if (typeof v !== 'string') return undefined;
  const cap = maxLen || 2000000;
  if (HTTPS_RE.test(v)) return v;
  if (v.length > cap) return undefined;
  const m = v.match(DATA_RE);
  if (!m) return undefined;
  let buf;
  try { buf = Buffer.from(m[2], 'base64'); } catch (e) { return undefined; }
  if (buf.length < 100 || !magicMatches(m[1], buf)) return undefined;
  return v;
}

// Throwing variant for validators that already throw 400s.
function checkImageValue(v, maxLen, message) {
  const out = validImageValue(v, maxLen);
  if (out === undefined) {
    const err = new Error(message || 'Photo must be a jpeg/png/webp image or an https URL.');
    err.status = 400;
    throw err;
  }
  return out;
}

module.exports = { validImageValue, checkImageValue, magicMatches, DATA_RE };
