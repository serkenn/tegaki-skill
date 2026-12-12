// Draw an image as a Fourier series.
//
// 1. Find the lines of the image: Canny edges walked into pixel chains
//    (default), or the outlines of the thresholded shape (--outline).
// 2. Join every chain into one closed path, nearest end first, marking the
//    jumps between chains as pen-up.
// 3. Resample the path evenly and take its FFT. With all terms the series
//    gives the path back exactly; fewer terms smooth it.
// 4. Draw the pen-down parts of the reconstruction. While animating, the
//    rotating circles (epicycles) are sent as a transient "ghost".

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

// Grayscale on white, box-downscaled so the longer side is at most `max`.
function gray(img, max) {
  const s = Math.max(1, Math.max(img.w, img.h) / max), w = Math.max(8, Math.round(img.w / s)), h = Math.max(8, Math.round(img.h / s));
  const g = new Float32Array(w * h), n = new Float32Array(w * h), rgb = new Float32Array(w * h * 3);
  for (let y = 0; y < img.h; y++) {
    const gy = Math.min(h - 1, Math.floor((y * h) / img.h));
    for (let x = 0; x < img.w; x++) {
      const i = (y * img.w + x) * 4, a = img.data[i + 3] / 255;
      const v = (0.299 * img.data[i] + 0.587 * img.data[i + 1] + 0.114 * img.data[i + 2]) * a + 255 * (1 - a);
      const j = gy * w + Math.min(w - 1, Math.floor((x * w) / img.w));
      g[j] += v; n[j]++;
      for (let c = 0; c < 3; c++) rgb[3 * j + c] += img.data[i + c] * a + 255 * (1 - a);
    }
  }
  for (let i = 0; i < g.length; i++) { g[i] /= n[i] || 1; for (let c = 0; c < 3; c++) rgb[3 * i + c] /= n[i] || 1; }
  return { w, h, g, rgb };
}

// ---- Canny: 5x5 binomial blur, Sobel, non-maximum suppression, hysteresis ----
function canny(g, w, h, hiPct = 0.7, loRatio = 0.35) {
  const n = w * h, K = [1, 4, 6, 4, 1], tmp = new Float32Array(n), b = new Float32Array(n);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let a = 0;
    for (let k = -2; k <= 2; k++) a += K[k + 2] * g[y * w + Math.min(w - 1, Math.max(0, x + k))];
    tmp[y * w + x] = a / 16;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let a = 0;
    for (let k = -2; k <= 2; k++) a += K[k + 2] * tmp[Math.min(h - 1, Math.max(0, y + k)) * w + x];
    b[y * w + x] = a / 16;
  }
  const mag = new Float32Array(n), dir = new Uint8Array(n);
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const p = y * w + x;
    const gx = -b[p - w - 1] - 2 * b[p - 1] - b[p + w - 1] + b[p - w + 1] + 2 * b[p + 1] + b[p + w + 1];
    const gy = -b[p - w - 1] - 2 * b[p - w] - b[p - w + 1] + b[p + w - 1] + 2 * b[p + w] + b[p + w + 1];
    mag[p] = Math.hypot(gx, gy);
    let a = (Math.atan2(gy, gx) * 180) / Math.PI;
    if (a < 0) a += 180;
    dir[p] = a < 22.5 || a >= 157.5 ? 0 : a < 67.5 ? 1 : a < 112.5 ? 2 : 3;
  }
  const nms = new Float32Array(n), off = [[1, 0], [1, 1], [0, 1], [-1, 1]];
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const p = y * w + x, [ox, oy] = off[dir[p]], m = mag[p];
    if (m >= mag[p + oy * w + ox] && m >= mag[p - oy * w - ox]) nms[p] = m;
  }
  const vals = [];
  for (let i = 0; i < n; i++) if (nms[i] > 0) vals.push(nms[i]);
  vals.sort((a, c) => a - c);
  const hi = vals.length ? vals[Math.floor(vals.length * hiPct)] : 1, lo = hi * loRatio;
  const e = new Uint8Array(n), st = [];
  for (let i = 0; i < n; i++) if (nms[i] >= hi) { e[i] = 1; st.push(i); }
  while (st.length) {
    const p = st.pop(), y = (p / w) | 0, x = p % w;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const yy = y + dy, xx = x + dx;
      if (yy < 0 || xx < 0 || yy >= h || xx >= w) continue;
      const q = yy * w + xx;
      if (!e[q] && nms[q] >= lo) { e[q] = 1; st.push(q); }
    }
  }
  return e;
}

