#!/usr/bin/env node
// Terminal client for tegaki.kaitoranma.com rooms.
// Joins a room as a guest over WebRTC (same protocol as the web app), then
// dumps the current drawing or adds/deletes elements.
//
//   node tegaki.mjs <room-url|id> dump [out.json]
//   node tegaki.mjs <room-url|id> text "文字列" [--x N] [--y N] [--tier T]
//   node tegaki.mjs <room-url|id> hand "文字列" [--x N] [--y N] [--size 56] [--tier 0] [--seed N] [--brush] [--vertical] [--wobble 1] [--replace id,id|all] [--preview out.svg]
//   node tegaki.mjs <room-url|id> add elements.json
//   node tegaki.mjs <room-url|id> del <id> [<id> ...]
//
// The room only exists while the host has it open in their browser.

import { RTCPeerConnection } from 'node-datachannel/polyfill';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { handwrite } from './hand.mjs';

const ORIGIN = process.env.TEGAKI_ORIGIN || 'https://tegaki.kaitoranma.com';
const ICE = { iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }] };
const LANES = 16, PART = 16000, LINE_H = 1.3, GATHER_MS = 3000, POLL_MS = 700, TRIES = 40, ACK_MS = 15000;
const KIND = ['pen', 'rect', 'ellipse', 'line', 'text', 'image', 'icon'];
const widthOf = t => 2.5 * 2 ** -t;
const textSize = t => 8 * widthOf(t);

