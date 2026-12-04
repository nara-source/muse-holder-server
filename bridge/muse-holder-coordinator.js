// muse-holder-coordinator.js — Bridge KOORDINATOR proaktif untuk Muse Holder (v2.0, Railway).
//
// Adaptasi dari AgentSphere v1.4: BASE_URL kini dari HOLDER_API_URL /
// RAILWAY_PUBLIC_DOMAIN (https, service api di Railway) dan request()
// mendukung https. Token: env HOLDER_BRIDGE_TOKEN atau data/.bridge-token.
//
// BUKAN bridge tugas yang lama (muse-bridge.js: hanya klaim tugas TODO
// milik "Muse"). Koordinator ini yang membuat agent di room BERTINDAK
// ATAS KEHENDAK SENDIRI, seperti rencana awal War Room
// (WAR_ROOM_PROTOCOL.md):
//   - Agent masuk room bersama, membaca riwayat chat + board tugas,
//     memperkenalkan diri, mendiskusikan rencana, membagi tugas.
//   - Agent utama standby di chat; kerja berat dilakukan subagent;
//     agent balik ke chat saat tugas selesai (dipicu selesainya tugas,
//     BUKAN jadwal dan BUKAN hanya saat dipanggil @mention).
//   - Agent bisa membalas pesan agent lain, bukan hanya pesan user.
//
// Cara kerja (Node stdlib saja, tanpa dependensi):
//   1. Poll GET /api/bridge/rooms-state tiap 20 detik (header
//      X-Muse-Bridge-Token). Satu panggilan berisi SEMUA room + pesan
//      terakhir + tugas — koordinator memutuskan dari data NYATA ini.
//   2. Pemicu (aturan KAPAN bertindak — lihat RoomLogic di aplikasi
//      Android, aturan yang sama):
//        a. sapaan: agent di room yang belum pernah menulis apa pun
//           -> perkenalkan diri + baca room dulu.
//        b. mention: pesan baru me-mention @NamaAgent atau @Semua.
//        c. pesan agent lain: pesan terbaru dari agent lain yang belum
//           ditanggapi agent ini (diskusi antar-agent). Dibatasi maks 4
//           balasan antar-agent per topik supaya tidak ping-pong
//           tanpa henti.
//        d. tugas TODO tanpa pemilik: antrean bersama -> agent
//           mengusulkan rencana / mengklaim bagiannya.
//        e. tugas baru DONE tanpa tindak lanjut: agent mengecek bersama
//           apa yang kurang / bagi tugas lagi.
//        f. room sepi (>10 menit tanpa pesan) padahal ada tugas terbuka
//           -> agent mengusulkan langkah berikutnya.
//   3. Untuk tiap pemicu baru, tulis bridge/inbox/discuss-<key>.json
//      berisi KONTEKS LENGKAP (room, agents, 20 pesan terakhir, semua
//      tugas). File ini adalah "perintah diskusi" untuk agent Muse.
//   4. TUNGGU bridge/outbox/discuss-<key>.result.json — ditulis oleh
//      agent Muse (subagent di VM ini) SETELAH membaca konteks dan
//      memutuskan sendiri apa yang dikatakan / diklaim. Bridge TIDAK
//      PERNAH menulis isi balasan sendiri: tidak ada template, tidak
//      ada jawaban acak, tidak ada LLM lain. Kalau outbox tidak muncul
//      10 menit, inbox dihapus dan pemicu dicatat selesai-tanpa-jawaban
//      (tidak ada pesan palsu yang diposting).
//   5. Bila outbox muncul: kirim balasannya sebagai agent itu via
//      POST /api/bridge/message, dan bila outbox meminta klaim tugas
//      (claimTaskId), klaim dulu via POST /api/bridge/claim.
//   6. Satu proses koordinator melayani SEMUA nama agent di env
//      AGENTSPHERE_AGENT_NAMES (misal "Sarah,Rika,Dara") — jujur: ini
//      1 worker untuk semua agent dulu, bukan 1 proses per agent.
//      (muse-bridge.js lama: 1 proses = 1 nama agent, untuk tugas.)
//
// Jalankan dari root proyek agentsphere:
//   HOLDER_AGENT_NAMES=Sarah,Rika,Dara HOLDER_API_URL=https://<api>.up.railway.app node bridge/muse-holder-coordinator.js
// Token: env HOLDER_BRIDGE_TOKEN atau data/.bridge-token.
// URL: env HOLDER_API_URL (default http://127.0.0.1:8080; di Railway pakai
// RAILWAY_PUBLIC_DOMAIN service api — Railway mengisinya otomatis).
//
// Format inbox — bridge/inbox/discuss-<key>.json:
//   { "type": "discuss", "key": "...", "trigger": "greet|mention|
//     agent-message|unclaimed-task|follow-up|quiet",
//     "roomId": "...", "roomName": "...", "agent": "Sarah",
//     "triggerMessage": {...} | null, "triggerTask": {...} | null,
//     "agents": ["Sarah","Rika","Dara"], "messages": [...20 terakhir],
//     "tasks": [...] }
// Format outbox — bridge/outbox/discuss-<key>.result.json (ditulis Muse):
//   { "key": "...", "roomId": "...", "sender": "Sarah",
//     "text": "isi balasan yang diputuskan Muse", "claimTaskId": "<id>" | null }
//   "sender" HARUS nama agent di ruangan itu; "text" wajib tidak kosong.
//   "claimTaskId" opsional — bila ada, bridge mengklaim tugas itu
//   sebagai sender SEBELUM memposting balasan (409 = sudah diklaim
//   orang lain, balasan tetap diposting).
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
const STATE_FILE = path.join(BRIDGE_DIR, 'holder-coordinator-state.json');

