// muse-bridge.js — Tim Bridge Muse Holder (v2.0, Railway).
// Adaptasi dari AgentSphere: env HOLDER_*, BASE_URL mendukung https
// (service api Railway), default lokal http://127.0.0.1:8080.
//
// Worker antrean antara web AgentSphere dan subagent Muse di VM ini.
// Node stdlib saja (http, fs, path). Tanpa npm install, tanpa dependensi.
//
// Cara kerja (lihat bridge/README.md):
//   1. Poll GET /api/bridge/pending tiap 10 detik (header X-Muse-Bridge-Token).
//   2. Klaim 1 tugas via POST /api/bridge/claim sebagai owner "Muse".
//   3. Tulis bridge/inbox/<taskId>.json untuk dikerjakan subagent Muse.
//   4. Tunggu bridge/outbox/<taskId>.result.json (poll file tiap 5 detik).
//   5. Bila muncul: POST /api/bridge/result, lalu hapus inbox + outbox.
//   6. Bila 10 menit tidak muncul: lepas klaim (PATCH status TODO, owner "")
//      + posting pesan via POST /api/bridge/message.
//   Satu tugas dalam satu waktu. Semua langkah di-log ke console.
//
// KEJUJURAN: tidak ada API Muse publik eksternal. Yang mengerjakan tugas
// adalah subagent Muse lewat sistem subagent di VM ini; bridge ini hanya
// antrean + pengantar hasil.
//
// Jalankan dari root proyek agentsphere:
//   HOLDER_BRIDGE_TOKEN=... node bridge/muse-bridge.js
// Token juga bisa dibaca dari data/.bridge-token (dibuat server saat pertama
// jalan, mode 0600). Env HOLDER_BRIDGE_TOKEN menang atas file.

'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const BRIDGE_DIR = __dirname;
const INBOX_DIR = path.join(BRIDGE_DIR, 'inbox');
const OUTBOX_DIR = path.join(BRIDGE_DIR, 'outbox');
const TOKEN_FILE = path.join(PROJECT_ROOT, 'data', '.bridge-token');

const BASE_URL = process.env.HOLDER_API_URL ||
  (process.env.RAILWAY_PUBLIC_DOMAIN ? 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN : 'http://127.0.0.1:8080');
const OWNER = process.env.HOLDER_AGENT_NAME || 'Muse';
const POLL_INTERVAL_MS = 10_000; // poll /api/bridge/pending tiap 10 detik
const OUTBOX_POLL_MS = 5_000; // poll file outbox tiap 5 detik
const TASK_TIMEOUT_MS = 10 * 60_000; // 10 menit tanpa hasil -> lepas klaim

let cachedToken = null;
let currentTask = null; // { taskId, roomId, title, startedAt } atau null
let shuttingDown = false;

function log(...args) {
  const ts = new Date().toISOString();
  console.log(`[${ts}]`, ...args);
}

function getToken() {
  if (process.env.HOLDER_BRIDGE_TOKEN) return process.env.HOLDER_BRIDGE_TOKEN;
  if (cachedToken) return cachedToken;
  try {
    const t = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    if (t) {
      cachedToken = t;
      return t;
    }
  } catch (err) {
    // file belum ada (server belum pernah jalan) — biarkan poll berikutnya coba lagi
    if (err.code !== 'ENOENT') log('WARN: gagal baca token file:', err.message);
  }
  return null;
}

