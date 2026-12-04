// test/run.js — Unit test Muse Holder Server v2.0 (Node assert + node:test,
// tanpa dependensi, tanpa jaringan nyata).
//
// Yang diuji:
//   1. JWT server: sign/verify round-trip, token palsu ditolak, token
//      kedaluwarsa ditolak, secret salah ditolak.
//   2. Validasi Google tokeninfo dengan MOCK fetch — TIDAK PERNAH memanggil
//      Google asli (mock menegaskan URL yang dipanggil tokeninfo).
//   3. claim_task() ada di store/schema.sql (fungsi + SELECT ... FOR UPDATE
//      + errcode 23505/ P0002 / 22023).
//   4. Sync upsert dedupe (logika murni lib/sync.js): duplikat by id,
//      yang terbaru menang; field kredensial dibuang; room orang lain ditolak.
// Jalankan: npm test   (atau: node --test test/run.js)
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { signJwt, verifyJwt, verifyGoogleIdToken, GOOGLE_TOKENINFO_URL } = require('../lib/auth');
const { sanitizeHolderAccount, sanitizeSyncPayload, dedupeById, mergeSync } = require('../lib/sync');

// ---- 1. JWT ----
test('JWT: sign/verify round-trip', () => {
  const token = signJwt({ sub: 'user_1', email: 'a@b.id', name: 'Fikri' }, 'rahasia-kuat', 3600);
  const payload = verifyJwt(token, 'rahasia-kuat');
  assert.ok(payload);
  assert.equal(payload.sub, 'user_1');
  assert.equal(payload.email, 'a@b.id');
  assert.ok(payload.exp > Math.floor(Date.now() / 1000));
});

test('JWT: token palsu / secret salah / kedaluwarsa ditolak', () => {
  const token = signJwt({ sub: 'user_1' }, 'rahasia-kuat', 3600);
  // Ubah 1 karakter payload (karakter pertama diganti yang lain) ->
  // signature tidak cocok.
  const parts = token.split('.');
  const first = parts[1][0] === 'A' ? 'B' : 'A';
  const tampered = parts[0] + '.' + first + parts[1].slice(1) + '.' + parts[2];
  assert.equal(verifyJwt(tampered, 'rahasia-kuat'), null);
  assert.equal(verifyJwt(token, 'secret-lain'), null);
  assert.equal(verifyJwt('bukan.jwt', 'rahasia-kuat'), null);
  assert.equal(verifyJwt('', 'rahasia-kuat'), null);
  // Kedaluwarsa: exp di masa lalu.
  const expired = signJwt({ sub: 'user_1' }, 'rahasia-kuat', -10);
  assert.equal(verifyJwt(expired, 'rahasia-kuat'), null);
});

// ---- 2. Google tokeninfo (mock fetch) ----
function mockFetch(info, ok = true) {
  return async (url) => {
    assert.ok(String(url).startsWith(GOOGLE_TOKENINFO_URL), 'harus memanggil tokeninfo Google, bukan URL lain');
    assert.ok(String(url).includes('id_token='), 'idToken harus dikirim sebagai query');
    return { ok, json: async () => info };
  };
}
const VALID_INFO = {
  sub: 'google-123', email: 'Fikri@Gmail.com', name: 'Fikri',
  picture: 'https://example.invalid/pic.jpg',
  aud: 'CLIENT-ID-UJI.apps.googleusercontent.com',
  iss: 'https://accounts.google.com',
  exp: String(Math.floor(Date.now() / 1000) + 3600),
};

test('Google tokeninfo: token valid diterima + email dinormalisasi', async () => {
  const g = await verifyGoogleIdToken('token-palsu-untuk-test', 'CLIENT-ID-UJI.apps.googleusercontent.com', mockFetch(VALID_INFO));
  assert.equal(g.sub, 'google-123');
  assert.equal(g.email, 'fikri@gmail.com'); // lowercase
  assert.equal(g.name, 'Fikri');
});

test('Google tokeninfo: aud salah / iss salah / kedaluwarsa / HTTP error ditolak', async () => {
  await assert.rejects(
    verifyGoogleIdToken('t', 'CLIENT-ID-UJI.apps.googleusercontent.com', mockFetch({ ...VALID_INFO, aud: 'client-lain' })),
    /aud tidak cocok/);
  await assert.rejects(
    verifyGoogleIdToken('t', 'CLIENT-ID-UJI.apps.googleusercontent.com', mockFetch({ ...VALID_INFO, iss: 'https://evil.example' })),
    /issuer tidak dikenal/);
  await assert.rejects(
    verifyGoogleIdToken('t', 'CLIENT-ID-UJI.apps.googleusercontent.com', mockFetch({ ...VALID_INFO, exp: String(Math.floor(Date.now() / 1000) - 10) })),
    /kedaluwarsa/);
  await assert.rejects(
    verifyGoogleIdToken('t', 'CLIENT-ID-UJI.apps.googleusercontent.com', mockFetch({ error: 'invalid_token' }, false)),
    /tidak valid/);
  await assert.rejects(
    verifyGoogleIdToken('', 'CLIENT-ID-UJI.apps.googleusercontent.com', mockFetch(VALID_INFO)),
    /idToken wajib diisi/);
});

