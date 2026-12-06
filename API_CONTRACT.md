# Muse Holder Server v2.0 — Kontrak API & Arsitektur

Produk: **Muse Holder Server** — API + koordinator bridge standby agent 24/7.
Diadaptasi dari AgentSphere (server.js 755 baris, store, bridge koordinator).
Perbedaan utama dari AgentSphere: **data di Supabase Postgres** (project BARU
khusus Holder), **compute di Railway** (2 service: api + worker), **auth Google
+ JWT server**, **sync akun Muse antar-HP**, **join room by code**.

Stack: Node.js **22** stdlib saja (tanpa npm install, tanpa dependensi).
Railway image default Node 18 TIDAK cukup — pakai `node:22-slim` (Dockerfile).
Port: **8080** default (`PORT` env Railway), bind `0.0.0.0`.

## Arsitektur

```
HP Android (Muse Holder app)          Railway (compute saja)
  Google Sign-In -> idToken ---->  api: node server.js  ----REST PostgREST----> Supabase Postgres
  POST /api/sync (JWT)               (Supabase project BARU khusus Holder:
  GET  /api/sync (JWT)                users, holder_accounts, rooms,
                                     messages, tasks, kb_docs, shop_items)
                                     worker: node bridge/muse-holder-coordinator.js
                                       poll /api/bridge/rooms-state tiap 20 dtk
                                       -> inbox discuss-*.json -> outbox Muse
                                       -> POST /api/bridge/message|claim
```

- **JANGAN** pakai Postgres addon Railway untuk data Holder (Railway terlalu
  kecil penyimpanannya — keputusan user 2026-12-05 02:13 WIB).
- **JANGAN** pakai project Supabase lama (Nara/CMS).
- **JANGAN** pakai ForgeBase yang sedang dijual (jangan campur data Holder
  ke produk yang dijual).
- Store: `store/supabase-store.js` (REST PostgREST via fetch Node 22 —
  dipilih atas psql CLI karena image Node Railway tidak punya psql; alasan
  lengkap di header file itu) + fallback `store/json-store.js` (dev lokal,
  `data/data.json`). Ganti backend = ganti `HOLDER_STORE` / env Supabase.
- File isi KB tetap di disk `data/kb/<roomId>/` (bukan di DB); store hanya
  metadata. **Catatan Railway:** disk service api bersifat ephemeral —
  file KB hilang bila service di-redeploy; metadata tetap aman di Supabase.
  Bila KB harus persisten, pindahkan isi KB ke Supabase Storage (belum
  dikerjakan — di luar v2.0).

## Data (Supabase; bentuk JSON sama di kedua store)

```json
{
  "users": [{"id":"user_...","name":"Fikri","email":"...","passHash":null,"salt":null,"googleSub":"...","authProvider":"google|local","avatarUrl":"...","createdAt":"..."}],
  "sessions": [{"token":"...","userId":"...","createdAt":"..."}],
  "holderAccounts": [{"id":"acc_...","userId":"...","name":"Muse 1","email":"...","url":"...","colorIndex":0,"slot":0,"lastActive":"...","hasSession":true}],
  "rooms": [{"id":"room_...","name":"...","description":"...","ownerId":"...","code":"XXXX-XXXX","members":["user_..."],"agents":[{"id":"agent_...","name":"Muse","role":"Koordinator — agen utama","kind":"muse"}],"createdAt":"..."}],
  "messages": [{"id":"msg_...","roomId":"...","sender":"Fikri|Muse|Muse Holder","text":"...","kind":"chat|system","ts":"..."}],
  "tasks": [{"id":"task_...","roomId":"...","title":"...","owner":"","status":"TODO|IN_PROGRESS|DONE|BLOCKED|WAITING_FOR_OTHER","files":"","branch":"","dependsOn":[],"notes":"","createdAt":"...","updatedAt":"..."}],
  "kbDocs": [{"id":"kb_...","roomId":"...","title":"...","filename":"...","size":0,"createdAt":"..."}],
  "shopItems": [{"id":"shop_...","name":"Agen Riset","desc":"...","price":0,"tag":"Segera hadir"}]
}
```

