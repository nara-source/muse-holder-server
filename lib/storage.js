// lib/storage.js — Penyimpanan lampiran room di Supabase Storage
// (v2.4.2, revisi 1.1.13: "tautan tetap aktif selama room masih ada").
//
// AKAR MASALAH (insiden Darah, 2026-12-07 03:41 WIB): lampiran room
// v2.6 disimpan di disk Railway (data/attachments/<roomId>/). Disk
// Railway TIDAK permanen — redeploy / restart container menghapusnya,
// jadi URL /api/rooms/:id/attachments/<file> mati tanpa jejak. Selain
// itu URL Muse mentah (signed, kadaluarsa) sempat bocor ke balon room
// lewat teks balasan / jalur gagal-unduh (lihat RelayLogic app).
//
// DESAIN v2.4.2:
//   * Upload BARU -> Supabase Storage, bucket publik khusus
//     (default `room-attachments`, env HOLDER_ATTACHMENT_BUCKET).
//     Objek: <roomId>/<att_uid>-<nama-aman>. URL yang dikembalikan
//     adalah URL PUBLIK TANPA EXPIRY:
//     <SUPABASE_URL>/storage/v1/object/public/<bucket>/<roomId>/<file>
//     — hidup selama objeknya ada, tidak ada signed URL / TTL.
//   * Bila Storage TIDAK terkonfigurasi (SUPABASE_URL /
//     SUPABASE_SERVICE_ROLE_KEY kosong — dev lokal / store json),
//     upload jatuh ke disk lama (fallback, perilaku v2.6) supaya
//     server tetap jalan; health melaporkan attachmentStorage.
//   * Endpoint unduh lama /api/rooms/:id/attachments/<file> TETAP
//     melayani file disk lama (kompatibilitas mundur).
//   * Hapus room -> hapus juga objek Storage room itu (list prefix
//     <roomId>/ lalu delete batch) + hapus disk lama.
//   * Service-role key HANYA dipakai server (header apikey +
//     Authorization Bearer), TIDAK PERNAH di-log / masuk URL / query.
//     Bucket bersifat publik-baca supaya URL permanen bisa dibuka
//     siapa pun yang punya tautan (sama seperti keamanan URL disk
//     lama: uid acak yang tidak bisa ditebak). Tulis/hapus hanya
//     lewat service-role key ini.
//   * Node stdlib saja (fetch bawaan Node 22), tanpa dependensi —
//     sama seperti store/supabase-store.js.
'use strict';

const DEFAULT_BUCKET = 'room-attachments';
const MAX_LIST = 1000;

function storageBucket() {
  const b = String(process.env.HOLDER_ATTACHMENT_BUCKET || '').trim();
  return b || DEFAULT_BUCKET;
}

function supabaseOrigin() {
  const u = String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  return u || null;
}

/** Klasifikasi URL lampiran — dipakai sanitizeAttachment di server.js:
 *    disk    = path relatif /api/rooms/<id>/attachments/<file> (v2.6)
 *    storage = URL publik Supabase Storage bucket lampiran ini
 *    external= URL https lain (termasuk URL Muse mentah) — DITOLAK
 *              sebagai lampiran tersimpan (bukan salinan permanen)
 *    invalid = bukan keduanya / bentuk tidak dikenal
 *  Supabase origin + bucket boleh di-override (unit test). */
function classifyAttachmentUrl(url, opts) {
  const u = String(url || '').trim();
  if (!u || u.length > 2048) return 'invalid';
  if (u.startsWith('/api/rooms/')) return 'disk';
  // URL absolut yang path-nya /api/rooms/... = lampiran disk server
  // ini (app mengabsolutkan path relatif saat membaca pesan).
  if (/^https?:\/\//i.test(u)) {
    try {
      if (new URL(u).pathname.startsWith('/api/rooms/')) return 'disk';
    } catch (_) { return 'invalid'; }
  }
  const origin = (opts && opts.supabaseOrigin) || supabaseOrigin();
  const bucket = (opts && opts.bucket) || storageBucket();
  if (!origin) return /^https?:\/\//i.test(u) ? 'external' : 'invalid';
  const prefix = origin + '/storage/v1/object/public/' + bucket + '/';
  if (u.startsWith(prefix)) {
    const rest = u.slice(prefix.length);
    // Objek harus <roomId>/<file>, tanpa .. / path kosong.
    if (rest && !rest.includes('..') && rest.includes('/')) return 'storage';
    return 'invalid';
  }
  return /^https?:\/\//i.test(u) ? 'external' : 'invalid';
}

