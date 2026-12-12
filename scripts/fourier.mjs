// Draw an image with Fourier series: threshold it, trace the outlines
// (marching squares), and rebuild each outline - or one path joining them
// all - from its lowest-frequency Fourier terms.

import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import jpeg from 'jpeg-js';

// ---- image loading: PNG / JPEG natively, anything else through macOS sips ----
export function loadImage(path) {
  const buf = readFileSync(path);
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    const p = PNG.sync.read(buf);
    return { w: p.width, h: p.height, data: p.data };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    const j = jpeg.decode(buf, { useTArray: true, maxMemoryUsageInMB: 1024 });
    return { w: j.width, h: j.height, data: j.data };
  }
  const dir = mkdtempSync(join(tmpdir(), 'tegaki-img-'));
  try {
    const out = join(dir, 'in.png');
    execFileSync('sips', ['-s', 'format', 'png', path, '--out', out], { stdio: 'ignore' });
    return loadImage(out);
  } catch {
    throw new Error(`cannot read ${path}: use PNG or JPEG`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---- grayscale (on white), downscaled so the longer side is at most `max` ----
function gray(img, max) {
  const s = Math.max(1, Math.max(img.w, img.h) / max), w = Math.max(1, Math.round(img.w / s)), h = Math.max(1, Math.round(img.h / s));
  const g = new Float32Array(w * h), n = new Float32Array(w * h);
  for (let y = 0; y < img.h; y++) {
    const gy = Math.min(h - 1, Math.floor(y / s));
    for (let x = 0; x < img.w; x++) {
      const i = (y * img.w + x) * 4, a = img.data[i + 3] / 255;
      const v = (0.299 * img.data[i] + 0.587 * img.data[i + 1] + 0.114 * img.data[i + 2]) * a + 255 * (1 - a);
      const j = gy * w + Math.min(w - 1, Math.floor(x / s));
      g[j] += v; n[j]++;
    }
  }
  for (let i = 0; i < g.length; i++) g[i] /= n[i] || 1;
  return { w, h, g };
}

function otsu(g) {
  const hist = new Float64Array(256);
  for (const v of g) hist[Math.min(255, Math.max(0, v | 0))]++;
  let sum = 0, sumB = 0, wB = 0, best = 0, th = 128;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  for (let i = 0; i < 256; i++) {
    wB += hist[i];
    const wF = g.length - wB;
    if (!wB || !wF) continue;
    sumB += i * hist[i];
    const d = sumB / wB - (sum - sumB) / wF, v = wB * wF * d * d;
    if (v > best) { best = v; th = i; }
  }
  return th;
}

// ---- marching squares: closed outlines of the foreground mask ----
function contours(mask, w, h) {
  const W = w + 2, H = h + 2, at = (x, y) => (x <= 0 || y <= 0 || x > w || y > h ? 0 : mask[(y - 1) * w + (x - 1)]);
  // Every cell-edge midpoint on the boundary touches exactly two segments, so
  // the segments link into closed loops without caring about their direction.
  const adj = new Map(), pt = new Map();
  const key = (x2, y2) => y2 * (2 * W + 2) + x2; // coordinates doubled so midpoints are integers
  const seg = (a, b) => {
    const ka = key(...a), kb = key(...b);
    pt.set(ka, a); pt.set(kb, b);
    (adj.get(ka) || adj.set(ka, []).get(ka)).push(kb);
    (adj.get(kb) || adj.set(kb, []).get(kb)).push(ka);
  };
  for (let y = 0; y < H - 1; y++) {
    for (let x = 0; x < W - 1; x++) {
      const tl = at(x, y), tr = at(x + 1, y), br = at(x + 1, y + 1), bl = at(x, y + 1);
      const c = tl * 8 + tr * 4 + br * 2 + bl;
      if (!c || c === 15) continue;
      const T = [2 * x + 1, 2 * y], R = [2 * x + 2, 2 * y + 1], B = [2 * x + 1, 2 * y + 2], L = [2 * x, 2 * y + 1];
      switch (c) {
        case 1: case 14: seg(L, B); break;
        case 2: case 13: seg(B, R); break;
        case 3: case 12: seg(L, R); break;
        case 4: case 11: seg(T, R); break;
        case 6: case 9: seg(T, B); break;
        case 7: case 8: seg(L, T); break;
        case 5: seg(T, R); seg(L, B); break; // saddles: keep diagonal foreground pixels apart
        case 10: seg(L, T); seg(B, R); break;
      }
    }
  }
  const out = [], seen = new Set();
  for (const k0 of adj.keys()) {
    if (seen.has(k0)) continue;
    const loop = [];
    let prev = -1, k = k0;
    while (k !== undefined && !seen.has(k)) {
      seen.add(k);
      const [px, py] = pt.get(k);
      loop.push([(px - 2) / 2, (py - 2) / 2]);
      const nb = adj.get(k), nk = nb[0] !== prev ? nb[0] : nb[1];
      prev = k; k = nk;
    }
    if (loop.length >= 8) out.push(loop);
  }
  return out;
}

const plen = p => { let L = 0; for (let i = 1; i < p.length; i++) L += Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]); return L; };

