// Muse Holder Server v2.0 — backend (Tim Server Muse Holder Railway)
// Standby agent 24/7 di Railway (compute saja) + data di Supabase Postgres.
// Diadaptasi dari AgentSphere server.js (755 baris, Node stdlib).
//
// Node.js stdlib saja (tanpa npm install, tanpa dependensi).
// Data: lewat store interface (store/index.js) —
//   * supabase (UTAMA): Supabase Postgres project BARU khusus Holder,
//     via REST PostgREST (fetch Node 22, tanpa psql, tanpa driver pg).
//   * json (fallback/dev): data/data.json (atomic write).
// Pilihan store lewat env HOLDER_STORE=supabase|json (default: supabase
// bila SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY ada, kalau tidak json).
//
// Auth BARU (v2.0):
//   * Google: POST /auth/google {idToken} -> verifikasi ke Google tokeninfo
//     (lib/auth.js), user keyed by google_sub, JWT server sendiri
//     (HMAC-SHA256, exp 30 hari, secret JWT_SECRET env).
//   * Lokal (fallback warisan AgentSphere): register/login PBKDF2 + sessions.
//     User Google punya pass_hash NULL — login lokal menolaknya.
//   * Semua /api/* menerima Bearer JWT server ATAU token sesi lokal.
//   * GET /auth/me (Bearer JWT) -> user {id, name, email, picture}.
//   * POST/GET /api/sync (Bearer JWT): upsert + pulihkan akun Muse, rooms,
//     messages milik user itu. TIDAK PERNAH terima/simpan password Muse,
//     token Google, atau cookie (lib/sync.js membuang field itu).
//   * POST /api/rooms/join {code}: gabung room lewat kode XXXX-XXXX.
//
// Agents: satu ruangan menampung MAKSIMAL 10 agent (HOLDER_MAX_AGENTS).
// Jalankan:  PORT=8080 node server.js   (default port 8080, bind 0.0.0.0 —
// Railway butuh 0.0.0.0, bukan 127.0.0.1)
// Bridge token: env HOLDER_BRIDGE_TOKEN, bila kosong dibuat random &
// disimpan di data/.bridge-token (0600). JANGAN tampilkan token di UI/log.
// Server ini TIDAK PERNAH memanggil ForgeBase (produk yang dijual) dan
// TIDAK PERNAH memakai project Supabase lama (Nara/CMS).
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createStore } = require('./store');
const { signJwt, verifyJwt, verifyGoogleIdToken } = require('./lib/auth');
const { sanitizeSyncPayload, mergeSync } = require('./lib/sync');
// v2.8 — template prompt relay sebagai DATA (bukan string di APK):
// dibaca dari prompt-template.json, disajikan publik.
const { loadPromptTemplate } = require('./lib/prompt-template');
// v2.4.2 — lampiran permanen di Supabase Storage (bukan disk Railway):
// lib/storage.js (upload / hapus-per-room / klasifikasi URL).
const {
  createAttachmentStorage, classifyAttachmentUrl,
} = require('./lib/storage');
// halaman ruang app 3.2.1 / server 2.3.0 — tautan agent per-room (tanpa
// kedaluwarsa waktu sejak v2.4.2): holder membuat tautan untuk satu
// agent; agent membaca/mengirim pesan lewat halaman HTML /room/:id
// atau JSON /api/agent-room, tanpa kredensial holder. Logika
// token/render murni di lib/agent-room.js. v2.4.3: halaman room juga
// bisa mengunggah gambar/video (CADANGAN — alur utama adalah agent
// upload di obrolan utamanya dan relay meneruskan ke room lewat
// /api/rooms/:id/attachments + pesan berlampiran).
const {
  signAgentRoomToken, verifyAgentRoomToken, authorizeAgentRoomPayload,
  validateAgentMessageText, validateAgentAttachment, parseMultipartFormData,
  MAX_AGENT_ATTACHMENT_BYTES, renderAgentRoomPage, renderAgentRoomErrorPage,
  buildAgentRoomPath,
} = require('./lib/agent-room');
// v2.4.3 — saring teks teknis bocor (jaring pengaman server;
// penyaring utama tetap relay/app) — lib/message-policy.js.
const { stripTechnicalMessageLines } = require('./lib/message-policy');

const PORT = parseInt(process.env.PORT || '8080', 10);
const HOST = process.env.HOST || '0.0.0.0';
const DIR = __dirname;
const DATA_DIR = path.join(DIR, 'data');
const KB_DIR = path.join(DATA_DIR, 'kb');
// v2.6 — lampiran room (gambar + file): disimpan di disk server
// (pola yang sama seperti KB docs di atas), disajikan lewat URL
// /api/rooms/:id/attachments/<file> yang berisi uid acak.
const ATTACH_DIR = path.join(DATA_DIR, 'attachments');
// v2.4.2 — storage lampiran permanen (Supabase Storage, bucket
// publik `room-attachments` / env HOLDER_ATTACHMENT_BUCKET). Bila
// SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY kosong, storage tidak
// terkonfigurasi dan upload jatuh ke disk lama (fallback v2.6).
const attachmentStorage = createAttachmentStorage();
const BRIDGE_TOKEN_FILE = path.join(DATA_DIR, '.bridge-token');
const VERSION = '2.4.5';

const JWT_SECRET = process.env.JWT_SECRET || '';
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const JWT_EXPIRES_SEC = parseInt(process.env.JWT_EXPIRES_SEC || String(30 * 24 * 3600), 10);

const STATUSES = ['TODO', 'IN_PROGRESS', 'DONE', 'BLOCKED', 'WAITING_FOR_OTHER'];
const MAX_KB_BYTES = 200 * 1024;
// v2.6 — batas ukuran lampiran room: 10 MB (aplikasi + server
// menolak yang lebih besar dengan pesan yang jelas).
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

// ---- agents per ruangan (keputusan user: maks 10 agent per room) ----
const MAX_AGENTS_PER_ROOM = (() => {
  const n = parseInt(process.env.HOLDER_MAX_AGENTS || '10', 10);
  return Number.isFinite(n) && n >= 1 ? n : 10;
})();
const AGENT_KINDS = ['muse', 'human', 'custom'];
function defaultAgents() {
  return [{ id: uid('agent'), name: 'Muse', role: 'Koordinator — agen utama', kind: 'muse' }];
}
function normalizeAgentInput(a) {
  const name = String((a && a.name) || '').trim();
  if (!name) throw new Error('nama agent wajib diisi');
  let kind = String((a && a.kind) || '').trim().toLowerCase();
  if (name === 'Muse') kind = 'muse';
  if (!kind) kind = 'custom';
  if (!AGENT_KINDS.includes(kind)) throw new Error('kind agent tidak dikenal: ' + AGENT_KINDS.join(', '));
  return { name, role: String((a && a.role) || ''), kind };
}
function buildAgents(input) {
  if (input === undefined || input === null) return defaultAgents();
  if (!Array.isArray(input)) throw new Error('agents harus array');
  if (input.length === 0) return defaultAgents();
  if (input.length > MAX_AGENTS_PER_ROOM) {
    throw new Error('maksimal ' + MAX_AGENTS_PER_ROOM + ' agent per ruangan');
  }
  const seen = new Set();
  let museCount = 0;
  const agents = input.map((a) => {
    const n = normalizeAgentInput(a);
    const key = n.name.toLowerCase();
    if (seen.has(key)) throw new Error('nama agent harus unik per ruangan: ' + n.name);
    seen.add(key);
    if (n.kind === 'muse') museCount += 1;
    return { id: uid('agent'), ...n };
  });
  if (museCount > 1) throw new Error('hanya boleh ada 1 agent kind=muse (Muse) per ruangan');
  return agents;
}
function agentNames(room) {
  return (room.agents || []).map((a) => a.name);
}
// Moderator utama room: nama agent di room itu, atau null (slot kosong —
// default). Ketua proyek memilih satu akun Muse-nya jadi moderator;
// akun itu tetap memegang tugas moderator (koordinasi), agent lain
// tetap agent biasa. Validasi: kalau diisi harus sama dengan salah satu
// nama agent di room, kalau tidak -> throw (pemanggil jadi 400).
function normalizeModerator(input, agents) {
  if (input === undefined || input === null) return null;
  const name = String(input).trim();
  if (!name) return null;
  const names = (agents || []).map((a) => a.name);
  if (!names.includes(name)) {
    throw new Error('moderator harus salah satu agent di ruangan ini (' + (names.join(', ') || '(belum ada agent)') + ')');
  }
  return name;
}
function claimOwnerError(room, owner, loginName) {
  if (!owner) return 'owner wajib diisi';
  if (agentNames(room).includes(owner)) return null;
  if (loginName && owner === loginName) return null;
  return 'owner harus nama agent di ruangan ini (' + (agentNames(room).join(', ') || '(belum ada agent)') + ')' +
    (loginName ? ' atau namamu sendiri (' + loginName + ')' : '');
}

// ---- kode room XXXX-XXXX (join-by-code) ----
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // tanpa 0/O/1/I (mudah salah baca)
function genRoomCode() {
  let s = '';
  for (let i = 0; i < 8; i++) {
    if (i === 4) s += '-';
    s += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
  }
  return s;
}
async function genUniqueRoomCode() {
  for (let i = 0; i < 20; i++) {
    const code = genRoomCode();
    if (!(await store.findRoomByCode(code))) return code;
  }
  throw new Error('gagal membuat kode room unik');
}

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(KB_DIR, { recursive: true });

const store = createStore();

// ---- bridge token (jangan pernah di-log nilainya) ----
function loadBridgeToken() {
  if (process.env.HOLDER_BRIDGE_TOKEN) return process.env.HOLDER_BRIDGE_TOKEN;
  try {
    const t = fs.readFileSync(BRIDGE_TOKEN_FILE, 'utf8').trim();
    if (t) return t;
  } catch (_) { /* belum ada */ }
  const t = crypto.randomBytes(24).toString('hex');
  try { fs.writeFileSync(BRIDGE_TOKEN_FILE, t + '\n', { mode: 0o600 }); } catch (_) { /* tetap dipakai di memori */ }
  return t;
}
const BRIDGE_TOKEN = loadBridgeToken();

