// Turn text into handwriting-like pen strokes using KanjiVG stroke data
// (https://kanjivg.tagaini.net/, CC BY-SA 3.0, by Ulrich Apel).
// Glyph SVGs are fetched on demand and cached in ~/.cache/tegaki-kanjivg.

import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const CACHE = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'tegaki-kanjivg');
const SRC = 'https://raw.githubusercontent.com/KanjiVG/kanjivg/master/kanji';
const BOX = 109; // KanjiVG viewBox

// Glyphs KanjiVG lacks, as KanjiVG-style paths in its 109x109 box.
const FALLBACK = {
  '〇': 'M54.5,16C75.5,16 92.5,33 92.5,54.5C92.5,76 75.5,93 54.5,93C33.5,93 16.5,76 16.5,54.5C16.5,33 33.5,16 54.5,16',
  '（': 'M72,12C52,30 52,79 72,97',
  '）': 'M37,12C57,30 57,79 37,97',
  '【': 'M74,12L44,12L44,97L74,97',
  '】': 'M35,12L65,12L65,97L35,97',
};

async function glyph(c) {
  if (FALLBACK[c]) return `<path d="${FALLBACK[c]}"/>`;
  const file = join(CACHE, `${c.codePointAt(0).toString(16).padStart(5, '0')}.svg`);
  if (existsSync(file)) return readFileSync(file, 'utf8');
  const r = await fetch(`${SRC}/${file.slice(-9)}`);
  if (!r.ok) return null;
  const svg = await r.text();
  mkdirSync(CACHE, { recursive: true });
  writeFileSync(file, svg);
  return svg;
}

// Sample an SVG path (M/L/H/V/C/S/Q/T/Z, absolute and relative) into points.
function samplePath(d, step = 1.5) {
  const tok = d.match(/[a-zA-Z]|-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/g) || [];
  const out = [];
  let i = 0, cmd = '', x = 0, y = 0, sx = 0, sy = 0, cx = 0, cy = 0;
  const num = () => +tok[i++];
  const push = (px, py) => {
    const l = out[out.length - 1];
    if (!l || Math.hypot(px - l[0], py - l[1]) >= 0.01) out.push([px, py]);
  };
  const cubic = (x1, y1, x2, y2, x3, y3) => {
    const len = Math.hypot(x1 - x, y1 - y) + Math.hypot(x2 - x1, y2 - y1) + Math.hypot(x3 - x2, y3 - y2);
    const n = Math.max(2, Math.ceil(len / step));
    for (let k = 1; k <= n; k++) {
      const t = k / n, u = 1 - t;
      push(u * u * u * x + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3,
        u * u * u * y + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3);
    }
    cx = x2; cy = y2; x = x3; y = y3;
  };
  while (i < tok.length) {
    if (/[a-zA-Z]/.test(tok[i])) cmd = tok[i++];
    const rel = cmd === cmd.toLowerCase(), ox = rel ? x : 0, oy = rel ? y : 0;
    switch (cmd.toUpperCase()) {
      case 'M': x = sx = num() + ox; y = sy = num() + oy; push(x, y); cmd = rel ? 'l' : 'L'; cx = x; cy = y; break;
      case 'L': x = num() + ox; y = num() + oy; push(x, y); cx = x; cy = y; break;
      case 'H': x = num() + ox; push(x, y); cx = x; cy = y; break;
      case 'V': y = num() + oy; push(x, y); cx = x; cy = y; break;
      case 'C': { const a = [num() + ox, num() + oy, num() + ox, num() + oy, num() + ox, num() + oy]; cubic(...a); break; }
      case 'S': { const a = [2 * x - cx, 2 * y - cy, num() + ox, num() + oy, num() + ox, num() + oy]; cubic(...a); break; }
      case 'Q': { const qx = num() + ox, qy = num() + oy, ex = num() + ox, ey = num() + oy;
        cubic(x + 2 / 3 * (qx - x), y + 2 / 3 * (qy - y), ex + 2 / 3 * (qx - ex), ey + 2 / 3 * (qy - ey), ex, ey); break; }
      case 'Z': x = sx; y = sy; push(x, y); break;
      default: i++; // unsupported: skip a token to avoid looping forever
    }
  }
  return out;
}

