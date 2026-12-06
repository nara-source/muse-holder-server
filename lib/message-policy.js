// lib/message-policy.js — Kebijakan isi pesan room (server 2.4.3, logika
// murni tanpa store/jaringan supaya bisa di-unit-test).
//
// DUA aturan, keduanya lahir dari insiden 2026-12-07 04:55 WIB
// ("relay hanya bisa mengirim teks" + "(Darah memberi like)" bocor
// masuk room):
//
//   1. MEDIA DUA ARAH — server TIDAK BOLEH membatasi pesan ke teks
//      saja. Jalur relay (/api/bridge/message, /api/bridge/result)
//      dan jalur agent (/api/agent-room/messages, /room/:id/messages)
//      menerima attachment gambar/video; jalur holder
//      (POST /api/rooms/:id/messages) sudah menerimanya sejak v2.6.
//      Pemeriksaan "apakah ada yang membuang attachment" ada di
//      test/run.js (bagian 8).
//
//   2. SARING TEKS TEKNIS BOCOR — jaring pengaman server (pemilik
//      utama penyaringan tetap relay/app): baris yang SELURUHNYA
//      berupa catatan teknis/sistem dalam kurung — mis. "(Darah
//      memberi like)" — dibuang dari teks balasan agent/relay
//      SEBELUM pesan disimpan + disiarkan. Hanya baris utuh yang
//      cocok pola di bawah yang dibuang; teks biasa yang mengandung
//      kata "like" di tengah kalimat TIDAK disentuh. Bila sesudah
//      disaring teks jadi kosong dan tidak ada lampiran, pesan
//      TIDAK dikirim (bridge menjawab 200 {dropped:true} supaya
//      relay tidak retry; jalur agent menjawab 400 dengan pesan
//      yang jelas).
'use strict';

// Pola baris teknis (satu baris utuh, case-insensitive):
//   (Nama memberi like) / (Nama menyukai pesan ini) /
//   (Nama memberi suka|reaksi|love) / (Nama sedang mengetik...)
//   (Nama bergabung ke room) / (Nama keluar dari room)
//   [Gambar: <nama/uuid>] / [Video: ...] / [File: ...] /
//   [Lampiran: ...] — label internal lampiran (v2.4.5, insiden
//   2026-12-07 06:03 WIB: "[Gambar: <uuid>]" bocor ke balon di
//   atas gambar); bukan teks yang ditulis agent.
const TECHNICAL_LINE_PATTERNS = [
  /^\(\s*[^()\n]{1,100}\s+memberi\s+like\s*\)$/,
  /^\(\s*[^()\n]{1,100}\s+menyukai\s+[^()\n]{1,100}\s*\)$/,
  /^\(\s*[^()\n]{1,100}\s+memberi\s+(suka|reaksi|love)\s*\)$/,
  /^\(\s*[^()\n]{1,100}\s+sedang\s+mengetik[^()\n]*\)$/,
  /^\(\s*[^()\n]{1,100}\s+(bergabung|keluar dari|meninggalkan)\s+[^()\n]*\)$/,
  /^\[\s*(Gambar|Video|File|Lampiran)\s*(:\s*[^\]\n]{0,200})?\s*\]$/,
];

function isTechnicalLine(line) {
  const t = String(line || '').trim();
  if (!t) return false;
  return TECHNICAL_LINE_PATTERNS.some((re) => re.test(t));
}

// Buang baris-baris teknis dari teks (per baris), rapikan baris kosong
// sisa. Mengembalikan teks bersih (bisa '' bila semua baris teknis).
function stripTechnicalMessageLines(text) {
  const raw = String(text == null ? '' : text);
  const kept = raw.split(/\r\n|\r|\n/).filter((line) => !isTechnicalLine(line));
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

module.exports = { TECHNICAL_LINE_PATTERNS, isTechnicalLine, stripTechnicalMessageLines };