/** URL publik permanen untuk objek <roomId>/<file> di bucket ini. */
function publicUrlFor(roomId, file, opts) {
  const origin = (opts && opts.supabaseOrigin) || supabaseOrigin();
  const bucket = (opts && opts.bucket) || storageBucket();
  if (!origin) return null;
  return origin + '/storage/v1/object/public/' + bucket + '/' +
    encodeURIComponent(String(roomId)) + '/' + encodeURIComponent(String(file));
}

function createAttachmentStorage(opts) {
  const o = opts || {};
  const origin = o.supabaseUrl || supabaseOrigin();
  const key = o.serviceRoleKey || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  const bucket = o.bucket || storageBucket();
  const doFetch = o.fetchImpl || globalThis.fetch;
  const configured = Boolean(origin && key && typeof doFetch === 'function');
  const base = origin ? String(origin).replace(/\/+$/, '') : '';

  function headers(contentType) {
    const h = { apikey: key, Authorization: 'Bearer ' + key };
    if (contentType) h['Content-Type'] = contentType;
    return h;
  }

  async function upload(roomId, file, bytes, mime) {
    if (!configured) throw new Error('storage tidak terkonfigurasi');
    const objectPath = String(roomId) + '/' + String(file);
    const res = await doFetch(
      base + '/storage/v1/object/' + bucket + '/' +
        encodeURIComponent(String(roomId)) + '/' + encodeURIComponent(String(file)),
      {
        method: 'POST',
        headers: { ...headers(mime || 'application/octet-stream'), 'x-upsert': 'true' },
        body: bytes,
      }
    );
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error('upload storage gagal (HTTP ' + res.status + '): ' + String(text).slice(0, 200));
    }
    return {
      objectPath,
      url: base + '/storage/v1/object/public/' + bucket + '/' + objectPath,
    };
  }

  /** Daftar objek di bawah prefix <roomId>/ (paginasi sederhana). */
  async function listRoomObjects(roomId) {
    const out = [];
    let offset = 0;
    for (;;) {
      const res = await doFetch(base + '/storage/v1/object/list/' + bucket, {
        method: 'POST',
        headers: headers('application/json'),
        body: JSON.stringify({
          prefix: String(roomId) + '/', limit: MAX_LIST, offset,
        }),
      });
      if (!res.ok) return out;
      const rows = await res.json().catch(() => []);
      if (!Array.isArray(rows) || rows.length === 0) break;
      for (const r of rows) {
        if (r && r.name) out.push(String(roomId) + '/' + String(r.name));
      }
      if (rows.length < MAX_LIST) break;
      offset += rows.length;
    }
    return out;
  }

  /** Hapus SEMUA objek room ini. Mengembalikan jumlah yang terhapus
   *  (best-effort: kegagalan satu batch tidak melempar — pemanggil
   *  hapus room tetap berhasil, sisa objek tidak merusak room lain). */
  async function deleteRoom(roomId) {
    if (!configured) return 0;
    let deleted = 0;
    try {
      const objects = await listRoomObjects(roomId);
      for (let i = 0; i < objects.length; i += 100) {
        const batch = objects.slice(i, i + 100);
        try {
          const res = await doFetch(base + '/storage/v1/object/' + bucket, {
            method: 'DELETE',
            headers: headers('application/json'),
            body: JSON.stringify({ prefixes: batch }),
          });
          if (res.ok) deleted += batch.length;
        } catch (_) { /* batch gagal — lanjut batch berikutnya */ }
      }
    } catch (_) { /* list gagal — tidak ada yang dihapus */ }
    return deleted;
  }

  return {
    configured,
    bucket,
    origin: base || null,
    upload,
    listRoomObjects,
    deleteRoom,
  };
}

module.exports = {
  DEFAULT_BUCKET,
  MAX_LIST,
  storageBucket,
  supabaseOrigin,
  classifyAttachmentUrl,
  publicUrlFor,
  createAttachmentStorage,
};
