// Verifikasi ID token "Sign in with Google" (Google Identity Services) tanpa pustaka tambahan:
// tanda tangan RS256 diperiksa dengan kunci publik Google (JWKS), lalu aud, iss, dan masa berlaku token.
// Aktif bila MC_GOOGLE_CLIENT_ID diisi (OAuth Client ID tipe "Web application" dari Google Cloud Console).
const crypto = require('node:crypto');

const JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const ISSUERS = ['accounts.google.com', 'https://accounts.google.com'];
let cache = { keys: null, until: 0 };

const clientId = () => String(process.env.MC_GOOGLE_CLIENT_ID || '').trim();

async function keys(force = false) {
  if (!force && cache.keys && Date.now() < cache.until) return cache.keys;
  const res = await fetch(JWKS_URL);
  if (!res.ok) throw new Error('Kunci publik Google tidak dapat diambil. Coba lagi.');
  const maxAge = Number((/max-age=(\d+)/.exec(res.headers.get('cache-control') || '') || [])[1]) || 3600;
  const data = await res.json();
  cache = { keys: Object.fromEntries(data.keys.map((k) => [k.kid, crypto.createPublicKey({ key: k, format: 'jwk' })])), until: Date.now() + maxAge * 1000 };
  return cache.keys;
}

const b64json = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));

async function verifyIdToken(token, { now = Date.now(), getKeys = keys } = {}) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('Token Google tidak valid.');
  const header = b64json(parts[0]); const payload = b64json(parts[1]);
  if (header.alg !== 'RS256' || !header.kid) throw new Error('Token Google tidak valid.');
  let key = (await getKeys())[header.kid];
  if (!key) key = (await getKeys(true))[header.kid]; // kunci Google berotasi
  if (!key) throw new Error('Token Google tidak dikenali.');
  const ok = crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], 'base64url'));
  if (!ok) throw new Error('Tanda tangan token Google tidak valid.');
  if (!clientId() || payload.aud !== clientId()) throw new Error('Token Google bukan untuk aplikasi ini.');
  if (!ISSUERS.includes(payload.iss)) throw new Error('Penerbit token Google tidak valid.');
  if (!payload.exp || payload.exp * 1000 < now - 60000) throw new Error('Token Google sudah kedaluwarsa. Coba lagi.');
  if (!payload.sub || !payload.email) throw new Error('Token Google tidak memuat identitas akun.');
  return { sub: String(payload.sub), email: String(payload.email), email_verified: payload.email_verified === true || payload.email_verified === 'true', name: payload.name || '', picture: payload.picture || null };
}

module.exports = { clientId, verifyIdToken, _setKeysForTest: (k) => { cache = { keys: k, until: Date.now() + 3600000 }; } };
