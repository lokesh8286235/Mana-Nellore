// Image upload — uploads to Cloudinary for persistent storage.
// Photos survive Railway redeploys.
const express = require('express');
const crypto = require('crypto');
const { ah, authenticate, requireRole } = require('../middleware/auth');

const router = express.Router();

const CLOUD_NAME = process.env.CLOUDINARY_CLOUD_NAME;
const API_KEY = process.env.CLOUDINARY_API_KEY;
const API_SECRET = process.env.CLOUDINARY_API_SECRET;

const ALLOWED_MIME = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};
// Public-delivery folders only (2027-01-01 audit): Cloudinary URLs are
// public to anyone holding the link, so identity/KYC documents must
// NEVER be uploaded here (the old rider app used folder 'rider-docs').
// Rider documents stay as data URLs in Postgres via /api/rider/*, where
// approval scrubbing actually deletes them. Unknown folders are refused
// instead of silently creating new public buckets.
const ALLOWED_FOLDERS = new Set([
  'restaurants', 'menu', 'banner-promotions', 'notifications', 'misc',
]);
const { validImageValue, magicMatches } = require('../lib/image');

// Upload a base64 data URL to Cloudinary, return the secure URL
async function uploadToCloudinary(dataUrl, folder) {
  if (!CLOUD_NAME || !API_KEY || !API_SECRET) {
    throw new Error('Cloudinary not configured');
  }
  if (!/^[a-z0-9_-]+$/i.test(CLOUD_NAME)) throw new Error('Cloudinary not configured');
  const timestamp = Math.floor(Date.now() / 1000);
  const safeFolder = ALLOWED_FOLDERS.has(String(folder || ''))
    ? String(folder) : null;
  if (!safeFolder) {
    const err = new Error('Invalid upload folder');
    err.status = 400;
    throw err;
  }
  // Signature: sha1 of sorted params + api_secret
  const toSign = `folder=mana-nellore/${safeFolder}&timestamp=${timestamp}${API_SECRET}`;
  const signature = crypto.createHash('sha1').update(toSign).digest('hex');

  const form = new URLSearchParams();
  form.append('file', dataUrl);
  form.append('api_key', API_KEY);
  form.append('timestamp', String(timestamp));
  form.append('folder', `mana-nellore/${safeFolder}`);
  form.append('signature', signature);

  const resp = await fetch(`https://api.cloudinary.com/v1_1/${CLOUD_NAME}/image/upload`, {
    method: 'POST',
    body: form,
  });
  const data = await resp.json();
  if (!resp.ok || !data.secure_url) {
    throw new Error(data.error?.message || 'Cloudinary upload failed');
  }
  return data.secure_url;
}

// POST /api/upload/image — { image: "data:image/jpeg;base64,...", folder: "restaurants" }
// Returns { url: "https://res.cloudinary.com/..." }. Requires auth (admin/owner).
router.post(
  '/image',
  authenticate,
  // Role check (2026-12-31): any signed-in customer could upload images
  // to our Cloudinary. Admin/owner/rider are the only real uploaders.
  requireRole('admin', 'restaurant_owner', 'rider'),
  ah(async (req, res) => {
    const { image, folder } = req.body || {};
    if (!image || typeof image !== 'string') {
      return res.status(400).json({ error: 'Missing image data' });
    }

    const match = image.match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/);
    if (!match) {
      return res.status(400).json({ error: 'Invalid image format. Use data:image/jpeg|png|webp;base64,...' });
    }

    const data = Buffer.from(match[2], 'base64');

    // 5MB max
    if (data.length > 5 * 1024 * 1024) {
      return res.status(400).json({ error: 'Image too large (max 5MB)' });
    }
    if (data.length < 100) {
      return res.status(400).json({ error: 'Invalid image data' });
    }

    // Magic bytes must MATCH the declared type (2027-01-01 audit): the
    // old any-of check let e.g. PNG/HTML bytes ride in as image/jpeg.
    if (!magicMatches(match[1], data)) {
      return res.status(400).json({ error: 'File is not a valid image' });
    }
    if (!ALLOWED_FOLDERS.has(String(folder || 'misc'))) {
      return res.status(400).json({ error: 'Invalid upload folder' });
    }

    const url = await uploadToCloudinary(image, folder);
    res.json({ url });
  })
);

// Export for reuse in admin routes
router.uploadToCloudinary = uploadToCloudinary;

module.exports = router;