// ---- helpers umum ----
function uid(prefix) {
  return prefix + '_' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
}
function nowIso() { return new Date().toISOString(); }
function hashPassword(password, salt) {
  return crypto.pbkdf2Sync(password, salt, 100000, 32, 'sha256').toString('hex');
}

// ---- broadcast SSE ----
const sseClients = new Map(); // roomId -> Set<res>
const bridgeSseClients = new Set(); // klien GET /api/bridge/events (worker koordinator)
function broadcast(roomId, event) {
  const payload = JSON.stringify(event);
  for (const res of (sseClients.get(roomId) || [])) {
    try { res.write(`data: ${payload}\n\n`); } catch (_) { /* putus */ }
  }
  // Teruskan ke worker koordinator juga (SSE instan): event selalu membawa
  // roomId di level atas supaya worker tahu room mana yang berubah tanpa
  // mengurai isi message/task.
  if (bridgeSseClients.size > 0) {
    const bridgePayload = JSON.stringify({ ...event, roomId });
    for (const res of bridgeSseClients) {
      try { res.write(`data: ${bridgePayload}\n\n`); } catch (_) { /* putus */ }
    }
  }
}
async function sysMsg(roomId, text) {
  const m = { id: uid('msg'), roomId, sender: 'Muse Holder', text, ts: nowIso(), kind: 'system' };
  return store.createMessage(m);
}

// ---- HTTP helpers ----
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
function readBody(req, maxBytes) {
  const limit = maxBytes || 1e6;
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > limit) { req.destroy(); reject(new Error('body terlalu besar')); } });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch (e) { reject(new Error('body bukan JSON valid')); }
    });
    req.on('error', reject);
  });
}
// v2.6 — baca bodi MENTAH (byte file lampiran, bukan JSON). Batas
// keras MAX_ATTACHMENT_BYTES; lebih dari itu -> 413 di pemanggil.
function readRawBody(req, maxBytes) {
  const limit = maxBytes || MAX_ATTACHMENT_BYTES;
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { tooBig = true; return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (tooBig) return reject(Object.assign(new Error('file terlalu besar'), { code: 'TOO_BIG' }));
      resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}
function bearerToken(req) {
  const h = req.headers['authorization'] || '';
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}
// Auth: JWT server dulu (Google), lalu sesi lokal (PBKDF2). Keduanya
// mengembalikan user yang sama bentuknya.
async function authUser(req) {
  const token = bearerToken(req);
  if (!token) return null;
  if (JWT_SECRET) {
    const payload = verifyJwt(token, JWT_SECRET);
    if (payload) {
      const u = await store.findUserById(payload.sub);
      if (u) return u;
    }
  }
  const s = await store.findSession(token);
  if (!s) return null;
  return store.findUserById(s.userId);
}
function publicUser(u) {
  return u ? {
    id: u.id, name: u.name, email: u.email,
    picture: u.avatarUrl || null, authProvider: u.authProvider || 'local',
  } : null;
}
function issueJwt(u) {
  return signJwt({ sub: u.id, email: u.email, name: u.name }, JWT_SECRET, JWT_EXPIRES_SEC);
}
function bridgeOk(req) {
  return req.headers['x-muse-bridge-token'] === BRIDGE_TOKEN;
}

// ---- tautan agent per-room (halaman ruang) ----
// Secret token tautan: JWT_SECRET, fallback BRIDGE_TOKEN (selalu ada:
// env HOLDER_BRIDGE_TOKEN atau file data/.bridge-token). Domain
// separation di lib/agent-room.js membuat token ini tidak bisa dipakai
// sebagai JWT holder / bridge token dan sebaliknya.
function agentLinkSecret() {
  return JWT_SECRET || BRIDGE_TOKEN;
}
function sendHtml(res, code, html) {
  res.writeHead(code, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    // Token ada di URL: jangan cache, jangan bocorkan lewat Referer.
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; img-src 'self' https:; media-src 'self' https:; "
      + "style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  });
  res.end(html);
}
// Origin publik untuk URL absolut tautan: hormati x-forwarded-proto/host
// (Railway) tapi validasi ketat — hanya http/https + host berbentuk
// hostname[:port] / [ipv6][:port], tanpa userinfo/path/spasi.
function requestOrigin(req) {
  const first = (v) => String(v || '').split(',')[0].trim();
  let proto = first(req.headers['x-forwarded-proto']).toLowerCase();
  if (proto !== 'http' && proto !== 'https') {
    proto = req.socket && req.socket.encrypted ? 'https' : 'http';
  }
  const hostOk = (h) => /^[A-Za-z0-9.\-]+(:\d{1,5})?$/.test(h)
    || /^\[[0-9A-Fa-f:]+\](:\d{1,5})?$/.test(h);
  let host = first(req.headers['x-forwarded-host']);
  if (!hostOk(host)) host = first(req.headers.host);
  if (!hostOk(host)) host = 'localhost:' + PORT;
  return proto + '://' + host;
}
function agentRoomTokenFrom(req, url) {
  const header = req.headers['x-agent-room-token'];
  if (typeof header === 'string' && header.trim()) return header.trim();
  return url.searchParams.get('token') || '';
}
// Verifikasi token + cek ulang keadaan room terkini. Mengembalikan
// {payload, room} atau null (pemanggil menjawab 401 tanpa data room).
async function resolveAgentRoom(req, url, expectedRoomId) {
  const payload = verifyAgentRoomToken(agentRoomTokenFrom(req, url), agentLinkSecret());
  if (!payload) return null;
  if (expectedRoomId !== undefined && payload.roomId !== expectedRoomId) return null;
  const room = await store.findRoom(payload.roomId);
  if (!authorizeAgentRoomPayload(payload, room)) return null;
  return { payload, room };
}
// v2.4.3 — handler gabungan kirim pesan agent, dipakai JSON API
// /api/agent-room/messages DAN form HTML /room/:id/messages (cadangan).
// Bodi boleh JSON {text}, urlencoded, atau multipart/form-data
// (field text opsional + file "attachment", terima juga "file").
// Bila klien minta JSON (Accept: application/json) atau rutenya JSON
// API -> balas JSON {ok, message} (201); bila tidak -> 303 kembali
// ke halaman room. Token dibaca resolveAgentRoom (query ?token= atau
// header X-Agent-Room-Token) SEBELUM handler ini dipanggil.
async function handleAgentRoomMessagePost(req, res, url, ctx, roomId, wantsJson) {
  const token = agentRoomTokenFrom(req, url);
  const backPath = buildAgentRoomPath(roomId, token);
  const fail = (code, message) => {
    if (wantsJson) return sendJson(res, code, { ok: false, error: message });
    return sendHtml(res, code, renderAgentRoomErrorPage(message, backPath));
  };
  const contentType = String(req.headers['content-type'] || '');
  let raw;
  try {
    raw = await readRawBody(req, MAX_AGENT_ATTACHMENT_BYTES + 128 * 1024);
  } catch (e) {
    if (e.code === 'TOO_BIG') return fail(413, 'file terlalu besar — maks 10 MB');
    throw e;
  }
  let text = '';
  let file = null;
  try {
    if (/multipart\/form-data/i.test(contentType)) {
      const parsed = parseMultipartFormData(raw, contentType);
      text = parsed.fields.get('text') || '';
      // Field file bernama "attachment" (terima juga "file"); bila
      // dua-duanya ada, "attachment" menang.
      file = parsed.files.find((f) => f.name === 'attachment')
        || parsed.files.find((f) => f.name === 'file') || null;
      // Browser mengirim bagian file dengan filename="" bila tidak
      // memilih file — itu berarti tidak ada file, bukan file kosong.
      if (file && !String(file.filename || '').trim()) file = null;
    } else if (/application\/json/i.test(contentType)) {
      if (raw.length) {
        let b;
        try { b = JSON.parse(raw.toString('utf8')); } catch (_) {
          return fail(400, 'body bukan JSON valid');
        }
        text = b.text;
      }
    } else {
      const form = new URLSearchParams(raw.toString('utf8'));
      text = form.get('text');
    }
  } catch (e) {
    if (e.code === 'BAD_MULTIPART' || e.code === 'NO_BOUNDARY') {
      return fail(400, 'multipart tidak valid: ' + e.message);
    }
    throw e;
  }
  let attachment = null;
  if (file) {
    const v = validateAgentAttachment({ name: file.filename, mime: file.mime, size: file.data.length });
    if (!v.ok) return fail(v.code === 'TOO_BIG' ? 413 : 400, v.error);
    try {
      const stored = await storeRoomAttachment(roomId, file.filename, file.data, file.mime);
      attachment = stored.attachment;
    } catch (e) {
      console.error('[agent-room] simpan lampiran gagal:', e.message);
      return fail(500, 'gagal menyimpan lampiran');
    }
  }
  const out = await createAgentRoomMessage(ctx.payload, text, attachment);
  if (out.error) return fail(400, out.error);
  if (wantsJson) return sendJson(res, 201, { ok: true, message: out.message });
  res.writeHead(303, {
    Location: backPath,
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
  });
  return res.end();
}
// Kirim pesan sebagai agent dari token (sender body SELALU diabaikan).
// Mengembalikan {message} atau {error} untuk teks/lampiran yang ditolak.
// v2.4.3 — attachment opsional (sudah tervalidasi + tersimpan):
// teks boleh kosong BILA ada lampiran (kirim gambar/video saja);
// teks yang ada tetap divalidasi (DIAM/SILENCE tetap ditolak).
async function createAgentRoomMessage(payload, rawText, attachment) {
  const hasAttachment = Boolean(attachment);
  // v2.4.3 — buang dulu baris teknis bocor ("(Darah memberi like)")
  // sebelum validasi: balasan yang isinya HANYA catatan teknis tidak
  // boleh masuk room sebagai pesan.
  const cleaned = stripTechnicalMessageLines(rawText);
  if (!cleaned && !hasAttachment) {
    const hadText = String(rawText == null ? '' : rawText).trim();
    if (hadText) return { error: 'pesan hanya berisi teks teknis/sistem — tidak dikirim' };
  }
  const text = cleaned;
  if (hasAttachment && !text) {
    // Lampiran saja, tanpa teks — sah (mis. agent kirim gambar/video
    // tanpa caption; relay juga meneruskan pesan lampiran-saja).
  } else {
    const v = validateAgentMessageText(text);
    if (!v.ok) return { error: v.error };
  }
  const msg = {
    id: uid('msg'), roomId: payload.roomId, sender: payload.agentName,
    text, ts: nowIso(), kind: 'chat', attachment: attachment || null,
  };
  const stored = await store.createMessage(msg);
  const message = stored || msg;
  broadcast(payload.roomId, { type: 'message', message });
  return { message };
}
// v2.4.5 — tebak MIME gambar/video dari magic bytes isi file
// (bukan dari header X-Mime-Type yang dikirim app — header bisa
// salah). AKAR "gambar dilabeli video" 2026-12-07 06:03 WIB: app
// lama menebak semua file ftyp jadi video/mp4 (tanpa cek brand) dan
// header yang salah menang atas isi file. Server di sini adalah
// pemeriksa terakhir: bila isi terbukti gambar/video, MIME + kind
// yang disimpan mengikuti ISI, bukan klaim pengirim. AVIF/HEIC
// (ftyp) adalah gambar, bukan video. Brand tak dikenal -> null.
function sniffMediaMime(buf) {
  if (!Buffer.isBuffer(buf)) return null;
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 &&
      buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 &&
      buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 6 && buf[0] === 0x47 && buf[1] === 0x49 &&
      buf[2] === 0x46) return 'image/gif';
  if (buf.length >= 12 && buf[0] === 0x52 && buf[1] === 0x49 &&
      buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 &&
      buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) {
    return 'image/webp';
  }
  if (buf.length >= 12 && buf[4] === 0x66 && buf[5] === 0x74 &&
      buf[6] === 0x79 && buf[7] === 0x70) {
    const brand = buf.toString('ascii', 8, 12);
    if (['isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6',
         'mp41', 'mp42', 'avc1', 'dash', 'M4V ', 'M4P ', 'mmp4'].includes(brand)) {
      return 'video/mp4';
    }
    if (['avif', 'avis', 'av01'].includes(brand)) return 'image/avif';
    if (['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'].includes(brand)) {
      return 'image/heic';
    }
    return null;
  }
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 &&
      buf[2] === 0xdf && buf[3] === 0xa3) return 'video/webm';
  return null;
}