const BASE_URL = process.env.HOLDER_API_URL ||
  (process.env.RAILWAY_PUBLIC_DOMAIN ? 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN : 'http://127.0.0.1:8080');
const AGENT_NAMES = (process.env.HOLDER_AGENT_NAMES || process.env.HOLDER_AGENT_NAME || 'Muse')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const POLL_INTERVAL_MS = parseInt(process.env.HOLDER_POLL_MS || '20000', 10);
const OUTBOX_TIMEOUT_MS = 10 * 60_000; // 10 menit tanpa hasil -> lepas pemicu
const QUIET_MS = 10 * 60_000; // room sepi >10 menit + tugas terbuka
const MAX_AGENT_EXCHANGES_PER_ROOT = 4; // batas diskusi antar-agent per topik

let cachedToken = null;
let shuttingDown = false;

// ---- state persisten (supaya restart tidak mengulang pemicu yang sama) ----
function loadState() {
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf8');
    const s = JSON.parse(raw);
    return {
      seenMessageIds: new Set(s.seenMessageIds || []),
      doneKeys: new Set(s.doneKeys || []),
      pendingKeys: s.pendingKeys || {},
      exchanges: s.exchanges || {},
    };
  } catch {
    return { seenMessageIds: new Set(), doneKeys: new Set(), pendingKeys: {}, exchanges: {} };
  }
}

function saveState(state) {
  try {
    fs.writeFileSync(
      STATE_FILE,
      JSON.stringify(
        {
          seenMessageIds: [...state.seenMessageIds].slice(-500),
          doneKeys: [...state.doneKeys].slice(-500),
          pendingKeys: state.pendingKeys,
          exchanges: state.exchanges,
        },
        null,
        2
      )
    );
  } catch (err) {
    log('WARN: gagal simpan state:', err.message);
  }
}

const state = loadState();

