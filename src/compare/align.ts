// Content-based alignment of two screenshots.
//
// Finds where image B sits in image A's pixel space (an offset, plus a scale
// for captures taken at a different display scaling), even when part of the
// content changed between the two. Pure functions over grayscale buffers, so
// it has no DOM dependency apart from `toGray`.
//
//  1. Coarse: phase correlation of edge maps at ≤256 px. This finds the
//     offset in one step however large it is, and is insensitive to
//     brightness or theme-independent flat areas.
//  2. Verify: the strongest correlation peaks are scored by normalised
//     cross-correlation over the real overlap, so a spurious peak (repeating
//     rows, text lines) loses to the true one.
//  3. Refine: a small search around the estimate at each finer resolution up
//     to full size gives a pixel-exact result.

export interface Gray { w: number; h: number; data: Float32Array }

export interface Alignment {
  /** Top-left of B in A's pixel coordinates. */
  dx: number;
  dy: number;
  /** Factor B is scaled by to match A (1 unless the display scaling differed). */
  scale: number;
  /** Similarity of the overlapping area, 0…1. */
  score: number;
  /** False when no convincing match was found (dx/dy are then a best guess). */
  ok: boolean;
}

/** Below this similarity the two images are treated as unrelated. */
const MIN_SCORE = 0.3;
/** Coarse working size: images are reduced to fit this, FFT is twice that. */
const COARSE = 256;
/** Display-scaling ratios worth trying (100 / 125 / 150 / 175 / 200 % pairs). */
const SCALES = [1.25, 0.8, 1.5, 2 / 3, 2, 0.5, 0.75, 4 / 3, 1.2, 5 / 6, 1.75, 4 / 7];

export function toGray(src: HTMLCanvasElement): Gray {
  const { width: w, height: h } = src;
  const px = src.getContext('2d', { willReadFrequently: true })!.getImageData(0, 0, w, h).data;
  const data = new Float32Array(w * h);
  for (let i = 0, j = 0; i < data.length; i++, j += 4) {
    // Transparent pixels (free-form snips) count as white, like the exports.
    const a = px[j + 3] / 255;
    data[i] = (0.299 * px[j] + 0.587 * px[j + 1] + 0.114 * px[j + 2]) * a + 255 * (1 - a);
  }
  return { w, h, data };
}

/** Box-filter resample to w×h (area average when shrinking, nearest when growing). */
export function resample(g: Gray, w: number, h: number): Gray {
  w = Math.max(1, Math.round(w)); h = Math.max(1, Math.round(h));
  if (w === g.w && h === g.h) return g;
  const out = new Float32Array(w * h);
  const xs = new Int32Array(w + 1);
  for (let x = 0; x <= w; x++) xs[x] = Math.min(g.w, Math.floor((x * g.w) / w));
  for (let y = 0; y < h; y++) {
    const y0 = Math.min(g.h - 1, Math.floor((y * g.h) / h));
    const y1 = Math.max(y0 + 1, Math.min(g.h, Math.floor(((y + 1) * g.h) / h)));
    for (let x = 0; x < w; x++) {
      const x0 = Math.min(g.w - 1, xs[x]);
      const x1 = Math.max(x0 + 1, xs[x + 1]);
      let sum = 0;
      for (let yy = y0; yy < y1; yy++) {
        const row = yy * g.w;
        for (let xx = x0; xx < x1; xx++) sum += g.data[row + xx];
      }
      out[y * w + x] = sum / ((x1 - x0) * (y1 - y0));
    }
  }
  return { w, h, data: out };
}

/** Gradient magnitude; what the coarse step correlates (ignores flat fills). */
function edges(g: Gray): Gray {
  const { w, h, data } = g;
  const out = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      out[i] = Math.abs(data[i + 1] - data[i - 1]) + Math.abs(data[i + w] - data[i - w]);
    }
  }
  return { w, h, data: out };
}

