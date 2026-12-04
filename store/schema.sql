-- Muse Holder Server v2.0 — skema Supabase Postgres (Tim Server Muse Holder Railway)
--
-- Dijalankan SEKALI di project Supabase BARU khusus Holder (BUKAN project
-- Supabase lama Nara/CMS): Supabase Dashboard -> SQL Editor -> paste file
-- ini -> Run. Idempotent bila dijalankan ulang (CREATE TABLE IF NOT EXISTS
-- + ALTER ... ADD COLUMN IF NOT EXISTS + INSERT ... ON CONFLICT DO NOTHING).
--
-- Data Holder SEMUA di sini (users, akun Muse, rooms, messages, tasks,
-- inbox/KB, shop). Server di Railway bicara ke Supabase lewat REST
-- PostgREST (store/supabase-store.js) dengan SUPABASE_SERVICE_ROLE_KEY —
-- TIDAK pakai psql, TIDAK pakai driver pg. RLS TIDAK diaktifkan: satu-satunya
-- jalan masuk data adalah server.js dengan service_role key; anon key tidak
-- dipakai untuk baca/tulis data (hanya dicantumkan di env bila frontend
-- butuh nanti).
--
-- Perbedaan dari skema AgentSphere:
--   * users.pass_hash / salt NULLABLE — user Google tidak punya password.
--   * users.google_sub UNIQUE + auth_provider ('google'|'local') +
--     avatar_url — Google login keyed by google_sub.
--   * rooms.code (kode join XXXX-XXXX, UNIQUE) + rooms.members JSONB
--     (daftar user id member; owner selalu member pertama).
--   * holder_accounts — akun Muse yang di-sync dari HP (metadata saja!
--     TIDAK PERNAH password/token/cookie — lihat lib/sync.js).
--   * Seed MINIMAL: hanya 6 item shop placeholder. TIDAK ADA user demo,
--     TIDAK ADA password demo yang bisa dipakai orang.
--
-- Klaim atomik: fungsi claim_task() (SELECT ... FOR UPDATE) — sama seperti
-- AgentSphere; errcode dipetakan store/supabase-store.js ke HTTP:
--   23505 = konflik klaim (sudah IN_PROGRESS oleh owner lain) -> HTTP 409
--   P0002 = tugas tidak ditemukan                            -> HTTP 404
--   22023 = owner kosong                                     -> HTTP 400

create table if not exists users (
  id text primary key,
  name text not null check (char_length(btrim(name)) > 0),
  email text not null unique check (email ~ '^[^\s@]+@[^\s@]+\.[^\s@]+$'),
  pass_hash text,
  salt text,
  google_sub text unique,
  auth_provider text not null default 'local' check (auth_provider in ('google', 'local')),
  avatar_url text,
  created_at timestamptz not null default now()
);
alter table users add column if not exists google_sub text;
alter table users add column if not exists auth_provider text not null default 'local';
alter table users add column if not exists avatar_url text;
alter table users alter column pass_hash drop not null;
alter table users alter column salt drop not null;
create unique index if not exists users_google_sub_idx on users (google_sub) where google_sub is not null;

create table if not exists sessions (
  token text primary key,
  user_id text not null references users (id) on delete cascade,
  created_at timestamptz not null default now()
);

create table if not exists rooms (
  id text primary key,
  name text not null check (char_length(btrim(name)) > 0),
  description text not null default '',
  owner_id text references users (id) on delete set null,
  code text unique,
  members jsonb not null default '[]'::jsonb,
  agents jsonb not null default '[]'::jsonb,
  -- Moderator utama room: nama agent di room itu, atau NULL = slot kosong
  -- (ketua proyek memilih satu akun Muse-nya; default kosong).
  moderator text,
  created_at timestamptz not null default now()
);
alter table rooms add column if not exists code text;
alter table rooms add column if not exists members jsonb not null default '[]'::jsonb;
alter table rooms add column if not exists agents jsonb not null default '[]'::jsonb;
alter table rooms add column if not exists moderator text;
create unique index if not exists rooms_code_idx on rooms (code) where code is not null;