// Resample a polyline to n points evenly spaced by arc length.
function resample(p, n, closed) {
  const q = closed ? [...p, p[0]] : p, cum = [0];
  for (let i = 1; i < q.length; i++) cum.push(cum[i - 1] + Math.hypot(q[i][0] - q[i - 1][0], q[i][1] - q[i - 1][1]));
  const L = cum[cum.length - 1] || 1, out = [];
  let j = 1;
  for (let i = 0; i < n; i++) {
    const d = (L * i) / (closed ? n : n - 1);
    while (j < q.length - 1 && cum[j] < d) j++;
    const f = (d - cum[j - 1]) / (cum[j] - cum[j - 1] || 1);
    out.push([q[j - 1][0] + (q[j][0] - q[j - 1][0]) * f, q[j - 1][1] + (q[j][1] - q[j - 1][1]) * f]);
  }
  return out;
}

// ---- discrete Fourier series of a closed complex path ----
// Returns terms sorted by amplitude: { k (frequency), re, im, r (amplitude), ph (phase) }.
export function dft(pts, K) {
  const N = pts.length, terms = [];
  for (let k = -K; k <= K; k++) {
    let re = 0, im = 0;
    for (let n = 0; n < N; n++) {
      const a = (-2 * Math.PI * k * n) / N, c = Math.cos(a), s = Math.sin(a);
      re += pts[n][0] * c - pts[n][1] * s;
      im += pts[n][0] * s + pts[n][1] * c;
    }
    re /= N; im /= N;
    terms.push({ k, re, im, r: Math.hypot(re, im), ph: Math.atan2(im, re) });
  }
  return terms.sort((a, b) => b.r - a.r);
}

// Point at time t (0..1) using the first `use` terms; also returns the epicycle chain.
export function evalSeries(terms, t, use = terms.length, chain = false) {
  let x = 0, y = 0;
  const c = chain ? [] : null;
  for (let i = 0; i < use && i < terms.length; i++) {
    const { k, r, ph } = terms[i], a = 2 * Math.PI * k * t + ph;
    if (chain) c.push([x, y, r]);
    x += r * Math.cos(a); y += r * Math.sin(a);
  }
  return chain ? { x, y, chain: c } : { x, y };
}

export function curve(terms, use, n) {
  const out = [];
  for (let i = 0; i <= n; i++) { const { x, y } = evalSeries(terms, i / n, use); out.push(x, y); }
  return out;
}

/**
 * Trace an image and fit Fourier series.
 * opts: terms (±K frequencies per path), single (join all outlines into one path),
 *       maxPaths, threshold (0-255, default Otsu), invert, detail (trace resolution),
 *       x, y (top-left), width (world units)
 * @returns {{ paths: {terms, n}[], box: [x0,y0,x1,y1] }} terms already in world coordinates
 */
export function fourierImage(path, { terms = 60, single = false, maxPaths = 40, threshold, invert = false, detail = 360, x, y, width = 600 } = {}) {
  const { w, h, g } = gray(loadImage(path), detail);
  const th = threshold ?? otsu(g);
  let mask = Uint8Array.from(g, v => (v < th ? 1 : 0));
  const fg = mask.reduce((a, b) => a + b, 0);
  if (invert !== (fg > mask.length / 2)) mask = mask.map(v => 1 - v); // draw the minority (usually the ink)
  let loops = contours(mask, w, h).map(p => ({ p, L: plen(p) })).sort((a, b) => b.L - a.L);
  const minL = Math.max(w, h) * 0.04;
  loops = loops.filter(c => c.L >= minL).slice(0, maxPaths);
  if (!loops.length) throw new Error('no outlines found (try --threshold or --invert)');
  const k = width / w, ox = x ?? -width / 2, oy = y ?? (-h * k) / 2;
  const world = p => p.map(([a, b]) => [ox + a * k, oy + b * k]);
  let paths;
  if (single) {
    // greedy nearest-neighbour tour; each loop starts at its point closest to the pen
    const left = loops.map(c => world(c.p)), tour = [];
    let cur = left.shift();
    tour.push(...cur);
    while (left.length) {
      const [px, py] = tour[tour.length - 1];
      let bi = 0, bj = 0, bd = Infinity;
      left.forEach((l, i) => l.forEach(([a, b], j) => { const d = (a - px) ** 2 + (b - py) ** 2; if (d < bd) { bd = d; bi = i; bj = j; } }));
      cur = left.splice(bi, 1)[0];
      tour.push(...cur.slice(bj), ...cur.slice(0, bj + 1));
    }
    const N = Math.min(16384, Math.max(2048, 8 * terms));
    paths = [{ terms: dft(resample(tour, N, true), Math.min(terms, N / 2 - 1)), n: Math.max(400, terms * 8) }];
  } else {
    const Lmax = loops[0].L;
    paths = loops.map(c => {
      const K = Math.max(3, Math.round(terms * Math.sqrt(c.L / Lmax))), N = Math.max(64, 4 * K + 16);
      return { terms: dft(resample(world(c.p), N, true), K), n: Math.max(48, K * 8) };
    });
  }
  return { paths, box: [ox, oy, ox + width, oy + h * k] };
}
