// lib/prompt-template.js — Template prompt relay sebagai DATA (v2.8).
//
// v2.8 (keputusan user 2026-12-05 13:44–13:48 WIB): relay harus DIAM —
// ia HANYA mengantarkan pesan room sebagai transkrip polos, TIDAK PERNAH
// mengirim pesan instruksi sendiri (tanpa blok [Sistem], tanpa aturan,
// tanpa "Simpan konteks", tanpa instruksi DIAM). Satu-satunya yang agent
// terima dari relay adalah isi pesan room; relay tidak "berbicara" ke
// agent.
//
// Template ini HANYA mengatur CARA pesan room digabungkan menjadi
// transkrip — format baris, pemisah, berapa pesan konteks, dan format
// baris lampiran. Template TIDAK BOLEH menambah kata-kata sendiri:
// validasi di bawah menolak template yang literalnya mengandung huruf
// (selain kata label yang diizinkan untuk lampiran) — jadi template yang
// diselipkan instruksi ("[Sistem] ...", "jawab ...", "simpan ...")
// DITOLAK dan diganti template bawaan yang aman. Aturan yang sama
// dipakai aplikasi (PromptTemplate.kt) — satu kebenaran, dua tempat.
//
// File ini MURNI (tanpa dependensi, tanpa efek samping) supaya bisa
// di-require test (test/run.js) tanpa menjalankan server.
'use strict';
const fs = require('fs');

// Template bawaan yang aman — dipakai bila file hilang / rusak /
// tidak lolos validasi. Sama persis dengan PromptTemplate.DEFAULT di
// aplikasi (jaga keduanya tetap sama).
const BUILTIN_TEMPLATE = Object.freeze({
  version: 1,
  lineFormat: '{sender}: {text}',
  separator: '\n',
  contextMessages: 6,
  attachmentFormat: '[Lampiran: {name} — {url}]',
  attachmentPendingFormat: '[Lampiran: {name} — belum terunggah]',
});

// Kata label yang BOLEH muncul sebagai literal di format lampiran
// (bukan instruksi — hanya penanda isi pesan): "Lampiran", "Gambar",
// "File", dan frasa "belum terunggah" untuk lampiran yang belum naik
// ke server. Kata lain apa pun sebagai literal = template ditolak.
const ALLOWED_ATTACHMENT_WORDS = ['Lampiran', 'Gambar', 'File', 'belum terunggah'];

// Batas panjang field (template yang terlalu panjang = mencurigakan).
const MAX_LINE_FORMAT = 50;
const MAX_SEPARATOR = 10;
const MAX_ATTACHMENT_FORMAT = 120;

/** True bila teks TIDAK mengandung huruf apa pun (hanya tanda baca /
 *  spasi / angka / pemisah). Dipakai memastikan literal template
 *  bukan kata-kata instruksi. */
function hasNoLetters(s) {
  return !/[A-Za-zÀ-ÿ\u0100-\u024F]/.test(s);
}

/** Buang placeholder {nama} dari format, lalu buang kata label yang
 *  diizinkan — sisanya harus bebas huruf. */
function literalIsSafe(format, placeholders, allowedWords) {
  if (typeof format !== 'string') return false;
  let rest = format;
  for (const ph of placeholders) rest = rest.split(ph).join('');
  for (const w of allowedWords || []) rest = rest.split(w).join('');
  return hasNoLetters(rest);
}

/** Validasi template: kembalikan template yang sudah dinormalisasi
 *  (field di luar yang dikenal dibuang), atau null bila tidak valid.
 *  Aturan:
 *   - version: bilangan bulat >= 1 (default 1 bila tidak ada).
 *   - lineFormat: wajib berisi {sender} dan {text}; literal di
 *     luar placeholder TIDAK BOLEH mengandung huruf (hanya pemisah
 *     seperti ": " / " — " / " | "); maks 50 karakter.
 *   - separator: string maks 10 karakter, tanpa huruf.
 *   - contextMessages: bilangan bulat 1..20.
 *   - attachmentFormat: wajib berisi {name} dan {url}; literal di
 *     luar placeholder + kata label yang diizinkan TIDAK BOLEH
 *     mengandung huruf; maks 120 karakter.
 *   - attachmentPendingFormat: wajib berisi {name}; aturan literal
 *     sama seperti attachmentFormat.
 *  Penjaga tambahan: field apa pun yang mengandung "[sistem",
 *  "instruksi", atau "aturan" (case-insensitive) langsung ditolak. */
function validatePromptTemplate(t) {
  if (!t || typeof t !== 'object' || Array.isArray(t)) return null;
  const bad = /\[sistem|instruksi|aturan/i;
  for (const k of ['lineFormat', 'separator', 'attachmentFormat', 'attachmentPendingFormat']) {
    if (typeof t[k] === 'string' && bad.test(t[k])) return null;
  }
  const version = t.version === undefined ? 1 : t.version;
  if (!Number.isInteger(version) || version < 1) return null;

  const lineFormat = t.lineFormat;
  if (typeof lineFormat !== 'string' || lineFormat.length === 0 || lineFormat.length > MAX_LINE_FORMAT) return null;
  if (!lineFormat.includes('{sender}') || !lineFormat.includes('{text}')) return null;
  if (!literalIsSafe(lineFormat, ['{sender}', '{text}'], [])) return null;

  const separator = t.separator;
  if (typeof separator !== 'string' || separator.length > MAX_SEPARATOR) return null;
  if (!hasNoLetters(separator)) return null;

  const contextMessages = t.contextMessages === undefined ? BUILTIN_TEMPLATE.contextMessages : t.contextMessages;
  if (!Number.isInteger(contextMessages) || contextMessages < 1 || contextMessages > 20) return null;

  const attachmentFormat = t.attachmentFormat;
  if (typeof attachmentFormat !== 'string' || attachmentFormat.length === 0 || attachmentFormat.length > MAX_ATTACHMENT_FORMAT) return null;
  if (!attachmentFormat.includes('{name}') || !attachmentFormat.includes('{url}')) return null;
  if (!literalIsSafe(attachmentFormat, ['{name}', '{url}', '{size}'], ALLOWED_ATTACHMENT_WORDS)) return null;

  const attachmentPendingFormat = t.attachmentPendingFormat;
  if (typeof attachmentPendingFormat !== 'string' || attachmentPendingFormat.length === 0 || attachmentPendingFormat.length > MAX_ATTACHMENT_FORMAT) return null;
  if (!attachmentPendingFormat.includes('{name}')) return null;
  if (!literalIsSafe(attachmentPendingFormat, ['{name}', '{size}'], ALLOWED_ATTACHMENT_WORDS)) return null;

  return {
    version,
    lineFormat,
    separator,
    contextMessages,
    attachmentFormat,
    attachmentPendingFormat,
  };
}

/** Baca template dari file; bila file hilang / bukan JSON / tidak
 *  lolos validasi, kembalikan template bawaan. Hasil: { template,
 *  source: 'file' | 'builtin' }. TIDAK PERNAH throw. */
function loadPromptTemplate(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    const valid = validatePromptTemplate(parsed);
    if (valid) return { template: valid, source: 'file' };
  } catch (_) {
    // Hilang / rusak / bukan JSON — jatuh ke bawaan.
  }
  return { template: { ...BUILTIN_TEMPLATE }, source: 'builtin' };
}

module.exports = { BUILTIN_TEMPLATE, validatePromptTemplate, loadPromptTemplate };