function request(method, endpoint, body) {
  return new Promise((resolve, reject) => {
    const url = new URL(BASE_URL + endpoint);
    const token = getToken();
    const payload = body === undefined ? null : JSON.stringify(body);
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { 'X-Muse-Bridge-Token': token } : {}),
          ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
        timeout: 10_000,
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          let parsed = null;
          try {
            parsed = data ? JSON.parse(data) : null;
          } catch {
            parsed = { raw: data };
          }
          resolve({ status: res.statusCode, body: parsed });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function ensureDirs() {
  fs.mkdirSync(INBOX_DIR, { recursive: true });
  fs.mkdirSync(OUTBOX_DIR, { recursive: true });
}

function inboxPath(taskId) {
  return path.join(INBOX_DIR, `${taskId}.json`);
}

function outboxPath(taskId) {
  return path.join(OUTBOX_DIR, `${taskId}.result.json`);
}

async function fetchPending() {
  const { status, body } = await request('GET', '/api/bridge/pending?owner=' + encodeURIComponent(OWNER));
  if (status === 401 || status === 403) {
    log(`WARN: pending ditolak (HTTP ${status}) — token bridge salah / belum ada.`);
    return [];
  }
  if (status !== 200) {
    log(`WARN: pending gagal (HTTP ${status}):`, JSON.stringify(body));
    return [];
  }
  const tasks = body && Array.isArray(body.tasks) ? body.tasks : [];
  return tasks;
}

async function claimTask(task) {
  const { status, body } = await request('POST', '/api/bridge/claim', { taskId: task.id, owner: OWNER });
  if (status === 409) {
    log(`Klaim ${task.id} ditolak (409): sudah diklaim orang lain.`);
    return false;
  }
  if (status !== 200) {
    log(`WARN: klaim ${task.id} gagal (HTTP ${status}):`, JSON.stringify(body));
    return false;
  }
  log(`Diklaim: ${task.id} "${task.title || ''}" (room ${task.roomId || '?'}) sebagai owner "${OWNER}".`);
  return true;
}

function writeInbox(task) {
  const contextMessages =
    task.contextMessages || task.messages || task.context || [];
  const payload = {
    taskId: task.id,
    roomId: task.roomId,
    title: task.title,
    notes: task.notes || '',
    contextMessages: Array.isArray(contextMessages) ? contextMessages : [],
  };
  fs.writeFileSync(inboxPath(task.id), JSON.stringify(payload, null, 2) + '\n', 'utf8');
  log(`Inbox ditulis: bridge/inbox/${task.id}.json (menunggu subagent Muse).`);
  return payload;
}

function readOutbox(taskId) {
  const p = outboxPath(taskId);
  if (!fs.existsSync(p)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!data || typeof data !== 'object' || !data.result) {
      log(`WARN: outbox ${taskId}.result.json tidak valid (butuh field "result") — diabaikan dulu.`);
      return null;
    }
    return data;
  } catch (err) {
    log(`WARN: outbox ${taskId}.result.json rusak / bukan JSON:`, err.message);
    return null;
  }
}

function cleanupTaskFiles(taskId) {
  for (const p of [inboxPath(taskId), outboxPath(taskId)]) {
    try {
      fs.unlinkSync(p);
      log(`Dihapus: ${path.relative(PROJECT_ROOT, p)}`);
    } catch (err) {
      if (err.code !== 'ENOENT') log(`WARN: gagal hapus ${p}:`, err.message);
    }
  }
}

async function deliverResult(task, outbox) {
  let res;
  try {
    res = await request('POST', '/api/bridge/result', {
      taskId: task.taskId,
      owner: OWNER,
      result: outbox.result,
      summary: outbox.summary || '',
    });
  } catch (err) {
    // JANGAN throw: hasil harus dipertahankan supaya bisa dicoba lagi.
    log(`WARN: POST result ${task.taskId} error:`, err.message);
    return false;
  }
  const { status, body } = res;
  if (status !== 200) {
    log(`WARN: POST result ${task.taskId} gagal (HTTP ${status}):`, JSON.stringify(body));
    return false;
  }
  log(`Hasil ${task.taskId} terkirim ke chat room ${task.roomId} (tugas DONE).`);
  cleanupTaskFiles(task.taskId);
  return true;
}

async function releaseTask(task, reason, keepFiles = false) {
  log(`Melepas klaim ${task.taskId} "${task.title}": ${reason}`);
  // 1) Kembalikan status ke TODO, owner kosong.
  try {
    const { status, body } = await request('PATCH', `/api/rooms/${task.roomId}/tasks/${task.taskId}`, {
      status: 'TODO',
      owner: '',
    });
    if (status === 200) {
      log(`Klaim dilepas: ${task.taskId} kembali TODO tanpa owner.`);
    } else {
      log(`WARN: PATCH lepas klaim ${task.taskId} gagal (HTTP ${status}):`, JSON.stringify(body));
    }
  } catch (err) {
    log(`WARN: PATCH lepas klaim ${task.taskId} error:`, err.message);
  }
  // 2) Beritahu room lewat pesan bridge.
  try {
    const { status, body } = await request('POST', '/api/bridge/message', {
      roomId: task.roomId,
      sender: OWNER,
      text:
        `${OWNER} melepas tugas "${task.title}" (${task.taskId}) — ${reason}. ` +
        `Tugas kembali ke TODO dan bisa diklaim lagi.`,
    });
    if (status === 200) {
      log(`Pesan pelepasan terkirim ke room ${task.roomId}.`);
    } else {
      log(`WARN: POST bridge/message gagal (HTTP ${status}):`, JSON.stringify(body));
    }
  } catch (err) {
    log(`WARN: POST bridge/message error:`, err.message);
  }
  if (keepFiles) {
    log(`File inbox/outbox ${task.taskId} DIPERTAHANKAN (hasil bisa dicoba lagi saat tugas diklaim ulang).`);
  } else {
    cleanupTaskFiles(task.taskId);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForOutbox(task) {
  const deadline = Date.now() + TASK_TIMEOUT_MS;
  while (!shuttingDown) {
    const outbox = readOutbox(task.taskId);
    if (outbox) return outbox;
    if (Date.now() >= deadline) return null;
    await sleep(OUTBOX_POLL_MS);
  }
  return null;
}

async function handleOneTask(task) {
  currentTask = {
    taskId: task.id,
    roomId: task.roomId,
    title: task.title || '',
    startedAt: Date.now(),
  };
  try {
    if (!(await claimTask(task))) return;
    writeInbox(task);
    log(`Menunggu outbox bridge/outbox/${task.id}.result.json (batas 10 menit)...`);
    const outbox = await waitForOutbox(currentTask);
    if (shuttingDown) {
      await releaseTask(currentTask, 'bridge dimatikan sebelum hasil selesai');
      return;
    }
    if (!outbox) {
      await releaseTask(
        currentTask,
        'tidak ada hasil dari subagent Muse dalam 10 menit'
      );
      return;
    }
    const ok = await deliverResult(currentTask, outbox);
    if (!ok) {
      // Hasil gagal terkirim (mis. server mati) — PERTAHANKAN file inbox +
      // outbox, lepas klaim saja. Saat tugas diklaim ulang nanti, outbox
      // yang sudah ada langsung terantar tanpa kerja ulang.
      log(`WARN: hasil ${task.id} gagal terkirim; file inbox/outbox dipertahankan untuk percobaan ulang.`);
      await releaseTask(currentTask, 'hasil gagal terkirim ke server', true);
    }
  } catch (err) {
    log(`ERROR saat menangani ${task.id}:`, err.message);
    try {
      // Pertahankan file supaya hasil (bila sudah ada) tidak hilang.
      await releaseTask(currentTask, `error bridge: ${err.message}`, true);
    } catch {}
  } finally {
    currentTask = null;
  }
}

async function pollOnce() {
  if (currentTask) return; // satu tugas dalam satu waktu
  if (!getToken()) {
    log('WARN: token bridge belum ada (env HOLDER_BRIDGE_TOKEN kosong dan data/.bridge-token belum dibuat server) — menunggu server.');
    return;
  }
  let tasks;
  try {
    tasks = await fetchPending();
  } catch (err) {
    log(`WARN: tidak bisa menghubungi server ${BASE_URL}:`, err.message);
    return;
  }
  if (!tasks.length) {
    log('Poll: tidak ada tugas pending untuk Muse.');
    return;
  }
  log(`Poll: ${tasks.length} tugas pending — mengambil 1.`);
  await handleOneTask(tasks[0]);
}

async function main() {
  ensureDirs();
  log('=== Muse Holder Bridge mulai ===');
  log(`Server: ${BASE_URL}`);
  log(`Owner klaim: ${OWNER}`);
  log(`Poll pending tiap ${POLL_INTERVAL_MS / 1000} dtk; poll outbox tiap ${OUTBOX_POLL_MS / 1000} dtk; batas tugas ${TASK_TIMEOUT_MS / 60000} mnt.`);
  log(getToken() ? 'Token bridge: ada.' : 'Token bridge: BELUM ADA (menunggu data/.bridge-token dari server).');

  const onSignal = async (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`Menerima ${sig} — berhenti...`);
    if (currentTask) {
      await releaseTask(currentTask, 'bridge dimatikan');
    }
    log('Bridge berhenti.');
    process.exit(0);
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));

  // Loop poll: handleOneTask bisa jalan lama (sampai 10 menit menunggu outbox),
  // jadi poll berikutnya baru dijadwalkan setelah tugas selesai.
  while (!shuttingDown) {
    await pollOnce();
    if (shuttingDown) break;
    await sleep(POLL_INTERVAL_MS);
  }
}

main().catch((err) => {
  console.error('FATAL:', err);
  process.exit(1);
});