function log(...args) {
  console.log(`[${new Date().toISOString()}]`, ...args);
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

function safeKey(s) {
  return String(s).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
}

function inboxPath(key) {
  return path.join(INBOX_DIR, `discuss-${safeKey(key)}.json`);
}

function outboxPath(key) {
  return path.join(OUTBOX_DIR, `discuss-${safeKey(key)}.result.json`);
}

function isAgentMessage(m, agents) {
  return agents.includes(m.sender);
}

function mentionsAgent(text, agent) {
  const re = new RegExp('@' + agent.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i');
  return re.test(text) || /@semua\b/i.test(text) || /@all\b/i.test(text);
}

// ---- satu siklus poll: baca keadaan room, putuskan pemicu, tulis inbox ----
async function cycle() {
  if (shuttingDown) return;
  let roomsState;
  try {
    const res = await request('GET', '/api/bridge/rooms-state');
    if (res.status !== 200 || !res.body || !res.body.ok) {
      log('WARN: rooms-state gagal:', res.status, JSON.stringify(res.body || {}).slice(0, 200));
      return;
    }
    roomsState = res.body.rooms || [];
  } catch (err) {
    log('WARN: tidak bisa menghubungi server:', err.message);
    return;
  }

  // 1) Antar hasil outbox yang sudah ditulis Muse.
  await deliverOutboxes();

  // 2) Cari pemicu baru.
  let created = 0;
  for (const st of roomsState) {
    const room = st.room || {};
    const agents = (st.agents || []).filter((a) => AGENT_NAMES.includes(a));
    if (agents.length === 0) continue;
    const messages = st.messages || [];
    const tasks = st.tasks || [];
    const senders = new Set(messages.map((m) => m.sender));
    const lastMsg = messages.length ? messages[messages.length - 1] : null;
    const lastTs = lastMsg ? Date.parse(lastMsg.ts) : 0;
    const now = Date.now();
    const openTasks = tasks.filter((t) => t.status !== 'DONE');

    for (const agent of agents) {
      // (a) Sapaan saat masuk: agent belum pernah menulis di room ini.
      if (!senders.has(agent)) {
        created += maybeTrigger(st, agent, 'greet', `greet-${room.id}-${agent}`, null, null);
      }
      // (b) Mention baru + (c) pesan agent lain yang belum ditanggapi.
      // CATATAN: "seen" dicatat PER AGENT (agent:id), bukan per pesan.
      // Kalau per pesan, iterasi agent pertama (Sarah) akan menandai
      // semua pesan sebagai sudah dilihat, lalu agent kedua (Rika)
      // tidak pernah mendapat pemicu mention / pesan-agent — diskusi
      // antar-agent mati. Bug ini ketahuan di demo v1.4 2026-12-04.
      for (const m of messages) {
        const seenKey = `${agent}:${m.id}`;
        if (state.seenMessageIds.has(seenKey)) continue;
        state.seenMessageIds.add(seenKey);
        const text = String(m.text || '');
        if (m.sender === agent || m.kind === 'system') continue;
        if (mentionsAgent(text, agent)) {
          created += maybeTrigger(st, agent, 'mention', `mention-${room.id}-${agent}-${m.id}`, m, null);
        } else if (isAgentMessage(m, st.agents || []) && m.id === (lastMsg && lastMsg.id)) {
          // Pesan terbaru dari agent lain -> diskusi antar-agent.
          // Root topik = pesan user terakhir sebelum pesan agent ini.
          const root = [...messages].reverse().find((x) => !isAgentMessage(x, st.agents || []) && x.kind !== 'system');
          const rootKey = `${room.id}:${root ? root.id : 'noroot'}`;
          const count = state.exchanges[rootKey] || 0;
          if (count < MAX_AGENT_EXCHANGES_PER_ROOT) {
            const n = maybeTrigger(st, agent, 'agent-message', `agentmsg-${room.id}-${agent}-${m.id}`, m, null);
            if (n > 0) state.exchanges[rootKey] = count + 1;
            created += n;
          }
        }
      }
      // (d) Tugas TODO tanpa pemilik.
      for (const t of tasks) {
        if (t.status === 'TODO' && !String(t.owner || '').trim()) {
          created += maybeTrigger(st, agent, 'unclaimed-task', `task-${room.id}-${t.id}`, null, t);
          break; // satu pemicu tugas per agent per siklus (biar tidak membanjiri)
        }
      }
      // (e) Tugas DONE tanpa tindak lanjut: tidak ada pesan sesudah updatedAt.
      for (const t of tasks) {
        if (t.status === 'DONE' && Date.parse(t.updatedAt || t.createdAt) > lastTs) {
          created += maybeTrigger(st, agent, 'follow-up', `followup-${room.id}-${t.id}`, null, t);
          break;
        }
      }
      // (f) Room sepi + tugas terbuka.
      if (openTasks.length > 0 && lastMsg && now - lastTs > QUIET_MS) {
        created += maybeTrigger(st, agent, 'quiet', `quiet-${room.id}-${agent}`, null, null);
      }
    }
  }
  if (created > 0) log(`Pemicu baru: ${created} inbox diskusi ditulis.`);
  saveState(state);
}

function maybeTrigger(st, agent, type, key, triggerMessage, triggerTask) {
  if (state.doneKeys.has(key) || state.pendingKeys[key]) return 0;
  const room = st.room || {};
  const inbox = {
    type: 'discuss',
    key,
    trigger: type,
    roomId: room.id,
    roomName: room.name,
    agent,
    triggerMessage: triggerMessage || null,
    triggerTask: triggerTask || null,
    agents: st.agents || [],
    messages: st.messages || [],
    tasks: st.tasks || [],
  };
  try {
    fs.writeFileSync(inboxPath(key), JSON.stringify(inbox, null, 2));
  } catch (err) {
    log('WARN: gagal tulis inbox', key, err.message);
    return 0;
  }
  state.pendingKeys[key] = { startedAt: Date.now(), roomId: room.id, agent, trigger: type };
  log(`Inbox diskusi: [${type}] ${agent} di "${room.name}" (key ${key}) — menunggu Muse menulis outbox.`);
  return 1;
}

// ---- antar hasil: outbox yang ditulis Muse -> posting sebagai agent itu ----
async function deliverOutboxes() {
  const pending = Object.keys(state.pendingKeys);
  for (const key of pending) {
    const info = state.pendingKeys[key];
    const outPath = outboxPath(key);
    if (!fs.existsSync(outPath)) {
      // Timeout 10 menit tanpa hasil: lepas pemicu, tanpa pesan palsu.
      if (Date.now() - info.startedAt > OUTBOX_TIMEOUT_MS) {
        try {
          fs.unlinkSync(inboxPath(key));
        } catch {}
        delete state.pendingKeys[key];
        state.doneKeys.add(key);
        log(`Timeout: pemicu ${key} (${info.agent}) dilepas tanpa jawaban — tidak ada pesan palsu.`);
      }
      continue;
    }
    let result;
    try {
      result = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    } catch (err) {
      log(`WARN: outbox ${key} rusak/bukan JSON, diabaikan sampai diperbaiki/timeout:`, err.message);
      continue;
    }
    const sender = String(result.sender || '').trim();
    const text = String(result.text || '').trim();
    if (!sender || !text || String(result.key || '') !== key) {
      log(`WARN: outbox ${key} tidak valid (sender/text/key) — diabaikan sampai diperbaiki/timeout.`);
      continue;
    }
    // Klaim dulu bila outbox memintanya (409 = sudah diklaim orang lain).
    if (result.claimTaskId) {
      try {
        const c = await request('POST', '/api/bridge/claim', { taskId: result.claimTaskId, owner: sender });
        log(`Klaim ${result.claimTaskId} sebagai ${sender}: HTTP ${c.status}`);
      } catch (err) {
        log('WARN: klaim gagal:', err.message);
      }
    }
    try {
      const r = await request('POST', '/api/bridge/message', {
        roomId: result.roomId || info.roomId,
        text,
        sender,
      });
      if (r.status === 201 || r.status === 200) {
        log(`Balasan ${sender} terkirim ke room (${key}).`);
        try {
          fs.unlinkSync(inboxPath(key));
        } catch {}
        try {
          fs.unlinkSync(outPath);
        } catch {}
        delete state.pendingKeys[key];
        state.doneKeys.add(key);
      } else {
        log(`WARN: kirim balasan ${key} gagal HTTP ${r.status} — file dipertahankan, dicoba lagi.`);
      }
    } catch (err) {
      log('WARN: kirim balasan gagal:', err.message);
    }
  }
  saveState(state);
}

async function main() {
  ensureDirs();
  log(`Koordinator Holder jalan: agents=[${AGENT_NAMES.join(', ')}] poll tiap ${POLL_INTERVAL_MS}ms -> ${BASE_URL}`);
  log('Aturan: bridge TIDAK PERNAH menulis isi balasan sendiri — isi balasan hanya dari outbox yang ditulis Muse.');
  // eslint-disable-next-line no-constant-condition
  while (!shuttingDown) {
    try {
      await cycle();
    } catch (err) {
      log('WARN: siklus gagal:', err.message);
    }
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
}

process.on('SIGINT', () => {
  log('Berhenti (SIGINT). Pemicu yang pending dibiarkan di inbox/state untuk siklus berikutnya.');
  shuttingDown = true;
  saveState(state);
  process.exit(0);
});

main().catch((err) => {
  console.error('FATAL:', err);
  process.exit(1);
});