create table if not exists messages (
  id text primary key,
  seq bigint generated always as identity,
  room_id text not null references rooms (id) on delete cascade,
  sender text not null check (char_length(btrim(sender)) > 0),
  text text not null check (char_length(btrim(text)) > 0),
  kind text not null default 'chat' check (kind in ('chat', 'system')),
  ts timestamptz not null default now()
);
create index if not exists messages_room_seq_idx on messages (room_id, seq);

create table if not exists tasks (
  id text primary key,
  room_id text not null references rooms (id) on delete cascade,
  title text not null check (char_length(btrim(title)) > 0),
  owner text not null default '',
  status text not null default 'TODO'
    check (status in ('TODO', 'IN_PROGRESS', 'DONE', 'BLOCKED', 'WAITING_FOR_OTHER')),
  files text not null default '',
  branch text not null default '',
  depends_on text[] not null default '{}',
  notes text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists tasks_room_idx on tasks (room_id);

create table if not exists holder_accounts (
  id text primary key,
  user_id text not null references users (id) on delete cascade,
  name text not null default 'Muse',
  email text not null default '',
  url text not null default '',
  color_index integer not null default 0,
  slot integer not null default 0,
  last_active timestamptz,
  has_session boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists holder_accounts_user_idx on holder_accounts (user_id);

create table if not exists kb_docs (
  id text primary key,
  room_id text not null references rooms (id) on delete cascade,
  title text not null check (char_length(btrim(title)) > 0),
  filename text not null,
  size integer not null default 0 check (size >= 0),
  created_at timestamptz not null default now()
);
create index if not exists kb_docs_room_idx on kb_docs (room_id);

create table if not exists shop_items (
  id text primary key,
  name text not null,
  "desc" text not null default '',
  price integer not null default 0 check (price >= 0),
  tag text not null default ''
);

-- Klaim atomik (sama seperti AgentSphere).
create or replace function claim_task(p_task_id text, p_owner text)
returns tasks language plpgsql as $$
declare t tasks;
begin
  if btrim(coalesce(p_owner, '')) = '' then
    raise exception 'owner wajib diisi' using errcode = '22023';
  end if;
  select * into t from tasks where id = p_task_id for update;
  if not found then
    raise exception 'tugas tidak ditemukan: %', p_task_id using errcode = 'P0002';
  end if;
  if t.owner <> '' and t.owner <> p_owner and t.status = 'IN_PROGRESS' then
    raise exception 'tugas ini sudah diklaim % (IN_PROGRESS). Jangan ambil alih tanpa bahas dulu di chat.', t.owner
      using errcode = '23505';
  end if;
  update tasks set owner = p_owner, status = 'IN_PROGRESS', updated_at = now()
    where id = p_task_id returning * into t;
  return t;
end $$;

-- ---------------------------------------------------------------- seed minimal
-- HANYA item shop placeholder. TIDAK ADA user demo / password demo.
insert into shop_items (id, name, "desc", price, tag) values
  ('shop-1', 'Agen Riset', 'Riset topik, kumpulkan sumber, dan rangkum temuan jadi dokumen rapi.', 0, 'Segera hadir'),
  ('shop-2', 'Agen Kode', 'Tulis, perbaiki, dan uji kode di proyekmu lewat tugas ruangan.', 0, 'Segera hadir'),
  ('shop-3', 'Agen Desain', 'Bantu rancang tampilan, aset, dan tata letak halaman.', 0, 'Segera hadir'),
  ('shop-4', 'Agen Penulis', 'Tulis dan sunting artikel, naskah, dan dokumen panjang.', 0, 'Segera hadir'),
  ('shop-5', 'Agen Data', 'Olah data, buat ringkasan angka, dan susun laporan.', 0, 'Segera hadir'),
  ('shop-6', 'Agen Penerjemah', 'Terjemahkan dokumen dan chat antar bahasa.', 0, 'Segera hadir')
on conflict (id) do nothing;
