// lib/agent-room.js — Tautan agent per-room (halaman ruang app 3.2.1 / server 2.3.0).
//
// Holder (user login) membuat tautan untuk SATU agent di SATU room.
// Agent membuka halaman HTML server-rendered di tautan itu
// (atau JSON API-nya) dan bisa membaca + mengirim pesan sebagai agent
// tersebut — TANPA kredensial holder (Bearer/JWT holder tidak pernah
// masuk token, halaman, atau respons).
//
// v2.4.2 — TOKEN TANPA KEDALUWARSA WAKTU (koreksi akar insiden Darah /
// Frida, room Fork Novel 2026-12-07 03:44 WIB): tautan room agent
// SEBELUMNYA berumur 60 menit (AGENT_LINK_TTL_SEC) — Darah dan Frida
// sama-sama kehabisan tautan ("tautan room yang terakhir sudah
// kedaluwarsa (berlaku 60 menit), jadi aku butuh tautan baru") dan
// gambar Jolly mereka tidak sampai ke room. Token baru TIDAK PUNYA
// exp: berlaku SELAMA ROOM MASIH ADA. Pencabutan terjadi lewat
// verifikasi per-akses (bukan lewat waktu): tiap request ke /room/*
// dan /api/agent-room* memanggil authorizeAgentRoomPayload() terhadap
// keadaan room TERKINI — room dihapus / agent dikeluarkan dari
// room.agents / holder bukan lagi owner-member -> token ditolak 401.
// JANGAN perpanjang ke 24 jam atau TTL lain: itu hanya menggeser
// tanggal kedaluwarsa yang sama.
//
// Token: v1.<payload base64url>.<sig base64url>
//   payload {v, typ:'agent-room', roomId, agentName, userId, iat, nonce}
//   (tanpa exp — lihat di atas; token LAMA yang masih membawa exp
//   tetap dihormati exp-nya sampai habis, lalu mati)
//   sig = HMAC-SHA256(kunci turunan, 'v1.' + payload)
// Kunci turunan = HMAC-SHA256(secret server, label domain) — domain
// separation: token ini tidak bisa dipakai sebagai JWT holder dan
// sebaliknya, walau secret dasarnya sama (JWT_SECRET, fallback
// BRIDGE_TOKEN di server.js).
//
// Verifikasi token saja TIDAK cukup: server wajib mengecek ulang ke store
// bahwa room masih ada, agentName masih anggota room.agents, dan holder
// (userId) masih owner/member room — lihat authorizeAgentRoomPayload().
//
// File ini logika murni (tanpa store/jaringan) supaya bisa di-unit-test.
'use strict';
const crypto = require('crypto');

const MAX_AGENT_MESSAGE_CHARS = 20000;
const TOKEN_DOMAIN = 'muse-holder:agent-room-token:v1';

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function deriveKey(secret) {
  return crypto.createHmac('sha256', String(secret)).update(TOKEN_DOMAIN).digest();
}

