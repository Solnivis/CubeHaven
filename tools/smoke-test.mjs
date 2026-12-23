#!/usr/bin/env node
// Pre-cutover smoke test for a VoltRealm host (game page + WebSocket relay).
// Usage (from the project folder):
//   node tools/smoke-test.mjs http://127.0.0.1
//   node tools/smoke-test.mjs https://play.example.com
//   node tools/smoke-test.mjs https://voltrealm.onrender.com
//
// It checks the game page, JS/CSS/WASM files, health endpoint, two players
// seeing each other, global chat, clan create/invite/accept/clan chat/disband,
// and that both test players are removed afterward. It sends no block edits,
// so it does not change the server's stored edit list.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let WebSocket = globalThis.WebSocket;
try { WebSocket = require('ws'); } catch { /* fall back to Node 22+ global WebSocket */ }
if (!WebSocket) {
  console.error('No WebSocket client. Run "npm install" in the project folder, or use Node 22 or newer.');
  process.exit(1);
}

const arg = process.argv[2];
if (!arg) {
  console.error('Usage: node tools/smoke-test.mjs <http(s)://host[:port] | ws(s)://host[:port]>');
  process.exit(2);
}
let target;
try {
  const u = new URL(/^[a-z]+:\/\//i.test(arg) ? arg : `http://${arg}`);
  if (u.protocol === 'ws:') u.protocol = 'http:';
  if (u.protocol === 'wss:') u.protocol = 'https:';
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Use http://, https://, ws:// or wss://');
  if (!u.host) throw new Error('Missing host');
  target = { origin: u.origin, host: u.host, secure: u.protocol === 'https:' };
} catch (err) {
  console.error('Bad address:', err.message);
  process.exit(2);
}
const httpBase = target.origin;
const wsUrl = `${target.secure ? 'wss' : 'ws'}://${target.host}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
const check = (name, ok, extra = '') => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok || !extra ? '' : ` (${extra})`}`);
};

const frame = (cmd, payload = Buffer.alloc(0)) => {
  const head = Buffer.alloc(5);
  head.writeUInt8(cmd, 0);
  head.writeUInt32LE(payload.length, 1);
  return Buffer.concat([head, payload]);
};
const strBuf = (s) => {
  const b = Buffer.from(s, 'utf8');
  const p = Buffer.alloc(2 + b.length);
  p.writeUInt16LE(b.length, 0);
  b.copy(p, 2);
  return p;
};
const u8 = (v) => Buffer.from([v]);
const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v, 0); return b; };
const readStr = (buf, o) => { const len = buf.readUInt16LE(o); return { text: buf.toString('utf8', o + 2, o + 2 + len), next: o + 2 + len }; };
const parseState = (body) => {
  const id = body.readUInt32LE(0);
  const n = readStr(body, 4);
  const clan = readStr(body, n.next + 24).text;
  return { id, name: n.text, clan };
};
const parseClan = (body) => {
  const pvp = body.readUInt8(0) === 1;
  let o = 1;
  const n = readStr(body, o); o = n.next;
  const l = readStr(body, o); o = l.next;
  const count = body.readUInt16LE(o); o += 2;
  const members = [];
  for (let i = 0; i < count; i++) { const m = readStr(body, o); o = m.next; members.push(m.text); }
  return { pvp, name: n.text, leader: l.text, members };
};
const parseChat = (body) => {
  const fromId = body.readUInt32LE(0);
  const n = readStr(body, 4);
  const t = readStr(body, n.next);
  let o = t.next;
  const mode = body.readUInt8(o);
  o += 1 + 4;
  const clan = readStr(body, o).text;
  return { fromId, name: n.text, text: t.text, mode, clan };
};