- `users.pass_hash` / `salt` **NULLABLE** — user Google tidak punya password.
- `rooms.code` UNIQUE (`XXXX-XXXX`, tanpa 0/O/1/I) + `rooms.members` JSONB
  (owner selalu member pertama). Join by code: `POST /api/rooms/join`.
- `holder_accounts`: metadata akun Muse saja — **TIDAK PERNAH** password,
  token Google, atau cookie (dibuang `lib/sync.js` sebelum simpan).
- Seed: **MINIMAL** — hanya 6 item shop placeholder. TIDAK ADA user demo,
  TIDAK ADA password demo.
- Klaim atomik: fungsi `claim_task()` di `store/schema.sql`
  (`SELECT ... FOR UPDATE`; errcode 23505 -> 409, P0002 -> 404, 22023 -> 400).

## Agents

Satu ruangan menampung **MAKSIMAL 10 agent** (1–10, env `HOLDER_MAX_AGENTS`).
`kind`: `muse` | `human` | `custom`; paling banyak 1 `kind=muse` per ruangan.
Default saat room dibuat tanpa `agents`: 1 agent `Muse` (Koordinator).
Klaim: `owner` HARUS nama agent di ruangan itu ATAU nama user login, selain
itu -> **400**; rebutan -> **409** atomik.

## Auth

- **Google (UTAMA):** `POST /auth/google {idToken}` -> server verifikasi ke
  `https://oauth2.googleapis.com/tokeninfo?id_token=...` (fetch Node, tanpa
  library) + cek `aud == GOOGLE_CLIENT_ID` + `iss` Google + `exp` belum lewat.
  Cari/buat user keyed by `google_sub` (tautkan ke akun lokal bila email sama).
  Keluarkan **JWT server sendiri** (HMAC-SHA256, `header.payload.signature`
  base64url, exp 30 hari, secret `JWT_SECRET` env). ID token Google **TIDAK**
  pernah disimpan. Salah -> 401.
- **Lokal (fallback):** PBKDF2 (100.000 iterasi, sha256, 32 byte) + salt random;
  session token random 48 hex, header `Authorization: Bearer <token>`.
  User Google (passHash NULL) ditolak login lokal — masuk lewat Google.
- `GET /auth/me` (Bearer JWT atau sesi lokal) -> `{ok, user:{id,name,email,picture,authProvider}}`.
- `POST /api/auth/register {name,email,password}` -> 201 `{ok, token, user}` (auto-login).
- `POST /api/auth/login {email,password}` -> 200 `{ok, token, user}`; salah -> 401.
- `POST /api/auth/logout` -> hapus session.
- Semua `/api/*` kecuali `/health`, `/auth/google`, `/auth/me`,
  `/api/auth/*`, `/api/shop` butuh Bearer (JWT **atau** sesi lokal).
  Pengecualian: bridge pakai `X-Muse-Bridge-Token` (lihat bridge/).
  SSE `GET /api/rooms/:id/events` boleh `?token=<session token>` karena
  EventSource tidak bisa kirim header Authorization.

## API rooms / messages / tasks (warisan AgentSphere)

- `GET /health` -> `{ok:true, service:"muse-holder-server", version:"2.0.0", store:"supabase"|"json", maxAgentsPerRoom:10, rooms, messages, tasks, users}`
- `GET /api/rooms` | `POST /api/rooms {name, description, agents?}` -> 201 room
  (room baru dapat `code` XXXX-XXXX + `members: [ownerId]` otomatis)