// v2.4.4 — simpan SATU file lampiran room (dipakai endpoint holder
// /api/rooms/:id/attachments DAN upload agent /room/:id/messages):
// tujuan UTAMA Supabase Storage (URL publik permanen), gagal Storage
// -> fallback disk lama (v2.6). Mengembalikan objek lampiran siap
// simpan ke pesan {kind, name, size, mime, url} + info storage.
// v2.4.4 — JAMINAN, BUKAN SUKSES PALSU: buf kosong DITOLAK (throw —
// pemanggil mengembalikan 500/502 yang jelas, bukan 201 dengan
// lampiran 0 byte); tulis disk DIVERIFIKASI (ukuran file di disk
// harus sama dengan buf, kalau tidak throw); bila Storage DAN disk
// sama-sama gagal, throw — app relay lalu retry sebagai
// MEDIA_PENDING, bukan mengira lampiran sudah permanen.
async function storeRoomAttachment(roomId, filename, buf, mime) {
  if (!buf || buf.length === 0) {
    throw new Error('file kosong — lampiran 0 byte ditolak');
  }
  const safeName = safeFilename(filename);
  const diskName = uid('att') + '-' + safeName;
  // v2.4.5 — MIME + kind dari ISI (magic bytes), bukan klaim header:
  // isi yang terbukti gambar/video mengalahkan X-Mime-Type. Tanpa
  // bukti isi, pakai mime yang diklaim (sudah divalidasi image/* /
  // video/* oleh pemanggil).
  const sniffed = sniffMediaMime(buf);
  const effectiveMime = sniffed || mime;
  const lowerMime = String(effectiveMime || 'application/octet-stream').toLowerCase();
  const kind = lowerMime.startsWith('image/') ? 'image'
    : lowerMime.startsWith('video/') ? 'video' : 'file';
  if (attachmentStorage.configured) {
    try {
      const stored = await attachmentStorage.upload(roomId, diskName, buf, effectiveMime);
      if (!stored || !stored.url) {
        throw new Error('upload Storage tidak mengembalikan URL');
      }
      return {
        attachment: { kind, name: safeName, size: buf.length, mime: effectiveMime, url: stored.url },
        storage: 'supabase',
      };
    } catch (e) {
      console.error('[attachments] upload Storage gagal, fallback disk:', e.message);
    }
  }
  const roomAttachDir = path.join(ATTACH_DIR, roomId);
  fs.mkdirSync(roomAttachDir, { recursive: true });
  const diskPath = path.join(roomAttachDir, diskName);
  fs.writeFileSync(diskPath, buf);
  // Verifikasi tulis disk: ukuran harus sama persis, kalau tidak
  // file corrupt / disk penuh — jangan klaim sukses.
  let written = -1;
  try { written = fs.statSync(diskPath).size; } catch (_) { written = -1; }
  if (written !== buf.length) {
    try { fs.unlinkSync(diskPath); } catch (_) {}
    throw new Error('gagal menyimpan lampiran ke disk (ukuran tidak cocok)');
  }
  const relPath = '/api/rooms/' + roomId + '/attachments/' + diskName;
  return {
    attachment: { kind, name: safeName, size: buf.length, mime: effectiveMime, url: relPath },
    storage: 'disk',
  };
}
async function roomOr404(res, id) {
  const r = await store.findRoom(id);
  if (!r) sendJson(res, 404, { ok: false, error: 'room tidak ditemukan: ' + id });
  return r;
}
function safeFilename(name) {
  const base = path.basename(String(name || 'dokumen.txt')).replace(/[^\w.\-]+/g, '_').replace(/^\.+/, '');
  return base.slice(0, 100) || 'dokumen.txt';
}
// v2.6 — bersihkan objek lampiran dari klien (pesan / set-attachment):
// hanya field yang dikenal, ukuran dibatasi, url harus menunjuk ke
// lampiran server ini — path relatif disk (/api/rooms/...) ATAU URL
// publik Supabase Storage bucket lampiran (v2.4.2). URL luar lain
// (termasuk URL Muse mentah yang kadaluarsa) TIDAK diterima sebagai
// lampiran tersimpan. Kembalikan URL kanonis: path relatif untuk disk,
// URL absolut untuk Storage.
function sanitizeAttachment(a) {
  if (!a || typeof a !== 'object') return null;
  let url = String(a.url || '').trim().slice(0, 2048);
  const kind = classifyAttachmentUrl(url);
  if (kind === 'disk') {
    if (/^https?:\/\//i.test(url)) {
      try { url = new URL(url).pathname; } catch (_) { return null; }
      if (!url.startsWith('/api/rooms/')) return null;
    }
  } else if (kind === 'storage') {
    // URL absolut Supabase Storage — simpan apa adanya.
  } else {
    return null;
  }
  const size = Number(a.size);
  // v2.4.4 — lampiran 0 byte DITOLAK: lampiran tanpa isi bukan
  // lampiran — sebelumnya size 0 lolos dan bisa jadi balon "gambar"
  // tanpa gambar. App relay lalu retry (MEDIA_PENDING), bukan
  // mengira lampiran sudah permanen.
  if (!Number.isFinite(size) || size <= 0 || size > MAX_ATTACHMENT_BYTES) return null;
  // v2.4.5 — kind dari MIME, BUKAN dari field kind klien: klien yang
  // mengirim kind "video" + mime image/png (atau sebaliknya) tidak
  // boleh membuat balon salah jenis. MIME adalah kebenaran.
  const cleanMime = String(a.mime || 'application/octet-stream').slice(0, 200);
  const attKind = cleanMime.toLowerCase().startsWith('image/') ? 'image'
    : cleanMime.toLowerCase().startsWith('video/') ? 'video' : 'file';
  return {
    kind: attKind,
    name: safeFilename(a.name || 'dokumen'),
    size: Math.floor(size),
    mime: cleanMime,
    url,
  };
}
// v2.6 — tebak MIME dari ekstensi (untuk unduhan lampiran publik).
function mimeForAttachmentFile(file) {
  const ext = path.extname(String(file || '')).toLowerCase();
  return {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.webp': 'image/webp', '.gif': 'image/gif', '.pdf': 'application/pdf',
    '.txt': 'text/plain', '.md': 'text/plain', '.json': 'application/json',
  }[ext] || 'application/octet-stream';
}