// Walk edge pixels into chains, starting from line ends (one neighbour) first.
const NB = [[1, 0], [0, 1], [-1, 0], [0, -1], [1, 1], [-1, 1], [-1, -1], [1, -1]];
function chainsOf(e, w, h) {
  const seen = new Uint8Array(w * h), out = [];
  const deg = p => { let c = 0; const y = (p / w) | 0, x = p % w; for (const [dx, dy] of NB) { const xx = x + dx, yy = y + dy; if (xx >= 0 && yy >= 0 && xx < w && yy < h && e[yy * w + xx]) c++; } return c; };
  const walk = s => {
    const c = [];
    let p = s;
    while (p >= 0) {
      seen[p] = 1;
      const y = (p / w) | 0, x = p % w;
      c.push([x, y]);
      p = -1;
      for (const [dx, dy] of NB) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const q = yy * w + xx;
        if (e[q] && !seen[q]) { p = q; break; }
      }
    }
    return c;
  };
  for (let p = 0; p < w * h; p++) if (e[p] && !seen[p] && deg(p) === 1) out.push(walk(p));
  for (let p = 0; p < w * h; p++) if (e[p] && !seen[p]) out.push(walk(p));
  return out.filter(c => c.length >= 4);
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

// Marching squares: closed outlines of a binary mask (each returned closed).
function outlinesOf(mask, w, h) {
  const W = w + 2, H = h + 2, at = (x, y) => (x <= 0 || y <= 0 || x > w || y > h ? 0 : mask[(y - 1) * w + (x - 1)]);
  // Every cell-edge midpoint on the boundary touches exactly two segments, so
  // the segments link into loops without caring about their direction.
  const adj = new Map(), pt = new Map();
  const key = (x2, y2) => y2 * (2 * W + 2) + x2; // doubled coordinates: midpoints are integers
  const seg = (a, b) => {
    const ka = key(...a), kb = key(...b);
    pt.set(ka, a); pt.set(kb, b);
    (adj.get(ka) || adj.set(ka, []).get(ka)).push(kb);
    (adj.get(kb) || adj.set(kb, []).get(kb)).push(ka);
  };
  for (let y = 0; y < H - 1; y++) for (let x = 0; x < W - 1; x++) {
    const c = at(x, y) * 8 + at(x + 1, y) * 4 + at(x + 1, y + 1) * 2 + at(x, y + 1);
    if (!c || c === 15) continue;
    const T = [2 * x + 1, 2 * y], R = [2 * x + 2, 2 * y + 1], B = [2 * x + 1, 2 * y + 2], L = [2 * x, 2 * y + 1];
    switch (c) {
      case 1: case 14: seg(L, B); break;
      case 2: case 13: seg(B, R); break;
      case 3: case 12: seg(L, R); break;
      case 4: case 11: seg(T, R); break;
      case 6: case 9: seg(T, B); break;
      case 7: case 8: seg(L, T); break;
      case 5: seg(T, R); seg(L, B); break; // saddles: keep diagonal pixels apart
      case 10: seg(L, T); seg(B, R); break;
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
    if (loop.length >= 8) out.push([...loop, loop[0]]);
  }
  return out;
}

// One closed path through all chains, nearest end first. pen[i] = 1 when the
// segment arriving at point i is drawn.
function buildPath(cs) {
  const left = cs.slice(), pts = [], pen = [];
  let cur = [0, 0];
  while (left.length) {
    let bi = 0, rev = false, bd = Infinity;
    for (let i = 0; i < left.length; i++) {
      const c = left[i], a = c[0], b = c[c.length - 1];
      const da = (a[0] - cur[0]) ** 2 + (a[1] - cur[1]) ** 2, db = (b[0] - cur[0]) ** 2 + (b[1] - cur[1]) ** 2;
      if (da < bd) { bd = da; bi = i; rev = false; }
      if (db < bd) { bd = db; bi = i; rev = true; }
    }
    const c = left.splice(bi, 1)[0];
    if (rev) c.reverse();
    c.forEach((p, i) => { pts.push(p); pen.push(i ? 1 : 0); });
    cur = c[c.length - 1];
  }
  pts.push(pts[0]);
  pen.push(0);
  return { pts, pen };
}

// Even arc-length samples; N is a power of two (for the FFT).
function resample({ pts, pen }, spacing, maxN) {
  const M = pts.length, cum = new Float64Array(M);
  for (let i = 1; i < M; i++) cum[i] = cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  const L = cum[M - 1];
  let N = 1024;
  while (N < L / spacing && N < maxN) N *= 2;
  const re = new Float64Array(N), im = new Float64Array(N), up = new Uint8Array(N);
  let i = 1;
  for (let k = 0; k < N; k++) {
    const s = (L * k) / N;
    while (i < M - 1 && cum[i] < s) i++;
    const seg = cum[i] - cum[i - 1], f = seg ? (s - cum[i - 1]) / seg : 0;
    re[k] = pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * f;
    im[k] = pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * f;
    up[k] = pen[i];
  }
  return { re, im, pen: up, N, L };
}

// In-place radix-2 FFT (inverse: conjugate trick, caller divides by N).
function fft(re, im, inverse = false) {
  const N = re.length;
  if (inverse) for (let i = 0; i < N; i++) im[i] = -im[i];
  for (let i = 1, j = 0; i < N; i++) {
    let bit = N >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let len = 2; len <= N; len <<= 1) {
    const ang = (-2 * Math.PI) / len, wr = Math.cos(ang), wi = Math.sin(ang), h = len >> 1;
    for (let i = 0; i < N; i += len) {
      let cr = 1, ci = 0;
      for (let j = 0; j < h; j++) {
        const a = i + j, b = a + h, tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr; cr = nr;
      }
    }
  }
  if (inverse) for (let i = 0; i < N; i++) im[i] = -im[i];
}

/**
 * Analyse an image into a Fourier series of one pen path, in image pixels.
 * opts: outline (thresholded shape outlines instead of edges), threshold, invert,
 *       detail (working size, px), spacing (px per sample), maxN, hi (edge percentile)
 * @returns {{ N, pen: Uint8Array, coef: {f, re, im, amp}[], w, h, box: [x0,y0,x1,y1], chains }}
 *          coef is sorted: the constant term first, then by amplitude.
 */
export function analyze(path, { outline = false, threshold, invert = false, detail = 800, spacing = 0.6, maxN = 65536, hi = 0.7 } = {}) {
  const { w, h, g, rgb } = gray(loadImage(path), detail);
  let chains;
  if (outline) {
    const th = threshold ?? otsu(g);
    let mask = Uint8Array.from(g, v => (v < th ? 1 : 0));
    if (invert !== (mask.reduce((a, b) => a + b, 0) > mask.length / 2)) mask = mask.map(v => 1 - v); // draw the minority (the ink)
    chains = outlinesOf(mask, w, h);
  } else {
    chains = chainsOf(canny(g, w, h, hi), w, h);
  }
  if (!chains.length) throw new Error('no lines found in the image');
  const R = resample(buildPath(chains), spacing, maxN), N = R.N;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let k = 0; k < N; k++) { x0 = Math.min(x0, R.re[k]); y0 = Math.min(y0, R.im[k]); x1 = Math.max(x1, R.re[k]); y1 = Math.max(y1, R.im[k]); }
  const re = Float64Array.from(R.re), im = Float64Array.from(R.im);
  fft(re, im);
  const coef = [];
  for (let k = 0; k < N; k++) { const r = re[k] / N, i = im[k] / N; coef.push({ f: k <= N / 2 ? k : k - N, re: r, im: i, amp: Math.hypot(r, i) }); }
  coef.sort((a, b) => (a.f === 0 ? -1 : b.f === 0 ? 1 : b.amp - a.amp));
  // Average colour around a point (working pixels), for colouring strokes.
  const color = (px, py, r = 2) => {
    const out = [0, 0, 0];
    let n = 0;
    for (let y = Math.max(0, Math.round(py) - r); y <= Math.min(h - 1, Math.round(py) + r); y++)
      for (let x = Math.max(0, Math.round(px) - r); x <= Math.min(w - 1, Math.round(px) + r); x++) { for (let c = 0; c < 3; c++) out[c] += rgb[3 * (y * w + x) + c]; n++; }
    return out.map(v => v / (n || 1));
  };
  return { N, pen: R.pen, coef, w, h, box: [x0, y0, x1, y1], chains: chains.length, gap: R.L / N, color };
}