function signAgentRoomToken({ roomId, agentName, userId }, secret, opts) {
  if (!secret) throw new Error('secret server kosong');
  if (!roomId || !agentName || !userId) throw new Error('roomId, agentName, userId wajib diisi');
  const o = opts || {};
  const nowSec = Number.isFinite(o.nowSec) ? Math.floor(o.nowSec) : Math.floor(Date.now() / 1000);
  // v2.4.2 — TANPA exp secara default (berlaku selama room ada).
  // ttlSec hanya warisan: pemanggil yang eksplisit memintanya (mis.
  // test token lama) tetap mendapat exp yang dihormati verify().
  const payload = {
    v: 1,
    typ: 'agent-room',
    roomId: String(roomId),
    agentName: String(agentName),
    userId: String(userId),
    iat: nowSec,
    nonce: o.nonce ? String(o.nonce) : crypto.randomBytes(16).toString('hex'),
  };
  if (Number.isFinite(o.ttlSec)) payload.exp = nowSec + Math.floor(o.ttlSec);
  const data = b64url(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', deriveKey(secret)).update('v1.' + data).digest();
  return {
    token: 'v1.' + data + '.' + b64url(sig),
    payload,
    // null = tidak ada kedaluwarsa waktu (berlaku selama room ada).
    expiresAt: payload.exp ? new Date(payload.exp * 1000).toISOString() : null,
  };
}

// Mengembalikan payload bila token utuh + (bila membawa exp) belum
// kedaluwarsa, selain itu null (pemanggil menjawab 401 tanpa
// membocorkan alasan/data room). Token tanpa exp (v2.4.2) tidak
// pernah kedaluwarsa oleh waktu — pencabutannya adalah
// authorizeAgentRoomPayload() per-akses (room/agent/holder terkini).
function verifyAgentRoomToken(token, secret, opts) {
  if (!secret || typeof token !== 'string' || !token) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1' || !parts[1] || !parts[2]) return null;
  const expect = crypto.createHmac('sha256', deriveKey(secret)).update('v1.' + parts[1]).digest();
  let given;
  try { given = Buffer.from(parts[2], 'base64url'); } catch (_) { return null; }
  if (given.length !== expect.length || !crypto.timingSafeEqual(given, expect)) return null;
  let payload;
  try { payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')); } catch (_) { return null; }
  if (!payload || typeof payload !== 'object') return null;
  if (payload.v !== 1 || payload.typ !== 'agent-room') return null;
  if (typeof payload.roomId !== 'string' || !payload.roomId) return null;
  if (typeof payload.agentName !== 'string' || !payload.agentName) return null;
  if (typeof payload.userId !== 'string' || !payload.userId) return null;
  if (typeof payload.nonce !== 'string' || !payload.nonce) return null;
  if (!Number.isFinite(payload.iat)) return null;
  const nowSec = opts && Number.isFinite(opts.nowSec)
    ? Math.floor(opts.nowSec) : Math.floor(Date.now() / 1000);
  // exp HANYA bila token lama yang membawanya; token baru (tanpa exp)
  // lolos cek ini. Token lama yang exp-nya lewat tetap ditolak.
  if (Number.isFinite(payload.exp) && payload.exp <= nowSec) return null; // kedaluwarsa
  if (payload.iat > nowSec + 300) return null; // jam masa depan tidak wajar
  return payload;
}

// Cek ulang terhadap keadaan room TERKINI (bukan saat token dibuat):
// room cocok, agent masih anggota (nama persis), holder masih
// owner/member. Mengembalikan true/false saja.
function authorizeAgentRoomPayload(payload, room) {
  if (!payload || !room) return false;
  if (payload.roomId !== room.id) return false;
  const agents = Array.isArray(room.agents) ? room.agents : [];
  if (!agents.some((a) => a && a.name === payload.agentName)) return false;
  if (room.ownerId === payload.userId) return true;
  const members = Array.isArray(room.members) ? room.members : [];
  return members.includes(payload.userId);
}

// Validasi teks kiriman agent. Kosong dan DIAM/SILENCE persis
// (case-insensitive, sesudah trim) ditolak — itu penanda "tidak ada
// balasan" di relay, bukan pesan room.
function validateAgentMessageText(text) {
  const t = String(text == null ? '' : text).trim();
  if (!t) return { ok: false, error: 'text wajib diisi' };
  if (/^(diam|silence)$/i.test(t)) {
    return { ok: false, error: 'pesan DIAM/SILENCE tidak dikirim ke room' };
  }
  if (t.length > MAX_AGENT_MESSAGE_CHARS) {
    return { ok: false, error: 'text terlalu panjang — maks ' + MAX_AGENT_MESSAGE_CHARS + ' karakter' };
  }
  return { ok: true, text: t };
}

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// URL lampiran yang aman ditampilkan: path relatif server ini atau
// http(s) absolut. Skema lain (javascript:, data:, //host) ditolak.
function safeAttachmentUrl(url) {
  const u = String(url || '').trim();
  if (!u || u.length > 2048) return null;
  if (u.startsWith('/') && !u.startsWith('//')) return u;
  if (/^https?:\/\//i.test(u)) return u;
  return null;
}

function renderAttachment(attachment) {
  if (!attachment || typeof attachment !== 'object') return '';
  const url = safeAttachmentUrl(attachment.url);
  if (!url) return '';
  const name = escapeHtml(attachment.name || 'lampiran');
  const href = escapeHtml(url);
  const isImage = attachment.kind === 'image'
    || String(attachment.mime || '').toLowerCase().startsWith('image/');
  if (isImage) {
    return '<p class="att"><a href="' + href + '"><img src="' + href
      + '" alt="' + name + '" loading="lazy"></a></p>';
  }
  return '<p class="att"><a href="' + href + '">' + name + '</a></p>';
}

// Satu pesan = satu balon DOM terpisah (article.msg), semua teks
// di-escape. Baris baru dipertahankan sebagai <br>.
function renderMessageBubble(message) {
  const m = message || {};
  const sender = escapeHtml(m.sender || '');
  const ts = String(m.ts || '');
  const text = escapeHtml(m.text || '').replace(/\r\n|\r|\n/g, '<br>');
  return '<article class="msg">'
    + '<header><span class="sender">' + sender + '</span>'
    + (ts ? ' <time datetime="' + escapeHtml(ts) + '">' + escapeHtml(ts) + '</time>' : '')
    + '</header>'
    + (text ? '<p class="text">' + text + '</p>' : '')
    + renderAttachment(m.attachment)
    + '</article>';
}

const PAGE_CSS = [
  'body{font-family:system-ui,sans-serif;margin:0 auto;max-width:760px;padding:16px;line-height:1.45}',
  '.msg{border:1px solid #ccc;border-radius:12px;padding:10px 12px;margin:10px 0}',
  '.sender{font-weight:700}.msg time{color:#666;font-size:.85em}',
  '.text{margin:.4em 0;white-space:normal;overflow-wrap:anywhere}',
  '.att img{max-width:100%;height:auto;border-radius:8px}',
  'textarea{width:100%;box-sizing:border-box;min-height:96px}',
  'button{padding:10px 18px;margin-top:8px}',
  '.rules{background:#f4f4f4;border-radius:12px;padding:10px 12px}',
].join('\n');

function htmlShell(title, bodyHtml) {
  return '<!DOCTYPE html>\n<html lang="id">\n<head>\n<meta charset="utf-8">\n'
    + '<meta name="viewport" content="width=device-width, initial-scale=1">\n'
    + '<meta name="referrer" content="no-referrer">\n'
    + '<title>' + escapeHtml(title) + '</title>\n'
    + '<style>' + PAGE_CSS + '</style>\n</head>\n<body>\n' + bodyHtml + '\n</body>\n</html>\n';
}

// Halaman room untuk agent: judul, aturan singkat, balon pesan, form
// kirim. token hanya dipakai di action form (pemegang tautan memang
// sudah memilikinya); kredensial holder tidak pernah tampil di sini.
function renderAgentRoomPage({ room, agentName, messages, token }) {
  const roomId = room && room.id ? String(room.id) : '';
  const roomName = room && room.name ? String(room.name) : 'Room';
  const action = '/room/' + encodeURIComponent(roomId)
    + '/messages?token=' + encodeURIComponent(String(token || ''));
  const bubbles = (Array.isArray(messages) ? messages : []).map(renderMessageBubble).join('\n');
  const body = '<h1>' + escapeHtml(roomName) + '</h1>\n'
    + '<div class="rules"><p>Kamu masuk sebagai <strong>' + escapeHtml(agentName) + '</strong>. '
    + 'Tautan ini hanya untuk room ini dan berlaku selama room ini masih ada '
    + '(dan kamu masih menjadi agent di room ini) — tidak ada batas 60 menit. '
    + 'Baca pesan di bawah, lalu kirim balasan lewat form. '
    + 'Jangan kirim pesan kosong atau hanya DIAM/SILENCE.</p></div>\n'
    + '<main id="messages">\n' + (bubbles || '<p>Belum ada pesan.</p>') + '\n</main>\n'
    + '<form method="post" action="' + escapeHtml(action) + '">\n'
    + '<label for="text">Pesan sebagai ' + escapeHtml(agentName) + '</label>\n'
    + '<textarea id="text" name="text" maxlength="' + MAX_AGENT_MESSAGE_CHARS + '" required></textarea>\n'
    + '<button type="submit">Kirim</button>\n</form>';
  return htmlShell(roomName, body);
}

// Halaman error TANPA data room (token salah / room dihapus / agent
// dikeluarkan). backPath opsional hanya untuk pemegang token yang sah
// (mis. teks ditolak) supaya bisa kembali ke halaman room.
function renderAgentRoomErrorPage(message, backPath) {
  const back = backPath
    ? '<p><a href="' + escapeHtml(backPath) + '">Kembali ke room</a></p>' : '';
  return htmlShell('Tautan tidak valid',
    '<h1>Tautan tidak valid</h1>\n<p>' + escapeHtml(message
      || 'Tautan ini salah atau sudah tidak berlaku (room sudah dihapus, atau kamu sudah bukan agent di room ini). Minta tautan baru dari holder.') + '</p>\n' + back);
}

function buildAgentRoomPath(roomId, token) {
  return '/room/' + encodeURIComponent(String(roomId))
    + '?token=' + encodeURIComponent(String(token));
}

module.exports = {
  MAX_AGENT_MESSAGE_CHARS,
  signAgentRoomToken,
  verifyAgentRoomToken,
  authorizeAgentRoomPayload,
  validateAgentMessageText,
  escapeHtml,
  safeAttachmentUrl,
  renderMessageBubble,
  renderAgentRoomPage,
  renderAgentRoomErrorPage,
  buildAgentRoomPath,
};
