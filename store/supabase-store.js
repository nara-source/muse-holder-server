// store/supabase-store.js — implementasi store di atas Supabase Postgres
// (UTAMA untuk Muse Holder v2.0).
//
// PILIHAN STORE (keputusan Tim Server, 2026-12-05):
//   Dipilih (b) REST PostgREST via fetch bawaan Node 22 — BUKAN (a) psql CLI.
//   Alasan:
//     1. Image Node Railway (node:22-slim) TIDAK punya psql; (a) butuh
//        Dockerfile yang install postgresql-client (+apt, +waktu build,
//        +permukaan gagal baru). (b) jalan di image Node polos.
//     2. Tanpa dependensi: fetch bawaan Node 22, tanpa driver pg/axios.
//     3. Satu-satunya yang butuh SQL mentah adalah claim_task() — itu
//        dipanggil sebagai RPC PostgREST (/rest/v1/rpc/claim_task),
//        tetap atomik di DB (SELECT ... FOR UPDATE di dalam fungsi).
//     4. Kredensial hanya lewat env SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY;
//        key TIDAK PERNAH di-log, TIDAK PERNAH masuk URL/query.
//   Kelemahan yang diakui: satu HTTP request per operasi (tanpa transaksi
//   multi-statement); klaim atomik tetap aman karena di fungsi DB.
//   Bila suatu saat butuh transaksi kompleks, barulah pertimbangkan (a).
//
// Prasyarat: project Supabase BARU khusus Holder + store/schema.sql sudah
// dijalankan di SQL Editor (lihat README). init() memverifikasi tabel users
// bisa dibaca; bila belum ada, lempar error yang menjelaskan langkah itu.
//
// PostgREST: base SUPABASE_URL + /rest/v1/<tabel>, header apikey +
// Authorization: Bearer <service_role>. Filter: ?email=eq.<nilai> (nilai
// di-encode). Insert/update mengembalikan baris bila Prefer:
// return=representation. Upsert: Prefer: resolution=merge-duplicates +
// ?on_conflict=<kolom>.
'use strict';

const SCHEMA_HINT = ' (jalankan store/schema.sql di SQL Editor project Supabase baru khusus Holder)';

// ---- mapper baris snake_case (DB) -> camelCase (kontrak API) ----
const mapUser = (r) => r && {
  id: r.id, name: r.name, email: r.email,
  passHash: r.pass_hash || null, salt: r.salt || null,
  googleSub: r.google_sub || null, authProvider: r.auth_provider || 'local',
  avatarUrl: r.avatar_url || null, createdAt: r.created_at,
};
const mapSession = (r) => r && {
  token: r.token, userId: r.user_id, createdAt: r.created_at,
};
const mapRoom = (r) => r && {
  id: r.id, name: r.name, description: r.description,
  ownerId: r.owner_id, code: r.code || null,
  members: Array.isArray(r.members) ? r.members : [],
  agents: Array.isArray(r.agents) ? r.agents : [],
  moderator: r.moderator || null,
  createdAt: r.created_at,
};
const mapMessage = (r) => r && {
  id: r.id, roomId: r.room_id, sender: r.sender,
  text: r.text, kind: r.kind, ts: r.ts,
};
const mapTask = (r) => r && {
  id: r.id, roomId: r.room_id, title: r.title, owner: r.owner,
  status: r.status, files: r.files, branch: r.branch,
  dependsOn: r.depends_on || [], notes: r.notes,
  createdAt: r.created_at, updatedAt: r.updated_at,
};
const mapKbDoc = (r) => r && {
  id: r.id, roomId: r.room_id, title: r.title,
  filename: r.filename, size: r.size, createdAt: r.created_at,
};
const mapShopItem = (r) => r && {
  id: r.id, name: r.name, desc: r.desc, price: r.price, tag: r.tag,
};
const mapHolderAccount = (r) => r && {
  id: r.id, userId: r.user_id, name: r.name, email: r.email,
  url: r.url, colorIndex: r.color_index, slot: r.slot,
  lastActive: r.last_active, hasSession: r.has_session,
  createdAt: r.created_at, updatedAt: r.updated_at,
};

// Balik: camelCase -> snake_case untuk tulis.
function toUserRow(u) {
  return {
    id: u.id, name: u.name, email: u.email,
    pass_hash: u.passHash ?? null, salt: u.salt ?? null,
    google_sub: u.googleSub ?? null,
    auth_provider: u.authProvider || 'local',
    avatar_url: u.avatarUrl ?? null,
    created_at: u.createdAt,
  };
}
function toRoomRow(r) {
  return {
    id: r.id, name: r.name, description: r.description || '',
    owner_id: r.ownerId || null, code: r.code || null,
    members: Array.isArray(r.members) ? r.members : [],
    agents: Array.isArray(r.agents) ? r.agents : [],
    moderator: r.moderator ?? null,
    created_at: r.createdAt,
  };
}
function toAccountRow(a) {
  return {
    id: a.id, user_id: a.userId, name: a.name || 'Muse',
    email: a.email || '', url: a.url || '',
    color_index: a.colorIndex || 0, slot: a.slot || 0,
    last_active: a.lastActive || null, has_session: !!a.hasSession,
    created_at: a.createdAt, updated_at: a.updatedAt,
  };
}