// Scale + offset from image pixels to paper coordinates: fit the drawing's box
// into `target` ([x0,y0,x1,y1]) at `fill` of its size, or use an explicit width / top-left.
export function placement(a, { target = [-480, -360, 480, 360], fill = 0.7, width, x, y } = {}) {
  const [bx0, by0, bx1, by1] = a.box, bw = Math.max(1, bx1 - bx0), bh = Math.max(1, by1 - by0);
  const k = width ? width / bw : Math.min(((target[2] - target[0]) * fill) / bw, ((target[3] - target[1]) * fill) / bh);
  const ox = x ?? (target[0] + target[2]) / 2 - (bw * k) / 2, oy = y ?? (target[1] + target[3]) / 2 - (bh * k) / 2;
  return { k, f: (px, py) => [ox + (px - bx0) * k, oy + (py - by0) * k] };
}

// Path rebuilt from the `use` largest terms (all = exact), by inverse FFT.
export function rebuild(a, use = a.N) {
  const re = new Float64Array(a.N), im = new Float64Array(a.N);
  for (let i = 0; i < Math.min(use, a.N); i++) { const c = a.coef[i], k = (c.f + a.N) % a.N; re[k] = c.re; im[k] = c.im; }
  fft(re, im, true);
  return { xs: re, ys: im };
}