const log = (...a) => console.error('[tegaki]', ...a);
const die = (msg, code = 1) => { log(msg); process.exit(code); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const token = () => randomBytes(12).toString('hex');

// ---- args ----
const argv = process.argv.slice(2);
const flags = {};
const pos = [];
for (let i = 0; i < argv.length; i++) {
  const BOOL = new Set(['brush', 'vertical']);
  if (argv[i].startsWith('--')) flags[argv[i].slice(2)] = BOOL.has(argv[i].slice(2)) ? true : argv[++i];
  else pos.push(argv[i]);
}
const [roomArg, cmd = 'dump', ...rest] = pos;
if (!roomArg) die('usage: node tegaki.mjs <room-url|id> dump|text|add|del ...');
const roomId = (/([0-9a-f]{24})/.exec(roomArg) || [])[1];
if (!roomId) die(`room id not found in: ${roomArg}`);

// ---- wire format (mirrors app.js encode/decoder) ----
function encode(m) {
  const s = JSON.stringify(m).replace(/[\u0080-￿]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const out = [];
  for (let i = 0; i < s.length || !i; i += PART) out.push((i + PART < s.length ? '0' : '1') + s.slice(i, i + PART));
  return out;
}
function decoder(got) {
  let acc = '';
  return part => {
    acc += part.slice(1);
    if (part[0] !== '1') return;
    try { got(JSON.parse(acc)); } catch (e) { log('bad message', e.message); }
    acc = '';
  };
}

// ---- signaling ----
async function ask(body) {
  const r = await fetch(`${ORIGIN}/api/room/${roomId}`, {
    method: 'POST',
    // The API answers 404 unless the request carries the site's Origin.
    headers: { 'content-type': 'application/json', origin: ORIGIN, referer: `${ORIGIN}/` },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status} for ${body.a}`), { status: r.status });
  return r.json();
}
const gathered = pc => new Promise(ok => {
  const done = () => pc.iceGatheringState === 'complete' && ok();
  pc.addEventListener?.('icegatheringstatechange', done);
  pc.onicegatheringstatechange = done;
  setTimeout(ok, GATHER_MS);
  done();
});

// ---- ids: must satisfy id % 16 === lane and be above the host's top ----
let last = 0, seq = 0, lane = -1;
function newId() {
  let v = Math.max(Date.now() * 1024 + (seq = (seq + 1) % 1024), last + 1);
  v += (lane - v % LANES + LANES) % LANES;
  return (last = v);
}

// ---- session ----
const pc = new RTCPeerConnection(ICE);
const dc = pc.createDataChannel('t');
const feed = decoder(onMsg);
let els = [], hello = null, nextOp = 0;
const pending = new Map();
let resolveHello;
const helloP = new Promise(r => (resolveHello = r));

function send(m) { for (const p of encode(m)) dc.send(p); }
function onMsg(m) {
  if (m.t === 'i') {
    lane = m.lane;
    last = Math.max(last, m.top || 0);
    els = m.els || [];
    hello = m;
    resolveHello(m);
  } else if (m.t === 'o') {
    const del = new Set(m.d || []);
    els = els.filter(e => !del.has(e.id)).concat(m.a || []);
  } else if (m.t === 'k' || m.t === 'n') {
    const p = pending.get(m.i);
    if (p) { pending.delete(m.i); p(m); }
  } else if (m.t === 'e') {
    log('host ended the room');
    process.exit(2);
  }
}
dc.onmessage = e => feed(typeof e.data === 'string' ? e.data : Buffer.from(e.data).toString());
dc.onclose = () => { if (!quitting) die('channel closed'); };
let quitting = false;

function op(add, del = []) {
  const i = ++nextOp;
  return new Promise((ok, no) => {
    const t = setTimeout(() => { pending.delete(i); no(new Error('no ack from host')); }, ACK_MS);
    pending.set(i, m => { clearTimeout(t); m.t === 'k' ? ok(m) : no(new Error(`host rejected op (live: ${JSON.stringify(m.live)})`)); });
    send({ t: 'o', i, a: add, d: del });
  });
}

async function connect() {
  const n = token();
  await pc.setLocalDescription(await pc.createOffer());
  await gathered(pc);
  // The server drops the room while the host tab is hidden (the host stops
  // polling), so keep retrying the offer until it is visible again.
  const waitMs = (flags.wait !== undefined ? +flags.wait : 120) * 1000, t0 = Date.now();
  for (let said = false; ;) {
    try {
      await ask({ a: 'offer', n, sdp: pc.localDescription.sdp });
      break;
    } catch (e) {
      if (e.status !== 404) die(e.message);
      if (Date.now() - t0 > waitMs) die('room not open: keep the host tab with 共同編集 visible; the id also changes every time it is started (get a fresh link via リンクをコピー)');
      if (!said) { log('room not open yet; waiting for the host tab to be visible ...'); said = true; }
      await sleep(2000);
    }
  }
  for (let i = 0; i < TRIES; i++) {
    await sleep(POLL_MS);
    const r = await ask({ a: 'poll', n }).catch(() => ({}));
    if (r.sdp) {
      await pc.setRemoteDescription({ type: 'answer', sdp: r.sdp });
      const opened = new Promise(ok => (dc.readyState === 'open' ? ok() : (dc.onopen = ok)));
      await Promise.race([opened, sleep(30000).then(() => die('datachannel did not open'))]);
      await Promise.race([helloP, sleep(15000).then(() => die('no initial state from host'))]);
      return;
    }
  }
  die('host did not answer (is the host tab open and visible?)');
}

// ---- element helpers ----
function bbox(list) {
  let b = null;
  for (const e of list) {
    const h = widthOf(e.t) / 2;
    for (let i = 0; i < e.p.length; i += 2) {
      const x = e.p[i], y = e.p[i + 1];
      if (!b) b = { x0: x - h, y0: y - h, x1: x + h, y1: y + h };
      b.x0 = Math.min(b.x0, x - h); b.y0 = Math.min(b.y0, y - h);
      b.x1 = Math.max(b.x1, x + h); b.y1 = Math.max(b.y1, y + h);
    }
  }
  return b;
}
// Approximate the app's measureText width: full-width glyphs = 1em, others ≈ 0.55em.
const lineEm = l => [...l].reduce((w, c) => w + (/[\u0000-ÿ｡-ﾟ]/.test(c) ? 0.55 : 1), 0);
function textEl(t, x, y, s) {
  const size = textSize(t), lines = s.split('\n');
  const w = size * Math.max(1, ...lines.map(lineEm));
  return { id: newId(), k: 4, t, s, p: [x, y, x + w, y + lines.length * size * LINE_H] };
}
function placeBelow() {
  const b = bbox(els);
  return b ? [b.x0, b.y1 + 40] : [0, 0];
}

// ---- commands ----
async function handStrokes() {
  const s = rest.join(' ').replace(/\\n/g, '\n');
  if (!s) die('hand: nothing to write');
  const size = flags.size !== undefined ? +flags.size : 56;
  const r = await handwrite(s, { x: flags.x !== undefined ? +flags.x : 0, y: flags.y !== undefined ? +flags.y : 0, size, seed: flags.seed !== undefined ? +flags.seed : 1, brush: 'brush' in flags, vertical: 'vertical' in flags, pen: widthOf(flags.tier !== undefined ? +flags.tier : 0), wobble: flags.wobble !== undefined ? +flags.wobble : 1 });
  if (r.missing.length) log(`no stroke data for: ${[...new Set(r.missing)].join('')} (left blank)`);
  return r.strokes;
}
function previewSvg(strokes, w) {
  const all = strokes.flat(), xs = all.filter((_, i) => i % 2 === 0), ys = all.filter((_, i) => i % 2);
  const x0 = Math.min(...xs) - 20, y0 = Math.min(...ys) - 20, x1 = Math.max(...xs) + 20, y1 = Math.max(...ys) + 20;
  const paths = strokes.map(p => `<polyline points="${p.join(' ')}"/>`).join('\n');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${x0} ${y0} ${x1 - x0} ${y1 - y0}" width="${Math.round(x1 - x0)}" height="${Math.round(y1 - y0)}"><rect x="${x0}" y="${y0}" width="100%" height="100%" fill="#FEFEFC"/><g fill="none" stroke="#172A55" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round">\n${paths}\n</g></svg>`;
}

async function main() {
  const tier = flags.tier !== undefined ? +flags.tier : 0;
  if (cmd === 'hand' && flags.preview) {
    writeFileSync(flags.preview, previewSvg(await handStrokes(), widthOf(tier)));
    log(`wrote preview ${flags.preview} (nothing sent)`);
    process.exit(0);
  }
  log(`joining room ${roomId} ...`);
  await connect();
  log(`joined as lane ${lane}; ${els.length} elements`);

  if (cmd === 'dump') {
    const count = {};
    for (const e of els) count[KIND[e.k] || e.k] = (count[KIND[e.k] || e.k] || 0) + 1;
    console.log(JSON.stringify({ room: roomId, lane, view: hello.b, bounds: bbox(els), count }, null, 2));
    for (const e of els.filter(e => e.k === 4)) console.log(`text #${e.id} @(${e.p[0].toFixed(0)},${e.p[1].toFixed(0)}) t=${e.t}: ${JSON.stringify(e.s)}`);
    const out = rest[0];
    if (out) { writeFileSync(out, JSON.stringify(els, null, 1)); log(`wrote ${els.length} elements to ${out}`); }
  } else if (cmd === 'text') {
    const s = rest.join(' ').replace(/\\n/g, '\n');
    if (!s) die('text: nothing to write');
    const [dx, dy] = placeBelow();
    const t = flags.tier !== undefined ? +flags.tier : 0;
    const el = textEl(t, flags.x !== undefined ? +flags.x : dx, flags.y !== undefined ? +flags.y : dy, s);
    await op([el]);
    console.log(`added text #${el.id}`);
  } else if (cmd === 'hand') {
    const strokes = await handStrokes();
    const replace = flags.replace === 'all' ? els.map(e => e.id) : flags.replace ? String(flags.replace).split(',').map(Number) : [];
    const add = strokes.map(p => ({ id: newId(), k: 0, t: tier, p }));
    for (let i = 0; i < add.length; i += 2000) await op(add.slice(i, i + 2000), i ? [] : replace);
    console.log(`added ${add.length} strokes${replace.length ? `, removed ${replace.join(' ')}` : ''}`);
  } else if (cmd === 'add') {
    const list = JSON.parse(readFileSync(rest[0], 'utf8'));
    const add = (Array.isArray(list) ? list : [list]).map(e => ({ ...e, id: newId() }));
    await op(add);
    console.log(`added ${add.length} elements: ${add.map(e => e.id).join(' ')}`);
  } else if (cmd === 'del') {
    const ids = rest.map(Number);
    await op([], ids);
    console.log(`deleted ${ids.join(' ')}`);
  } else {
    die(`unknown command: ${cmd}`);
  }
  quitting = true;
  await sleep(300);
  try { dc.close(); pc.close(); } catch {}
  process.exit(0);
}
main().catch(e => die(e.stack || e.message));
