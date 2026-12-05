/**
 * StateSync Studio – sync server
 *
 * Every piece of working state is a "field": key -> { v: value, t: hybridClock, d: deviceId }.
 * The server merges incoming operations per field (last-writer-wins on (t, d)),
 * detects concurrent edits from different devices, records them as conflicts,
 * persists to data.json and fans accepted ops out to the user's other devices.
 */
const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const ID_RE = /^[\w-]{1,32}$/;

// ---------- persistence ----------
let db = {};
try { db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { db = {}; }
let saveTimer = null;
function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => fs.writeFile(DATA_FILE, JSON.stringify(db), () => {}), 300);
}
const doc = (u) => (db[u] ||= { fields: {}, conflicts: [], devices: {} });

// ---------- merge rules ----------
// true when record a beats record b
const beats = (a, b) => (a.t !== b.t ? a.t > b.t : String(a.d) > String(b.d));

function applyOps(user, device, ops) {
  const D = doc(user);
  const accepted = [];
  const rejected = [];
  const conflicts = [];

  for (const op of ops) {
    if (!op || typeof op.key !== 'string' || typeof op.t !== 'number' || op.key.length > 200) continue;
    const incoming = { v: op.v, t: op.t, d: device };
    const cur = D.fields[op.key];

    // Idempotent re-delivery (client retried after a dropped ack)
    if (cur && cur.t === incoming.t && cur.d === incoming.d) {
      accepted.push({ key: op.key, ...cur });
      continue;
    }

    // Concurrent = the writer had not seen the value currently stored,
    // and that value came from a different device.
    const concurrent = cur && cur.d !== device && cur.t !== (op.base || 0);

    if (!cur || beats(incoming, cur)) {
      D.fields[op.key] = incoming;
      accepted.push({ key: op.key, ...incoming });
      if (concurrent) conflicts.push(makeConflict(op.key, cur, incoming));
    } else {
      rejected.push({ key: op.key, opT: op.t, current: cur });
      if (concurrent) conflicts.push(makeConflict(op.key, incoming, cur));
    }
  }

  if (conflicts.length) {
    D.conflicts.push(...conflicts);
    D.conflicts = D.conflicts.slice(-100);
  }
  D.devices[device] = { lastSeen: Date.now() };
  if (accepted.length || conflicts.length) persist();
  return { accepted, rejected, conflicts };
}

const makeConflict = (key, lost, won) => ({
  id: `${key}|${lost.t}|${lost.d}`,
  key,
  lost: { v: lost.v, t: lost.t, d: lost.d },
  won: { v: won.v, t: won.t, d: won.d },
  at: Date.now(),
});

// ---------- http ----------
const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (_req, res) => res.json({ ok: true }));
app.get('/api/state', (req, res) => {
  const u = String(req.query.u || 'demo');
  if (!ID_RE.test(u)) return res.status(400).json({ error: 'bad user' });
  res.json(doc(u));
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

// user -> Set<{ ws, device }>
const rooms = new Map();
const send = (ws, msg) => ws.readyState === 1 && ws.send(JSON.stringify(msg));

function presence(user) {
  const D = doc(user);
  const online = new Set([...(rooms.get(user) || [])].map((c) => c.device));
  const names = new Set([...Object.keys(D.devices), ...online]);
  return [...names].map((name) => ({
    name,
    online: online.has(name),
    lastSeen: D.devices[name]?.lastSeen || null,
  }));
}
function broadcast(user, msg, exceptWs) {
  for (const c of rooms.get(user) || []) if (c.ws !== exceptWs) send(c.ws, msg);
}

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://x');
  const user = url.searchParams.get('u') || '';
  const device = url.searchParams.get('d') || '';
  if (!ID_RE.test(user) || !ID_RE.test(device)) return ws.close(1008, 'bad identity');

  const client = { ws, device };
  if (!rooms.has(user)) rooms.set(user, new Set());
  rooms.get(user).add(client);
  const D = doc(user);
  D.devices[device] = { lastSeen: Date.now() };

  send(ws, { type: 'hello', fields: D.fields, conflicts: D.conflicts, devices: presence(user) });
  broadcast(user, { type: 'presence', devices: presence(user) }, ws);

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg.type === 'push' && Array.isArray(msg.ops)) {
      const { accepted, rejected, conflicts } = applyOps(user, device, msg.ops.slice(0, 500));
      send(ws, {
        type: 'ack',
        id: msg.id,
        accepted: accepted.map((a) => ({ key: a.key, t: a.t })),
        rejected,
      });
      if (accepted.length) broadcast(user, { type: 'ops', ops: accepted }, ws);
      if (conflicts.length) broadcast(user, { type: 'conflicts', items: conflicts });
    }
  });

  ws.on('close', () => {
    rooms.get(user)?.delete(client);
    D.devices[device] = { lastSeen: Date.now() };
    persist();
    broadcast(user, { type: 'presence', devices: presence(user) });
  });
});

if (require.main === module) {
  server.listen(PORT, () => console.log(`StateSync Studio → http://localhost:${PORT}`));
}
module.exports = { server, applyOps, beats };