// Each stroke: its KanjiVG stroke type (e.g. ㇒ left sweep) and sampled points.
const strokesOf = svg => [...svg.matchAll(/<path([^>]*)\sd="([^"]+)"/g)].map(m => ({
  type: (/kvg:type="([^"]*)"/.exec(m[1]) || [])[1] || '',
  pts: samplePath(m[2]),
}));

// Small deterministic PRNG so the same seed gives the same handwriting.
function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

const narrow = c => /[\u0000-ÿ｡-ﾟ]/.test(c);
// Vertical writing: these turn 90° clockwise, and 、。 sit at the top right.
const turn = c => /[ー（）【】「」『』〜～…‥―‐\-]/.test(c);
const corner = c => /[、。，．]/.test(c);
const hang = c => /[、。，．）」』！？]/.test(c); // never start a column with these

// Split each line into columns of at most `n` characters (vertical only).
function wrap(lines, n) {
  if (!n) return lines;
  const out = [];
  for (const l of lines) {
    const cs = [...l];
    if (!cs.length) { out.push(''); continue; }
    let col = [];
    for (const c of cs) {
      if (col.length >= n && !hang(c)) { out.push(col.join('')); col = []; }
      col.push(c);
    }
    out.push(col.join(''));
  }
  return out;
}

const small = c => /[ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮ]/.test(c);

// Brush width along a stroke (s: 0..1 of its length), by KanjiVG stroke type.
// 払い taper out, 点 swell, everything else ends in a 止め.
function brushProfile(type) {
  const t = type.replace(/[a-z/]/g, '');
  const ease = (a, b, f) => a + (b - a) * Math.min(1, Math.max(0, f));
  if (/[㇏㇂㇝]/.test(t)) return s => (s < 0.1 ? ease(0.55, 0.8, s / 0.1) : s < 0.78 ? ease(0.8, 1.35, (s - 0.1) / 0.68) : ease(1.35, 0.05, (s - 0.78) / 0.22));
  if (/[㇒㇓㇀㇚㇙㇟㇈㇆㇌㇉㇠㇊㇋]/.test(t)) return s => (s < 0.12 ? ease(0.75, 1.1, s / 0.12) : s < 0.5 ? ease(1.1, 0.9, (s - 0.12) / 0.38) : ease(0.9, 0.08, (s - 0.5) / 0.5));
  if (t.startsWith('㇔')) return s => ease(0.35, 1.25, s);
  return s => (s < 0.1 ? ease(0.7, 1.15, s / 0.1) : s < 0.85 ? ease(1.0, 0.82, (s - 0.1) / 0.75) : ease(0.82, 1.05, (s - 0.85) / 0.15));
}

