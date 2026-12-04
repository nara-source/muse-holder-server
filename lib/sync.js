// lib/sync.js — Logika murni sinkronisasi Muse Holder (tanpa I/O, tanpa DB).
//
// Dipakai POST /api/sync (server) dan unit test. Aturan:
//   * Dedupe by id: satu id = satu baris. Bila id sama masuk dua kali,
//     yang menang adalah yang punya penanda waktu terbaru (updatedAt /
//     lastActive / ts); tanpa penanda waktu, yang terakhir masuk menang.
//   * JANGAN terima/simpan kredensial: field password, token, cookie,
//     sessionToken, idToken, passHash, salt DIBUANG dari akun Muse
//     sebelum disimpan — sync hanya menyimpan metadata akun (nama, email,
//     url, warna, slot, lastActive, hasSession).
//   * rooms: hanya room milik user itu (owner_id / members berisi userId)
//     yang diterima; room orang lain ditolak.
//   * mergeSync(existing, incoming): gabungkan state lama + kiriman baru
//     (dipakai GET /api/sync di HP baru: server kirim gabungan, klien
//     menimpa lokalnya).
'use strict';

const FORBIDDEN_ACCOUNT_FIELDS = new Set([
  'password', 'passHash', 'pass_hash', 'salt', 'token', 'sessionToken',
  'session_token', 'cookie', 'cookies', 'idToken', 'id_token', 'refreshToken',
  'refresh_token', 'accessToken', 'access_token', 'secret', 'apiKey', 'api_key',
]);

function sanitizeHolderAccount(a) {
  if (!a || typeof a !== 'object') return null;
  const id = String(a.id || a.serverId || '').trim();
  if (!id) return null;
  const out = { id };
  for (const k of ['name', 'email', 'url', 'colorIndex', 'slot', 'lastActive', 'hasSession']) {
    if (a[k] === undefined || a[k] === null) continue;
    if (FORBIDDEN_ACCOUNT_FIELDS.has(k)) continue;
    out[k] = a[k];
  }
  out.name = String(out.name || 'Muse').slice(0, 100);
  out.email = String(out.email || '').toLowerCase().slice(0, 200);
  out.url = String(out.url || '').slice(0, 500);
  out.colorIndex = Number.isFinite(Number(out.colorIndex)) ? Number(out.colorIndex) : 0;
  out.slot = Number.isFinite(Number(out.slot)) ? Number(out.slot) : 0;
  out.hasSession = out.hasSession === true;
  return out;
}

function itemTime(x) {
  for (const k of ['updatedAt', 'lastActive', 'ts', 'createdAt']) {
    const t = Date.parse(x[k]);
    if (Number.isFinite(t)) return t;
  }
  return 0;
}

// Dedupe array by id; bila duplikat, yang berpenanda waktu terbaru menang
// (tanpa penanda waktu -> yang terakhir menang).
function dedupeById(list) {
  const map = new Map();
  for (const item of Array.isArray(list) ? list : []) {
    if (!item || typeof item !== 'object' || !item.id) continue;
    const prev = map.get(item.id);
    if (!prev || itemTime(item) >= itemTime(prev.item)) {
      map.set(item.id, { item, order: map.size });
    }
  }
  return [...map.values()].sort((a, b) => a.order - b.order).map((e) => e.item);
}

// Gabungkan state lama (existing) + kiriman baru (incoming): per id, yang
// terbaru menang; id yang hanya ada di satu sisi ikut semua.
function mergeSync(existing, incoming) {
  const merged = {};
  for (const key of ['accounts', 'rooms', 'messages', 'tasks']) {
    const oldList = (existing && existing[key]) || [];
    const newList = (incoming && incoming[key]) || [];
    const byId = new Map();
    for (const item of oldList) if (item && item.id) byId.set(item.id, item);
    for (const item of newList) {
      if (!item || !item.id) continue;
      const prev = byId.get(item.id);
      if (!prev || itemTime(item) >= itemTime(prev)) byId.set(item.id, item);
    }
    merged[key] = [...byId.values()];
  }
  return merged;
}

function sanitizeSyncPayload(body, userId) {
  const accounts = dedupeById((body.accounts || []).map(sanitizeHolderAccount).filter(Boolean))
    .map((a) => ({ ...a, userId }));
  const rooms = dedupeById(body.rooms || []).filter((r) => {
    if (!r || !r.id) return false;
    // Hanya room milik user: ownerId == userId ATAU members berisi userId.
    if (r.ownerId === userId) return true;
    if (Array.isArray(r.members) && r.members.includes(userId)) return true;
    if (Array.isArray(r.memberIds) && r.memberIds.includes(userId)) return true;
    return false;
  });
  const messages = dedupeById(body.messages || []).filter((m) => m && m.id && m.roomId);
  return { accounts, rooms, messages };
}

module.exports = { sanitizeHolderAccount, sanitizeSyncPayload, dedupeById, mergeSync, itemTime, FORBIDDEN_ACCOUNT_FIELDS };
