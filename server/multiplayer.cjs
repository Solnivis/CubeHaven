#!/usr/bin/env node
'use strict';
// VoltRealm multiplayer relay + static game server.
// Run: node server/multiplayer.cjs   (PORT=4174 by default; MAX_PLAYERS=64 by default)
// Open http://localhost:4174 to play; the WebSocket relay uses the same port.
// Public hosting: one process serves the game and the relay. See HOSTING.md.
// Protocol (binary frames): [cmd: u8][payloadLen: u32 LE][payload].
// Client -> server:
//   0x10 SET_NAME   : [nameLen u16][name]
//   0x11 STATE      : [x,y,z,yaw,pitch,heldItem: 6x f32 LE]
//   0x12 EVENT      : [type u32][x,y,z: 3x f32 LE][blockId u16]   (1 break, 2 place)
//   0x13 CHAT       : [mode u8][textLen u16][text]               (0 global, 1 proximity, 2 clan)
//   0x15 CLAN_SYNC  : [nameLen u16][clanName]  adopt a local clan when joining
//   0x16 CLAN_CREATE: [nameLen u16][clanName]
//   0x17 CLAN_INVITE: [targetId u32]
//   0x18 CLAN_RESPOND:[accept u8]
//   0x19 CLAN_LEAVE : (empty; leader = disband)
//   0x1a CLAN_KICK  : [nameLen u16][name]
//   0x1b CLAN_PVP   : [pvp u8]
// Server -> client:
//   0x20 JOIN       : [myId u32]                    (only to the joining client)
//   0x21 PLAYER_STATE: [id u32][nameLen u16][name][x,y,z,yaw,pitch,heldItem: 6x f32][clanLen u16][clan]
//   0x22 PLAYER_LEFT: [id u32]
//   0x23 EVENT      : [fromId u32][type u32][x,y,z: 3x f32][blockId u16]
//   0x24 CHAT       : [fromId u32][nameLen u16][name][textLen u16][text][mode u8][held f32][clanLen u16][clan][px,py,pz: 3 f32 optional]
//   0x26 CLAN_STATE : [pvp u8][clanNameLen u16][clanName][leaderLen u16][leader][count u16][nameLen u16+name ...]
//   0x27 CLAN_INVITE_IN: [clanNameLen u16][clanName][inviterLen u16][inviter]
//   0x28 CLAN_MSG   : [level u8][textLen u16][text]   (0 info, 1 error)

const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = parseInt(process.env.PORT || '4174', 10);
const MAX_PLAYERS = Math.max(2, parseInt(process.env.MAX_PLAYERS || '64', 10) || 64);
const DIST = path.resolve(__dirname, '..', 'dist');
const CLAN_MAX_MEMBERS = 25;
const CLAN_NAME_RE = /^[A-Za-z0-9 _-]{3,20}$/;
const MAX_EDITS = 20000;

const clients = new Map(); // ws -> { id, name, pos, rot, held, clan, invite }
const clans = new Map();   // lower-case name -> { key, name, leaderId, pvp, members: Map<id,{ws,name}> }
const worldEdits = new Map(); // "x,y,z" -> { type, data: Buffer(14) }
let nextId = 1;

// ---------- static game hosting ----------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

const server = http.createServer((req, res) => {
  try {
    const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
    if (urlPath === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, players: clients.size, clans: clans.size, maxPlayers: MAX_PLAYERS }));
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain' });
      res.end('Method not allowed');
      return;
    }
    const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
    const file = path.resolve(DIST, rel);
    if (file !== DIST && !file.startsWith(DIST + path.sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden');
      return;
    }
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not found');
        return;
      }
      const ext = path.extname(file).toLowerCase();
      // Vite output files have a content hash in the name, so browsers can keep them.
      const hashedAsset = rel.startsWith('assets/') && /-[A-Za-z0-9_-]{8}\./.test(path.basename(file));
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cache-Control': hashedAsset ? 'public, max-age=31536000, immutable' : 'no-cache',
        'X-Content-Type-Options': 'nosniff',
      });
      if (req.method === 'HEAD') res.end();
      else res.end(data);
    });
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end('Bad request');
  }
});

