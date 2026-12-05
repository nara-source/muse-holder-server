-- migrations/002-attachments.sql — Lampiran pesan room (v2.6).
--
-- Jalankan di Supabase Dashboard > SQL Editor (project muse-holder),
-- sekali saja. Idempotent (IF NOT EXISTS).
--
-- Tanpa kolom ini, server tetap jalan: POST /api/rooms/:id/messages
-- dengan lampiran akan menyimpan pesan TANPA lampiran (fallback di
-- store/supabase-store.js), dan POST .../messages/:id/attachment
-- menjawab 400 dengan pesan ini. Aplikasi tetap menyimpan lampiran
-- lokal + mencoba lagi otomatis.

alter table public.messages
  add column if not exists attachment jsonb;