class Client {
  constructor(label) {
    this.label = label;
    this.log = [];
    this.ws = new WebSocket(wsUrl);
    this.ws.binaryType = 'arraybuffer';
    const onMessage = (raw) => {
      const bytes = raw instanceof ArrayBuffer ? new Uint8Array(raw) : raw;
      const b = Buffer.from(bytes);
      if (b.length < 5) return;
      const len = b.readUInt32LE(1);
      if (b.length < 5 + len) return;
      this.log.push({ cmd: b.readUInt8(0), body: b.subarray(5, 5 + len), t: Date.now() });
    };
    if (typeof this.ws.on === 'function') this.ws.on('message', onMessage);
    else this.ws.onmessage = (ev) => onMessage(ev.data);
  }
  ready() {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${this.label} open timeout`)), 15000);
      const ok = () => { clearTimeout(timer); resolve(); };
      const fail = (err) => { clearTimeout(timer); reject(err instanceof Error ? err : new Error(`${this.label} socket error`)); };
      if (typeof this.ws.on === 'function') {
        this.ws.on('open', ok);
        this.ws.on('error', fail);
      } else {
        this.ws.onopen = ok;
        this.ws.onerror = () => fail(new Error(`${this.label} socket error`));
      }
    });
  }
  send(cmd, payload = Buffer.alloc(0)) { this.ws.send(frame(cmd, payload)); }
  setName(name) { this.send(0x10, strBuf(name)); }
  state(x, y, z) {
    const b = Buffer.alloc(24);
    b.writeFloatLE(x, 0); b.writeFloatLE(y, 4); b.writeFloatLE(z, 8);
    this.send(0x11, b);
  }
  chat(text, mode) {
    const t = Buffer.from(text, 'utf8');
    const b = Buffer.alloc(3 + t.length);
    b.writeUInt8(mode, 0); b.writeUInt16LE(t.length, 1); t.copy(b, 3);
    this.send(0x13, b);
  }
  wait(cmd, pred = () => true, ms = 2000, since = 0) {
    return new Promise((resolve) => {
      const start = Date.now();
      const tick = () => {
        const hit = this.log.find((m) => m.cmd === cmd && m.t >= since && pred(m.body));
        if (hit) return resolve(hit.body);
        if (Date.now() - start > ms) return resolve(null);
        setTimeout(tick, 25);
      };
      tick();
    });
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

async function get(path) {
  const res = await fetch(httpBase + path, { signal: AbortSignal.timeout(20000) });
  return res;
}

let A = null;
let B = null;
try {
  // 1. Static game page and health
  console.log(`Target: ${httpBase}  (relay ${wsUrl})`);
  const healthRes = await get('/health');
  const health0 = await healthRes.json().catch(() => null);
  check('health endpoint returns ok', healthRes.ok && health0?.ok === true, JSON.stringify(health0));
  if (health0) console.log(`     server: players=${health0.players}, clans=${health0.clans}, maxPlayers=${health0.maxPlayers}`);

  const home = await get('/');
  const homeText = await home.text();
  check('game page loads', home.ok && homeText.includes('<div id="hud">'), `HTTP ${home.status}`);

  const refs = [...new Set(homeText.match(/assets\/index-[A-Za-z0-9_-]+\.(?:js|css)/g) || [])];
  const jsRef = refs.find((r) => r.endsWith('.js'));
  const cssRef = refs.find((r) => r.endsWith('.css'));
  check('page references JS and CSS assets', !!jsRef && !!cssRef, refs.join(', '));

  let jsText = '';
  if (jsRef) {
    const js = await get('/' + jsRef);
    jsText = await js.text();
    check('JS asset loads with correct type', js.ok && (js.headers.get('content-type') || '').includes('javascript'), `HTTP ${js.status} ${js.headers.get('content-type')}`);
  }
  if (cssRef) {
    const css = await get('/' + cssRef);
    check('CSS asset loads with correct type', css.ok && (css.headers.get('content-type') || '').includes('text/css'), `HTTP ${css.status} ${css.headers.get('content-type')}`);
  }
  const wasmMatch = jsText.match(/engine[^"'`\s)]*\.wasm/);
  if (wasmMatch) {
    const wasmRes = await get('/assets/' + wasmMatch[0]);
    const wasmBuf = Buffer.from(await wasmRes.arrayBuffer());
    check('WASM engine loads (application/wasm)', wasmRes.ok && (wasmRes.headers.get('content-type') || '').includes('application/wasm') && wasmBuf.subarray(0, 4).toString('latin1') === '\0asm', `HTTP ${wasmRes.status} ${wasmRes.headers.get('content-type')} ${wasmBuf.length} bytes`);
  } else {
    check('WASM engine path found in JS', false, 'no engine*.wasm name in JS');
  }

  // 2. Two players over one WebSocket relay
  A = new Client('A');
  await A.ready();
  const joinA = await A.wait(0x20, () => true, 3000);
  check('player A joins', !!joinA && joinA.readUInt32LE(0) > 0);
  const idA = joinA ? joinA.readUInt32LE(0) : 0;
  A.setName('SmokeA');

  B = new Client('B');
  await B.ready();
  const joinB = await B.wait(0x20, () => true, 3000);
  const idB = joinB ? joinB.readUInt32LE(0) : 0;
  check('player B joins with a different id', idB > 0 && idB !== idA);
  B.setName('SmokeB');
  await sleep(120);
  A.state(0, 80, 0);
  B.state(3, 80, 1);
  const bSeesA = await B.wait(0x21, (body) => parseState(body).name === 'SmokeA', 2500);
  const aSeesB = await A.wait(0x21, (body) => parseState(body).name === 'SmokeB', 2500);
  check('B sees A player state', !!bSeesA);
  check('A sees B player state', !!aSeesB);

  // 3. Global chat
  const tChat = Date.now();
  A.chat('smoke hello', 0);
  const chatB = await B.wait(0x24, (body) => parseChat(body).text === 'smoke hello', 2000, tChat);
  check('B receives global chat from A', !!chatB && parseChat(chatB).name === 'SmokeA' && parseChat(chatB).mode === 0, chatB ? JSON.stringify(parseChat(chatB)) : 'timeout');

  // 4. Temporary clan: create, invite, accept, clan chat, disband
  const clanName = 'Smoke' + Math.floor(10000 + Math.random() * 90000);
  const tClan = Date.now();
  A.send(0x16, strBuf(clanName));
  const clanA = await A.wait(0x26, (body) => parseClan(body).name === clanName, 2000, tClan);
  check('A creates a temporary clan', !!clanA && parseClan(clanA).leader === 'SmokeA' && parseClan(clanA).members.join(',') === 'SmokeA', clanA ? JSON.stringify(parseClan(clanA)) : 'timeout');

  const tInv = Date.now();
  A.send(0x17, u32(idB));
  const invB = await B.wait(0x27, () => true, 2000, tInv);
  check('B receives the clan invite', !!invB && (() => { const n = readStr(invB, 0); const i = readStr(invB, n.next); return n.text === clanName && i.text === 'SmokeA'; })());

  const tAcc = Date.now();
  B.send(0x18, u8(1));
  const bothIn = await B.wait(0x26, (body) => { const c = parseClan(body); return c.name === clanName && c.members.includes('SmokeA') && c.members.includes('SmokeB'); }, 2500, tAcc);
  const aBothIn = await A.wait(0x26, (body) => { const c = parseClan(body); return c.name === clanName && c.members.includes('SmokeA') && c.members.includes('SmokeB'); }, 2500, tAcc);
  check('B accepts and both members see 2 members', !!bothIn && !!aBothIn, bothIn ? JSON.stringify(parseClan(bothIn)) : 'timeout');

  const tClanChat = Date.now();
  B.chat('smoke clan message', 2);
  const clanChat = await A.wait(0x24, (body) => parseChat(body).text === 'smoke clan message', 2000, tClanChat);
  check('A receives clan chat from B', !!clanChat && parseChat(clanChat).mode === 2 && parseChat(clanChat).clan === clanName, clanChat ? JSON.stringify(parseChat(clanChat)) : 'timeout');

  const tDisband = Date.now();
  A.send(0x19, Buffer.alloc(0));
  const aCleared = await A.wait(0x26, (body) => parseClan(body).members.length === 0, 2000, tDisband);
  const bCleared = await B.wait(0x26, (body) => parseClan(body).members.length === 0, 2000, tDisband);
  check('A disbands the temporary clan', !!aCleared && !!bCleared);

  // 5. Cleanup: both test players must leave the lobby
  A.close(); B.close();
  await sleep(700);
  const health1 = await (await get('/health')).json().catch(() => null);
  const playersBefore = typeof health0?.players === 'number' ? health0.players : 0;
  const clansBefore = typeof health0?.clans === 'number' ? health0.clans : 0;
  check('test players are removed (player count restored)', !!health1 && health1.players <= playersBefore, JSON.stringify(health1));
  check('temporary clan is gone (clan count not increased)', !!health1 && health1.clans <= clansBefore, JSON.stringify(health1));
  if (health1) console.log(`     after test: players=${health1.players}, clans=${health1.clans}, maxPlayers=${health1.maxPlayers}`);
} catch (err) {
  check('test run completes without errors', false, err.message);
} finally {
  A?.close();
  B?.close();
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? `; failed: ${failed.map((f) => f.name).join(', ')}` : ''}`);
process.exit(failed.length ? 1 : 0);