const wss = new WebSocketServer({ server, maxPayload: 8192 });

// ---------- binary helpers ----------
function frame(cmd, payload) {
  const head = Buffer.allocUnsafe(5);
  head.writeUInt8(cmd, 0);
  head.writeUInt32LE(payload.length, 1);
  return payload.length ? Buffer.concat([head, payload]) : head;
}
function send(ws, cmd, payload) {
  try {
    if (ws && ws.readyState === 1) ws.send(frame(cmd, payload));
  } catch { /* drop dead socket */ }
}
function u32(buf, o) { return buf.readUInt32LE(o); }
function f32(buf, o) { return buf.readFloatLE(o); }
function u16(buf, o) { return buf.readUInt16LE(o); }
function str(buf, o, len) { return buf.toString('utf8', o, o + len); }
function readStr(buf, o) {
  if (buf.length < o + 2) return null;
  const len = buf.readUInt16LE(o);
  if (buf.length < o + 2 + len) return null;
  return { text: buf.toString('utf8', o + 2, o + 2 + len), next: o + 2 + len };
}

function bJoined(id) {
  const p = Buffer.allocUnsafe(4);
  p.writeUInt32LE(id, 0);
  return p;
}
function bState(c) {
  const nb = Buffer.from(c.name, 'utf8');
  const cb = Buffer.from(c.clan ? c.clan.name : '', 'utf8');
  const p = Buffer.allocUnsafe(4 + 2 + nb.length + 24 + 2 + cb.length);
  let o = 4;
  p.writeUInt32LE(c.id, 0);
  p.writeUInt16LE(nb.length, o); o += 2;
  nb.copy(p, o); o += nb.length;
  p.writeFloatLE(c.pos ? c.pos.x : 0, o); o += 4;
  p.writeFloatLE(c.pos ? c.pos.y : 0, o); o += 4;
  p.writeFloatLE(c.pos ? c.pos.z : 0, o); o += 4;
  p.writeFloatLE(c.rot ? c.rot.yaw : 0, o); o += 4;
  p.writeFloatLE(c.rot ? c.rot.pitch : 0, o); o += 4;
  p.writeFloatLE(c.held || 0, o); o += 4;
  p.writeUInt16LE(cb.length, o); o += 2;
  cb.copy(p, o);
  return p;
}
function bLeft(id) {
  const p = Buffer.allocUnsafe(4);
  p.writeUInt32LE(id, 0);
  return p;
}
function bEvent(fromId, type, data) {
  const p = Buffer.allocUnsafe(8 + data.length);
  p.writeUInt32LE(fromId, 0);
  p.writeUInt32LE(type, 4);
  data.copy(p, 8);
  return p;
}
function bChat(c, text, mode) {
  const nb = Buffer.from(c.name, 'utf8');
  const tb = Buffer.from(text, 'utf8');
  const cb = Buffer.from(c.clan ? c.clan.name : '', 'utf8');
  const hasPos = c.pos != null;
  const p = Buffer.allocUnsafe(4 + 2 + nb.length + 2 + tb.length + 1 + 4 + 2 + cb.length + (hasPos ? 12 : 0));
  let o = 0;
  p.writeUInt32LE(c.id, 0); o += 4;
  p.writeUInt16LE(nb.length, o); o += 2;
  nb.copy(p, o); o += nb.length;
  p.writeUInt16LE(tb.length, o); o += 2;
  tb.copy(p, o); o += tb.length;
  p.writeUInt8(mode, o); o += 1;
  p.writeFloatLE(c.held || 0, o); o += 4;
  p.writeUInt16LE(cb.length, o); o += 2;
  cb.copy(p, o); o += cb.length;
  if (hasPos) {
    p.writeFloatLE(c.pos.x, o); o += 4;
    p.writeFloatLE(c.pos.y, o); o += 4;
    p.writeFloatLE(c.pos.z, o); o += 4;
  }
  return p;
}
function bClanState(clan) {
  if (!clan) {
    const p = Buffer.allocUnsafe(7);
    p.writeUInt8(0, 0);
    p.writeUInt16LE(0, 1);
    p.writeUInt16LE(0, 3);
    p.writeUInt16LE(0, 5);
    return p;
  }
  const nb = Buffer.from(clan.name, 'utf8');
  const leader = clan.members.get(clan.leaderId);
  const lb = Buffer.from(leader ? leader.name : '', 'utf8');
  const members = [...clan.members.values()];
  const nameBufs = members.map((m) => Buffer.from(m.name, 'utf8'));
  let size = 1 + 2 + nb.length + 2 + lb.length + 2;
  for (const b of nameBufs) size += 2 + b.length;
  const p = Buffer.allocUnsafe(size);
  let o = 0;
  p.writeUInt8(clan.pvp ? 1 : 0, o); o += 1;
  p.writeUInt16LE(nb.length, o); o += 2;
  nb.copy(p, o); o += nb.length;
  p.writeUInt16LE(lb.length, o); o += 2;
  lb.copy(p, o); o += lb.length;
  p.writeUInt16LE(nameBufs.length, o); o += 2;
  for (const b of nameBufs) {
    p.writeUInt16LE(b.length, o); o += 2;
    b.copy(p, o); o += b.length;
  }
  return p;
}
function bClanInvite(clanName, inviter) {
  const cb = Buffer.from(clanName, 'utf8');
  const ib = Buffer.from(inviter, 'utf8');
  const p = Buffer.allocUnsafe(2 + cb.length + 2 + ib.length);
  let o = 0;
  p.writeUInt16LE(cb.length, o); o += 2;
  cb.copy(p, o); o += cb.length;
  p.writeUInt16LE(ib.length, o); o += 2;
  ib.copy(p, o);
  return p;
}
function bClanMsg(level, text) {
  const tb = Buffer.from(text, 'utf8');
  const p = Buffer.allocUnsafe(1 + 2 + tb.length);
  p.writeUInt8(level ? 1 : 0, 0);
  p.writeUInt16LE(tb.length, 1);
  tb.copy(p, 3);
  return p;
}