// ---------- FFT ----------
function fft(re: Float64Array, im: Float64Array, off: number, n: number, step: number, cos: Float64Array, sin: Float64Array, inverse: boolean) {
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const a = off + i * step, b = off + j * step;
      let t = re[a]; re[a] = re[b]; re[b] = t;
      t = im[a]; im[a] = im[b]; im[b] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1, stride = n / len;
    for (let i = 0; i < n; i += len) {
      for (let k = 0; k < half; k++) {
        const wr = cos[k * stride], wi = inverse ? -sin[k * stride] : sin[k * stride];
        const a = off + (i + k) * step, b = off + (i + k + half) * step;
        const xr = re[b] * wr - im[b] * wi, xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
      }
    }
  }
}

function fft2(re: Float64Array, im: Float64Array, n: number, inverse = false) {
  const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos((2 * Math.PI * i) / n); sin[i] = -Math.sin((2 * Math.PI * i) / n); }
  for (let y = 0; y < n; y++) fft(re, im, y * n, n, 1, cos, sin, inverse);
  for (let x = 0; x < n; x++) fft(re, im, x, n, n, cos, sin, inverse);
}

/** Zero-padded, zero-mean spectrum of an edge map. */
function spectrum(g: Gray, n: number) {
  const re = new Float64Array(n * n), im = new Float64Array(n * n);
  let mean = 0;
  for (let i = 0; i < g.data.length; i++) mean += g.data[i];
  mean /= g.data.length;
  for (let y = 0; y < g.h; y++) for (let x = 0; x < g.w; x++) re[y * n + x] = g.data[y * g.w + x] - mean;
  fft2(re, im, n);
  return { re, im };
}

/** Candidate offsets of B in A (coarse pixels), strongest first. */
function correlationPeaks(fa: { re: Float64Array; im: Float64Array }, fb: { re: Float64Array; im: Float64Array }, n: number, count: number) {
  const re = new Float64Array(n * n), im = new Float64Array(n * n);
  for (let i = 0; i < re.length; i++) {
    const r = fa.re[i] * fb.re[i] + fa.im[i] * fb.im[i];
    const m = fa.im[i] * fb.re[i] - fa.re[i] * fb.im[i];
    const mag = Math.hypot(r, m);
    if (mag > 1e-9) { re[i] = r / mag; im[i] = m / mag; }
  }
  fft2(re, im, n, true);
  const peaks: { dx: number; dy: number }[] = [];
  for (let k = 0; k < count; k++) {
    let best = 0;
    for (let i = 1; i < re.length; i++) if (re[i] > re[best]) best = i;
    if (!(re[best] > 0)) break;
    const px = best % n, py = (best - px) / n;
    peaks.push({ dx: px > n / 2 ? px - n : px, dy: py > n / 2 ? py - n : py });
    // Suppress the neighbourhood so the next pick is a different peak.
    for (let y = -2; y <= 2; y++) for (let x = -2; x <= 2; x++) re[((py + y + n) % n) * n + ((px + x + n) % n)] = 0;
  }
  return peaks;
}

/** Zero-mean normalised cross-correlation over the overlap, weighted so tiny overlaps can't win. */
function similarity(a: Gray, b: Gray, dx: number, dy: number): number {
  const x0 = Math.max(0, dx), y0 = Math.max(0, dy);
  const x1 = Math.min(a.w, dx + b.w), y1 = Math.min(a.h, dy + b.h);
  const ow = x1 - x0, oh = y1 - y0;
  const small = Math.min(a.w * a.h, b.w * b.h);
  if (ow <= 2 || oh <= 2 || ow * oh < small * 0.15) return 0;
  let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
  for (let y = y0; y < y1; y++) {
    let ia = y * a.w + x0, ib = (y - dy) * b.w + (x0 - dx);
    for (let x = x0; x < x1; x++, ia++, ib++) {
      const va = a.data[ia], vb = b.data[ib];
      sa += va; sb += vb; saa += va * va; sbb += vb * vb; sab += va * vb;
    }
  }
  const n = ow * oh;
  const cov = sab - (sa * sb) / n;
  const va = saa - (sa * sa) / n, vb = sbb - (sb * sb) / n;
  if (va < 1e-6 || vb < 1e-6) return 0;
  return Math.max(0, cov / Math.sqrt(va * vb)) * Math.pow((ow * oh) / small, 0.2);
}