- `GET /api/rooms/:id` -> room + `maxAgentsPerRoom` + counts
- `POST /api/rooms/join {code}` -> 200 room (user masuk jadi member); kode salah -> 404
- Agents:
  - `GET /api/rooms/:id/agents` -> `{ok, agents, maxAgentsPerRoom}`
  - `POST /api/rooms/:id/agents {name, role?, kind?}` -> 201 agent; 400 bila sudah 10, nama duplikat, atau kind muse kedua
  - `PATCH /api/rooms/:id/agents/:agentId {name?, role?}` -> 200 (kind tidak bisa diubah lewat PATCH)
  - `DELETE /api/rooms/:id/agents/:agentId` -> 200; 409 bila agent masih punya tugas IN_PROGRESS; 400 bila itu agent terakhir
  - SSE ikut menyiarkan `room_updated` saat agents berubah
- `GET /api/rooms/:id/messages?limit=200` | `POST /api/rooms/:id/messages {sender, text}`
  - Perintah chat: `/task <judul>`, `/claim <id>`, `/done <id>`,
    `/status <id> <STATUS>`, `/block <id> <alasan>` — balasan sistem dari sender `Muse Holder`.
  - `/claim` tanpa owner eksplisit: owner = sender pesan.
- `GET /api/rooms/:id/tasks` | `POST /api/rooms/:id/tasks {title, owner?, status?, notes?, dependsOn?}`
- `POST /api/rooms/:id/tasks/:taskId/claim {owner}` -> 409 bila sudah IN_PROGRESS oleh owner lain; 400 bila owner bukan nama agent di ruangan itu atau nama user login
- `PATCH /api/rooms/:id/tasks/:taskId {status, owner, title, notes, ...}` -> 200
- `GET /api/rooms/:id/events` -> SSE `text/event-stream`, broadcast `message|task_created|task_updated|room_created`
- `GET /api/shop` (publik) -> daftar shopItems
- Knowledge Base:
  - `GET /api/rooms/:id/kb` -> daftar kbDocs
  - `POST /api/rooms/:id/kb {title, filename, content}` (teks biasa, maks ~200KB) -> 201 kbDoc (file ke `data/kb/<roomId>/`)
  - `GET /api/rooms/:id/kb/:kbId` -> `{ok, doc, content}`

## Sync (BARU v2.0 — pulih di HP baru)

- `POST /api/sync` (Bearer JWT) `{accounts:[{id?,name,email,url,colorIndex,slot,lastActive,hasSession}], rooms:[...], messages?}` -> upsert ke Supabase keyed by userId + id, dedupe by id (yang terbaru menang). Field kredensial (`password`, `token`, `cookie`, `sessionToken`, `idToken`, dsb.) **DIBUANG** sebelum simpan. Room yang bukan milik user ditolak. -> 200 `{ok, synced:{accounts, rooms, messages}}`
- `GET /api/sync` (Bearer JWT) -> `{ok, accounts, rooms, messages, tasks}` milik user itu (rooms = yang dia miliki / jadi member; messages 200 terakhir per room).
- `GET /api/accounts` (Bearer) -> akun Muse milik user.
- `DELETE /api/accounts/:id` (Bearer) -> hapus akun Muse milik user.

## Template prompt relay (BARU v2.8 — prompt sebagai DATA, bukan string di APK)

- `GET /api/prompt-template` (publik, tanpa auth) -> `{ok, template, source}`. Template HANYA mengatur cara pesan room digabungkan menjadi transkrip: `lineFormat` (`{sender}: {text}`), `separator`, `contextMessages` (1..20), `attachmentFormat` (`[Lampiran: {name} — {url}]`), `attachmentPendingFormat`. Dibaca dari `prompt-template.json` di repo (validasi di `lib/prompt-template.js`); bila file hilang/rusak/tidak lolos validasi, template bawaan yang aman dikembalikan (`source: "builtin"`). Validasi menolak template yang literalnya mengandung huruf/kata instruksi — template TIDAK BOLEH menambah pesan sistem ke prompt relay (relay harus DIAM, hanya mengantarkan transkrip pesan room). Aplikasi mengambil ini saat start + berkala, cache lokal; bila server tidak terjangkau, aplikasi memakai template bawaan.