// ---------- clan helpers ----------
function findClientById(id) {
  for (const c of clients.values()) if (c.id === id) return c;
  return null;
}
function sendClanMsg(c, level, text) {
  if (!c) return;
  send(c.ws, 0x28, bClanMsg(level, text));
}
function broadcastClanState(clan) {
  if (!clan) return;
  const p = bClanState(clan);
  for (const m of clan.members.values()) send(m.ws, 0x26, p);
}
function createClan(name, leader) {
  const key = name.toLowerCase();
  const clan = { key, name, leaderId: leader.id, pvp: false, members: new Map() };
  clans.set(key, clan);
  return clan;
}
function addToClan(clan, c) {
  clan.members.set(c.id, { ws: c.ws, name: c.name });
  c.clan = clan;
}
function clearInvitesForClan(key) {
  for (const c of clients.values()) {
    if (c.invite && c.invite.clanKey === key) c.invite = null;
  }
}
function normalizeClanName(raw) {
  const name = String(raw || '').trim().replace(/\s+/g, ' ');
  return CLAN_NAME_RE.test(name) ? name : null;
}

// ---------- state tick ----------
setInterval(() => {
  const list = [...clients.values()];
  for (const c of list) {
    if (!c.pos) continue;
    const payload = bState(c);
    for (const o of list) {
      if (o === c) continue;
      send(o.ws, 0x21, payload);
    }
  }
}, 33);