// ---- 3. claim_task() di schema.sql ----
test('schema.sql: claim_task() atomik ada + errcode lengkap', () => {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'store', 'schema.sql'), 'utf8');
  assert.ok(sql.includes('create or replace function claim_task'), 'fungsi claim_task harus ada');
  assert.ok(sql.includes('for update'), 'claim_task harus SELECT ... FOR UPDATE');
  assert.ok(sql.includes("errcode = '23505'"), 'konflik klaim -> 23505 (HTTP 409)');
  assert.ok(sql.includes("errcode = 'P0002'"), 'tugas hilang -> P0002 (HTTP 404)');
  assert.ok(sql.includes("errcode = '22023'"), 'owner kosong -> 22023 (HTTP 400)');
  assert.ok(sql.includes('holder_accounts'), 'tabel holder_accounts harus ada');
  assert.ok(sql.includes('google_sub'), 'kolom google_sub harus ada');
  assert.ok(sql.includes('rooms'), 'tabel rooms harus ada');
  assert.ok(!sql.toLowerCase().includes('demo1234'), 'skema TIDAK BOLEH berisi password demo');
});

// ---- 4. Sync dedupe (logika murni) ----
test('sync: dedupe by id — duplikat terbaru menang', () => {
  const list = [
    { id: 'acc-1', name: 'Lama', updatedAt: '2026-12-05T00:00:00Z' },
    { id: 'acc-1', name: 'Baru', updatedAt: '2026-12-05T01:00:00Z' },
    { id: 'acc-2', name: 'Lain' },
    { id: 'acc-2', name: 'Lain-2' }, // tanpa waktu -> yang terakhir menang
  ];
  const out = dedupeById(list);
  assert.equal(out.length, 2);
  assert.equal(out.find((x) => x.id === 'acc-1').name, 'Baru');
  assert.equal(out.find((x) => x.id === 'acc-2').name, 'Lain-2');
});

test('sync: field kredensial DIBUANG dari akun Muse', () => {
  const a = sanitizeHolderAccount({
    id: 'acc-1', name: 'Muse 1', email: 'a@b.id', url: 'https://muse.example',
    password: 'JANGAN-SIMPAN', token: 'sekret', cookie: 'sid=xyz',
    sessionToken: 'abc', idToken: 'google-token', colorIndex: 2, slot: 1,
    lastActive: '2026-12-05T00:00:00Z', hasSession: true,
  });
  assert.ok(a);
  assert.equal(a.id, 'acc-1');
  assert.equal(a.password, undefined);
  assert.equal(a.token, undefined);
  assert.equal(a.cookie, undefined);
  assert.equal(a.sessionToken, undefined);
  assert.equal(a.idToken, undefined);
  assert.equal(a.hasSession, true);
  assert.equal(sanitizeHolderAccount({ id: '', name: 'x' }), null);
});

test('sync: room orang lain ditolak, room sendiri diterima; merge gabung', () => {
  const clean = sanitizeSyncPayload({
    accounts: [{ id: 'acc-1', name: 'Muse' }],
    rooms: [
      { id: 'room-milikku', ownerId: 'user-1', name: 'Punyaku' },
      { id: 'room-orang', ownerId: 'user-9', name: 'Bukan punyaku' },
      { id: 'room-member', members: ['user-1'], name: 'Aku member' },
    ],
    messages: [{ id: 'msg-1', roomId: 'room-milikku', sender: 'Fikri', text: 'halo' }],
  }, 'user-1');
  assert.deepEqual(clean.rooms.map((r) => r.id), ['room-milikku', 'room-member']);
  assert.equal(clean.messages.length, 1);

  const merged = mergeSync(
    { accounts: [{ id: 'acc-1', name: 'Lama' }], rooms: [], messages: [], tasks: [] },
    { accounts: [{ id: 'acc-1', name: 'Baru' }, { id: 'acc-2', name: 'Kedua' }], rooms: [], messages: [], tasks: [] },
  );
  assert.equal(merged.accounts.length, 2);
  assert.equal(merged.accounts.find((x) => x.id === 'acc-1').name, 'Baru');
});