// Douglas-Peucker on a flat [x,y,...] array.
function simplify(p, tol) {
  const n = p.length / 2;
  if (n < 3) return p;
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const st = [[0, n - 1]];
  while (st.length) {
    const [a, b] = st.pop();
    const ax = p[2 * a], ay = p[2 * a + 1], dx = p[2 * b] - ax, dy = p[2 * b + 1] - ay, L = Math.hypot(dx, dy);
    let best = -1, bd = tol;
    for (let i = a + 1; i < b; i++) {
      const d = L ? Math.abs(dy * (p[2 * i] - ax) - dx * (p[2 * i + 1] - ay)) / L : Math.hypot(p[2 * i] - ax, p[2 * i + 1] - ay);
      if (d > bd) { bd = d; best = i; }
    }
    if (best >= 0) { keep[best] = 1; st.push([a, best], [best, b]); }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(p[2 * i], p[2 * i + 1]);
  return out;
}

/**
 * Pen-down runs of a rebuilt path as paper-space strokes.
 * @returns {{ p: number[], end: number }[]} end = sample index where the stroke finishes
 */
export function strokes(a, rb, place, tol = 0.25) {
  const out = [];
  let cur = null, src = [];
  const flush = end => {
    if (cur && cur.length >= 4) {
      const s = simplify(cur, tol).map(v => Math.round(v * 100) / 100);
      const rgb = src.reduce((acc, [x, y]) => { const c = a.color(x, y); return acc.map((v, i) => v + c[i] / src.length); }, [0, 0, 0]);
      for (let i = 0; i < s.length; i += 39998) out.push({ p: s.slice(Math.max(0, i - 2), i + 39998), end, rgb });
    }
    cur = null; src = [];
  };
  for (let k = 0; k < a.N; k++) {
    if (a.pen[k]) {
      if (!cur) { const j = (k - 1 + a.N) % a.N; cur = [...place.f(rb.xs[j], rb.ys[j])]; }
      cur.push(...place.f(rb.xs[k], rb.ys[k]));
      if (k % 8 === 0) src.push([rb.xs[k], rb.ys[k]]);
    } else flush(k);
  }
  flush(a.N);
  return out;
}

// Ghost frame at sample time t: the epicycle chain (each of the first
// `circles` circles drawn as a polygon) followed by the tip, in paper space.
export function epicycleGhost(a, t, place, circles = 40) {
  const pts = [];
  const push = (px, py) => { const [X, Y] = place.f(px, py); pts.push(Math.round(X * 100) / 100, Math.round(Y * 100) / 100); };
  let x = 0, y = 0, i = 0;
  const minR = 1 / place.k; // skip circles under ~1 paper unit
  for (const c of a.coef) {
    const ang = (2 * Math.PI * c.f * t) / a.N, ca = Math.cos(ang), sa = Math.sin(ang);
    const nx = x + c.re * ca - c.im * sa, ny = y + c.re * sa + c.im * ca;
    if (c.f === 0) { x = nx; y = ny; push(x, y); continue; }
    if (i++ < circles && c.amp > minR) {
      push(nx, ny);
      const segs = Math.max(8, Math.min(32, Math.round((c.amp * place.k) / 3))), vx = nx - x, vy = ny - y;
      for (let k = 1; k <= segs; k++) { const th = (2 * Math.PI * k) / segs, co = Math.cos(th), si = Math.sin(th); push(x + vx * co - vy * si, y + vx * si + vy * co); }
    }
    x = nx; y = ny;
  }
  push(x, y);
  return pts;
}

// ---- colour via ghosts (see host --paint) ----
// Peer colours of the app, in lane % 4 order.
export const PEER_RGB = [[0x21, 0x7a, 0x3f], [0x8a, 0x4f, 0xc8], [0xc2, 0x35, 0x7e], [0x86, 0x60, 0x1f]];
export const PEER_NAME = ['green', 'purple', 'pink', 'brown'];

// Group strokes by nearest peer colour, chain each group nearest end first, then
// cut the chain at its longest jumps into as many polylines as that colour has
// lanes. The remaining joins are drawn too, which is why the long ones go first.
export function paintGroups(st, { lanes = [3, 15], minLen = 8, maxPts = 39000 } = {}) {
  const near = rgb => { let bi = 0, bd = Infinity; PEER_RGB.forEach((c, i) => { const d = c.reduce((a, v, j) => a + (v - rgb[j]) ** 2, 0); if (d < bd) { bd = d; bi = i; } }); return bi; };
  const plen = p => { let L = 0; for (let i = 2; i < p.length; i += 2) L += Math.hypot(p[i] - p[i - 2], p[i + 1] - p[i - 1]); return L; };
  const out = [];
  for (let hue = 0; hue < 4; hue++) {
    let n = 0;
    for (let l = lanes[0]; l <= lanes[1]; l++) if (l % 4 === hue) n++;
    const left = st.filter(x => near(x.rgb) === hue && plen(x.p) >= minLen).map(x => x.p);
    if (!left.length || !n) continue;
    // start from the stroke nearest the top-left corner
    left.sort((a, b) => a[0] + a[1] - (b[0] + b[1]));
    const tour = [];
    let cur = left[0].slice(0, 2);
    while (left.length) {
      let bi = 0, rev = false, bd = Infinity;
      left.forEach((p, i) => {
        const da = (p[0] - cur[0]) ** 2 + (p[1] - cur[1]) ** 2, db = (p[p.length - 2] - cur[0]) ** 2 + (p[p.length - 1] - cur[1]) ** 2;
        if (da < bd) { bd = da; bi = i; rev = false; }
        if (db < bd) { bd = db; bi = i; rev = true; }
      });
      let p = left.splice(bi, 1)[0];
      if (rev) { const q = []; for (let i = p.length - 2; i >= 0; i -= 2) q.push(p[i], p[i + 1]); p = q; }
      tour.push({ p, jump: tour.length ? Math.sqrt(bd) : 0 });
      cur = p.slice(-2);
    }
    const cuts = new Set(tour.map((t, i) => [t.jump, i]).filter(([, i]) => i > 0).sort((a, b) => b[0] - a[0]).slice(0, n - 1).map(([, i]) => i));
    let line = [];
    const flush = () => {
      if (line.length >= 4) {
        if (line.length > maxPts * 2) console.error(`[tegaki] paint: a ${PEER_NAME[hue]} line was cut at ${maxPts} points`);
        out.push({ color: PEER_NAME[hue], p: line.slice(0, maxPts * 2) });
      }
      line = [];
    };
    const groups = [[]];
    tour.forEach((t, i) => { if (cuts.has(i)) groups.push([]); groups[groups.length - 1].push(t.p); });
    for (const g of groups) if (g.length) { line = retraced(g, maxPts); flush(); }
  }
  return out;
}

// Douglas-Peucker for retrace paths (they lie on ink already, so precision is cheap to drop).
function thin(p, tol) {
  const n = p.length / 2;
  if (n < 3) return p;
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const st = [[0, n - 1]];
  while (st.length) {
    const [a, b] = st.pop(), ax = p[2 * a], ay = p[2 * a + 1], dx = p[2 * b] - ax, dy = p[2 * b + 1] - ay, L = Math.hypot(dx, dy);
    let best = -1, bd = tol;
    for (let i = a + 1; i < b; i++) {
      const d = L ? Math.abs(dy * (p[2 * i] - ax) - dx * (p[2 * i + 1] - ay)) / L : Math.hypot(p[2 * i] - ax, p[2 * i + 1] - ay);
      if (d > bd) { bd = d; best = i; }
    }
    if (best >= 0) { keep[best] = 1; st.push([a, best], [best, b]); }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(p[2 * i], p[2 * i + 1]);
  return out;
}

// One polyline through strokes `g` whose visible joins are as short as possible:
// the next stroke is the one closest to *anything already drawn*, and the pen
// gets there by walking back over its own ink, then makes one short jump.
function retraced(g, maxPts) {
  const left = g.map(p => p.slice());
  // best[i] = { d, at (index into line points), rev } for the nearest end of stroke i
  const best = left.map(() => ({ d: Infinity, at: 0, rev: false }));
  const line = [];
  const own = []; // indices of line points that are real ink (not retrace copies)
  const offer = from => {
    for (let k = from; k < line.length / 2; k++) {
      const x = line[2 * k], y = line[2 * k + 1];
      left.forEach((p, i) => {
        if (!p) return;
        const da = (p[0] - x) ** 2 + (p[1] - y) ** 2, db = (p[p.length - 2] - x) ** 2 + (p[p.length - 1] - y) ** 2;
        if (da < best[i].d) best[i] = { d: da, at: k, rev: false };
        if (db < best[i].d) best[i] = { d: db, at: k, rev: true };
      });
    }
  };
  // start with the longest stroke
  let first = 0;
  left.forEach((p, i) => { if (p.length > left[first].length) first = i; });
  line.push(...left[first]);
  left[first] = null;
  offer(0);
  for (let done = 1; done < left.length; done++) {
    let bi = -1;
    left.forEach((p, i) => { if (p && (bi < 0 || best[i].d < best[bi].d)) bi = i; });
    let p = left[bi];
    const { at, rev } = best[bi];
    left[bi] = null;
    if (rev) { const q = []; for (let i = p.length - 2; i >= 0; i -= 2) q.push(p[i], p[i + 1]); p = q; }
    // walk back from the pen to point `at` along what is already drawn
    const back = [];
    for (let k = line.length / 2 - 2; k >= at; k--) back.push(line[2 * k], line[2 * k + 1]);
    const path = thin(back, 0.5);
    const start = line.length / 2;
    if ((line.length + path.length + p.length) / 2 <= maxPts) line.push(...path);
    line.push(...p);
    offer(start + path.length / 2); // only the new stroke is new ink worth attaching to
  }
  return line;
}
