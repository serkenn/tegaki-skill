#!/usr/bin/env node
// Terminal client for tegaki.kaitoranma.com rooms.
// Joins a room as a guest over WebRTC (same protocol as the web app), then
// dumps the current drawing or adds/deletes elements.
//
//   node tegaki.mjs <room-url|id> dump [out.json]
//   node tegaki.mjs <room-url|id> text "文字列" [--x N] [--y N] [--tier T]
//   node tegaki.mjs <room-url|id> hand "文字列" [--x N] [--y N] [--size 56] [--tier 0] [--seed N] [--brush] [--vertical [--column N] [--bottom 行,行]] [--wobble 1] [--file text.txt] [--replace id,id|all] [--preview out.svg]
//   node tegaki.mjs <room-url|id> fourier image.png [--terms N] [--outline [--threshold 0-255] [--invert]] [--width W --x N --y N]
//                   [--n 65536] [--spacing 0.6] [--animate trace|grow] [--duration 10] [--circles 40] [--frames 24] [--replace ids|all] [--preview out.svg]
//   node tegaki.mjs <room-url|id> add elements.json
//   node tegaki.mjs <room-url|id> del <id> [<id> ...]
//   node tegaki.mjs host [--room id] [--load els.json] [--save out.json] [--paint ghosts.json] [hand options] ["text to write"]
//
// A room only exists while its host is running. Normally the host is the
// browser tab that pressed 共同編集を開始 (and it stops answering while the tab is
// hidden). With `host`, this process opens the room itself and keeps the drawing
// in memory; browsers join as guests via the printed link.

import { RTCPeerConnection } from 'node-datachannel/polyfill';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { handwrite } from './hand.mjs';
import { analyze, placement, rebuild, strokes, epicycleGhost, paintGroups } from './fourier.mjs';
import { watchFile } from 'node:fs';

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
  const BOOL = new Set(['brush', 'vertical', 'outline', 'invert']);
  if (argv[i].startsWith('--')) flags[argv[i].slice(2)] = BOOL.has(argv[i].slice(2)) ? true : argv[++i];
  else pos.push(argv[i]);
}
const hosting = pos[0] === 'host';
const [roomArg, cmd = 'dump', ...rest] = hosting ? [flags.room || token(), ...pos] : pos;
if (!roomArg) die('usage: node tegaki.mjs <room-url|id> dump|text|hand|add|del ...  |  node tegaki.mjs host ...');
const roomId = (/([0-9a-f]{24})/.exec(roomArg) || [])[1];
if (!roomId) die(`room id not found in: ${roomArg}`);
const link = `${ORIGIN}/#r=${roomId}`;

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

// One datachannel with the app's chunking and flow control.
function wire(dc, on) {
  const q = [];
  let shut = false;
  const pump = () => { while (q.length && dc.readyState === 'open' && dc.bufferedAmount < 1e6) dc.send(q.shift()); };
  const me = {
    send(m) { if (shut) return; q.push(...encode(m)); pump(); },
    close() { if (shut) return; shut = true; try { dc.close(); } catch {} on.close?.(me); },
  };
  const feed = decoder(m => on.msg(me, m));
  dc.bufferedAmountLowThreshold = 2e5;
  dc.onbufferedamountlow = pump;
  let opened = false;
  const open = () => { if (opened) return; opened = true; pump(); on.open?.(me); };
  dc.onopen = open;
  dc.onclose = me.close;
  dc.onmessage = e => shut || feed(typeof e.data === 'string' ? e.data : Buffer.from(e.data).toString());
  if (dc.readyState === 'open') setTimeout(open);
  return me;
}

// ---- guest session ----
let pc = null, dc = null, link0 = null;
let els = [], hello = null, nextOp = 0;
const pending = new Map();
let resolveHello;
const helloP = new Promise(r => (resolveHello = r));