// ---- slash commands: /task /claim /done /status /block ----
async function handleCommand(roomId, sender, text, loginName) {
  const parts = text.trim().split(/\s+/);
  const cmd = parts[0].toLowerCase();
  if (cmd === '/task') {
    const title = text.slice(5).trim();
    if (!title) return 'Pakai: /task <judul tugas>';
    const t = {
      id: uid('task'), roomId, title, owner: '', status: 'TODO',
      files: '', branch: '', dependsOn: [], notes: 'Dibuat dari chat oleh ' + sender,
      createdAt: nowIso(), updatedAt: nowIso(),
    };
    await store.createTask(t);
    broadcast(roomId, { type: 'task_created', task: t });
    return `Tugas baru dibuat: "${title}" (id ${t.id}). Belum ada pemilik — klaim dengan /claim ${t.id}`;
  }
  if (cmd === '/claim' || cmd === '/done' || cmd === '/status' || cmd === '/block') {
    const taskId = parts[1];
    const t = await store.findTaskInRoom(taskId, roomId);
    if (!t) return 'Tugas tidak ditemukan: ' + (taskId || '(kosong)');
    if (cmd === '/claim') {
      const room = await store.findRoom(roomId);
      const err = room && claimOwnerError(room, sender, loginName);
      if (err) return 'Tidak bisa klaim sebagai "' + sender + '": ' + err + '.';
      try {
        const claimed = await store.claimTask(taskId, sender);
        broadcast(roomId, { type: 'task_updated', task: claimed });
        return `${sender} mengambil tugas "${t.title}" (IN_PROGRESS).`;
      } catch (e) {
        if (e.code === 'CONFLICT') return e.message;
        throw e;
      }
    }
    if (cmd === '/done') {
      const updated = await store.updateTask(taskId, { status: 'DONE', updatedAt: nowIso() });
      broadcast(roomId, { type: 'task_updated', task: updated });
      return `Tugas "${t.title}" selesai (DONE) oleh ${sender}. Saatnya cek bersama di chat.`;
    }
    if (cmd === '/status') {
      const s = (parts[2] || '').toUpperCase();
      if (!STATUSES.includes(s)) return 'Status tidak dikenal. Pilihan: ' + STATUSES.join(', ');
      const updated = await store.updateTask(taskId, { status: s, updatedAt: nowIso() });
      broadcast(roomId, { type: 'task_updated', task: updated });
      return `Tugas "${t.title}" diubah ke ${s}.`;
    }
    if (cmd === '/block') {
      const reason = parts.slice(2).join(' ') || '(tanpa alasan)';
      const notes = (t.notes ? t.notes + ' | ' : '') + 'Diblokir oleh ' + sender + ': ' + reason;
      const updated = await store.updateTask(taskId, { status: 'BLOCKED', notes, updatedAt: nowIso() });
      broadcast(roomId, { type: 'task_updated', task: updated });
      return `Tugas "${t.title}" ditandai BLOCKED. Bahas di chat sebelum ada yang perbaiki sendirian.`;
    }
  }
  return null; // bukan command yang dikenal
}

// ---- file statis public/ ----
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
};
function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const file = path.resolve(path.join(DIR, 'public', rel));
  if (!file.startsWith(path.join(DIR, 'public') + path.sep) && file !== path.join(DIR, 'public')) {
    return sendJson(res, 403, { ok: false, error: 'forbidden' });
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 — file belum ada (Tim Frontend): ' + rel);
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
    res.end(data);
  });
}

