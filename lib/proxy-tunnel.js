'use strict';

// Proxy tunnel Muse Holder: WebSocket terautentikasi -> TCP 443.
// Hanya tujuan Muse dan satu host tes IP yang boleh dilewati. Ini
// bukan open proxy: token Holder wajib, port wajib 443, dan payload
// tidak pernah dicatat ke log.

const crypto = require('crypto');
const net = require('net');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 256 * 1024;
const MAX_MESSAGE_BYTES = 256 * 1024;
const MAX_CONNECTIONS = 64;
const MAX_CONNECTIONS_PER_USER = 24;
const CONNECT_TIMEOUT_MS = 10_000;
const IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const PING_INTERVAL_MS = 30_000;
const TEST_IP_HOST = 'api.ipify.org';

let activeConnections = 0;
const activeByUser = new Map();

function normalizeHost(raw) {
  const host = String(raw || '').trim().toLowerCase().replace(/\.$/, '');
  if (!host || host.length > 253) return '';
  if (net.isIP(host)) return '';
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(host)) {
    return '';
  }
  return host;
}

function isAllowedProxyDestination(rawHost, rawPort) {
  const host = normalizeHost(rawHost);
  const port = Number(rawPort);
  if (!host || port !== 443) return false;
  return host === 'muse.ai' || host.endsWith('.muse.ai') || host === TEST_IP_HOST;
}

function encodeFrame(opcode, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || '');
  let header;
  if (body.length < 126) {
    header = Buffer.alloc(2);
    header[1] = body.length;
  } else if (body.length <= 0xffff) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(body.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(body.length), 2);
  }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, body]);
}

class FrameDecoder {
  constructor(options = {}) {
    this.requireMask = options.requireMask !== false;
    this.maxFrameBytes = options.maxFrameBytes || MAX_FRAME_BYTES;
    this.maxMessageBytes = options.maxMessageBytes || MAX_MESSAGE_BYTES;
    this.buffer = Buffer.alloc(0);
    this.fragmentOpcode = 0;
    this.fragments = [];
    this.fragmentBytes = 0;
  }

  push(chunk) {
    if (chunk && chunk.length) {
      this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : Buffer.from(chunk);
    }
    const events = [];
    while (true) {
      const frame = this.readFrame();
      if (!frame) break;
      const { fin, opcode, payload } = frame;
      if (opcode >= 0x8) {
        if (!fin || payload.length > 125) throw new Error('invalid control frame');
        events.push({ opcode, payload });
        continue;
      }
      if (opcode === 0x0) {
        if (!this.fragmentOpcode) throw new Error('unexpected continuation frame');
        this.fragments.push(payload);
        this.fragmentBytes += payload.length;
        if (this.fragmentBytes > this.maxMessageBytes) throw new Error('message too large');
        if (fin) {
          events.push({ opcode: this.fragmentOpcode, payload: Buffer.concat(this.fragments) });
          this.fragmentOpcode = 0;
          this.fragments = [];
          this.fragmentBytes = 0;
        }
        continue;
      }
      if (opcode !== 0x1 && opcode !== 0x2) throw new Error('unsupported opcode');
      if (this.fragmentOpcode) throw new Error('interleaved data frame');
      if (!fin) {
        this.fragmentOpcode = opcode;
        this.fragments = [payload];
        this.fragmentBytes = payload.length;
        if (this.fragmentBytes > this.maxMessageBytes) throw new Error('message too large');
        continue;
      }
      events.push({ opcode, payload });
    }
    return events;
  }

  readFrame() {
    const buf = this.buffer;
    if (buf.length < 2) return null;
    const b0 = buf[0];
    const b1 = buf[1];
    const fin = (b0 & 0x80) !== 0;
    const rsv = b0 & 0x70;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    if (rsv) throw new Error('reserved bits set');
    if (this.requireMask && !masked) throw new Error('client frame not masked');
    let length = b1 & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (buf.length < offset + 2) return null;
      length = buf.readUInt16BE(offset);
      offset += 2;
    } else if (length === 127) {
      if (buf.length < offset + 8) return null;
      const bigLength = buf.readBigUInt64BE(offset);
      if (bigLength > BigInt(this.maxFrameBytes)) throw new Error('frame too large');
      length = Number(bigLength);
      offset += 8;
    }
    if (length > this.maxFrameBytes) throw new Error('frame too large');
    let mask = null;
    if (masked) {
      if (buf.length < offset + 4) return null;
      mask = buf.subarray(offset, offset + 4);
      offset += 4;
    }
    if (buf.length < offset + length) return null;
    const payload = Buffer.from(buf.subarray(offset, offset + length));
    if (mask) {
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    }
    this.buffer = buf.subarray(offset + length);
    return { fin, opcode, payload };
  }
}

function rejectUpgrade(socket, status, message) {
  const body = JSON.stringify({ ok: false, error: message });
  try {
    socket.write(
      `HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : 'Bad Request'}\r\n` +
      'Content-Type: application/json\r\n' +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      'Connection: close\r\n\r\n' + body
    );
  } catch (_) { /* socket already gone */ }
  try { socket.destroy(); } catch (_) { /* ignore */ }
}

