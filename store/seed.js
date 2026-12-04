// store/seed.js — seed MINIMAL Muse Holder (dipakai json-store.js).
// TIDAK ADA user demo, TIDAK ADA password demo. Hanya 6 item shop
// placeholder (sama seperti seed shop di store/schema.sql).
'use strict';
const crypto = require('crypto');

function uid(prefix) {
  return prefix + '_' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
}
function nowIso() { return new Date().toISOString(); }
function hashPassword(password, salt) {
  return crypto.pbkdf2Sync(password, salt, 100000, 32, 'sha256').toString('hex');
}

function seedData() {
  return {
    users: [],
    sessions: [],
    rooms: [],
    messages: [],
    tasks: [],
    kbDocs: [],
    holderAccounts: [],
    shopItems: [
      { id: 'shop-1', name: 'Agen Riset', desc: 'Riset topik, kumpulkan sumber, dan rangkum temuan jadi dokumen rapi.', price: 0, tag: 'Segera hadir' },
      { id: 'shop-2', name: 'Agen Kode', desc: 'Tulis, perbaiki, dan uji kode di proyekmu lewat tugas ruangan.', price: 0, tag: 'Segera hadir' },
      { id: 'shop-3', name: 'Agen Desain', desc: 'Bantu rancang tampilan, aset, dan tata letak halaman.', price: 0, tag: 'Segera hadir' },
      { id: 'shop-4', name: 'Agen Penulis', desc: 'Tulis dan sunting artikel, naskah, dan dokumen panjang.', price: 0, tag: 'Segera hadir' },
      { id: 'shop-5', name: 'Agen Data', desc: 'Olah data, buat ringkasan angka, dan susun laporan.', price: 0, tag: 'Segera hadir' },
      { id: 'shop-6', name: 'Agen Penerjemah', desc: 'Terjemahkan dokumen dan chat antar bahasa.', price: 0, tag: 'Segera hadir' },
    ],
  };
}

module.exports = { seedData, uid, nowIso, hashPassword };
