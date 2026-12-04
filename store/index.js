// store/index.js — pabrik store Muse Holder v2.0.
//
// Satu interface, dua implementasi:
//   * supabase — UTAMA. Supabase Postgres (project BARU khusus Holder)
//     via REST PostgREST (fetch bawaan Node 22, tanpa psql, tanpa driver
//     pg). Dipakai bila HOLDER_STORE=supabase, atau bila SUPABASE_URL +
//     SUPABASE_SERVICE_ROLE_KEY ada di env.
//   * json     — fallback/dev. data/data.json. Dipakai bila
//     HOLDER_STORE=json, atau bila env Supabase tidak ada.
// server.js HANYA memanggil method interface ini — ia tidak tahu store
// mana yang aktif.
//
// Interface (semua async, objek bentuk kontrak API_CONTRACT.md):
//   init()
//   counts() -> {users, rooms, messages, tasks}
//   findUserByEmail(email) / findUserById(id) / findUserByGoogleSub(sub)
//   createUser(user) / updateUser(id, patch)
//   findSession(token) / createSession(session) / deleteSession(token)
//   listRooms() / listRoomsForUser(userId) / findRoom(id) / findRoomByCode(code)
//   createRoom(room) / roomCounts(roomId)
//   updateRoomAgents(roomId, agents) / updateRoomMembers(roomId, members)
//   listHolderAccounts(userId) / upsertHolderAccount(account)
//   deleteHolderAccount(userId, accountId)
//   listMessages(roomId, limit) / createMessage(msg) / lastMessage(roomId)
//   listTasks(roomId, status?) / listAllTasks(status?)
//   findTask(id) / findTaskInRoom(id, roomId) / createTask(task)
//   updateTask(id, patch) -> task|null
//   claimTask(id, owner) -> task; lempar Error .code = 'CONFLICT' (409),
//     'NOT_FOUND' (404), atau 'BAD_OWNER' (400)
//   listBridgePending(owner) -> [task]
//   listKbDocs(roomId) / findKbDoc(id, roomId) / createKbDoc(doc)
//   listShopItems() -> [shopItem]
'use strict';
const fs = require('fs');
const path = require('path');
const { createJsonStore } = require('./json-store');
const { createSupabaseStore } = require('./supabase-store');

const ENV_FILE = path.join(__dirname, '..', 'data', '.env');

// Muat data/.env (mode 0600) bila ada — tanpa menimpa env yang sudah di-set.
// Format: KEY=nilai per baris; abaikan baris kosong / komentar.
// Nilai TIDAK PERNAH di-log. (Di Railway env datang dari Variables, file
// ini tidak dipakai.)
function loadEnvFile() {
  let raw;
  try { raw = fs.readFileSync(ENV_FILE, 'utf8'); } catch (_) { return; }
  for (const line of raw.split('\n')) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    const eq = s.indexOf('=');
    if (eq <= 0) continue;
    const k = s.slice(0, eq).trim();
    const v = s.slice(eq + 1).trim();
    if (k && v && process.env[k] === undefined) process.env[k] = v;
  }
}

function resolveStoreKind() {
  const want = String(process.env.HOLDER_STORE || '').trim().toLowerCase();
  if (want === 'supabase' || want === 'json') return want;
  if (want && want !== '') {
    throw new Error('HOLDER_STORE tidak dikenal: ' + want + ' (pakai supabase|json)');
  }
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) return 'supabase';
  return 'json';
}

function createStore() {
  loadEnvFile();
  const kind = resolveStoreKind();
  if (kind === 'supabase') {
    if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
      throw new Error('HOLDER_STORE=supabase tapi SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY kosong');
    }
    return createSupabaseStore(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
  }
  return createJsonStore();
}

module.exports = { createStore, loadEnvFile, resolveStoreKind };