## Tautan agent per-room / halaman ruang (server 2.3.0, token v2.4.2, upload v2.4.3)

- `POST /api/rooms/:id/agent-link` (Bearer holder) `{agentName}` -> 201 `{ok, url, path, expiresAt, agentName, roomId}`. Hanya owner/member room (403 selain itu); `agentName` harus nama persis salah satu `room.agents` (400 selain itu). `url` absolut dari Host/proto request (`x-forwarded-proto/host` dihormati sesudah validasi bentuk), `path` relatif `/room/:roomId?token=...`.
- Token tautan: HMAC-SHA256 secret server (`JWT_SECRET`, fallback bridge token; domain separation di `lib/agent-room.js`), terikat `roomId+agentName+userId` holder + nonce, TANPA `exp` — `expiresAt` selalu `null`. Token berlaku SELAMA ROOM MASIH ADA, bukan 60 menit (koreksi insiden Darah/Frida, Fork Novel 2026-12-07 03:44 WIB); pencabutan lewat verifikasi per-akses: room cocok, agent masih anggota room, holder masih owner/member — selain itu 401 tanpa data room. Token lama (v2.3.x, masih membawa `exp`) tetap dihormati `exp`-nya sampai habis. Kredensial holder tidak pernah masuk token/respons/halaman. Verifikasi timing-safe.
- `GET /room/:roomId?token=...` -> halaman HTML server-rendered: judul room, aturan singkat, pesan sebagai balon DOM terpisah (sender/isi/waktu, HTML di-escape, lampiran gambar jadi `<img>` / video jadi `<video controls>` / file lain jadi tautan unduh), form kirim. `POST /room/:roomId/messages?token=...` (form `text`, atau multipart `text` + file `attachment`/`file`) -> 303 kembali ke halaman; bila `Accept: application/json` -> 201 `{ok, message}`.
- `GET /api/agent-room?token=...` -> `{ok, room:{id,name}, agentName, messages}`; `POST /api/agent-room/messages?token=... {text}` -> 201 `{ok, message}` (terima juga urlencoded/multipart seperti form). Token juga boleh header `X-Agent-Room-Token`. Pengirim selalu `agentName` dari token (`sender` body diabaikan), pesan `kind:"chat"` + broadcast. Teks kosong / `DIAM` / `SILENCE` persis (case-insensitive, trim) -> 400; maks 20000 karakter. Pesan lampiran-saja (tanpa teks) diizinkan; baris teknis bocor (`(Darah memberi like)` dkk., lib/message-policy.js) dibuang sebelum disimpan.
- Upload halaman room (v2.4.3, CADANGAN — alur utama adalah agent upload di obrolan utamanya dan relay meneruskan ke room, lihat Bridge): form halaman punya input file yang jelas + terlihat (`Unggah gambar / video`, `accept="image/*,video/mp4,video/webm,video/quicktime"`); `POST /room/:roomId/messages` menerima `multipart/form-data` (tanpa dependensi baru, parser di `lib/agent-room.js`): field `text` opsional, field file `attachment` (terima juga `file`). File: MIME `image/*` atau `video/mp4`/`video/webm`/`video/quicktime`, ukuran maks 10 MB (413 bila lebih, 400 bila MIME terlarang), nama file dibersihkan (`safeFilename` + prefix uid, anti path traversal), disimpan permanen ke Supabase Storage via `lib/storage.js` (fallback disk bila Storage tidak terkonfigurasi) dan ditempel sebagai `attachment {kind,name,size,mime,url}` pada pesan yang sama. Tanpa token valid -> 401; token tidak pernah di-log.

