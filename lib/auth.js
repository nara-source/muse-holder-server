// lib/auth.js — Auth Muse Holder v2.0 (Tim Server Muse Holder Railway).
//
// Dua jalur login, satu identitas user:
//   1. Google (UTAMA): POST /auth/google {idToken} -> verifikasi token ke
//      https://oauth2.googleapis.com/tokeninfo (fetch bawaan Node 22/24,
//      tanpa library) + cek aud == GOOGLE_CLIENT_ID + iss Google + exp.
//      User dicari/dibuat keyed by google_sub. ID token Google TIDAK
//      pernah disimpan.
//   2. Lokal (fallback, warisan AgentSphere): register/login PBKDF2 +
//      sessions di store. User Google punya pass_hash NULL — login lokal
//      menolaknya (bukan bug: mereka masuk lewat Google).
//
// JWT server sendiri: HMAC-SHA256, header.payload.signature base64url,
// payload {sub, email, name, iat, exp}, exp default 30 hari, secret dari
// env JWT_SECRET (JANGAN hardcode). verifyJwt menolak token kedaluwarsa,
// signature salah, dan payload cacat.
//
// fetchImpl bisa di-inject (dipakai test dengan mock — test TIDAK pernah
// memanggil Google asli).
'use strict';
const crypto = require('crypto');

const GOOGLE_TOKENINFO_URL = 'https://oauth2.googleapis.com/tokeninfo';

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}
function b64urlDecode(s) {
  return Buffer.from(String(s), 'base64url');
}

// ---- JWT server (HMAC-SHA256, base64url) ----
function signJwt(payload, secret, expiresInSec) {
  if (!secret) throw new Error('JWT_SECRET kosong');
  const now = Math.floor(Date.now() / 1000);
  const body = { ...payload, iat: now, exp: now + (expiresInSec || 30 * 24 * 3600) };
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const data = b64url(JSON.stringify(body));
  const sig = crypto.createHmac('sha256', secret).update(header + '.' + data).digest();
  return header + '.' + data + '.' + b64url(sig);
}

function verifyJwt(token, secret) {
  if (!secret) throw new Error('JWT_SECRET kosong');
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, data, sig] = parts;
  let payload;
  try {
    const h = JSON.parse(b64urlDecode(header).toString('utf8'));
    if (h.alg !== 'HS256') return null;
    payload = JSON.parse(b64urlDecode(data).toString('utf8'));
  } catch (_) {
    return null;
  }
  const expect = crypto.createHmac('sha256', secret).update(header + '.' + data).digest();
  let given;
  try { given = b64urlDecode(sig); } catch (_) { return null; }
  if (given.length !== expect.length || !crypto.timingSafeEqual(given, expect)) return null;
  if (typeof payload.exp !== 'number' || payload.exp * 1000 <= Date.now()) return null;
  if (typeof payload.sub !== 'string' || !payload.sub) return null;
  return payload;
}

// ---- Google ID token ----
// Mengembalikan {sub, email, name, picture} bila valid, atau lempar Error
// berisi pesan 401. fetchImpl default: global fetch (Node 22+).
async function verifyGoogleIdToken(idToken, googleClientId, fetchImpl) {
  const fetchFn = fetchImpl || globalThis.fetch;
  if (!idToken || typeof idToken !== 'string') throw new Error('idToken wajib diisi');
  if (!googleClientId) throw new Error('GOOGLE_CLIENT_ID belum di-set di server');
  if (typeof fetchFn !== 'function') throw new Error('fetch tidak tersedia di runtime ini');
  let res;
  try {
    res = await fetchFn(GOOGLE_TOKENINFO_URL + '?id_token=' + encodeURIComponent(idToken));
  } catch (e) {
    throw new Error('tidak bisa menghubungi Google tokeninfo: ' + e.message);
  }
  let info;
  try { info = await res.json(); } catch (_) { info = null; }
  if (!res.ok || !info) {
    throw new Error('ID token Google tidak valid' + (info && info.error_description ? ': ' + info.error_description : ''));
  }
  if (info.aud !== googleClientId) throw new Error('ID token Google bukan untuk aplikasi ini (aud tidak cocok)');
  if (info.iss !== 'https://accounts.google.com' && info.iss !== 'accounts.google.com') {
    throw new Error('ID token Google issuer tidak dikenal: ' + info.iss);
  }
  const expMs = Number(info.exp) * 1000;
  if (!Number.isFinite(expMs) || expMs <= Date.now()) throw new Error('ID token Google sudah kedaluwarsa');
  if (!info.sub || !info.email) throw new Error('ID token Google tidak membawa sub/email');
  return {
    sub: String(info.sub),
    email: String(info.email).toLowerCase(),
    name: String(info.name || info.email.split('@')[0]),
    picture: info.picture ? String(info.picture) : null,
  };
}

module.exports = { signJwt, verifyJwt, verifyGoogleIdToken, GOOGLE_TOKENINFO_URL };
