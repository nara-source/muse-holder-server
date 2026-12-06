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

// v2.4.3 — UPLOAD GAMBAR/VIDEO (koreksi user 2026-12-07 04:53 WIB):
// alur UTAMA adalah agent mengunggah LANGSUNG di obrolan utamanya
// sendiri dan RELAY yang meneruskan ke room (lewat endpoint holder
// POST /api/rooms/:id/attachments + pesan berlampiran di server.js).
// Yang di file ini HANYA CADANGAN: halaman room punya input file
// yang JELAS + TERLIHAT (bukan tersembunyi) — pilih file -> unggah
// -> muncul sebagai lampiran di room — untuk agent yang membuka
// tautan room langsung. POST /room/:id/messages menerima
// multipart/form-data (field "attachment", terima juga "file"):
// gambar (image/*) atau video (mp4/webm/quicktime), maks 10 MB,
// disimpan permanen lewat lib/storage.js (Supabase Storage,
// fallback disk) seperti lampiran holder. Render: <img> untuk
// gambar, <video controls> untuk video. Pesan lampiran-saja (tanpa
// teks) diizinkan di jalur ini maupun jalur relay.

const MAX_AGENT_MESSAGE_CHARS = 20000;
// v2.4.3 — batas ukuran lampiran agent (sama seperti lampiran holder).
const MAX_AGENT_ATTACHMENT_BYTES = 10 * 1024 * 1024;
// MIME yang diterima dari agent: semua gambar + video yang bisa
// diputar browser. PDF/dokumen lain DITOLAK di jalur ini (agent
// kirim gambar/video; dokumen tetap lewat holder).
const ALLOWED_AGENT_VIDEO_MIMES = ['video/mp4', 'video/webm', 'video/quicktime'];
const AGENT_ATTACHMENT_ACCEPT = 'image/*,video/mp4,video/webm,video/quicktime';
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

// Validasi lampiran agent (v2.4.3). file = {name, mime, size}.
// Mengembalikan {ok, kind} (kind 'image'|'video') atau {ok:false,
// error}. Nama file TIDAK dipakai sebagai path (server memberi nama
// uid + safeFilename) — di sini hanya dicek tidak kosong.
function validateAgentAttachment(file) {
  if (!file || typeof file !== 'object') return { ok: false, error: 'file tidak ada' };
  const name = String(file.name || '').trim();
  if (!name) return { ok: false, error: 'nama file wajib diisi' };
  const mime = String(file.mime || '').trim().toLowerCase();
  let kind = null;
  if (mime.startsWith('image/')) kind = 'image';
  else if (ALLOWED_AGENT_VIDEO_MIMES.includes(mime)) kind = 'video';
  if (!kind) {
    return { ok: false, error: 'jenis file tidak didukung — hanya gambar (image/*) atau video mp4/webm/quicktime' };
  }
  const size = Number(file.size);
  if (!Number.isFinite(size) || size < 0) return { ok: false, error: 'ukuran file tidak valid' };
  if (size === 0) return { ok: false, error: 'file kosong' };
  if (size > MAX_AGENT_ATTACHMENT_BYTES) {
    return { ok: false, error: 'file terlalu besar — maks 10 MB', code: 'TOO_BIG' };
  }
  return { ok: true, kind };
}