/** Mean absolute difference over the overlap (sampled on a grid for speed). */
function difference(a: Gray, b: Gray, dx: number, dy: number): number {
  const x0 = Math.max(0, dx), y0 = Math.max(0, dy);
  const x1 = Math.min(a.w, dx + b.w), y1 = Math.min(a.h, dy + b.h);
  if (x1 - x0 < 2 || y1 - y0 < 2) return Infinity;
  const step = Math.max(1, Math.floor(Math.sqrt(((x1 - x0) * (y1 - y0)) / 160000)));
  let sum = 0, n = 0;
  for (let y = y0; y < y1; y += step) {
    const ra = y * a.w, rb = (y - dy) * b.w - dx;
    for (let x = x0; x < x1; x += step) { sum += Math.abs(a.data[ra + x] - b.data[rb + x]); n++; }
  }
  return sum / n;
}

/** Power-of-two reduction that brings both images within the coarse size. */
function coarseLevel(a: Gray, bw: number, bh: number) {
  let k = 0;
  while (Math.max(a.w, a.h, bw, bh) / 2 ** k > COARSE) k++;
  return k;
}

interface Coarse { dx: number; dy: number; score: number; level: number }

function coarseMatch(a: Gray, b: Gray, scale: number, cache: Map<number, { g: Gray; e: Gray; f: { re: Float64Array; im: Float64Array } }>): Coarse {
  const bw = b.w * scale, bh = b.h * scale;
  const level = coarseLevel(a, bw, bh);
  const k = 2 ** level, n = COARSE * 2;
  let ca = cache.get(level);
  if (!ca) {
    const g = resample(a, a.w / k, a.h / k), e = edges(g);
    ca = { g, e, f: spectrum(e, n) };
    cache.set(level, ca);
  }
  const gb = resample(b, bw / k, bh / k), eb = edges(gb);
  const peaks = correlationPeaks(ca.f, spectrum(eb, n), n, 6);
  peaks.push({ dx: 0, dy: 0 });
  let best: Coarse = { dx: 0, dy: 0, score: 0, level };
  for (const p of peaks) {
    // Edges decide, intensity breaks ties: robust to changed regions and to flat pages.
    const s = 0.7 * similarity(ca.e, eb, p.dx, p.dy) + 0.3 * similarity(ca.g, gb, p.dx, p.dy);
    if (s > best.score) best = { dx: p.dx, dy: p.dy, score: s, level };
  }
  return best;
}

export function alignGray(a: Gray, b: Gray): Alignment {
  const cache = new Map<number, { g: Gray; e: Gray; f: { re: Float64Array; im: Float64Array } }>();
  let scale = 1;
  let best = coarseMatch(a, b, 1, cache);
  // Same-scale captures are the norm; only look for a scale change when 1:1 is unconvincing.
  if (best.score < 0.6) {
    for (const s of SCALES) {
      const m = coarseMatch(a, b, s, cache);
      if (m.score > best.score * 1.15 + 0.05) { best = m; scale = s; }
    }
  }
  if (best.score < MIN_SCORE) return { dx: 0, dy: 0, scale: 1, score: best.score, ok: false };

  // Refine level by level up to full resolution.
  const bs = scale === 1 ? b : resample(b, b.w * scale, b.h * scale);
  let dx = best.dx, dy = best.dy;
  for (let level = best.level - 1; level >= 0; level--) {
    const k = 2 ** level;
    const la = resample(a, a.w / k, a.h / k), lb = resample(bs, bs.w / k, bs.h / k);
    dx *= 2; dy *= 2;
    let bestD = Infinity, bx = dx, by = dy;
    for (let oy = -2; oy <= 2; oy++) for (let ox = -2; ox <= 2; ox++) {
      const d = difference(la, lb, dx + ox, dy + oy);
      if (d < bestD) { bestD = d; bx = dx + ox; by = dy + oy; }
    }
    dx = bx; dy = by;
  }
  return { dx, dy, scale, score: Math.min(1, best.score), ok: true };
}

export function alignCanvases(a: HTMLCanvasElement, b: HTMLCanvasElement): Alignment {
  return alignGray(toGray(a), toGray(b));
}
