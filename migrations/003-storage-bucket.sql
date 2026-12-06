-- migrations/003-storage-bucket.sql — Bucket Supabase Storage untuk
-- lampiran room permanen (server v2.4.2, revisi 1.1.13).
--
-- Jalankan di Supabase Dashboard > SQL Editor (project muse-holder),
-- sekali saja. Idempotent (ON CONFLICT / DROP POLICY IF EXISTS).
--
-- Isi: bucket `room-attachments` (publik-baca) + policy SELECT publik.
-- Tulis/hapus HANYA lewat service-role key server (service_role
-- bypass RLS, jadi tidak butuh policy INSERT/DELETE) — jangan buat
-- policy tulis untuk anon/authenticated.
-- Tanpa bucket ini, upload lampiran di server 2.4.2 gagal Storage
-- lalu jatuh ke disk Railway (fallback v2.6, tidak permanen) dan
-- tercatat di log server.
-- Hapus room di server JUGA menghapus objek Storage room itu, jadi
-- URL permanen mati bersama room-nya.

insert into storage.buckets (id, name, public)
values ('room-attachments', 'room-attachments', true)
on conflict (id) do update set public = true;

drop policy if exists "room-attachments public read" on storage.objects;
create policy "room-attachments public read"
  on storage.objects for select
  using (bucket_id = 'room-attachments');