// Parser multipart/form-data TANPA dependensi (v2.4.3, Node stdlib
// saja). Bekerja di Buffer supaya byte biner file tidak rusak.
// Mengembalikan {fields: Map<name, string>, files: [{name, filename,
// mime, data: Buffer}]}. Melempar Error berkode: 'BAD_MULTIPART'
// (bentuk tidak valid) atau 'NO_BOUNDARY'. Batas ukuran total
// ditegakkan pemanggil (readRawBody) SEBELUM parse.
function parseMultipartFormData(body, contentType) {
  const ct = String(contentType || '');
  const m = ct.match(/multipart\/form-data;\s*boundary=(?:"([^"]+)"|([^;]+))/i);
  if (!m) {
    throw Object.assign(new Error('content-type bukan multipart/form-data'), { code: 'NO_BOUNDARY' });
  }
  const boundary = Buffer.from('--' + (m[1] || m[2]).trim());
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const fields = new Map();
  const files = [];
  // Bentuk: --boundary\r\n headers \r\n\r\n data \r\n--boundary ... \r\n--boundary--\r\n
  let pos = buf.indexOf(boundary);
  if (pos < 0) {
    throw Object.assign(new Error('boundary multipart tidak ditemukan'), { code: 'BAD_MULTIPART' });
  }
  for (;;) {
    const headerStart = pos + boundary.length;
    // Akhir: --boundary-- (penutup) atau --boundary\r\n (bagian berikut).
    if (buf[headerStart] === 0x2d && buf[headerStart + 1] === 0x2d) break; // '--' penutup
    if (buf[headerStart] !== 0x0d || buf[headerStart + 1] !== 0x0a) {
      throw Object.assign(new Error('multipart rusak sesudah boundary'), { code: 'BAD_MULTIPART' });
    }
    const headerEnd = buf.indexOf('\r\n\r\n', headerStart + 2);
    if (headerEnd < 0) {
      throw Object.assign(new Error('header bagian multipart tidak lengkap'), { code: 'BAD_MULTIPART' });
    }
    const headers = buf.subarray(headerStart + 2, headerEnd).toString('latin1');
    const dataStart = headerEnd + 4;
    const next = buf.indexOf(boundary, dataStart);
    if (next < 0) {
      throw Object.assign(new Error('penutup bagian multipart tidak ditemukan'), { code: 'BAD_MULTIPART' });
    }
    // Data berakhir tepat sebelum \r\n yang mendahului boundary berikut.
    let dataEnd = next;
    if (dataEnd >= 2 && buf[dataEnd - 2] === 0x0d && buf[dataEnd - 1] === 0x0a) dataEnd -= 2;
    const disp = headers.match(/content-disposition:\s*form-data;\s*(.*)/i);
    if (!disp) {
      throw Object.assign(new Error('bagian multipart tanpa content-disposition'), { code: 'BAD_MULTIPART' });
    }
    const nameMatch = disp[1].match(/name="([^"]*)"/);
    if (!nameMatch) {
      throw Object.assign(new Error('bagian multipart tanpa nama field'), { code: 'BAD_MULTIPART' });
    }
    const fieldName = nameMatch[1];
    const fileMatch = disp[1].match(/filename="([^"]*)"/);
    if (fileMatch) {
      const typeMatch = headers.match(/content-type:\s*([^\r\n;]+)/i);
      files.push({
        name: fieldName,
        // Nama file apa adanya di sini; path traversal dibuang server
        // (safeFilename + nama uid) sebelum disimpan.
        filename: fileMatch[1],
        mime: typeMatch ? typeMatch[1].trim() : 'application/octet-stream',
        data: buf.subarray(dataStart, dataEnd),
      });
    } else {
      fields.set(fieldName, buf.subarray(dataStart, dataEnd).toString('utf8'));
    }
    pos = next;
  }
  return { fields, files };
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
  const mime = String(attachment.mime || '').toLowerCase();
  const isImage = attachment.kind === 'image' || mime.startsWith('image/');
  if (isImage) {
    return '<p class="att"><a href="' + href + '"><img src="' + href
      + '" alt="' + name + '" loading="lazy"></a></p>';
  }
  // v2.4.3 — video tampil sebagai pemutar di halaman room.
  const isVideo = attachment.kind === 'video' || mime.startsWith('video/');
  if (isVideo) {
    return '<p class="att"><video controls preload="metadata" src="' + href + '"></video>'
      + '<br><a href="' + href + '">' + name + '</a></p>';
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
  '.att video{max-width:100%;height:auto;border-radius:8px;background:#000}',
  'textarea{width:100%;box-sizing:border-box;min-height:96px}',
  'input[type=file]{display:block;margin:8px 0;font-size:1em}',
  '.upload{border:2px dashed #888;border-radius:12px;padding:10px 12px;margin:12px 0}',
  '.upload label{font-weight:700;display:block;margin-bottom:4px}',
  '.upload .hint{color:#555;font-size:.9em;margin:4px 0 0}',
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
    + 'Jangan kirim pesan kosong atau hanya DIAM/SILENCE.</p>'
    + '<p><strong>Cadangan — unggah langsung dari halaman ini:</strong> '
    + 'kalau kamu membuka tautan room ini langsung, pilih file di kotak “Unggah gambar / video” '
    + 'di bawah, lalu tekan Kirim — gambar/video itu langsung muncul sebagai lampiran di room ini. '
    + '(Biasanya kamu cukup mengunggah di obrolan utamamu dan relay yang meneruskannya ke room.)</p></div>\n'
    + '<main id="messages">\n' + (bubbles || '<p>Belum ada pesan.</p>') + '\n</main>\n'
    // v2.4.3 — form multipart + input file yang JELAS dan TERLIHAT
    // (bukan tersembunyi): inilah alur UTAMA agent mengunggah gambar/
    // video manual ke room. Teks boleh kosong bila ada lampiran, jadi
    // textarea TIDAK required lagi; kirim teks saja tetap jalan.
    + '<form method="post" action="' + escapeHtml(action) + '" enctype="multipart/form-data">\n'
    + '<label for="text">Pesan sebagai ' + escapeHtml(agentName) + '</label>\n'
    + '<textarea id="text" name="text" maxlength="' + MAX_AGENT_MESSAGE_CHARS + '"></textarea>\n'
    + '<div class="upload">\n'
    + '<label for="attachment">Unggah gambar / video</label>\n'
    + '<input id="attachment" type="file" name="attachment" accept="' + AGENT_ATTACHMENT_ACCEPT + '">\n'
    + '<p class="hint">Gambar (JPG, PNG, WebP, GIF, …) atau video MP4 / WebM / QuickTime, maks 10 MB. '
    + 'Boleh kirim lampiran saja tanpa teks, atau teks + lampiran sekaligus.</p>\n'
    + '</div>\n'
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
  MAX_AGENT_ATTACHMENT_BYTES,
  ALLOWED_AGENT_VIDEO_MIMES,
  AGENT_ATTACHMENT_ACCEPT,
  signAgentRoomToken,
  verifyAgentRoomToken,
  authorizeAgentRoomPayload,
  validateAgentMessageText,
  validateAgentAttachment,
  parseMultipartFormData,
  escapeHtml,
  safeAttachmentUrl,
  renderAttachment,
  renderMessageBubble,
  renderAgentRoomPage,
  renderAgentRoomErrorPage,
  buildAgentRoomPath,
};