## Lampiran room permanen (server 2.4.2, media dua arah v2.4.3)

- `POST /api/rooms/:id/attachments` (Bearer, bodi mentah, header `X-Filename`/`X-Mime-Type`, maks 10 MB) -> 201 `{ok, path, url, name, size, mime, kind, storage}` (`kind`: `image` | `video` | `file`). Tujuan UTAMA: Supabase Storage bucket publik `room-attachments` (env `HOLDER_ATTACHMENT_BUCKET`, default itu; SQL bucket di `migrations/003-storage-bucket.sql`) — `url`/`path` = URL publik permanen tanpa expiry (`<SUPABASE_URL>/storage/v1/object/public/room-attachments/<roomId>/<file>`). Bila Storage tidak terkonfigurasi (env Supabase kosong), fallback disk Railway (`storage: 'disk'`, path `/api/rooms/:id/attachments/<file>`). `GET /api/rooms/:id/attachments/<file>` tetap melayani file disk lama (tanpa auth, uid acak). `DELETE /api/rooms/:id` (owner) menghapus juga objek Storage room itu — tautan permanen mati bersama room-nya. `GET /health` melaporkan `attachmentStorage: 'supabase'|'disk'` + `attachmentBucket`.
- `sanitizeAttachment` (pesan / set-attachment / bridge) menerima path disk relatif/absolut ATAU URL publik Storage bucket ini; URL luar lain (termasuk URL Muse mentah) DITOLAK sebagai lampiran tersimpan. `kind` `video` dipertahankan (bukan lagi jadi `file`) supaya halaman room + app menampilkannya sebagai pemutar.
- Pesan lampiran-saja (tanpa teks) diizinkan di `POST /api/rooms/:id/messages` (holder/relay) maupun jalur agent/bridge; tanpa teks DAN tanpa lampiran tetap 400.

## Bridge Muse (inti produk)

- Token bridge: env `HOLDER_BRIDGE_TOKEN`, bila kosong dibuat random & disimpan di `data/.bridge-token` (0600). JANGAN tampilkan token di UI.
  **Catatan Railway:** file `data/` di service api bersifat ephemeral — set
  `HOLDER_BRIDGE_TOKEN` sebagai Variable di KEDUA service (api + worker)
  supaya token sama dan tidak berubah tiap deploy.