function send(m) { link0.send(m); }
function onMsg(m) {
  if (process.env.TEGAKI_DEBUG && (m.t === 'r' || m.t === 'g')) log(`recv ${m.t}`, m.t === 'r' ? JSON.stringify(m.who) : `by=${m.by} pts=${(m.p || []).length / 2}`);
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
let quitting = false;

function op(add, del = []) {
  const i = ++nextOp;
  return new Promise((ok, no) => {
    const t = setTimeout(() => { pending.delete(i); no(new Error('no ack from host')); }, ACK_MS);
    pending.set(i, m => { clearTimeout(t); m.t === 'k' ? ok(m) : no(new Error(`host rejected op (live: ${JSON.stringify(m.live)})`)); });
    send({ t: 'o', i, a: add, d: del });
  });
}

// Wait for `p`, or give up with `msg` after `ms` (the timer is cleared once `p` settles).
function within(p, ms, msg) {
  let t;
  return Promise.race([p, new Promise(() => { t = setTimeout(() => die(msg), ms); })]).finally(() => clearTimeout(t));
}

async function connect() {
  pc = new RTCPeerConnection(ICE);
  dc = pc.createDataChannel('t');
  link0 = wire(dc, { msg: (_, m) => onMsg(m), close: () => { if (!quitting) die('channel closed'); } });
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
      const opened = new Promise(ok => { const t = setInterval(() => dc.readyState === 'open' && (clearInterval(t), ok()), 50); });
      await within(opened, 30000, 'datachannel did not open');
      await within(helloP, 15000, 'no initial state from host');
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
  const s = flags.file ? readFileSync(flags.file, 'utf8').replace(/\r/g, '').replace(/\n+$/, '') : rest.join(' ').replace(/\\n/g, '\n');
  if (!s) die('hand: nothing to write');
  const size = flags.size !== undefined ? +flags.size : 56;
  const r = await handwrite(s, { x: flags.x !== undefined ? +flags.x : 0, y: flags.y !== undefined ? +flags.y : 0, size, seed: flags.seed !== undefined ? +flags.seed : 1, brush: 'brush' in flags, vertical: 'vertical' in flags, pen: widthOf(flags.tier !== undefined ? +flags.tier : 0), wobble: flags.wobble !== undefined ? +flags.wobble : 1,
    column: flags.column !== undefined ? +flags.column : 0, bottom: flags.bottom ? String(flags.bottom).split(',') : [] });
  if (r.missing.length) log(`no stroke data for: ${[...new Set(r.missing)].join('')} (left blank)`);
  return r.strokes;
}
const CSS = { green: '#217A3F', purple: '#8A4FC8', pink: '#C2357E', brown: '#86601F' };
function previewSvg(strokes, w, colors) {
  const all = strokes.flat(), xs = all.filter((_, i) => i % 2 === 0), ys = all.filter((_, i) => i % 2);
  const x0 = Math.min(...xs) - 20, y0 = Math.min(...ys) - 20, x1 = Math.max(...xs) + 20, y1 = Math.max(...ys) + 20;
  const paths = strokes.map((p, i) => `<polyline points="${p.join(' ')}"${colors ? ` stroke="${CSS[colors[i]]}"` : ''}/>`).join('\n');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${x0} ${y0} ${x1 - x0} ${y1 - y0}" width="${Math.round(x1 - x0)}" height="${Math.round(y1 - y0)}"><rect x="${x0}" y="${y0}" width="100%" height="100%" fill="#FEFEFC"/><g fill="none" stroke="#172A55" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round">\n${paths}\n</g></svg>`;
}

// ---- host mode (cf. app.js hostRoom/hostOpen/hostMsg) ----
const validEl = e => e && Array.isArray(e.p) && e.p.length >= 4 && e.p.length <= 40000 && e.p.length % 2 === 0 && e.p.every(Number.isFinite)
  && Number.isInteger(e.k) && e.k >= 0 && e.k <= 6 && Number.isInteger(e.t) && e.t <= 64 && e.t >= -1000 && Number.isSafeInteger(e.id) && e.id > 0
  && (e.k < 4 || (e.p.length === 4 && (e.k === 5 ? Number.isFinite(e.h) : typeof e.s === 'string')));
const packEl = e => { const o = { id: e.id, k: e.k, t: e.t, p: e.p }; if (e.s !== undefined) o.s = e.s; if (e.h !== undefined) o.h = e.h; return o; };

async function host(tier) {
  lane = 0;
  const key = token(), live = new Map(), pics = new Map(), peers = new Map();
  if (flags.load) for (const e of JSON.parse(readFileSync(flags.load, 'utf8'))) { const el = packEl({ ...e, id: newId() }); if (validEl(el)) live.set(el.id, el); }
  if (rest.length) for (const p of await handStrokes()) { const el = { id: newId(), k: 0, t: tier, p }; live.set(el.id, el); }
  const top = () => Math.max(last, ...live.keys());
  const cast = (m, but) => { for (const p of peers.values()) if (p !== but) p.l.send(m); };
  // Colour trick: guests draw a peer's ghost in PEERS[lane % 4]. Listing lanes nobody
  // holds in the roster and sending ghosts "by" them shows lines in those colours.
  // Ghosts are never saved, and each lane shows one polyline.
  const HUE = { green: 0, purple: 1, pink: 2, brown: 3 };
  let paints = new Map(); // lane -> ghost
  const lowLane = num('paint-from', 3); // lanes below this stay free for real guests
  const loadPaints = () => {
    const next = new Map(), free = [];
    for (let l = LANES - 1; l >= lowLane; l--) free.push(l);
    for (const g of JSON.parse(readFileSync(flags.paint, 'utf8'))) {
      const hue = typeof g.color === 'number' ? g.color % 4 : HUE[g.color];
      if (hue === undefined) { log(`paint: unknown color ${g.color} (green|purple|pink|brown|0-3)`); continue; }
      const i = free.findIndex(l => l % 4 === hue);
      if (i < 0) { log(`paint: no lane left for ${g.color}, skipped`); continue; }
      const [lane] = free.splice(i, 1);
      next.set(lane, { t: 'g', k: g.k ?? 0, w: g.w ?? tier, p: g.p, by: lane });
    }
    return next;
  };
  if (flags.paint) {
    paints = loadPaints();
    log(`paint: ${paints.size} coloured line(s) on lanes ${[...paints.keys()].join(',')}`);
    // Edit the file to change what is shown; guests get the new lines without rejoining.
    watchFile(flags.paint, { interval: 1000 }, () => {
      let next;
      try { next = loadPaints(); } catch (e) { return log('paint: reload failed:', e.message); }
      for (const lane of paints.keys()) if (!next.has(lane)) cast({ t: 'g', by: lane });
      paints = next;
      roster();
      for (const g of paints.values()) cast(g);
      log(`paint: reloaded, ${paints.size} line(s)`);
    });
  }
  const roster = () => cast({ t: 'r', who: [[0], ...[...peers.keys(), ...paints.keys()].sort((a, b) => a - b).map(l => [l])] });
  const view = () => { const b = bbox(live.values()); return b ? [b.x0 - 40, b.y0 - 40, b.x1 + 40, b.y1 + 40] : [-480, -360, 480, 360]; };
  const on = {
    open(l) {
      let n = 1;
      while (peers.has(n) || paints.has(n)) n++;
      if (n >= LANES) return l.close();
      const p = (l.p = { l, lane: n });
      peers.set(n, p);
      l.send({ t: 'i', lane: n, top: top(), els: [...live.values()], b: view() });
      for (const [h, v] of pics) l.send({ t: 'm', h, ...v });
      roster();
      for (const g of paints.values()) l.send(g);
      log(`guest joined (lane ${n}, ${peers.size} guest(s))`);
    },
    msg(l, m) {
      const p = l.p;
      if (!p || peers.get(p.lane) !== p) return;
      if (m.t === 'o') {
        const add = Array.isArray(m.a) ? m.a.map(packEl) : [], del = Array.isArray(m.d) ? m.d : [];
        const ok = add.length + del.length > 0 && add.length <= 2000
          && add.every(e => validEl(e) && e.id % LANES === p.lane && !live.has(e.id))
          && new Set(add.map(e => e.id)).size === add.length && del.every(id => live.has(id));
        if (!ok) return l.send({ t: 'n', i: m.i, live: del.filter(id => live.has(id)) });
        for (const id of del) live.delete(id);
        for (const e of add) { live.set(e.id, e); last = Math.max(last, e.id); }
        l.send({ t: 'k', i: m.i });
        cast({ t: 'o', a: add, d: del }, p);
        log(`lane ${p.lane}: +${add.length} -${del.length} (${live.size} live)`);
      } else if (m.t === 'm') {
        if (m.h % LANES !== p.lane || typeof m.data !== 'string') return;
        pics.set(m.h, { type: m.type, data: m.data });
        cast({ t: 'm', h: m.h, type: m.type, data: m.data }, p);
      } else if (m.t === 'g' || m.t === 'c') {
        cast({ ...m, by: p.lane }, p);
      }
    },
    close(l) {
      if (!l.p || peers.get(l.p.lane) !== l.p) return;
      peers.delete(l.p.lane);
      roster();
      log(`guest left (lane ${l.p.lane})`);
    },
  };
  try {
    await ask({ a: 'open', key });
  } catch (e) {
    die(e.status === 409 ? `room ${roomId} is already held by another host` : e.message);
  }
  const seen = new Set(); // an offer stays listed until answered, and answering takes ~3 s
  const admit = async ({ n, sdp }) => {
    if (seen.has(n)) return;
    seen.add(n);
    const c = new RTCPeerConnection(ICE);
    try {
      c.ondatachannel = e => {
        const l = wire(e.channel, on);
        c.onconnectionstatechange = () => ['failed', 'closed', 'disconnected'].includes(c.connectionState) && l.close();
      };
      await c.setRemoteDescription({ type: 'offer', sdp });
      await c.setLocalDescription(await c.createAnswer());
      await gathered(c);
      await ask({ a: 'answer', key, n, sdp: c.localDescription.sdp });
    } catch (e) {
      log('admit failed:', e.message);
      c.close();
    }
  };
  let timer = 0, stopping = false;
  // Unlike app.js this never pauses, so the room stays reachable.
  const poll = async () => {
    try { (await ask({ a: 'offers', key })).forEach(admit); } catch (e) { if (e.status === 404) await ask({ a: 'open', key }).catch(() => {}); }
    if (!stopping) timer = setTimeout(poll, 2500);
  };
  poll();
  log(`hosting ${live.size} elements; Ctrl+C to end${flags.save ? ` (saves to ${flags.save})` : ''}`);
  console.log(link);
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    clearTimeout(timer);
    if (flags.save) { writeFileSync(flags.save, JSON.stringify([...live.values()], null, 1)); log(`saved ${live.size} elements to ${flags.save}`); }
    cast({ t: 'e' });
    await ask({ a: 'close', key }).catch(() => {});
    await sleep(500);
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

// ---- Fourier drawing (see fourier.mjs) ----
const num = (k, d) => (flags[k] !== undefined ? +flags[k] : d);
function fourierSetup(view) {
  const a = analyze(rest[0], {
    outline: !!flags.outline, threshold: flags.threshold !== undefined ? +flags.threshold : undefined, invert: !!flags.invert,
    detail: num('detail', 800), hi: num('edges', 0.7), maxN: num('n', 65536), spacing: num('spacing', 0.6),
  });
  const place = placement(a, { target: view || undefined, width: flags.width !== undefined ? +flags.width : undefined, x: flags.x !== undefined ? +flags.x : undefined, y: flags.y !== undefined ? +flags.y : undefined });
  const use = Math.min(a.N, num('terms', a.N));
  const rb = rebuild(a, use), st = strokes(a, rb, place);
  log(`fourier: ${a.chains} line(s) -> N=${a.N} samples (${a.gap.toFixed(2)} px apart), ${use} terms, ${st.length} stroke(s), scale ${place.k.toFixed(3)}`);
  return { a, place, use, st, rb };
}

// Trace: the epicycles travel as a ghost (shown to everyone, never saved);
// each stroke is committed as soon as the pen lifts at its end.
async function fourierTrace({ a, place, st, rb }, tier, del) {
  const ms = num('duration', 10) * 1000, C = num('circles', 40), gw = tier + 2, t0 = Date.now(), acks = [];
  let next = 0, first = true;
  const commit = upTo => {
    const add = [];
    while (next < st.length && st[next].end <= upTo) add.push({ id: newId(), k: 0, t: tier, p: st[next++].p });
    if (add.length || (first && del.length)) { acks.push(op(add.length ? add : [], first ? del : [])); first = false; }
  };
  for (;;) {
    const s = Math.min(1, (Date.now() - t0) / ms), t = s * a.N;
    commit(Math.floor(t));
    if (s >= 1) break;
    let g = epicycleGhost(a, t, place, C);
    // then back along the stroke being drawn, so it shows before it is committed
    for (let j = Math.min(a.N - 1, Math.floor(t)), c = 0; j >= 0 && a.pen[j] && c < 600; j--, c++) g.push(...place.f(rb.xs[j], rb.ys[j]).map(v => Math.round(v * 100) / 100));
    if (g.length > 39000) g = g.slice(0, 39000);
    send({ t: 'g', k: 0, w: gw, p: g });
    await sleep(66);
  }
  send({ t: 'g' });
  await Promise.all(acks);
  return next;
}

async function main() {
  const tier = flags.tier !== undefined ? +flags.tier : 0;
  if (cmd === 'fourier' && !rest[0]) die('fourier: give an image path');
  if (cmd === 'fourier' && flags['paint-out']) {
    // Coloured version for `host --paint`: strokes grouped into ghost polylines per colour.
    const g = paintGroups(fourierSetup(null).st, { lanes: [num('paint-from', 3), LANES - 1], minLen: num('min-len', 8) });
    writeFileSync(flags['paint-out'], JSON.stringify(g));
    log(`wrote ${g.length} coloured line(s) to ${flags['paint-out']}: ${g.map(x => x.color).join(' ')}`);
    if (flags.preview) writeFileSync(flags.preview, previewSvg(g.map(x => x.p), widthOf(tier), g.map(x => x.color)));
    process.exit(0);
  }
  if (cmd === 'fourier' && flags.preview) {
    writeFileSync(flags.preview, previewSvg(fourierSetup(null).st.map(x => x.p), widthOf(tier)));
    log(`wrote preview ${flags.preview} (nothing sent)`);
    process.exit(0);
  }
  if (hosting) return host(tier);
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
  } else if (cmd === 'fourier') {
    const f = fourierSetup(hello.b), del = flags.replace === 'all' ? els.map(e => e.id) : flags.replace ? String(flags.replace).split(',').map(Number) : [];
    if (!f.st.length) die('fourier: nothing to draw');
    if (flags.animate === 'trace' || flags.animate === true) {
      const n = await fourierTrace(f, tier, del);
      console.log(`traced ${n} strokes`);
    } else if (flags.animate === 'grow') {
      // Frames of the series with more and more terms; each swaps out the previous one.
      const F = num('frames', 24), gap = (num('duration', 6) * 1000) / F;
      let prev = del, add = [];
      for (let i = 1; i <= F; i++) {
        const t1 = Date.now(), use = Math.max(2, Math.round(f.use ** (i / F)));
        add = strokes(f.a, rebuild(f.a, use), f.place, 0.5).map(x => ({ id: newId(), k: 0, t: tier, p: x.p })).slice(0, 2000);
        await op(add, prev);
        prev = add.map(e => e.id);
        await sleep(Math.max(0, gap - (Date.now() - t1)));
      }
      console.log(`grew in ${F} frames; ${add.length} strokes left`);
    } else if (flags.animate) {
      die(`unknown --animate ${flags.animate} (trace|grow)`);
    } else {
      const add = f.st.map(x => ({ id: newId(), k: 0, t: tier, p: x.p }));
      for (let i = 0; i < add.length; i += 2000) await op(add.slice(i, i + 2000), i ? [] : del);
      console.log(`added ${add.length} strokes`);
    }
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
  try { link0.close(); pc.close(); } catch {}
  process.exit(0);
}
main().catch(e => die(e.stack || e.message));
