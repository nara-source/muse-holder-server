// store/json-store.js — implementasi store di atas data/data.json (fallback/dev).
// Adaptasi dari AgentSphere: tambah holderAccounts + kolom Google di users
// + code/members di rooms. Seed MINIMAL (tanpa user demo / password demo).
// Node single-threaded, jadi klaim di sini atomik secara alami.
'use strict';
const fs = require('fs');
const path = require('path');
const { seedData, uid } = require('./seed');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DATA_FILE = path.join(DATA_DIR, 'data.json');
const KEYS = ['users', 'sessions', 'rooms', 'messages', 'tasks', 'kbDocs', 'shopItems', 'holderAccounts'];

function createJsonStore() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  let db;
  try {
    db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    for (const k of KEYS) {
      if (!Array.isArray(db[k])) throw new Error('data.json tidak lengkap: ' + k);
    }
  } catch (_) {
    db = seedData();
    save();
  }
  let backfilled = false;
  for (const r of db.rooms) {
    if (!Array.isArray(r.agents) || r.agents.length === 0) {
      r.agents = [{ id: uid('agent'), name: 'Muse', role: 'Koordinator — agen utama', kind: 'muse' }];
      backfilled = true;
    }
    if (!Array.isArray(r.members)) { r.members = r.ownerId ? [r.ownerId] : []; backfilled = true; }
    if (!r.code) { r.code = null; backfilled = true; }
    if (!('moderator' in r)) { r.moderator = null; backfilled = true; }
  }
  if (backfilled) save();
  function save() {
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
    fs.renameSync(tmp, DATA_FILE);
  }
  function notFound(taskId) {
    const e = new Error('tugas tidak ditemukan: ' + taskId);
    e.code = 'NOT_FOUND';
    return e;
  }

  return {
    kind: 'json',
    async init() { /* sudah dimuat di konstruktor */ },

    async counts() {
      return { users: db.users.length, rooms: db.rooms.length, messages: db.messages.length, tasks: db.tasks.length };
    },

    // ---- users / sessions ----
    async findUserByEmail(email) { return db.users.find((u) => u.email === email) || null; },
    async findUserById(id) { return db.users.find((u) => u.id === id) || null; },
    async findUserByGoogleSub(sub) { return db.users.find((u) => u.googleSub === sub) || null; },
    async createUser(u) { db.users.push(u); save(); return u; },
    async updateUser(id, patch) {
      const u = db.users.find((x) => x.id === id);
      if (!u) return null;
      Object.assign(u, patch);
      save();
      return u;
    },
    async findSession(token) { return db.sessions.find((s) => s.token === token) || null; },
    async createSession(s) { db.sessions.push(s); save(); return s; },
    async deleteSession(token) { db.sessions = db.sessions.filter((s) => s.token !== token); save(); },

    // ---- rooms ----
    async listRooms() { return db.rooms; },
    async listRoomsForUser(userId) {
      return db.rooms.filter((r) => r.ownerId === userId || (r.members || []).includes(userId));
    },
    async findRoom(id) { return db.rooms.find((r) => r.id === id) || null; },
    async findRoomByCode(code) {
      if (!code) return null;
      return db.rooms.find((r) => r.code === String(code).toUpperCase()) || null;
    },
    async createRoom(r) {
      if (!Array.isArray(r.agents)) r.agents = [];
      if (!Array.isArray(r.members)) r.members = r.ownerId ? [r.ownerId] : [];
      db.rooms.push(r); save(); return r;
    },
    async updateRoomAgents(roomId, agents) {
      const r = db.rooms.find((x) => x.id === roomId);
      if (!r) return null;
      r.agents = agents;
      save();
      return r;
    },
    async updateRoomModerator(roomId, moderator) {
      const r = db.rooms.find((x) => x.id === roomId);
      if (!r) return null;
      r.moderator = moderator ?? null;
      save();
      return r;
    },
    async updateRoomMembers(roomId, members) {
      const r = db.rooms.find((x) => x.id === roomId);
      if (!r) return null;
      r.members = members;
      save();
      return r;
    },
    async roomCounts(roomId) {
      return {
        messages: db.messages.filter((x) => x.roomId === roomId).length,
        tasks: db.tasks.filter((x) => x.roomId === roomId).length,
        kbDocs: db.kbDocs.filter((x) => x.roomId === roomId).length,
      };
    },

    // ---- holder accounts ----
    async listHolderAccounts(userId) {
      return db.holderAccounts.filter((a) => a.userId === userId);
    },
    async upsertHolderAccount(a) {
      const idx = db.holderAccounts.findIndex((x) => x.id === a.id);
      if (idx >= 0) db.holderAccounts[idx] = { ...db.holderAccounts[idx], ...a };
      else db.holderAccounts.push(a);
      save();
      return db.holderAccounts.find((x) => x.id === a.id);
    },
    async deleteHolderAccount(userId, accountId) {
      db.holderAccounts = db.holderAccounts.filter((a) => !(a.id === accountId && a.userId === userId));
      save();
    },

    // ---- messages ----
    async listMessages(roomId, limit) {
      return db.messages.filter((x) => x.roomId === roomId).slice(-limit);
    },
    async createMessage(m) { db.messages.push(m); save(); return m; },
    async lastMessage(roomId) {
      const list = db.messages.filter((x) => x.roomId === roomId);
      return list[list.length - 1] || null;
    },

    // ---- tasks ----
    async listTasks(roomId, status) {
      let list = db.tasks.filter((x) => x.roomId === roomId);
      if (status) list = list.filter((t) => t.status === status);
      return list;
    },
    async listAllTasks(status) {
      return status ? db.tasks.filter((t) => t.status === status) : db.tasks;
    },
    async findTask(id) { return db.tasks.find((t) => t.id === id) || null; },
    async findTaskInRoom(id, roomId) {
      return db.tasks.find((t) => t.id === id && t.roomId === roomId) || null;
    },
    async createTask(t) { db.tasks.push(t); save(); return t; },
    async updateTask(id, patch) {
      const t = db.tasks.find((x) => x.id === id);
      if (!t) return null;
      Object.assign(t, patch);
      save();
      return t;
    },
    async claimTask(id, owner) {
      const t = db.tasks.find((x) => x.id === id);
      if (!t) throw notFound(id);
      if (!String(owner || '').trim()) {
        const e = new Error('owner wajib diisi');
        e.code = 'BAD_OWNER';
        throw e;
      }
      if (t.owner && t.owner !== owner && t.status === 'IN_PROGRESS') {
        const e = new Error('tugas ini sudah diklaim ' + t.owner + ' (IN_PROGRESS). Jangan ambil alih tanpa bahas dulu di chat.');
        e.code = 'CONFLICT';
        throw e;
      }
      t.owner = owner;
      t.status = 'IN_PROGRESS';
      save();
      return t;
    },
    async listBridgePending(owner) {
      const marker = '[' + String(owner || '').toLowerCase() + ']';
      return db.tasks.filter((t) => {
        if (t.status !== 'TODO') return false;
        if (!(t.owner === owner || t.owner === '')) return false;
        const hay = (String(t.notes || '') + ' ' + String(t.title || '')).toLowerCase();
        if (!hay.includes(marker)) return false;
        const room = db.rooms.find((r) => r.id === t.roomId);
        return !!room && (room.agents || []).some((a) => a.name === owner);
      });
    },

    // ---- kb / shop ----
    async listKbDocs(roomId) { return db.kbDocs.filter((x) => x.roomId === roomId); },
    async findKbDoc(id, roomId) {
      return db.kbDocs.find((x) => x.id === id && x.roomId === roomId) || null;
    },
    async createKbDoc(doc) { db.kbDocs.push(doc); save(); return doc; },
    async listShopItems() { return db.shopItems; },
  };
}

module.exports = { createJsonStore };