- `GET /api/bridge/pending?owner=Muse` (header `X-Muse-Bridge-Token`) -> tugas TODO yang owner-nya `Muse` atau kosong + `notes` mengandung `[muse]`, plus pesan terakhir room. Penanda per agent: `[<nama-lower>]` di notes/title.
- `POST /api/bridge/claim {taskId, owner?}` (bridge token) -> klaim sebagai owner (default `Muse`; harus agent di ruangan tugas itu), 409 bila sudah diklaim orang lain.
- `POST /api/bridge/result {taskId, result, summary?, owner?, attachment?}` (bridge token) -> posting hasil ke chat room, tandai tugas DONE. v2.4.3: boleh membawa `attachment` (hasil berupa gambar/video); `result` boleh kosong bila ada lampiran; baris teknis bocor dibuang dari teks hasil.
- `POST /api/bridge/message {roomId, text?, sender?, attachment?}` (bridge token) -> agent ikut diskusi. v2.4.3 — MEDIA DUA ARAH (perbaikan inti insiden 2026-12-07 04:55 WIB "relay hanya bisa mengirim teks"): endpoint ini SEBELUMNYA hanya teks; kini menerima `attachment` (sudah diunggah lewat `POST /api/rooms/:id/attachments`, dibersihkan `sanitizeAttachment`) dan menyiarkannya bersama pesan, jadi gambar/video yang agent unggah di obrolan utamanya bisa diteruskan relay sebagai lampiran. Pesan lampiran-saja (tanpa teks) diizinkan. Arah sebaliknya (holder->agent) juga utuh: `rooms-state`/`mentions`/SSE mengembalikan pesan BESERTA `attachment`, dan template prompt relay (`attachmentFormat: [Lampiran: {name} — {url}]`) menyertakan URL lampiran.
- Saring teks teknis bocor (v2.4.3, jaring pengaman server — penyaring utama tetap relay/app, `lib/message-policy.js`): baris yang seluruhnya berupa catatan teknis/sistem dalam kurung — `(Nama memberi like)`, `(Nama menyukai ...)`, `(Nama memberi suka/reaksi/love)`, `(Nama sedang mengetik...)`, `(Nama bergabung/keluar ...)` — dibuang dari teks di `/api/bridge/message`, `/api/bridge/result`, dan jalur agent SEBELUM disimpan + disiarkan. Teks biasa yang mengandung kata "like" di tengah kalimat tidak disentuh. Pesan yang isinya HANYA teks teknis: bridge menjawab 200 `{ok:true, dropped:true}` (tanpa retry), jalur agent menjawab 400.
- `GET /api/bridge/mentions?agent=<nama>` (bridge token) -> pesan terbaru yang me-mention `@<nama>` / `@Semua` (bukan dari agent itu sendiri, bukan sistem).
- `GET /api/bridge/rooms-state` (bridge token) -> keadaan semua room (room + agents + 20 pesan terakhir + tugas) untuk koordinator proaktif.
- Worker `bridge/muse-holder-coordinator.js`: poll `rooms-state` tiap 20 detik (`HOLDER_POLL_MS`), pemicu greet/mention/agent-message/unclaimed-task/follow-up/quiet -> tulis `bridge/inbox/discuss-<key>.json` (konteks lengkap), TUNGGU `bridge/outbox/discuss-<key>.result.json` (ditulis Muse), lalu POST message/claim. Timeout 10 menit -> lepas pemicu tanpa pesan palsu. **Bridge TIDAK PERNAH menulis isi balasan sendiri.**
- Worker `bridge/muse-bridge.js` (lama, 1 tugas dalam 1 waktu): poll `pending` tiap 10 detik, klaim 1 tugas, tulis `bridge/inbox/<taskId>.json`, tunggu outbox, POST result; 10 menit tanpa hasil -> lepas klaim + pesan sistem.
- JUJUR di docs: tidak ada API Muse publik eksternal. Worker jalan di Railway; yang mengerjakan tugas adalah subagent Muse lewat sistem subagent, bridge hanya antrean + pengantar hasil. **Di Railway, inbox/outbox di disk worker bersifat ephemeral** — worker koordinator + subagent Muse harus berada di lingkungan yang sama agar file inbox/outbox terbaca; bila worker Railway tidak bisa dijangkau subagent, jalankan koordinator di VM (lihat README, bagian "Catatan worker").

## File & tanggung jawab

- `server.js` — backend API (Tim Server Muse Holder Railway)
- `lib/auth.js` — JWT server + verifikasi Google ID token
- `lib/sync.js` — logika murni sync (sanitize + dedupe + merge)
- `lib/agent-room.js` — token tautan agent per-room + render halaman ruang + validasi teks + parser multipart + validasi lampiran agent (logika murni)
- `lib/message-policy.js` — saring baris teks teknis bocor dari balasan agent/relay (logika murni)
- `store/` — store interface + `supabase-store.js` (REST PostgREST, UTAMA)
  + `json-store.js` (fallback/dev) + `schema.sql` + `seed.js`
- `bridge/muse-holder-coordinator.js` + `bridge/muse-bridge.js` (Tim Bridge)
- `test/run.js` — unit test (Node assert, tanpa dependensi, tanpa jaringan nyata)
- `Dockerfile` (node:22-slim) + `railway.toml` + `package.json`
- `public/index.html` — placeholder; frontend sesungguhnya tugas tim lain
- `README.md` — cara jalan + setup Supabase baru + deploy Railway