async function handleProxyTunnelUpgrade(req, socket, head, options = {}) {
  const url = new URL(req.url || '/', 'http://localhost');
  if (url.pathname !== '/api/proxy-tunnel') return false;

  const upgrade = String(req.headers.upgrade || '').toLowerCase();
  const connection = String(req.headers.connection || '').toLowerCase();
  const key = String(req.headers['sec-websocket-key'] || '').trim();
  const version = String(req.headers['sec-websocket-version'] || '').trim();
  if (req.method !== 'GET' || upgrade !== 'websocket' ||
      !connection.split(',').map((v) => v.trim()).includes('upgrade') ||
      !key || version !== '13') {
    rejectUpgrade(socket, 400, 'websocket upgrade tidak valid');
    return true;
  }

  const host = normalizeHost(url.searchParams.get('host'));
  const port = Number(url.searchParams.get('port') || '443');
  if (!isAllowedProxyDestination(host, port)) {
    rejectUpgrade(socket, 403, 'tujuan proxy tidak diizinkan');
    return true;
  }

  let user = null;
  try {
    user = options.authUser ? await options.authUser(req) : null;
  } catch (_) {
    user = null;
  }
  if (!user || !user.id) {
    rejectUpgrade(socket, 401, 'butuh login Holder');
    return true;
  }

  const userKey = String(user.id);
  const userActive = activeByUser.get(userKey) || 0;
  if (activeConnections >= MAX_CONNECTIONS || userActive >= MAX_CONNECTIONS_PER_USER) {
    rejectUpgrade(socket, 403, 'terlalu banyak koneksi proxy');
    return true;
  }

  activeConnections += 1;
  activeByUser.set(userKey, userActive + 1);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    activeConnections = Math.max(0, activeConnections - 1);
    const next = Math.max(0, (activeByUser.get(userKey) || 1) - 1);
    if (next) activeByUser.set(userKey, next);
    else activeByUser.delete(userKey);
  };

  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  socket.setNoDelay(true);

  const connect = options.connect || ((h, p) => net.connect({ host: h, port: p }));
  const upstream = connect(host, port);
  upstream.setNoDelay(true);

  const decoder = new FrameDecoder({ requireMask: true });
  const queued = [];
  let upstreamReady = false;
  let closed = false;
  let idleTimer = null;
  let pingTimer = null;

  const closeBoth = (code = 1000) => {
    if (closed) return;
    closed = true;
    if (idleTimer) clearTimeout(idleTimer);
    if (pingTimer) clearInterval(pingTimer);
    try {
      const payload = Buffer.alloc(2);
      payload.writeUInt16BE(code, 0);
      socket.write(encodeFrame(0x8, payload));
    } catch (_) { /* ignore */ }
    try { socket.destroy(); } catch (_) { /* ignore */ }
    try { upstream.destroy(); } catch (_) { /* ignore */ }
    release();
  };

  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => closeBoth(1001), IDLE_TIMEOUT_MS);
    if (idleTimer.unref) idleTimer.unref();
  };
  armIdle();
  pingTimer = setInterval(() => {
    try { socket.write(encodeFrame(0x9, Buffer.from('holder'))); }
    catch (_) { closeBoth(1011); }
  }, PING_INTERVAL_MS);
  if (pingTimer.unref) pingTimer.unref();

  const connectTimer = setTimeout(() => closeBoth(1011), CONNECT_TIMEOUT_MS);
  if (connectTimer.unref) connectTimer.unref();

  upstream.once('connect', () => {
    clearTimeout(connectTimer);
    upstreamReady = true;
    for (const chunk of queued.splice(0)) {
      if (!upstream.write(chunk)) socket.pause();
    }
    armIdle();
  });
  upstream.on('data', (chunk) => {
    armIdle();
    try {
      if (!socket.write(encodeFrame(0x2, chunk))) upstream.pause();
    } catch (_) {
      closeBoth(1011);
    }
  });
  upstream.on('drain', () => { try { socket.resume(); } catch (_) { /* ignore */ } });
  upstream.once('error', () => closeBoth(1011));
  upstream.once('close', () => closeBoth(1000));

  socket.on('drain', () => { try { upstream.resume(); } catch (_) { /* ignore */ } });
  socket.once('error', () => closeBoth(1011));
  socket.once('close', () => closeBoth(1000));

  const onSocketData = (chunk) => {
    armIdle();
    let events;
    try {
      events = decoder.push(chunk);
    } catch (_) {
      closeBoth(1002);
      return;
    }
    for (const event of events) {
      if (event.opcode === 0x8) {
        closeBoth(1000);
        return;
      }
      if (event.opcode === 0x9) {
        try { socket.write(encodeFrame(0xA, event.payload)); } catch (_) { closeBoth(1011); }
        continue;
      }
      if (event.opcode === 0xA) continue;
      if (event.opcode !== 0x1 && event.opcode !== 0x2) {
        closeBoth(1003);
        return;
      }
      if (!upstreamReady) {
        queued.push(event.payload);
        const queuedBytes = queued.reduce((sum, item) => sum + item.length, 0);
        if (queuedBytes > MAX_MESSAGE_BYTES) closeBoth(1009);
      } else if (!upstream.write(event.payload)) {
        socket.pause();
      }
    }
  };
  socket.on('data', onSocketData);
  if (head && head.length) onSocketData(head);
  return true;
}

module.exports = {
  TEST_IP_HOST,
  MAX_FRAME_BYTES,
  MAX_MESSAGE_BYTES,
  normalizeHost,
  isAllowedProxyDestination,
  encodeFrame,
  FrameDecoder,
  handleProxyTunnelUpgrade,
};
