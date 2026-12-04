# Muse Holder Server v2.0

API + koordinator bridge standby agent 24/7 untuk **Muse Holder**.
Keputusan final user 2026-12-05 02:13 + koreksi 02:15 WIB:

- **Railway TETAP untuk standby agent (compute saja):** API server + koordinator
  bridge Node jalan 24/7 di Railway, supaya agent bisa balas otomatis tanpa owner.
- **Supabase untuk PENYIMPANAN DATA:** semua data Holder (users, akun Muse,
  rooms, messages, tasks, inbox) disimpan di Supabase Postgres. Server di
  Railway bicara ke Supabase via env — **JANGAN** hardcode secret, **JANGAN**
  tulis secret di chat/README/contoh.
- **JANGAN** pakai Postgres addon Railway untuk data Holder (Railway terlalu
  kecil penyimpanannya).
- **JANGAN** pakai project Supabase lama (Nara/CMS) — setup di bawah ini
  project Supabase **BARU** khusus Holder.
- **JANGAN** pakai ForgeBase yang sedang dijual — jangan campur data Holder
  ke produk yang dijual.
- Node **22** (Railway image default Node 18 TIDAK cukup — pelajaran ForgeBase).

Diadaptasi dari AgentSphere (`~/workspace/agentsphere/` — baca saja sebagai
referensi, JANGAN ubah). Kontrak API lengkap: `API_CONTRACT.md`.

## Yang baru di v2.0 (vs AgentSphere)

- **Auth Google + JWT server:** `POST /auth/google {idToken}` (verifikasi ke
  Google tokeninfo, cek `aud == GOOGLE_CLIENT_ID`), user keyed by `google_sub`,
  JWT HMAC-SHA256 exp 30 hari (`JWT_SECRET` env). `GET /auth/me`.
- **Sync antar-HP:** `POST /api/sync` / `GET /api/sync` (Bearer JWT) — upsert
  akun Muse + rooms + messages milik user, dedupe by id. **TIDAK PERNAH**
  terima/simpan password Muse, token Google, atau cookie.
- **Join room by code:** `POST /api/rooms/join {code}` — kode `XXXX-XXXX`
  (dibuat otomatis saat room dibuat, tersimpan di `rooms.code`).
- **Store Supabase via REST PostgREST** (fetch bawaan Node 22, tanpa psql,
  tanpa driver pg) — alasan lengkap di header `store/supabase-store.js`.
- Auth lokal PBKDF2 + sessions **TETAP** sebagai fallback; user Google punya
  `pass_hash` NULL (login lokal menolaknya — bukan bug).

## Jalankan lokal (dev, store JSON)

```bash
node server.js            # PORT=8080, http://127.0.0.1:8080 (HOST=0.0.0.0 default)
curl http://127.0.0.1:8080/health
npm test                  # unit test (Node assert, tanpa jaringan nyata)
```

Tanpa env Supabase, store jatuh ke JSON (`data/data.json`, seed minimal tanpa
user demo). Untuk dev dengan Supabase, isi `.env` di `data/.env` (mode 0600)
atau export env (lihat tabel env di bawah).

## Setup Supabase BARU khusus Holder