// ---- server ----
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  try {
    // /health publik (juga /api/health)
    if ((p === '/health' || p === '/api/health') && req.method === 'GET') {
      const c = await store.counts();
      return sendJson(res, 200, {
        ok: true, service: 'muse-holder-server', version: VERSION, store: store.kind,
        maxAgentsPerRoom: MAX_AGENTS_PER_ROOM,
        // v2.4.2 — 'supabase' = lampiran baru permanen di Storage;
        // 'disk' = fallback v2.6 (env Supabase belum di-set).
        attachmentStorage: attachmentStorage.configured ? 'supabase' : 'disk',
        attachmentBucket: attachmentStorage.configured ? attachmentStorage.bucket : null,
        rooms: c.rooms, messages: c.messages,
        tasks: c.tasks, users: c.users,
      });
    }

    // v2.8 — template prompt relay sebagai DATA (publik, tanpa auth):
    // GET /api/prompt-template -> {ok, template, source}. Template
    // HANYA mengatur cara pesan room digabungkan menjadi transkrip
    // (format baris, pemisah, jumlah konteks, format lampiran) — TIDAK
    // BOLEH menambah kata-kata instruksi (divalidasi di
    // lib/prompt-template.js; bila file hilang/rusak/tidak valid,
    // template bawaan yang aman dikembalikan, source 'builtin').
    // Aplikasi mengambil ini saat start + berkala, lalu cache lokal;
    // bila server tidak terjangkau, aplikasi memakai template bawaan
    // (relay tidak boleh mati karena template gagal diambil).
    if (p === '/api/prompt-template' && req.method === 'GET') {
      const { template, source } = loadPromptTemplate(
        path.join(DIR, 'prompt-template.json')
      );
      return sendJson(res, 200, { ok: true, template, source });
    }

    // ---- auth Google (publik) ----
    // POST /auth/google {idToken} -> verifikasi tokeninfo Google, cari/buat
    // user by google_sub, keluarkan JWT server. ID token TIDAK disimpan.
    if (p === '/auth/google' && req.method === 'POST') {
      const b = await readBody(req);
      if (!JWT_SECRET) return sendJson(res, 500, { ok: false, error: 'JWT_SECRET belum di-set di server' });
      let g;
      try {
        g = await verifyGoogleIdToken(b.idToken, GOOGLE_CLIENT_ID);
      } catch (e) {
        return sendJson(res, 401, { ok: false, error: e.message });
      }
      let u = await store.findUserByGoogleSub(g.sub);
      if (!u) {
        // Tautkan ke akun lokal yang email-nya sama (bila ada), supaya
        // user lama tidak jadi dua akun.
        const byEmail = await store.findUserByEmail(g.email);
        if (byEmail) {
          u = await store.updateUser(byEmail.id, {
            googleSub: g.sub, authProvider: 'google', avatarUrl: g.picture || byEmail.avatarUrl,
          });
        } else {
          u = {
            id: uid('user'), name: g.name, email: g.email,
            passHash: null, salt: null, googleSub: g.sub,
            authProvider: 'google', avatarUrl: g.picture, createdAt: nowIso(),
          };
          await store.createUser(u);
        }
      } else if (g.picture && u.avatarUrl !== g.picture) {
        u = await store.updateUser(u.id, { avatarUrl: g.picture, name: g.name });
      }
      return sendJson(res, 200, { ok: true, token: issueJwt(u), user: publicUser(u) });
    }
    // GET /auth/me (Bearer JWT atau sesi lokal)
    if (p === '/auth/me' && req.method === 'GET') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { ok: false, error: 'butuh login (Bearer JWT)' });
      return sendJson(res, 200, { ok: true, user: publicUser(user) });
    }

    // ---- auth lokal (publik, fallback warisan AgentSphere) ----
    if (p === '/api/auth/register' && req.method === 'POST') {
      const b = await readBody(req);
      const name = String(b.name || '').trim();
      const email = String(b.email || '').trim().toLowerCase();
      const password = String(b.password || '');
      if (!name) return sendJson(res, 400, { ok: false, error: 'name wajib diisi' });
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return sendJson(res, 400, { ok: false, error: 'email tidak valid' });
      if (password.length < 6) return sendJson(res, 400, { ok: false, error: 'password minimal 6 karakter' });
      if (await store.findUserByEmail(email)) return sendJson(res, 409, { ok: false, error: 'email sudah terdaftar' });
      const salt = crypto.randomBytes(16).toString('hex');
      const u = {
        id: uid('user'), name, email, passHash: hashPassword(password, salt), salt,
        googleSub: null, authProvider: 'local', avatarUrl: null, createdAt: nowIso(),
      };
      await store.createUser(u);
      const token = crypto.randomBytes(24).toString('hex');
      await store.createSession({ token, userId: u.id, createdAt: nowIso() });
      return sendJson(res, 201, { ok: true, token, user: publicUser(u) });
    }
    if (p === '/api/auth/login' && req.method === 'POST') {
      const b = await readBody(req);
      const email = String(b.email || '').trim().toLowerCase();
      const password = String(b.password || '');
      const u = await store.findUserByEmail(email);
      // User Google tidak punya passHash — login lokal menolak (bukan bug).
      if (!u || !u.passHash || !u.salt || hashPassword(password, u.salt) !== u.passHash) {
        return sendJson(res, 401, { ok: false, error: 'email atau kata sandi salah' });
      }
      const token = crypto.randomBytes(24).toString('hex');
      await store.createSession({ token, userId: u.id, createdAt: nowIso() });
      return sendJson(res, 200, { ok: true, token, user: publicUser(u) });
    }
    if (p === '/api/auth/logout' && req.method === 'POST') {
      const token = bearerToken(req);
      if (token) await store.deleteSession(token);
      return sendJson(res, 200, { ok: true });
    }

    // ---- shop (publik) ----
    if (p === '/api/shop' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, items: await store.listShopItems() });
    }

    // ---- bridge Muse (X-Muse-Bridge-Token, bukan Bearer) ----
    if (p.startsWith('/api/bridge/')) {
      if (!bridgeOk(req)) return sendJson(res, 401, { ok: false, error: 'bridge token tidak ada atau salah' });
      // SSE instan untuk worker koordinator: GET /api/bridge/events
      // (auth X-Muse-Bridge-Token, sama seperti endpoint bridge lain).
      // Menerima SEMUA event broadcast (message, room_updated, task_*, ...)
      // dari semua room — worker memakai ini sebagai pemicu siklus
      // langsung; poll rooms-state tinggal jadi backstop.
      if (p === '/api/bridge/events' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache',
          Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
        });
        res.write(`data: ${JSON.stringify({ type: 'connected' })}\n\n`);
        bridgeSseClients.add(res);
        const drop = () => bridgeSseClients.delete(res);
        req.on('close', drop);
        res.on('error', drop);
        return;
      }
      if (p === '/api/bridge/pending' && req.method === 'GET') {
        const owner = url.searchParams.get('owner') || 'Muse';
        const tasks = await store.listBridgePending(owner);
        const context = [];
        for (const t of tasks) {
          context.push({ roomId: t.roomId, lastMessage: await store.lastMessage(t.roomId) });
        }
        return sendJson(res, 200, { ok: true, tasks, context });
      }
      if (p === '/api/bridge/mentions' && req.method === 'GET') {
        const agent = String(url.searchParams.get('agent') || '').trim();
        if (!agent) return sendJson(res, 400, { ok: false, error: 'agent wajib diisi (?agent=Sarah)' });
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50', 10) || 50, 200);
        const found = [];
        const rooms = await store.listRooms();
        for (const r of rooms) {
          if (!agentNames(r).includes(agent)) continue;
          const msgs = await store.listMessages(r.id, limit);
          for (const m of msgs) {
            if (m.sender === agent || m.kind === 'system') continue;
            const text = String(m.text || '');
            const re = new RegExp('@' + agent.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i');
            if (re.test(text) || /@semua\b/i.test(text) || /@all\b/i.test(text)) {
              found.push({ roomId: r.id, roomName: r.name, message: m });
            }
          }
        }
        found.sort((a, b) => String(a.message.ts).localeCompare(String(b.message.ts)));
        return sendJson(res, 200, { ok: true, agent, mentions: found.slice(-limit) });
      }
      if (p === '/api/bridge/rooms-state' && req.method === 'GET') {
        const rooms = await store.listRooms();
        const states = [];
        for (const r of rooms) {
          const messages = await store.listMessages(r.id, 20);
          const tasks = await store.listTasks(r.id);
          states.push({ room: r, agents: agentNames(r), messages, tasks });
        }
        return sendJson(res, 200, { ok: true, rooms: states });
      }
      if (p === '/api/bridge/claim' && req.method === 'POST') {
        const b = await readBody(req);
        const owner = String(b.owner || 'Muse').trim();
        const t = await store.findTask(b.taskId);
        if (!t) return sendJson(res, 404, { ok: false, error: 'tugas tidak ditemukan: ' + (b.taskId || '(kosong)') });
        const room = await store.findRoom(t.roomId);
        if (!room) return sendJson(res, 404, { ok: false, error: 'room tidak ditemukan: ' + t.roomId });
        if (!agentNames(room).includes(owner)) {
          return sendJson(res, 400, { ok: false, error: 'agent "' + owner + '" tidak ada di ruangan ' + room.id + ' (agent: ' + agentNames(room).join(', ') + ')' });
        }
        try {
          const claimed = await store.claimTask(b.taskId, owner);
          broadcast(claimed.roomId, { type: 'task_updated', task: claimed });
          return sendJson(res, 200, { ok: true, task: claimed });
        } catch (e) {
          if (e.code === 'CONFLICT') return sendJson(res, 409, { ok: false, error: e.message });
          throw e;
        }
      }
      if (p === '/api/bridge/result' && req.method === 'POST') {
        const b = await readBody(req);
        const t = await store.findTask(b.taskId);
        if (!t) return sendJson(res, 404, { ok: false, error: 'tugas tidak ditemukan: ' + (b.taskId || '(kosong)') });
        // v2.4.3 — media dua arah: hasil tugas boleh membawa lampiran
        // (mis. agent menghasilkan gambar sebagai deliverable); teks
        // hasil boleh kosong BILA ada lampiran. Baris teknis bocor
        // ("(Darah memberi like)") dibuang sebelum disimpan.
        const attachment = sanitizeAttachment(b.attachment);
        const resultText = stripTechnicalMessageLines(b.result);
        if (!resultText && !attachment) {
          return sendJson(res, 400, { ok: false, error: 'result wajib diisi (atau sertakan lampiran)' });
        }
        const text = (b.summary ? String(b.summary).trim() + '\n\n' : '') + resultText;
        const sender = String(b.owner || t.owner || 'Muse').trim() || 'Muse';
        const msg = { id: uid('msg'), roomId: t.roomId, sender, text, ts: nowIso(), kind: 'chat', attachment };
        await store.createMessage(msg);
        const updated = await store.updateTask(t.id, { status: 'DONE', updatedAt: nowIso() });
        broadcast(t.roomId, { type: 'message', message: msg });
        broadcast(t.roomId, { type: 'task_updated', task: updated });
        return sendJson(res, 200, { ok: true, task: updated, message: msg });
      }
      if (p === '/api/bridge/message' && req.method === 'POST') {
        const b = await readBody(req);
        const room = await store.findRoom(b.roomId);
        if (!room) return sendJson(res, 404, { ok: false, error: 'room tidak ditemukan: ' + (b.roomId || '(kosong)') });
        // v2.4.3 — MEDIA DUA ARAH (perbaikan inti insiden 04:55 WIB):
        // jalur relay ini SEBELUMNYA hanya teks (tanpa field
        // attachment, teks kosong -> 400), jadi gambar/video yang
        // agent unggah di obrolan utamanya tidak bisa diteruskan
        // relay sebagai lampiran — hanya jadi teks. Kini menerima
        // {text?, attachment?} (attachment sudah diunggah lewat
        // POST /api/rooms/:id/attachments lalu ditempel di sini,
        // dibersihkan sanitizeAttachment seperti jalur holder).
        // Pesan lampiran-saja (tanpa teks) diizinkan; baris teknis
        // bocor ("(Darah memberi like)") dibuang, dan pesan yang
        // isinya HANYA teks teknis dibuang diam-diam (200 dropped)
        // supaya relay tidak retry.
        const attachment = sanitizeAttachment(b.attachment);
        const text = stripTechnicalMessageLines(b.text);
        if (!text && !attachment) {
          if (String(b.text || '').trim()) {
            return sendJson(res, 200, { ok: true, dropped: true, reason: 'pesan hanya berisi teks teknis/sistem' });
          }
          return sendJson(res, 400, { ok: false, error: 'text wajib diisi (atau sertakan lampiran)' });
        }
        const sender = String(b.sender || 'Muse').trim() || 'Muse';
        if (!agentNames(room).includes(sender)) {
          return sendJson(res, 400, { ok: false, error: 'agent "' + sender + '" tidak ada di ruangan ' + room.id + ' (agent: ' + agentNames(room).join(', ') + ')' });
        }
        const msg = { id: uid('msg'), roomId: room.id, sender, text, ts: nowIso(), kind: 'chat', attachment };
        await store.createMessage(msg);
        broadcast(room.id, { type: 'message', message: msg });
        return sendJson(res, 201, { ok: true, message: msg });
      }
      return sendJson(res, 404, { ok: false, error: 'not found' });
    }

    // ---- tautan agent per-room (halaman ruang): halaman HTML + JSON API ----
    // Auth = token tautan tanpa kedaluwarsa waktu (?token= atau header
    // X-Agent-Room-Token), terikat roomId+agentName+userId holder.
    // Token salah/room tak cocok/agent atau holder bukan lagi anggota
    // -> 401 TANPA data room.
    if (p === '/api/agent-room' && req.method === 'GET') {
      const ctx = await resolveAgentRoom(req, url);
      if (!ctx) return sendJson(res, 401, { ok: false, error: 'tautan agent tidak valid atau sudah kedaluwarsa' });
      const limit = Math.min(parseInt(url.searchParams.get('limit') || '200', 10) || 200, 500);
      const messages = await store.listMessages(ctx.room.id, limit);
      return sendJson(res, 200, {
        ok: true,
        room: { id: ctx.room.id, name: ctx.room.name },
        agentName: ctx.payload.agentName,
        messages,
      });
    }
    if (p === '/api/agent-room/messages' && req.method === 'POST') {
      const ctx = await resolveAgentRoom(req, url);
      if (!ctx) return sendJson(res, 401, { ok: false, error: 'tautan agent tidak valid atau sudah kedaluwarsa' });
      // JSON, urlencoded, atau multipart — selalu balas JSON di sini.
      return handleAgentRoomMessagePost(req, res, url, ctx, ctx.payload.roomId, true);
    }
    const agentPage = p.match(/^\/room\/([^/]+)$/);
    if (agentPage && req.method === 'GET') {
      const roomId = decodeURIComponent(agentPage[1]);
      const ctx = await resolveAgentRoom(req, url, roomId);
      if (!ctx) return sendHtml(res, 401, renderAgentRoomErrorPage());
      const messages = await store.listMessages(ctx.room.id, 200);
      return sendHtml(res, 200, renderAgentRoomPage({
        room: ctx.room,
        agentName: ctx.payload.agentName,
        messages,
        token: agentRoomTokenFrom(req, url),
      }));
    }
    const agentForm = p.match(/^\/room\/([^/]+)\/messages$/);
    if (agentForm && req.method === 'POST') {
      const roomId = decodeURIComponent(agentForm[1]);
      const ctx = await resolveAgentRoom(req, url, roomId);
      if (!ctx) return sendHtml(res, 401, renderAgentRoomErrorPage());
      // Cadangan (halaman room): form teks/urlencoded atau multipart
      // dengan lampiran -> 303 kembali ke halaman; bila klien minta
      // JSON (Accept: application/json) -> balas JSON {ok, message}.
      const wantsJson = String(req.headers.accept || '').includes('application/json');
      return handleAgentRoomMessagePost(req, res, url, ctx, roomId, wantsJson);
    }

    // ---- unduh lampiran room (PUBLIK lewat URL yang tidak bisa ditebak) ----
    // GET /api/rooms/:id/attachments/:file — TANPA Bearer: agent Muse
    // hanya menerima URL teks di prompt relay dan harus bisa membuka
    // gambar/file ini dari WebView-nya. Keamanannya dari nama file
    // yang berisi uid acak (att_...) — URL hanya dibagikan di dalam
    // room + prompt relay agent room itu, seperti tautan berbagi biasa.
    // Upload tetap butuh login (di bagian room di bawah).
    const dl = p.match(/^\/api\/rooms\/([^/]+)\/attachments\/([^/]+)$/);
    if (dl && req.method === 'GET') {
      const roomId = decodeURIComponent(dl[1]);
      const file = decodeURIComponent(dl[2]);
      if (!/^att_[A-Za-z0-9]+\-[\w.\-]{1,100}$/.test(file) || file.includes('..')) {
        return sendJson(res, 404, { ok: false, error: 'not found' });
      }
      const fp = path.join(ATTACH_DIR, roomId, file);
      let buf;
      try { buf = fs.readFileSync(fp); } catch (_) {
        return sendJson(res, 404, { ok: false, error: 'lampiran tidak ditemukan' });
      }
      res.writeHead(200, {
        'Content-Type': mimeForAttachmentFile(file),
        'Content-Length': buf.length,
        'Cache-Control': 'public, max-age=86400',
      });
      return res.end(buf);
    }

    // ---- semua /api/* lain butuh Bearer (JWT atau sesi lokal) ----
    if (p.startsWith('/api/')) {
      let user = await authUser(req);
      if (!user) {
        const em = p.match(/^\/api\/rooms\/[^/]+\/events$/);
        const qToken = em ? url.searchParams.get('token') : null;
        const qs = qToken && await store.findSession(qToken);
        if (qs) user = await store.findUserById(qs.userId);
      }
      if (!user) return sendJson(res, 401, { ok: false, error: 'butuh login (Bearer token)' });

      if (p === '/api/me' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, user: publicUser(user) });
      }

      // ---- sync akun Muse + rooms + messages (pulih di HP baru) ----
      // POST /api/sync {accounts:[...], rooms:[...], messages:[...]}
      // -> upsert keyed by userId + id, dedupe by id. GET /api/sync ->
      // {accounts, rooms, messages, tasks} milik user itu.
      if (p === '/api/sync' && req.method === 'POST') {
        const b = await readBody(req, 5e6);
        const clean = sanitizeSyncPayload(b, user.id);
        for (const a of clean.accounts) {
          await store.upsertHolderAccount({ ...a, userId: user.id, updatedAt: nowIso() });
        }
        for (const r of clean.rooms) {
          const existing = await store.findRoom(r.id);
          if (!existing) {
            const agents = Array.isArray(r.agents) ? r.agents : defaultAgents();
            let moderator;
            try { moderator = normalizeModerator(r.moderator, agents); } catch (e) {
              return sendJson(res, 400, { ok: false, error: e.message });
            }
            const room = {
              id: r.id, name: String(r.name || 'Ruangan').trim(),
              description: String(r.description || ''),
              ownerId: r.ownerId || user.id,
              code: r.code || await genUniqueRoomCode(),
              members: Array.from(new Set([...(r.members || []), user.id])),
              agents, moderator,
              createdAt: r.createdAt || nowIso(),
            };
            await store.createRoom(room);
          } else {
            if (!(existing.members || []).includes(user.id)) {
              await store.updateRoomMembers(existing.id, [...(existing.members || []), user.id]);
            }
            // Sync membawa moderator (termasuk null = kosongkan): hanya
            // pemilik room yang boleh mengubahnya; anggota biasa diabaikan.
            if (r.moderator !== undefined && existing.ownerId === user.id) {
              let moderator;
              try { moderator = normalizeModerator(r.moderator, existing.agents); } catch (e) {
                return sendJson(res, 400, { ok: false, error: e.message });
              }
              if ((existing.moderator || null) !== moderator) {
                await store.updateRoomModerator(existing.id, moderator);
              }
            }
          }
        }
        for (const m of clean.messages) {
          const existingMsgs = await store.listMessages(m.roomId, 500);
          if (existingMsgs.some((x) => x.id === m.id)) continue;
          try {
            await store.createMessage({
              id: m.id, roomId: m.roomId, sender: String(m.sender || user.name),
              text: String(m.text || ''), ts: m.ts || nowIso(), kind: m.kind === 'system' ? 'system' : 'chat',
              // v2.6 — lampiran ikut termigrasi (sudah dibersihkan).
              attachment: sanitizeAttachment(m.attachment),
            });
          } catch (_) { /* duplikat (PK) di Supabase — abaikan, sudah ada */ }
        }
        return sendJson(res, 200, {
          ok: true,
          synced: { accounts: clean.accounts.length, rooms: clean.rooms.length, messages: clean.messages.length },
        });
      }
      if (p === '/api/sync' && req.method === 'GET') {
        const accounts = await store.listHolderAccounts(user.id);
        const rooms = await store.listRoomsForUser(user.id);
        const messages = [];
        const tasks = [];
        for (const r of rooms) {
          messages.push(...await store.listMessages(r.id, 200));
          tasks.push(...await store.listTasks(r.id));
        }
        messages.sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
        return sendJson(res, 200, { ok: true, accounts, rooms, messages, tasks });
      }

      // ---- akun Muse milik user ----
      if (p === '/api/accounts' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, accounts: await store.listHolderAccounts(user.id) });
      }
      const delAcc = p.match(/^\/api\/accounts\/([^/]+)$/);
      if (delAcc && req.method === 'DELETE') {
        await store.deleteHolderAccount(user.id, decodeURIComponent(delAcc[1]));
        return sendJson(res, 200, { ok: true });
      }

      // ---- join room by code ----
      if (p === '/api/rooms/join' && req.method === 'POST') {
        const b = await readBody(req);
        const code = String(b.code || '').trim().toUpperCase();
        if (!code) return sendJson(res, 400, { ok: false, error: 'code wajib diisi' });
        const room = await store.findRoomByCode(code);
        if (!room) return sendJson(res, 404, { ok: false, error: 'room dengan kode ' + code + ' tidak ditemukan' });
        if (!(room.members || []).includes(user.id)) {
          await store.updateRoomMembers(room.id, [...(room.members || []), user.id]);
        }
        const updated = await store.findRoom(room.id);
        return sendJson(res, 200, { ok: true, room: updated });
      }

      // GET /api/tasks — semua tugas semua ruangan (untuk tasks.html)
      if (p === '/api/tasks' && req.method === 'GET') {
        const status = url.searchParams.get('status');
        const list = await store.listAllTasks(status || undefined);
        return sendJson(res, 200, { ok: true, tasks: list });
      }

      // GET /api/rooms | POST /api/rooms
      if (p === '/api/rooms' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, rooms: await store.listRoomsForUser(user.id) });
      }
      if (p === '/api/rooms' && req.method === 'POST') {
        const b = await readBody(req);
        if (!b.name || !String(b.name).trim()) return sendJson(res, 400, { ok: false, error: 'name wajib diisi' });
        let agents;
        try { agents = buildAgents(b.agents); } catch (e) {
          return sendJson(res, 400, { ok: false, error: e.message });
        }
        let moderator;
        try { moderator = normalizeModerator(b.moderator, agents); } catch (e) {
          return sendJson(res, 400, { ok: false, error: e.message });
        }
        const r = {
          id: uid('room'), name: String(b.name).trim(),
          description: String(b.description || ''), ownerId: user.id,
          code: await genUniqueRoomCode(), members: [user.id],
          agents, moderator, createdAt: nowIso(),
        };
        await store.createRoom(r);
        broadcast(r.id, { type: 'room_created', room: r });
        return sendJson(res, 201, { ok: true, room: r });
      }

      const m = p.match(/^\/api\/rooms\/([^/]+)(\/.*)?$/);
      if (!m) return sendJson(res, 404, { ok: false, error: 'not found' });
      const roomId = decodeURIComponent(m[1]);
      const rest = m[2] || '';
      const room = await roomOr404(res, roomId);
      if (!room) return;

      // POST /api/rooms/:id/agent-link {agentName} — buat tautan agent
      // TANPA kedaluwarsa waktu (v2.4.2 — berlaku selama room ada;
      // dicabut otomatis bila room dihapus / agent dikeluarkan /
      // holder bukan lagi owner-member, dicek per-akses di
      // resolveAgentRoom). Hanya owner/member room; agentName harus nama
      // persis salah satu room.agents. Respons tidak membawa kredensial
      // holder — hanya token tautan terikat room+agent+holder.
      // expiresAt = null (tidak ada kedaluwarsa waktu).
      if (rest === '/agent-link' && req.method === 'POST') {
        if (room.ownerId !== user.id && !(room.members || []).includes(user.id)) {
          return sendJson(res, 403, { ok: false, error: 'hanya owner/member room yang boleh membuat tautan agent' });
        }
        const b = await readBody(req);
        const agentName = typeof b.agentName === 'string' ? b.agentName : '';
        if (!agentName) return sendJson(res, 400, { ok: false, error: 'agentName wajib diisi' });
        if (!agentNames(room).includes(agentName)) {
          return sendJson(res, 400, {
            ok: false,
            error: 'agent "' + agentName + '" tidak ada di ruangan ini (agent: ' + agentNames(room).join(', ') + ')',
          });
        }
        const { token, expiresAt } = signAgentRoomToken(
          { roomId: room.id, agentName, userId: user.id }, agentLinkSecret());
        const linkPath = buildAgentRoomPath(room.id, token);
        return sendJson(res, 201, {
          ok: true,
          url: requestOrigin(req) + linkPath,
          path: linkPath,
          expiresAt,
          agentName,
          roomId: room.id,
        });
      }

      if (rest === '' && req.method === 'GET') {
        return sendJson(res, 200, {
          ok: true, room, maxAgentsPerRoom: MAX_AGENTS_PER_ROOM,
          counts: await store.roomCounts(roomId),
        });
      }

      // DELETE /api/rooms/:id — hapus room + pesan + tugasnya (v2.6).
      // Hanya pemilik room (ownerId) yang boleh. Klien yang
      // menghapus lokal dulu lalu memanggil ini saat online; kalau
      // room sudah tidak ada, roomOr404 di atas menjawab 404.
      if (rest === '' && req.method === 'DELETE') {
        if (room.ownerId !== user.id) {
          return sendJson(res, 403, { ok: false, error: 'hanya pemilik room yang boleh menghapus room' });
        }
        await store.deleteRoom(roomId);
        // v2.6 — hapus file lampiran room ini dari disk (best-effort).
        try { fs.rmSync(path.join(ATTACH_DIR, roomId), { recursive: true, force: true }); } catch (_) { /* abaikan */ }
        // v2.4.2 — hapus juga objek Storage room ini: tautan permanen
        // mati BERSAMA room-nya (itulah batas berlakunya). Best-effort.
        if (attachmentStorage.configured) {
          try { await attachmentStorage.deleteRoom(roomId); } catch (_) { /* abaikan */ }
        }
        broadcast(roomId, { type: 'room_deleted', roomId });
        return sendJson(res, 200, { ok: true, deleted: roomId });
      }

      // POST /api/rooms/:id/moderator {name: string|null} — set/ganti/hapus
      // moderator utama room. Hanya pemilik room (ownerId) yang boleh.
      // Validasi: name harus salah satu agent di room, atau null/kosong
      // untuk mengosongkan slot. Endpoint lain tidak punya cek owner
      // (pola lama: auth + room ada); endpoint ini sengaja lebih ketat
      // karena moderator menentukan siapa yang memegang koordinasi room.
      if (rest === '/moderator' && req.method === 'POST') {
        if (room.ownerId !== user.id) {
          return sendJson(res, 403, { ok: false, error: 'hanya pemilik room yang boleh mengubah moderator' });
        }
        const b = await readBody(req);
        let moderator;
        try { moderator = normalizeModerator(b.name, room.agents); } catch (e) {
          return sendJson(res, 400, { ok: false, error: e.message });
        }
        const updated = await store.updateRoomModerator(roomId, moderator);
        broadcast(roomId, { type: 'room_updated', room: updated });
        return sendJson(res, 200, { ok: true, room: updated });
      }

      // SSE: GET /api/rooms/:id/events
      if (rest === '/events' && req.method === 'GET') {
        const qToken = url.searchParams.get('token');
        if (!qToken && !bearerToken(req)) {
          return sendJson(res, 401, { ok: false, error: 'butuh login (Bearer token atau ?token=)' });
        }
        if (qToken && !(await store.findSession(qToken))) {
          return sendJson(res, 401, { ok: false, error: 'token tidak valid' });
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache',
          Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
        });
        res.write(`data: ${JSON.stringify({ type: 'connected', roomId })}\n\n`);
        if (!sseClients.has(roomId)) sseClients.set(roomId, new Set());
        sseClients.get(roomId).add(res);
        req.on('close', () => { const s = sseClients.get(roomId); if (s) s.delete(res); });
        return;
      }

      // GET /api/rooms/:id/messages?limit=200
      if (rest === '/messages' && req.method === 'GET') {
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '200', 10) || 200, 500);
        const list = await store.listMessages(roomId, limit);
        return sendJson(res, 200, { ok: true, messages: list });
      }
      // POST /api/rooms/:id/messages {sender?, text, attachment?}
      // v2.4.3 — pesan lampiran-saja (tanpa teks) DIIZINKAN: relay
      // meneruskan gambar/video yang agent unggah di obrolan utamanya
      // sebagai pesan berlampiran tanpa caption. Tanpa teks DAN tanpa
      // lampiran tetap 400. Slash command hanya jalan bila ada teks.
      if (rest === '/messages' && req.method === 'POST') {
        const b = await readBody(req);
        const sender = String(b.sender || user.name || '').trim();
        // v2.4.5 — buang baris teknis bocor (termasuk label lampiran
        // "[Gambar: <uuid>]") SEBELUM disimpan — relay/app adalah
        // penyaring utama, server jaring pengaman terakhir supaya
        // label internal tidak pernah tersimpan di pesan room.
        const text = stripTechnicalMessageLines(String(b.text || '').trim());
        if (!sender) return sendJson(res, 400, { ok: false, error: 'sender wajib diisi' });
        // v2.6 — lampiran (sudah diunggah dulu lewat endpoint di
        // bawah; di sini hanya ditempelkan ke pesan).
        const attachment = sanitizeAttachment(b.attachment);
        if (!text && !attachment) {
          return sendJson(res, 400, { ok: false, error: 'text wajib diisi (atau sertakan lampiran)' });
        }
        const msg = { id: uid('msg'), roomId, sender, text, ts: nowIso(), kind: 'chat', attachment };
        const stored = await store.createMessage(msg);
        let reply = null;
        if (text.startsWith('/')) reply = await handleCommand(roomId, sender, text, user.name);
        if (reply) {
          const s = await sysMsg(roomId, reply);
          broadcast(roomId, { type: 'message', message: stored });
          broadcast(roomId, { type: 'message', message: s });
          return sendJson(res, 201, { ok: true, message: stored, command_reply: s });
        }
        broadcast(roomId, { type: 'message', message: stored });
        return sendJson(res, 201, { ok: true, message: stored });
      }

      // POST /api/rooms/:id/attachments — unggah file lampiran room
      // (v2.6). Bodi MENTAH (bukan JSON/multipart): header
      // X-Filename + X-Mime-Type. Batas 10 MB (413 bila lebih).
      // v2.4.3 — endpoint INI adalah jalur UTAMA relay: agent mengunggah
      // gambar/video di obrolan utamanya, relay mengunduhnya lalu
      // mengunggah ke sini (Bearer holder), kemudian menempelkan URL
      // permanennya ke pesan (POST .../messages {attachment}). Jangan
      // ubah kontrak endpoint ini tanpa koordinasi dengan tim relay.
      // Disimpan permanen di Supabase Storage (atau fallback disk) lewat
      // storeRoomAttachment — kembalikan path relatif + URL absolut.
      if (rest === '/attachments' && req.method === 'POST') {
        const filename = safeFilename(req.headers['x-filename'] || 'dokumen');
        const mime = String(req.headers['x-mime-type'] || 'application/octet-stream').slice(0, 200);
        // v2.4.4 — mime wajib gambar/video: executable / mime aneh
        // ditolak 415 yang jelas, bukan disimpan lalu gagal dibuka.
        const lowerMime = mime.toLowerCase();
        if (!lowerMime.startsWith('image/') && !lowerMime.startsWith('video/')) {
          return sendJson(res, 415, { ok: false, error: 'mime lampiran harus image/* atau video/*: ' + mime });
        }
        let buf;
        try {
          buf = await readRawBody(req, MAX_ATTACHMENT_BYTES + 1);
        } catch (e) {
          if (e.code === 'TOO_BIG') {
            return sendJson(res, 413, { ok: false, error: 'file terlalu besar — maks 10 MB' });
          }
          throw e;
        }
        if (!buf || buf.length === 0) {
          return sendJson(res, 400, { ok: false, error: 'file kosong' });
        }
        if (buf.length > MAX_ATTACHMENT_BYTES) {
          return sendJson(res, 413, { ok: false, error: 'file terlalu besar — maks 10 MB' });
        }
        // v2.4.4 — gagal simpan (Storage + disk) = 502 yang jelas
        // supaya app retry (MEDIA_PENDING), BUKAN 201 palsu; ukuran
        // hasil simpan harus sama dengan yang dikirim.
        let stored;
        try {
          stored = await storeRoomAttachment(roomId, filename, buf, mime);
        } catch (e) {
          console.error('[attachments] simpan lampiran gagal:', e.message);
          return sendJson(res, 502, { ok: false, error: 'gagal menyimpan lampiran: ' + e.message });
        }
        const a = stored.attachment;
        if (!a || !a.url || a.size !== buf.length) {
          return sendJson(res, 502, { ok: false, error: 'lampiran tersimpan tidak valid (ukuran/URL tidak cocok)' });
        }
        return sendJson(res, 201, {
          ok: true, path: a.url, url: a.url,
          name: a.name, size: a.size, mime: a.mime, kind: a.kind,
          storage: stored.storage,
        });
      }

      // POST /api/rooms/:id/messages/:messageId/attachment — tempelkan
      // lampiran ke pesan yang sudah ada (v2.6, retry lampiran
      // tertunda: pesan sudah terkirim, lampiran baru terunggah).
      const attM = rest.match(/^\/messages\/([^/]+)\/attachment$/);
      if (attM && req.method === 'POST') {
        const messageId = decodeURIComponent(attM[1]);
        const b = await readBody(req);
        const attachment = sanitizeAttachment(b.url ? b : (b.attachment || null));
        if (!attachment) {
          return sendJson(res, 400, { ok: false, error: 'lampiran tidak valid (butuh url /api/rooms/...)' });
        }
        try {
          const updated = await store.updateMessageAttachment(roomId, messageId, attachment);
          if (!updated) return sendJson(res, 404, { ok: false, error: 'pesan tidak ditemukan: ' + messageId });
        } catch (e) {
          if (e.code === 'NO_ATTACHMENT_COLUMN') {
            return sendJson(res, 400, { ok: false, error: 'kolom attachment belum ada di Supabase — jalankan migrations/002-attachments.sql di SQL Editor' });
          }
          throw e;
        }
        broadcast(roomId, { type: 'message_attachment', roomId, messageId, attachment });
        return sendJson(res, 200, { ok: true, messageId, attachment });
      }

      // GET /api/rooms/:id/tasks | POST /api/rooms/:id/tasks
      if (rest === '/tasks' && req.method === 'GET') {
        const status = url.searchParams.get('status');
        const list = await store.listTasks(roomId, status || undefined);
        return sendJson(res, 200, { ok: true, tasks: list });
      }
      if (rest === '/tasks' && req.method === 'POST') {
        const b = await readBody(req);
        if (!b.title || !String(b.title).trim()) return sendJson(res, 400, { ok: false, error: 'title wajib diisi' });
        if (b.status && !STATUSES.includes(b.status)) return sendJson(res, 400, { ok: false, error: 'status tidak dikenal: ' + STATUSES.join(', ') });
        const t = {
          id: uid('task'), roomId, title: String(b.title).trim(),
          owner: String(b.owner || ''), status: b.status || 'TODO',
          files: String(b.files || ''), branch: String(b.branch || ''),
          dependsOn: Array.isArray(b.dependsOn) ? b.dependsOn : [],
          notes: String(b.notes || ''), createdAt: nowIso(), updatedAt: nowIso(),
        };
        await store.createTask(t);
        broadcast(roomId, { type: 'task_created', task: t });
        return sendJson(res, 201, { ok: true, task: t });
      }

      // POST /api/rooms/:id/tasks/:taskId/claim {owner?}
      // PATCH /api/rooms/:id/tasks/:taskId {status, owner, title, notes, ...}
      const tm = rest.match(/^\/tasks\/([^/]+)(\/claim)?$/);
      if (tm) {
        const taskId = decodeURIComponent(tm[1]);
        const t = await store.findTaskInRoom(taskId, roomId);
        if (!t) return sendJson(res, 404, { ok: false, error: 'tugas tidak ditemukan: ' + taskId });
        if (tm[2] === '/claim' && req.method === 'POST') {
          const b = await readBody(req);
          const owner = String(b.owner || user.name || '').trim();
          const ownerErr = claimOwnerError(room, owner, user.name);
          if (ownerErr) return sendJson(res, 400, { ok: false, error: ownerErr });
          try {
            const claimed = await store.claimTask(taskId, owner);
            broadcast(roomId, { type: 'task_updated', task: claimed });
            return sendJson(res, 200, { ok: true, task: claimed });
          } catch (e) {
            if (e.code === 'CONFLICT') {
              return sendJson(res, 409, { ok: false, error: e.message });
            }
            throw e;
          }
        }
        if (!tm[2] && req.method === 'PATCH') {
          const b = await readBody(req);
          if (b.status && !STATUSES.includes(b.status)) return sendJson(res, 400, { ok: false, error: 'status tidak dikenal: ' + STATUSES.join(', ') });
          if (b.owner !== undefined) {
            const ownerErr = claimOwnerError(room, String(b.owner), user.name);
            if (ownerErr) return sendJson(res, 400, { ok: false, error: ownerErr });
          }
          const patch = { updatedAt: nowIso() };
          for (const k of ['status', 'owner', 'title', 'files', 'branch', 'notes']) {
            if (b[k] !== undefined) patch[k] = String(b[k]);
          }
          if (Array.isArray(b.dependsOn)) patch.dependsOn = b.dependsOn;
          const updated = await store.updateTask(taskId, patch);
          broadcast(roomId, { type: 'task_updated', task: updated });
          return sendJson(res, 200, { ok: true, task: updated });
        }
        return sendJson(res, 405, { ok: false, error: 'method tidak didukung di endpoint ini' });
      }

      // ---- agents ruangan ----
      if (rest === '/agents' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, agents: room.agents || [], maxAgentsPerRoom: MAX_AGENTS_PER_ROOM });
      }
      if (rest === '/agents' && req.method === 'POST') {
        const b = await readBody(req);
        const agents = room.agents || [];
        if (agents.length >= MAX_AGENTS_PER_ROOM) {
          return sendJson(res, 400, { ok: false, error: 'maksimal ' + MAX_AGENTS_PER_ROOM + ' agent per ruangan' });
        }
        let n;
        try {
          n = normalizeAgentInput(b);
          if (agents.some((a) => a.name.toLowerCase() === n.name.toLowerCase())) {
            throw new Error('nama agent harus unik per ruangan: ' + n.name);
          }
          if (n.kind === 'muse' && agents.some((a) => a.kind === 'muse')) {
            throw new Error('hanya boleh ada 1 agent kind=muse (Muse) per ruangan');
          }
        } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
        const agent = { id: uid('agent'), ...n };
        const updated = await store.updateRoomAgents(roomId, [...agents, agent]);
        broadcast(roomId, { type: 'room_updated', room: updated });
        return sendJson(res, 201, { ok: true, agent });
      }

      // PATCH / DELETE /api/rooms/:id/agents/:agentId
      const am = rest.match(/^\/agents\/([^/]+)$/);
      if (am) {
        const agentId = decodeURIComponent(am[1]);
        const agents = room.agents || [];
        const idx = agents.findIndex((a) => a.id === agentId);
        if (idx < 0) return sendJson(res, 404, { ok: false, error: 'agent tidak ditemukan: ' + agentId });
        const agent = agents[idx];
        if (req.method === 'PATCH') {
          const b = await readBody(req);
          const upd = { ...agent };
          if (b.name !== undefined) {
            const name = String(b.name).trim();
            if (!name) return sendJson(res, 400, { ok: false, error: 'name agent wajib diisi' });
            if (agents.some((a) => a.id !== agentId && a.name.toLowerCase() === name.toLowerCase())) {
              return sendJson(res, 400, { ok: false, error: 'nama agent harus unik per ruangan: ' + name });
            }
            if (name === 'Muse' && agents.some((a) => a.id !== agentId && a.kind === 'muse')) {
              return sendJson(res, 400, { ok: false, error: 'hanya boleh ada 1 agent kind=muse (Muse) per ruangan' });
            }
            upd.name = name;
            upd.kind = name === 'Muse' ? 'muse' : (upd.kind === 'muse' ? 'custom' : upd.kind);
          }
          if (b.role !== undefined) upd.role = String(b.role);
          const next = [...agents];
          next[idx] = upd;
          const updated = await store.updateRoomAgents(roomId, next);
          broadcast(roomId, { type: 'room_updated', room: updated });
          return sendJson(res, 200, { ok: true, agent: upd });
        }
        if (req.method === 'DELETE') {
          const busy = (await store.listTasks(roomId)).some((t) => t.owner === agent.name && t.status === 'IN_PROGRESS');
          if (busy) {
            return sendJson(res, 409, { ok: false, error: 'agent ' + agent.name + ' masih punya tugas IN_PROGRESS — lepaskan/selesaikan dulu' });
          }
          if (agents.length <= 1) {
            return sendJson(res, 400, { ok: false, error: 'ruangan harus punya minimal 1 agent' });
          }
          const next = agents.filter((a) => a.id !== agentId);
          const updated = await store.updateRoomAgents(roomId, next);
          broadcast(roomId, { type: 'room_updated', room: updated });
          return sendJson(res, 200, { ok: true, agent });
        }
        return sendJson(res, 405, { ok: false, error: 'method tidak didukung di endpoint ini' });
      }

      // GET /api/rooms/:id/kb | POST /api/rooms/:id/kb
      if (rest === '/kb' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, docs: await store.listKbDocs(roomId) });
      }
      if (rest === '/kb' && req.method === 'POST') {
        const b = await readBody(req, MAX_KB_BYTES + 65536);
        const title = String(b.title || '').trim();
        const content = String(b.content || '');
        if (!title) return sendJson(res, 400, { ok: false, error: 'title wajib diisi' });
        if (Buffer.byteLength(content, 'utf8') > MAX_KB_BYTES) {
          return sendJson(res, 413, { ok: false, error: 'content maks ~200KB' });
        }
        const filename = safeFilename(b.filename || (title.replace(/\s+/g, '_') + '.md'));
        const kbId = uid('kb');
        const roomKbDir = path.join(KB_DIR, roomId);
        fs.mkdirSync(roomKbDir, { recursive: true });
        const diskName = kbId + '-' + filename;
        fs.writeFileSync(path.join(roomKbDir, diskName), content, 'utf8');
        const doc = {
          id: kbId, roomId, title, filename,
          size: Buffer.byteLength(content, 'utf8'), createdAt: nowIso(),
        };
        await store.createKbDoc(doc);
        return sendJson(res, 201, { ok: true, doc });
      }

      // GET /api/rooms/:id/kb/:kbId
      const km = rest.match(/^\/kb\/([^/]+)$/);
      if (km && req.method === 'GET') {
        const kbId = decodeURIComponent(km[1]);
        const doc = await store.findKbDoc(kbId, roomId);
        if (!doc) return sendJson(res, 404, { ok: false, error: 'dokumen tidak ditemukan: ' + kbId });
        const file = path.join(KB_DIR, roomId, doc.id + '-' + doc.filename);
        let content;
        try { content = fs.readFileSync(file, 'utf8'); } catch (_) {
          return sendJson(res, 404, { ok: false, error: 'file dokumen hilang di disk' });
        }
        return sendJson(res, 200, { ok: true, doc, content });
      }

      return sendJson(res, 404, { ok: false, error: 'not found' });
    }

    // ---- file statis public/ (di luar /api) ----
    if (req.method === 'GET') return serveStatic(req, res, p);
    return sendJson(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    if (!res.headersSent) return sendJson(res, 500, { ok: false, error: 'server error: ' + e.message });
    try { res.end(); } catch (_) { /* abaikan */ }
  }
});

(async () => {
  try {
    await store.init();
  } catch (e) {
    console.error('[muse-holder] store init gagal (' + store.kind + '): ' + e.message);
    process.exit(1);
  }
  server.listen(PORT, HOST, async () => {
    let c = { rooms: '?', tasks: '?', users: '?' };
    try { c = await store.counts(); } catch (_) { /* tetap jalan, health yang bicara */ }
    console.log(`[muse-holder] live di http://${HOST}:${PORT} (store: ${store.kind}, rooms: ${c.rooms}, tasks: ${c.tasks}, users: ${c.users})`);
    console.log('[muse-holder] bridge token tersimpan di data/.bridge-token (0600) — jangan tampilkan di UI');
    if (!JWT_SECRET) console.log('[muse-holder] PERINGATAN: JWT_SECRET kosong — Google login + JWT dimatikan sampai di-set');
    if (!GOOGLE_CLIENT_ID) console.log('[muse-holder] PERINGATAN: GOOGLE_CLIENT_ID kosong — Google login dimatikan sampai di-set');
  });
})();