function createSupabaseStore(supabaseUrl, serviceRoleKey, fetchImpl) {
  const base = String(supabaseUrl).replace(/\/+$/, '');
  const key = serviceRoleKey;
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') throw new Error('fetch tidak tersedia (butuh Node 22+)');

  async function rest(table, opts) {
    const o = opts || {};
    const method = o.method || 'GET';
    const qs = new URLSearchParams();
    qs.set('select', o.select || '*');
    for (const [k, v] of Object.entries(o.filter || {})) qs.set(k, v);
    if (o.order) qs.set('order', o.order);
    if (o.limit !== undefined) qs.set('limit', String(o.limit));
    if (o.onConflict) qs.set('on_conflict', o.onConflict);
    const url = base + '/rest/v1/' + table + '?' + qs.toString();
    const headers = {
      apikey: key,
      Authorization: 'Bearer ' + key,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    if (o.prefer) headers.Prefer = o.prefer;
    let res;
    try {
      res = await doFetch(url, {
        method,
        headers,
        body: o.body === undefined ? undefined : JSON.stringify(o.body),
      });
    } catch (e) {
      throw new Error('tidak bisa menghubungi Supabase (' + table + '): ' + e.message);
    }
    let data = null;
    try { data = await res.json(); } catch (_) { data = null; }
    if (!res.ok) {
      const msg = (data && (data.message || data.hint)) || ('HTTP ' + res.status);
      const e = new Error('Supabase ' + table + ': ' + msg);
      e.status = res.status;
      e.body = data;
      throw e;
    }
    return data;
  }
  // Satu baris: GET .../limit=1 -> rows[0]; POST/PATCH dengan
  // return=representation -> rows[0].
  async function one(table, opts) {
    const rows = await rest(table, opts);
    return Array.isArray(rows) ? (rows[0] || null) : rows;
  }
  // JANGAN encodeURIComponent di sini: rest() sudah memakai URLSearchParams
  // yang meng-encode nilai sekali. Encode ganda bikin filter email jadi
  // 'eq.ujiapi%2540gmail.com' -> PostgREST mencari email berisi '%40'
  // sehingga findUserByEmail SELALU null (login lokal tidak pernah bisa,
  // cek duplikat register lolos sampai kena unique constraint DB).
  function eq(v) { return 'eq.' + String(v); }

  function classifyClaimError(e, taskId) {
    const msg = String((e.body && e.body.message) || e.message || '');
    if (msg.includes('sudah diklaim')) {
      const err = new Error(msg.replace(/^ERROR:\s*/, ''));
      err.code = 'CONFLICT';
      return err;
    }
    if (msg.includes('tidak ditemukan')) {
      const err = new Error('tugas tidak ditemukan: ' + taskId);
      err.code = 'NOT_FOUND';
      return err;
    }
    if (msg.includes('owner wajib diisi')) {
      const err = new Error('owner wajib diisi');
      err.code = 'BAD_OWNER';
      return err;
    }
    return e;
  }

  return {
    kind: 'supabase',
    async init() {
      // Verifikasi koneksi + skema: tabel users harus bisa dibaca.
      try {
        await rest('users', { limit: 1 });
      } catch (e) {
        throw new Error('Supabase belum siap' + SCHEMA_HINT + ' — ' + e.message);
      }
    },

    async counts() {
      // PostgREST: Prefer: count=exact + select minimal, baca content-range.
      async function count(table) {
        const url = base + '/rest/v1/' + table + '?select=id';
        const res = await doFetch(url, {
          headers: {
            apikey: key, Authorization: 'Bearer ' + key,
            Prefer: 'count=exact',
          },
        });
        const range = res.headers && res.headers.get ? res.headers.get('content-range') : null;
        const m = range && range.match(/\/(\d+)/);
        if (m) return Number(m[1]);
        const rows = await res.json().catch(() => []);
        return Array.isArray(rows) ? rows.length : 0;
      }
      const [users, rooms, messages, tasks] = await Promise.all([
        count('users'), count('rooms'), count('messages'), count('tasks'),
      ]);
      return { users, rooms, messages, tasks };
    },

    // ---- users / sessions ----
    async findUserByEmail(email) {
      return mapUser(await one('users', { filter: { email: eq(email) }, limit: 1 }));
    },
    async findUserById(id) {
      return mapUser(await one('users', { filter: { id: eq(id) }, limit: 1 }));
    },
    async findUserByGoogleSub(sub) {
      return mapUser(await one('users', { filter: { google_sub: eq(sub) }, limit: 1 }));
    },
    async createUser(u) {
      return mapUser(await one('users', {
        method: 'POST', body: toUserRow(u), prefer: 'return=representation',
      }));
    },
    async updateUser(id, patch) {
      const row = {};
      if (patch.name !== undefined) row.name = patch.name;
      if (patch.avatarUrl !== undefined) row.avatar_url = patch.avatarUrl;
      if (patch.authProvider !== undefined) row.auth_provider = patch.authProvider;
      if (patch.googleSub !== undefined) row.google_sub = patch.googleSub;
      if (patch.passHash !== undefined) row.pass_hash = patch.passHash;
      if (patch.salt !== undefined) row.salt = patch.salt;
      if (Object.keys(row).length === 0) return this.findUserById(id);
      return mapUser(await one('users', {
        method: 'PATCH', filter: { id: eq(id) }, body: row, prefer: 'return=representation',
      }));
    },
    async findSession(token) {
      return mapSession(await one('sessions', { filter: { token: eq(token) }, limit: 1 }));
    },
    async createSession(s) {
      return mapSession(await one('sessions', {
        method: 'POST',
        body: { token: s.token, user_id: s.userId, created_at: s.createdAt },
        prefer: 'return=representation',
      }));
    },
    async deleteSession(token) {
      await rest('sessions', { method: 'DELETE', filter: { token: eq(token) } });
    },

    // ---- rooms ----
    async listRooms() {
      return (await rest('rooms', { order: 'created_at.asc,id.asc' })).map(mapRoom);
    },
    async listRoomsForUser(userId) {
      const rooms = await this.listRooms();
      return rooms.filter((r) => r.ownerId === userId || (r.members || []).includes(userId));
    },
    async findRoom(id) {
      return mapRoom(await one('rooms', { filter: { id: eq(id) }, limit: 1 }));
    },
    async findRoomByCode(code) {
      if (!code) return null;
      return mapRoom(await one('rooms', { filter: { code: eq(String(code).toUpperCase()) }, limit: 1 }));
    },
    async createRoom(r) {
      return mapRoom(await one('rooms', {
        method: 'POST', body: toRoomRow(r), prefer: 'return=representation',
      }));
    },
    async updateRoomAgents(roomId, agents) {
      return mapRoom(await one('rooms', {
        method: 'PATCH', filter: { id: eq(roomId) },
        body: { agents }, prefer: 'return=representation',
      }));
    },
    async updateRoomModerator(roomId, moderator) {
      return mapRoom(await one('rooms', {
        method: 'PATCH', filter: { id: eq(roomId) },
        body: { moderator: moderator ?? null }, prefer: 'return=representation',
      }));
    },
    async updateRoomMembers(roomId, members) {
      return mapRoom(await one('rooms', {
        method: 'PATCH', filter: { id: eq(roomId) },
        body: { members }, prefer: 'return=representation',
      }));
    },
    async roomCounts(roomId) {
      const [messages, tasks, kbDocs] = await Promise.all([
        rest('messages', { select: 'id', filter: { room_id: eq(roomId) }, limit: 10000 }),
        rest('tasks', { select: 'id', filter: { room_id: eq(roomId) }, limit: 10000 }),
        rest('kb_docs', { select: 'id', filter: { room_id: eq(roomId) }, limit: 10000 }),
      ]);
      return { messages: messages.length, tasks: tasks.length, kbDocs: kbDocs.length };
    },

    // ---- holder accounts (akun Muse yang di-sync dari HP) ----
    async listHolderAccounts(userId) {
      return (await rest('holder_accounts', {
        filter: { user_id: eq(userId) }, order: 'slot.asc,id.asc',
      })).map(mapHolderAccount);
    },
    async upsertHolderAccount(a) {
      return mapHolderAccount(await one('holder_accounts', {
        method: 'POST', body: toAccountRow(a),
        prefer: 'return=representation,resolution=merge-duplicates',
        onConflict: 'id',
      }));
    },
    async deleteHolderAccount(userId, accountId) {
      await rest('holder_accounts', {
        method: 'DELETE', filter: { id: eq(accountId), user_id: eq(userId) },
      });
    },

    // ---- messages ----
    async listMessages(roomId, limit) {
      const n = Math.max(1, Math.min(parseInt(limit, 10) || 200, 500));
      const rows = await rest('messages', {
        filter: { room_id: eq(roomId) }, order: 'seq.desc', limit: n,
      });
      return rows.reverse().map(mapMessage);
    },
    async createMessage(m) {
      return mapMessage(await one('messages', {
        method: 'POST',
        body: {
          id: m.id, room_id: m.roomId, sender: m.sender,
          text: m.text, kind: m.kind || 'chat', ts: m.ts,
        },
        prefer: 'return=representation',
      }));
    },
    async lastMessage(roomId) {
      return mapMessage(await one('messages', {
        filter: { room_id: eq(roomId) }, order: 'seq.desc', limit: 1,
      }));
    },

    // ---- tasks ----
    async listTasks(roomId, status) {
      const filter = { room_id: eq(roomId) };
      if (status) filter.status = eq(status);
      return (await rest('tasks', { filter, order: 'created_at.asc,id.asc' })).map(mapTask);
    },
    async listAllTasks(status) {
      const filter = {};
      if (status) filter.status = eq(status);
      return (await rest('tasks', { filter, order: 'created_at.asc,id.asc' })).map(mapTask);
    },
    async findTask(id) {
      return mapTask(await one('tasks', { filter: { id: eq(id) }, limit: 1 }));
    },
    async findTaskInRoom(id, roomId) {
      return mapTask(await one('tasks', {
        filter: { id: eq(id), room_id: eq(roomId) }, limit: 1,
      }));
    },
    async createTask(t) {
      return mapTask(await one('tasks', {
        method: 'POST',
        body: {
          id: t.id, room_id: t.roomId, title: t.title, owner: t.owner || '',
          status: t.status || 'TODO', files: t.files || '', branch: t.branch || '',
          depends_on: Array.isArray(t.dependsOn) ? t.dependsOn : [],
          notes: t.notes || '', created_at: t.createdAt, updated_at: t.updatedAt,
        },
        prefer: 'return=representation',
      }));
    },
    async updateTask(id, patch) {
      const row = {};
      for (const k of ['status', 'owner', 'title', 'files', 'branch', 'notes']) {
        if (patch[k] !== undefined) row[k] = patch[k];
      }
      if (Array.isArray(patch.dependsOn)) row.depends_on = patch.dependsOn;
      if (patch.updatedAt !== undefined) row.updated_at = patch.updatedAt;
      if (Object.keys(row).length === 0) return this.findTask(id);
      return mapTask(await one('tasks', {
        method: 'PATCH', filter: { id: eq(id) }, body: row, prefer: 'return=representation',
      }));
    },
    async claimTask(id, owner) {
      // RPC PostgREST: POST /rest/v1/rpc/claim_task {p_task_id, p_owner}.
      // Fungsi DB tetap atomik (SELECT ... FOR UPDATE di dalamnya).
      try {
        const url = base + '/rest/v1/rpc/claim_task';
        const res = await doFetch(url, {
          method: 'POST',
          headers: {
            apikey: key, Authorization: 'Bearer ' + key,
            'Content-Type': 'application/json', Accept: 'application/json',
          },
          body: JSON.stringify({ p_task_id: id, p_owner: owner }),
        });
        let data = null;
        try { data = await res.json(); } catch (_) { data = null; }
        if (!res.ok) {
          const e = new Error((data && data.message) || ('HTTP ' + res.status));
          e.body = data;
          throw e;
        }
        if (!data) {
          const e = new Error('tugas tidak ditemukan: ' + id);
          e.code = 'NOT_FOUND';
          throw e;
        }
        return mapTask(data);
      } catch (e) {
        throw classifyClaimError(e, id);
      }
    },
    async listBridgePending(owner) {
      const marker = '[' + String(owner || '').toLowerCase() + ']';
      const tasks = await this.listAllTasks('TODO');
      const rooms = await this.listRooms();
      const roomById = new Map(rooms.map((r) => [r.id, r]));
      return tasks.filter((t) => {
        if (!(t.owner === owner || t.owner === '')) return false;
        const hay = (String(t.notes || '') + ' ' + String(t.title || '')).toLowerCase();
        if (!hay.includes(marker)) return false;
        const room = roomById.get(t.roomId);
        return !!room && (room.agents || []).some((a) => a.name === owner);
      });
    },

    // ---- kb / shop ----
    async listKbDocs(roomId) {
      return (await rest('kb_docs', {
        filter: { room_id: eq(roomId) }, order: 'created_at.asc,id.asc',
      })).map(mapKbDoc);
    },
    async findKbDoc(id, roomId) {
      return mapKbDoc(await one('kb_docs', {
        filter: { id: eq(id), room_id: eq(roomId) }, limit: 1,
      }));
    },
    async createKbDoc(doc) {
      return mapKbDoc(await one('kb_docs', {
        method: 'POST',
        body: {
          id: doc.id, room_id: doc.roomId, title: doc.title,
          filename: doc.filename, size: parseInt(doc.size, 10) || 0,
          created_at: doc.createdAt,
        },
        prefer: 'return=representation',
      }));
    },
    async listShopItems() {
      return (await rest('shop_items', { order: 'id.asc' })).map(mapShopItem);
    },
  };
}

module.exports = { createSupabaseStore };