1. **Buat project baru** di [Supabase Dashboard](https://supabase.com/dashboard)
   -> New project -> nama mis. `muse-holder` -> pilih region terdekat
   (Singapore) -> buat. **JANGAN** pakai project lama Nara/CMS.
2. **Jalankan skema:** Dashboard -> SQL Editor -> New query -> paste isi
   `store/schema.sql` -> Run. Skema idempotent (aman dijalankan ulang).
   Isinya: `users` (+ `google_sub` UNIQUE, `auth_provider`, `avatar_url`,
   `pass_hash` NULLABLE), `sessions`, `rooms` (+ `code` UNIQUE, `members`
   JSONB), `messages`, `tasks`, `holder_accounts`, `kb_docs`, `shop_items`,
   fungsi `claim_task()` (klaim atomik), seed minimal 6 item shop
   (TIDAK ADA user demo / password demo).
3. **Copy kredensial** (JANGAN tulis nilainya di chat / README / git):
   - Project Settings -> API -> **Project URL** -> `SUPABASE_URL`
   - Project Settings -> API -> **service_role key** (secret!) ->
     `SUPABASE_SERVICE_ROLE_KEY` — key ini bypass RLS; hanya server yang
     boleh pegang. **JANGAN** pakai anon key untuk tulis data.
   - (Opsional, bila frontend butuh nanti) anon key -> `SUPABASE_ANON_KEY`.
4. **(Opsional) Google Client ID:** Google Cloud Console -> buat OAuth Client
   ID (Web application) untuk aplikasi Muse Holder -> salin **Client ID**
   (bukan Client Secret — server TIDAK butuh secret Google) -> `GOOGLE_CLIENT_ID`.
   Tanpa ini, Google login dimatikan (server log peringatan) dan hanya auth
   lokal yang jalan.

## Env yang dibutuhkan (Railway Variables)

| Variabel | Wajib | Keterangan |
|---|---|---|
| `SUPABASE_URL` | Ya (prod) | Project URL Supabase BARU khusus Holder |
| `SUPABASE_SERVICE_ROLE_KEY` | Ya (prod) | service_role key (secret — JANGAN commit) |
| `SUPABASE_ANON_KEY` | Tidak | Anon key, bila frontend butuh nanti |
| `DATABASE_URL` | Tidak | TIDAK dipakai v2.0 (store REST, bukan psql). Jangan isi. |
| `JWT_SECRET` | Ya | Secret acak panjang untuk JWT server (buat dengan `openssl rand -hex 32`) |
| `GOOGLE_CLIENT_ID` | Ya (Google login) | OAuth Client ID Web (bukan secret) |
| `HOLDER_BRIDGE_TOKEN` | Ya | Token sama di service api + worker (buat dengan `openssl rand -hex 24`) |
| `HOLDER_AGENT_NAMES` | Tidak | Nama agent yang dilayani worker, pisah koma (default `Muse`) |
| `HOLDER_POLL_MS` | Tidak | Interval poll koordinator ms (default `20000`) |
| `HOLDER_MAX_AGENTS` | Tidak | Maks agent per room (default `10`) |
| `HOLDER_STORE` | Tidak | `supabase` / `json` (default: supabase bila env Supabase ada) |
| `JWT_EXPIRES_SEC` | Tidak | Umur JWT detik (default 30 hari) |
| `PORT` | — | Disuntik Railway otomatis (default `8080`) |

## Deploy ke Railway (repo siap connect + deploy — JANGAN deploy sendiri tanpa kredensial)

1. **Push repo ini ke GitHub** (lihat bawah: `DewiKarina/muse-holder-server`).
2. Railway Dashboard -> New Project -> Deploy from GitHub repo -> pilih
   `DewiKarina/muse-holder-server`.
3. **Service `api`:** Railway memakai `Dockerfile` (node:22-slim) otomatis.
   Start command: `node server.js` (sudah di `railway.toml`). Tambah domain:
   Settings -> Networking -> Generate Domain (atau Custom Domain).
4. **Service `worker`:** di project yang sama -> New Service -> GitHub Repo
   (repo yang sama) -> Settings -> Start Command:
   `node bridge/muse-holder-coordinator.js` (Dockerfile sama, CMD ditimpa
   start command ini — JANGAN ubah CMD Dockerfile). Worker TIDAK butuh
   domain publik.
   - `HOLDER_API_URL`: isi URL publik service `api`
     (mis. `https://<api>.up.railway.app`) — atau biarkan kosong bila kedua
     service satu project dan `RAILWAY_PUBLIC_DOMAIN` service api terisi;
     worker memakai `HOLDER_API_URL` dulu, lalu `RAILWAY_PUBLIC_DOMAIN`.
5. **Variables (di KEDUA service):** isi tabel env di atas. `HOLDER_BRIDGE_TOKEN`
   HARUS sama di api + worker (file `data/.bridge-token` di Railway bersifat
   ephemeral — jangan andalkan token auto-generate).
6. **Cek:** buka `https://<api>.up.railway.app/health` -> harus
   `{"ok":true,"service":"muse-holder-server","version":"2.0.0","store":"supabase",...}`.
   Bila `store` masih `json`, env Supabase belum masuk / salah.
7. **(Opsional) worker lama:** `node bridge/muse-bridge.js` (1 tugas dalam
   1 waktu, poll `/api/bridge/pending`) — jalankan sebagai service ketiga
   hanya bila koordinator tidak dipakai; JANGAN jalankan keduanya
   bersamaan untuk agent yang sama (tugas bisa diklaim ganda).

### Catatan worker (JUJUR)

Koordinator menulis `bridge/inbox/discuss-*.json` dan menunggu
`bridge/outbox/*.result.json` yang ditulis **subagent Muse**. Di Railway,
disk worker bersifat ephemeral dan subagent Muse tidak otomatis punya akses
ke filesystem service worker — jadi alur inbox/outbox penuh baru jalan bila
koordinator + subagent berada di lingkungan yang sama (mis. koordinator
dijalankan di VM tempat subagent bekerja, dengan `HOLDER_API_URL` menunjuk
ke Railway). Yang dijamin Railway: **API + data Supabase + endpoint bridge**
jalan 24/7; eksekusi tugas oleh Muse tetap lewat subagent di VM.

### Catatan KB

Isi file KB disimpan di disk `data/kb/<roomId>/` (ephemeral di Railway —
hilang bila service redeploy; metadata tetap aman di Supabase). Bila KB
harus persisten, pindahkan isi KB ke Supabase Storage (belum dikerjakan
di v2.0).

## Uji

```bash
npm test   # node --test test/run.js
```

Yang diuji (tanpa dependensi, tanpa jaringan nyata):
- JWT sign/verify round-trip + token palsu / secret salah / kedaluwarsa ditolak.
- Validasi Google tokeninfo dengan **mock fetch** (JANGAN panggil Google asli
  di test) — aud salah / iss salah / kedaluwarsa / HTTP error ditolak.
- `claim_task()` ada di `store/schema.sql` (fungsi + `FOR UPDATE` + errcode).
- Sync upsert dedupe (logika murni): duplikat by id (terbaru menang),
  field kredensial dibuang, room orang lain ditolak, merge gabung.

Smoke test lokal (store JSON): jalankan `node server.js`, lalu
`curl /health`, register via `POST /api/auth/register`, buat room
`POST /api/rooms` (dapat `code` XXXX-XXXX), join via `POST /api/rooms/join`.

## Yang BELUM teruji (jujur)

- **Belum teruji di Railway live** — butuh Railway project kosong dari user
  (repo ini siap connect + deploy, belum di-deploy).
- **Belum teruji di Supabase live** — butuh project Supabase BARU dari user
  (skema + REST PostgREST ditulis mengikuti dokumentasi PostgREST/Supabase,
  belum dieksekusi terhadap project nyata).
- **Google login end-to-end belum teruji** — butuh `GOOGLE_CLIENT_ID` asli
  + idToken dari aplikasi (verifikasi tokeninfo diuji dengan mock).
- **Worker koordinator di Railway belum teruji** — lihat "Catatan worker"
  di atas (inbox/outbox butuh subagent di lingkungan yang sama).

## Git — push ke GitHub

```bash
git init
git add .
git commit -m "Muse Holder Server v2.0: Railway + Supabase + Google/JWT + sync"
# Buat repo kosong DewiKarina/muse-holder-server di GitHub (Public/Private),
# lalu:
git remote add origin https://github.com/DewiKarina/muse-holder-server.git
git branch -M main
git push -u origin main
```

(JANGAN push sebelum repo `DewiKarina/muse-holder-server` dibuat di GitHub.)

## Struktur

```
server.js                  API (Node stdlib, port 8080, bind 0.0.0.0)
lib/auth.js                JWT server + verifikasi Google ID token
lib/sync.js                Logika murni sync (sanitize + dedupe + merge)
store/index.js             Pabrik store (supabase | json)
store/supabase-store.js    Store UTAMA via REST PostgREST (fetch Node 22)
store/json-store.js        Store fallback/dev (data/data.json)
store/schema.sql           Skema Supabase (jalankan di SQL Editor)
store/seed.js              Seed minimal (tanpa user demo)
bridge/muse-holder-coordinator.js   Worker proaktif (poll rooms-state 20 dtk)
bridge/muse-bridge.js               Worker antrean tugas (1 tugas/waktu)
test/run.js                Unit test (node:test, tanpa dependensi)
Dockerfile                 node:22-slim, CMD node server.js
railway.toml               Builder dockerfile, healthcheck /health
API_CONTRACT.md            Kontrak API lengkap
```
