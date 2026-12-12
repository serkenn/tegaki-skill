// Turn text into handwriting-like pen strokes using KanjiVG stroke data
// (https://kanjivg.tagaini.net/, CC BY-SA 3.0, by Ulrich Apel).
// Glyph SVGs are fetched on demand and cached in ~/.cache/tegaki-kanjivg.

import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const CACHE = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'tegaki-kanjivg');
const SRC = 'https://raw.githubusercontent.com/KanjiVG/kanjivg/master/kanji';
const BOX = 109; // KanjiVG viewBox

async function glyph(c) {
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

const strokesOf = svg => [...svg.matchAll(/<path[^>]*\sd="([^"]+)"/g)].map(m => samplePath(m[1]));

// Small deterministic PRNG so the same seed gives the same handwriting.
function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

const narrow = c => /[\u0000-ÿ｡-ﾟ]/.test(c);

/**
 * @returns {Promise<{strokes: number[][], missing: string[]}>} flat [x0,y0,x1,y1,...] per stroke
 */
export async function handwrite(text, { x = 0, y = 0, size = 56, line = 1.45, seed = 1, wobble = 1 } = {}) {
  const R = rng(seed), J = (a) => (R() * 2 - 1) * a * wobble;
  const strokes = [], missing = [];
  const lines = text.split('\n');
  for (let li = 0; li < lines.length; li++) {
    let pen = x + J(size * 0.08), drift = J(size * 0.05);
    for (const c of lines[li]) {
      const adv = (narrow(c) ? 0.62 : 1) * size;
      if (c === ' ' || c === '　') { pen += adv * (c === ' ' ? 0.6 : 1); continue; }
      const svg = await glyph(c);
      if (!svg) { missing.push(c); pen += adv; continue; }
      drift += J(size * 0.02);
      const k = size / BOX * (1 + J(0.05)), rot = J(0.05), cos = Math.cos(rot), sin = Math.sin(rot);
      const gx = pen + (narrow(c) ? -size * 0.19 : 0) + J(size * 0.03), gy = y + li * size * line + drift;
      for (const s of strokesOf(svg)) {
        const dx = J(BOX * 0.012), dy = J(BOX * 0.012);
        let nx = 0, ny = 0;
        const p = [];
        for (const [px, py] of s) {
          nx = nx * 0.8 + J(0.35); ny = ny * 0.8 + J(0.35); // slow, smooth tremor
          const u = px - BOX / 2 + dx + nx, v = py - BOX / 2 + dy + ny;
          p.push(gx + size / 2 + (u * cos - v * sin) * k, gy + size / 2 + (u * sin + v * cos) * k);
        }
        if (p.length >= 4) strokes.push(p.map(n => Math.round(n * 100) / 100));
      }
      pen += adv * (1 + J(0.04));
    }
  }
  return { strokes, missing };
}