// ---------- connection handling ----------
wss.on('connection', (ws) => {
  if (clients.size >= MAX_PLAYERS) {
    try { ws.close(1013, 'Server full'); } catch { /* ignore */ }
    return;
  }
  const id = nextId++;
  if (nextId > 0x7fffffff) nextId = 1;
  const c = { id, ws, name: `Player_${id}`, pos: null, rot: null, held: 0, clan: null, invite: null };
  clients.set(ws, c);

  // Tell only this client its own id. (Sending JOIN to other clients would corrupt their ids.)
  send(ws, 0x20, bJoined(id));
  // Replay the live block edits so late joiners see the same building changes.
  for (const ed of worldEdits.values()) send(ws, 0x23, bEvent(0, ed.type, ed.data));
  // Send existing players to the newcomer.
  for (const o of clients.values()) {
    if (o === c || !o.pos) continue;
    send(ws, 0x21, bState(o));
  }

  ws.on('message', (raw) => {
    let data;
    try { data = Buffer.isBuffer(raw) ? raw : Buffer.from(raw); } catch { return; }
    if (data.length < 5) return;
    const cmd = data.readUInt8(0);
    const len = data.readUInt32LE(1);
    if (len > data.length - 5) return;
    const body = data.subarray(5, 5 + len);
    try {
      switch (cmd) {
        case 0x10: { // SET_NAME
          const r = readStr(body, 0);
          if (!r) return;
          const name = r.text.replace(/\s+/g, ' ').trim().slice(0, 16);
          if (!name) return;
          c.name = name;
          if (c.clan) {
            const m = c.clan.members.get(c.id);
            if (m) m.name = name;
            broadcastClanState(c.clan);
          }
          break;
        }
        case 0x11: { // STATE
          if (body.length < 24) return;
          const x = f32(body, 0), y = f32(body, 4), z = f32(body, 8);
          const yaw = f32(body, 12), pitch = f32(body, 16), held = f32(body, 20);
          if (![x, y, z, yaw, pitch, held].every(Number.isFinite)) return;
          if (Math.abs(x) > 1e6 || Math.abs(y) > 1e6 || Math.abs(z) > 1e6) return;
          c.pos = { x, y, z };
          c.rot = { yaw, pitch };
          c.held = held;
          break;
        }
        case 0x12: { // EVENT (break/place)
          if (body.length < 18) return;
          const type = u32(body, 0);
          if (type !== 1 && type !== 2) return;
          const evData = body.subarray(4, 18);
          const x = f32(evData, 0), y = f32(evData, 4), z = f32(evData, 8);
          const blockId = u16(evData, 12);
          if (![x, y, z].every(Number.isFinite)) return;
          if (Math.abs(x) > 1e6 || Math.abs(y) > 1e6 || Math.abs(z) > 1e6) return;
          if (type === 1 && blockId > 65535) return;
          const key = `${Math.round(x)},${Math.round(y)},${Math.round(z)}`;
          worldEdits.delete(key);
          worldEdits.set(key, { type, data: Buffer.from(evData) });
          if (worldEdits.size > MAX_EDITS) {
            const oldest = worldEdits.keys().next().value;
            if (oldest !== undefined) worldEdits.delete(oldest);
          }
          const pkt = bEvent(c.id, type, evData);
          for (const o of clients.values()) {
            if (o === c) continue;
            send(o.ws, 0x23, pkt);
          }
          break;
        }
        case 0x13: { // CHAT
          if (body.length < 3) return;
          const mode = body.readUInt8(0) === 1 ? 1 : body.readUInt8(0) === 2 ? 2 : 0;
          const tl = u16(body, 1);
          const text = str(body, 3, Math.min(tl, body.length - 3)).slice(0, 160);
          if (!text.trim()) return;
          if (mode === 2 && !c.clan) return;
          const pkt = bChat(c, text, mode);
          for (const o of clients.values()) {
            if (o === c) continue;
            if (mode === 2 && (!o.clan || o.clan !== c.clan)) continue;
            send(o.ws, 0x24, pkt);
          }
          break;
        }
        case 0x15: { // CLAN_SYNC (adopt local clan on join)
          const r = readStr(body, 0);
          if (!r) return;
          const name = normalizeClanName(r.text);
          if (!name) { sendClanMsg(c, 1, 'Invalid clan name.'); return; }
          if (c.clan) { broadcastClanState(c.clan); return; }
          const key = name.toLowerCase();
          const existing = clans.get(key);
          if (existing) {
            if (existing.members.size >= CLAN_MAX_MEMBERS) {
              sendClanMsg(c, 1, `Clan ${existing.name} is full (${CLAN_MAX_MEMBERS} members).`);
              return;
            }
            addToClan(existing, c);
            broadcastClanState(existing);
            for (const m of existing.members.values()) {
              if (m.ws !== c.ws) sendClanMsg(clients.get(m.ws), 0, `${c.name} joined the clan.`);
            }
            sendClanMsg(c, 0, `Joined clan ${existing.name}.`);
          } else {
            const clan = createClan(name, c);
            addToClan(clan, c);
            broadcastClanState(clan);
            sendClanMsg(c, 0, `Clan ${clan.name} is online.`);
          }
          break;
        }
        case 0x16: { // CLAN_CREATE
          const r = readStr(body, 0);
          if (!r) return;
          const name = normalizeClanName(r.text);
          if (!name) { sendClanMsg(c, 1, 'Use 3-20 letters, numbers, spaces, _ or -.'); return; }
          if (c.clan) { sendClanMsg(c, 1, 'You are already in a clan.'); return; }
          const key = name.toLowerCase();
          if (clans.has(key)) { sendClanMsg(c, 1, 'That clan name is already used on this server.'); return; }
          const clan = createClan(name, c);
          addToClan(clan, c);
          broadcastClanState(clan);
          sendClanMsg(c, 0, `Clan created: ${clan.name}.`);
          break;
        }
        case 0x17: { // CLAN_INVITE
          if (!c.clan) { sendClanMsg(c, 1, 'Create or join a clan first.'); return; }
          if (c.clan.leaderId !== c.id) { sendClanMsg(c, 1, 'Only the clan leader can invite players.'); return; }
          if (body.length < 4) return;
          const target = findClientById(u32(body, 0));
          if (!target || target === c) { sendClanMsg(c, 1, 'Player not found.'); return; }
          if (target.clan) { sendClanMsg(c, 1, `${target.name} is already in a clan.`); return; }
          if (c.clan.members.size >= CLAN_MAX_MEMBERS) { sendClanMsg(c, 1, `Clan is full (${CLAN_MAX_MEMBERS} members).`); return; }
          target.invite = { clanKey: c.clan.key, inviterId: c.id, inviterName: c.name };
          send(target.ws, 0x27, bClanInvite(c.clan.name, c.name));
          sendClanMsg(c, 0, `Invite sent to ${target.name}.`);
          break;
        }
        case 0x18: { // CLAN_RESPOND
          if (body.length < 1) return;
          const accept = body.readUInt8(0) === 1;
          const inv = c.invite;
          c.invite = null;
          if (!inv) { sendClanMsg(c, 1, 'No pending clan invite.'); return; }
          const clan = clans.get(inv.clanKey);
          if (!clan) { sendClanMsg(c, 1, 'That clan no longer exists.'); return; }
          const inviter = findClientById(inv.inviterId);
          if (!accept) {
            sendClanMsg(c, 0, `You declined the invite to ${clan.name}.`);
            sendClanMsg(inviter, 0, `${c.name} declined the invite to ${clan.name}.`);
            return;
          }
          if (c.clan) { sendClanMsg(c, 1, 'Leave your current clan first.'); return; }
          if (clan.members.size >= CLAN_MAX_MEMBERS) { sendClanMsg(c, 1, `${clan.name} is full.`); return; }
          addToClan(clan, c);
          broadcastClanState(clan);
          sendClanMsg(c, 0, `You joined clan ${clan.name}.`);
          sendClanMsg(inviter, 0, `${c.name} joined your clan ${clan.name}.`);
          break;
        }
        case 0x19: { // CLAN_LEAVE (leader = disband)
          if (!c.clan) return;
          const clan = c.clan;
          if (clan.leaderId === c.id) {
            for (const m of [...clan.members.values()]) {
              const mc = clients.get(m.ws);
              if (mc) mc.clan = null;
              send(m.ws, 0x26, bClanState(null));
              sendClanMsg(mc, 0, `Clan disbanded: ${clan.name}.`);
            }
            clans.delete(clan.key);
            clearInvitesForClan(clan.key);
          } else {
            clan.members.delete(c.id);
            c.clan = null;
            send(c.ws, 0x26, bClanState(null));
            sendClanMsg(c, 0, `You left clan ${clan.name}.`);
            broadcastClanState(clan);
            const leaderEntry = clan.members.get(clan.leaderId);
            const leader = leaderEntry ? clients.get(leaderEntry.ws) : null;
            if (leader) sendClanMsg(leader, 0, `${c.name} left the clan.`);
          }
          break;
        }
        case 0x1a: { // CLAN_KICK
          if (!c.clan) return;
          if (c.clan.leaderId !== c.id) { sendClanMsg(c, 1, 'Only the clan leader can remove players.'); return; }
          const r = readStr(body, 0);
          if (!r) return;
          const targetName = r.text.trim().toLowerCase();
          let targetId = null;
          for (const [mid, m] of c.clan.members) {
            if (mid !== c.clan.leaderId && m.name.toLowerCase() === targetName) { targetId = mid; break; }
          }
          if (targetId === null) { sendClanMsg(c, 1, 'Player not found in your clan.'); return; }
          const entry = c.clan.members.get(targetId);
          c.clan.members.delete(targetId);
          const targetClient = clients.get(entry.ws);
          if (targetClient) {
            targetClient.clan = null;
            send(targetClient.ws, 0x26, bClanState(null));
            sendClanMsg(targetClient, 0, `You were removed from clan ${c.clan.name}.`);
          }
          broadcastClanState(c.clan);
          sendClanMsg(c, 0, `Removed ${entry.name} from the clan.`);
          break;
        }
        case 0x1b: { // CLAN_PVP
          if (!c.clan) return;
          if (c.clan.leaderId !== c.id) { sendClanMsg(c, 1, 'Only the clan leader can change this setting.'); return; }
          if (body.length < 1) return;
          c.clan.pvp = body.readUInt8(0) === 1;
          broadcastClanState(c.clan);
          break;
        }
      }
    } catch { /* ignore malformed frames */ }
  });

  const cleanup = () => {
    if (!clients.has(ws)) return;
    const me = clients.get(ws);
    clients.delete(ws);
    me.invite = null;
    if (me.clan) {
      const clan = me.clan;
      me.clan = null;
      clan.members.delete(me.id);
      if (clan.members.size === 0) {
        clans.delete(clan.key);
        clearInvitesForClan(clan.key);
      } else {
        if (clan.leaderId === me.id) {
          clan.leaderId = clan.members.keys().next().value;
          const nextEntry = clan.members.get(clan.leaderId);
          const nextLeader = nextEntry ? clients.get(nextEntry.ws) : null;
          sendClanMsg(nextLeader, 0, 'You are now the clan leader.');
        }
        broadcastClanState(clan);
        const leaderEntry = clan.members.get(clan.leaderId);
        const leader = leaderEntry ? clients.get(leaderEntry.ws) : null;
        if (leader) sendClanMsg(leader, 0, `${me.name} left the game.`);
      }
    }
    for (const o of clients.values()) {
      if (o.invite && o.invite.inviterId === me.id) o.invite = null;
      send(o.ws, 0x22, bLeft(me.id));
    }
  };
  ws.on('close', cleanup);
  ws.on('error', cleanup);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`VoltRealm multiplayer relay + game server listening on http://0.0.0.0:${PORT}`);
  console.log(`Game: http://localhost:${PORT}   Relay: ws://localhost:${PORT}   Max players: ${MAX_PLAYERS}`);
});

// Hosts such as Render and Railway send SIGTERM during a restart or deploy.
function shutdown(signal) {
  console.log(`${signal} received. Closing server...`);
  for (const ws of wss.clients) {
    try { ws.close(1001, 'Server restarting'); } catch { /* ignore */ }
  }
  wss.close(() => {
    server.close(() => process.exit(0));
  });
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