// Fill a brush-shaped band around a centre line with one back-and-forth path,
// since a tegaki pen stroke has a constant width.
function brushStroke(pts, type, maxW, pen) {
  const n = pts.length;
  if (n < 2) return null;
  const len = [0];
  for (let i = 1; i < n; i++) len.push(len[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  const L = len[n - 1] || 1, prof = brushProfile(type);
  const nx = [], ny = [], half = [];
  for (let i = 0; i < n; i++) {
    const a = pts[Math.max(0, i - 2)], b = pts[Math.min(n - 1, i + 2)];
    const dx = b[0] - a[0], dy = b[1] - a[1], d = Math.hypot(dx, dy) || 1;
    nx.push(-dy / d); ny.push(dx / d);
    // horizontal movement is drawn thinner than vertical, as with a real brush
    const dirK = 0.72 + 0.38 * Math.abs(dy / d);
    half.push(Math.max(0, (maxW * prof(len[i] / L) * dirK - pen) / 2));
  }
  const top = Math.max(...half), K = Math.max(1, Math.ceil((2 * top) / (pen * 0.7)) + 1);
  const out = [];
  for (let j = 0; j < K; j++) {
    const f = K === 1 ? 0 : -1 + (2 * j) / (K - 1);
    const idx = j % 2 ? [...pts.keys()].reverse() : [...pts.keys()];
    for (const i of idx) out.push(pts[i][0] + nx[i] * f * half[i], pts[i][1] + ny[i] * f * half[i]);
  }
  return out;
}

/**
 * Lay out text as handwriting strokes.
 * opts: x, y (top-left; for vertical the top-left of the whole block), size (per glyph),
 *       line (line pitch in glyph sizes), seed, wobble, brush (calligraphy), vertical (縦書き, right to left), pen (pen width in world units)
 * @returns {Promise<{strokes: number[][], missing: string[]}>} flat [x0,y0,x1,y1,...] per stroke
 */
export async function handwrite(text, { x = 0, y = 0, size = 56, line = 1.45, seed = 1, wobble = 1, brush = false, vertical = false, pen = 2.5, column = 0, bottom = [] } = {}) {
  const R = rng(seed), J = (a) => (R() * 2 - 1) * a * wobble;
  const strokes = [], missing = [];
  const lines = vertical ? wrap(text.split('\n'), column) : text.split('\n');
  const step = brush ? 0.9 : 1.5;
  // Vertical: columns run right to left; an empty line is half a column of space.
  const pitch = size * line, span = lines.reduce((a, l) => a + (vertical && !l ? 0.5 : 1), 0);
  let colX = x + (span - 1) * pitch;
  const vlen = l => [...l].reduce((a, c) => a + (c === ' ' ? 0.6 * 0.8 : narrow(c) && !turn(c) ? 0.8 : 1.02), 0) * size;
  const colH = vertical ? Math.max(column * 1.02 * size, ...lines.map(vlen)) : 0;
  for (let li = 0; li < lines.length; li++) {
    if (vertical && !lines[li]) { colX -= pitch / 2; continue; }
    // horizontal: lines go down; vertical: columns go from right to left
    let adv = J(size * 0.08), drift = J(size * 0.05);
    if (vertical && bottom.includes(lines[li].trim())) adv = colH - vlen(lines[li]); // e.g. 敬具 and the signature
    if (vertical && li) colX -= pitch;
    for (const c of lines[li]) {
      const w = (narrow(c) && !vertical ? 0.62 : 1) * size;
      if (c === ' ' || c === '　') { adv += (c === ' ' ? 0.6 : 1) * size * (vertical ? 0.8 : 1); continue; }
      const svg = await glyph(c);
      if (!svg) { missing.push(c); adv += w; continue; }
      drift += J(size * 0.02);
      const k = size / BOX * (1 + J(0.05)), rot = J(brush ? 0.03 : 0.05) + (vertical && turn(c) ? Math.PI / 2 : 0), cos = Math.cos(rot), sin = Math.sin(rot);
      let gx, gy;
      if (vertical) {
        gx = colX + drift + J(size * 0.03);
        gy = y + adv;
        if (small(c)) { gx += size * 0.14; gy -= size * 0.12; }
        if (corner(c)) { gx += size * 0.6; gy -= size * 0.6; }
      } else {
        gx = x + adv + (narrow(c) ? -size * 0.19 : 0) + J(size * 0.03);
        gy = y + li * size * line + drift;
      }
      for (const { type, pts } of strokesOf(svg)) {
        const dx = J(BOX * 0.012), dy = J(BOX * 0.012);
        let tx = 0, ty = 0;
        const p = [];
        for (const [px, py] of pts) {
          tx = tx * 0.8 + J(brush ? 0.15 : 0.35); ty = ty * 0.8 + J(brush ? 0.15 : 0.35); // slow, smooth tremor
          const u = px - BOX / 2 + dx + tx, v = py - BOX / 2 + dy + ty;
          p.push([gx + size / 2 + (u * cos - v * sin) * k, gy + size / 2 + (u * sin + v * cos) * k]);
        }
        if (p.length < 2) continue;
        const flat = brush ? brushStroke(resample(p, step), type, size * 0.1 * (1 + J(0.08)), pen) : p.flat();
        if (flat && flat.length >= 4) strokes.push(flat.map(n => Math.round(n * 100) / 100));
      }
      adv += (vertical ? (narrow(c) && !turn(c) ? 0.8 : 1.02) * size : w) * (1 + J(0.04));
    }
  }
  return { strokes, missing };
}

// Evenly spaced points along a polyline.
function resample(p, step) {
  const out = [p[0]];
  let carry = 0;
  for (let i = 1; i < p.length; i++) {
    const [ax, ay] = p[i - 1], [bx, by] = p[i], d = Math.hypot(bx - ax, by - ay);
    let t = step - carry;
    while (t <= d) { out.push([ax + (bx - ax) * t / d, ay + (by - ay) * t / d]); t += step; }
    carry = d - (t - step);
  }
  const l = p[p.length - 1], o = out[out.length - 1];
  if (Math.hypot(l[0] - o[0], l[1] - o[1]) > 0.01) out.push(l);
  return out;
}
