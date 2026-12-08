import {
  Doc, Shape, ImageShape, BlurShape, StrokeShape, TextShape, MarkerShape, LineShape,
  Pt, Rect, imageBounds, markerNumber, activeAt,
} from './doc';

export const FONT_STACK = `'Inter', 'Segoe UI Variable Text', 'Segoe UI', system-ui, -apple-system, sans-serif`;

type Drawable = ImageBitmap | HTMLImageElement | HTMLCanvasElement;

/**
 * Image + derived-pixel cache shared by the editor and exporters.
 * `base` is a composite of all image layers, used by blur shapes.
 */
export class Assets {
  images = new Map<string, Drawable>();
  private pending = new Map<string, Promise<void>>();
  private baseSig = '';
  private base: { canvas: HTMLCanvasElement; bounds: Rect } | null = null;
  /** Video notes: the player element, and a counter bumped on every new frame. */
  video: HTMLVideoElement | null = null;
  frame = 0;
  private blurCache = new Map<string, { key: string; canvas: HTMLCanvasElement; aabb: Rect }>();
  onLoad: () => void = () => {};

  constructor(public resolve: (src: string) => string | Promise<string>) {}

  set(src: string, img: Drawable) {
    this.images.set(src, img);
    this.baseSig = '';
  }

  get(src: string): Drawable | undefined {
    const img = this.images.get(src);
    if (img || this.pending.has(src)) return img;
    const p = (async () => {
      try {
        const url = await this.resolve(src);
        if (!url) return;
        const el = new Image();
        // Note files come from the asset protocol (a different origin from the
        // app). Without a CORS load, drawing them taints the canvas and
        // toBlob/getImageData throw on save, copy and export.
        el.crossOrigin = 'anonymous';
        el.decoding = 'async';
        el.src = url;
        await el.decode();
        this.images.set(src, el);
        this.baseSig = '';
        this.onLoad();
      } catch (e) {
        console.warn('image failed', src, e);
      }
    })();
    this.pending.set(src, p);
    return undefined;
  }

  whenLoaded(doc: Doc): Promise<void> {
    for (const s of doc.shapes) if (s.type === 'image') this.get(s.src);
    return Promise.all([...this.pending.values()]).then(() => {});
  }

  clear() {
    this.images.clear();
    this.pending.clear();
    this.blurCache.clear();
    this.base = null;
    this.baseSig = '';
  }

  /** The video frame, if one is decoded and ready to draw. */
  videoFrame(doc: Doc): HTMLVideoElement | null {
    const v = this.video;
    return doc.kind === 'video' && v && v.readyState >= 2 && v.videoWidth ? v : null;
  }

  /** Composite of image layers (cached until any image layer changes); the current frame for videos. */
  baseComposite(doc: Doc): { canvas: CanvasImageSource; bounds: Rect; sig: string } | null {
    if (doc.kind === 'video') {
      const v = this.videoFrame(doc);
      return v ? { canvas: v, bounds: { x: 0, y: 0, w: v.videoWidth, h: v.videoHeight }, sig: `v${this.frame}` } : null;
    }
    const imgs = doc.shapes.filter(s => s.type === 'image' && s.visible) as ImageShape[];
    const sig = imgs.map(s => `${s.id}:${s.src}:${s.x},${s.y},${s.w},${s.h},${s.rot},${s.opacity},${s.flipX ? 1 : 0},${s.flipY ? 1 : 0},${this.images.has(s.src)}`).join('|');
    if (sig === this.baseSig && this.base) return { ...this.base, sig: String(sig.length) };
    const b = imageBounds({ ...doc, shapes: imgs });
    if (!b) return null;
    const c = this.base?.canvas ?? document.createElement('canvas');
    c.width = Math.max(1, Math.ceil(b.w));
    c.height = Math.max(1, Math.ceil(b.h));
    const ctx = c.getContext('2d')!;
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.translate(-b.x, -b.y);
    for (const s of imgs) drawImageShape(ctx, s, this, overlapsImageBelow(doc, s));
    this.base = { canvas: c, bounds: b };
    this.baseSig = sig;
    this.blurCache.clear();
    return { ...this.base, sig: String(sig.length) };
  }

  blurred(doc: Doc, s: BlurShape) {
    const base = this.baseComposite(doc);
    if (!base) return null;
    const aabb = rotatedAABB(s);
    const key = `${aabb.x},${aabb.y},${aabb.w},${aabb.h},${s.mode},${s.strength},${base.sig}`;
    const hit = this.blurCache.get(s.id);
    if (hit && hit.key === key) return hit;
    const k = Math.max(2, s.strength);
    const sw = Math.max(1, Math.round(aabb.w / k));
    const sh = Math.max(1, Math.round(aabb.h / k));
    const c = hit?.canvas ?? document.createElement('canvas');
    if (s.mode === 'pixelate') {
      c.width = sw; c.height = sh;
      const ctx = c.getContext('2d')!;
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'medium';
      ctx.clearRect(0, 0, sw, sh);
      ctx.drawImage(base.canvas, aabb.x - base.bounds.x, aabb.y - base.bounds.y, aabb.w, aabb.h, 0, 0, sw, sh);
    } else {
      // Cheap, strong blur: two-step downscale then smooth upscale on draw.
      const tmp = document.createElement('canvas');
      tmp.width = Math.max(1, Math.round(aabb.w / 2)); tmp.height = Math.max(1, Math.round(aabb.h / 2));
      const t = tmp.getContext('2d')!;
      t.imageSmoothingQuality = 'high';
      t.drawImage(base.canvas, aabb.x - base.bounds.x, aabb.y - base.bounds.y, aabb.w, aabb.h, 0, 0, tmp.width, tmp.height);
      c.width = sw; c.height = sh;
      const ctx = c.getContext('2d')!;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(tmp, 0, 0, sw, sh);
    }
    const entry = { key, canvas: c, aabb };
    this.blurCache.set(s.id, entry);
    return entry;
  }
}

export function rotatedAABB(s: { x: number; y: number; w: number; h: number; rot: number }): Rect {
  if (!s.rot) return { x: Math.floor(s.x), y: Math.floor(s.y), w: Math.ceil(s.w), h: Math.ceil(s.h) };
  const cx = s.x + s.w / 2, cy = s.y + s.h / 2;
  const c = Math.abs(Math.cos(s.rot)), sn = Math.abs(Math.sin(s.rot));
  const w = s.w * c + s.h * sn, h = s.w * sn + s.h * c;
  return { x: Math.floor(cx - w / 2), y: Math.floor(cy - h / 2), w: Math.ceil(w), h: Math.ceil(h) };
}

function withFrame(ctx: CanvasRenderingContext2D, s: { x: number; y: number; w: number; h: number; rot: number }, fn: () => void) {
  ctx.save();
  if (s.rot) {
    const cx = s.x + s.w / 2, cy = s.y + s.h / 2;
    ctx.translate(cx, cy);
    ctx.rotate(s.rot);
    ctx.translate(-cx, -cy);
  }
  fn();
  ctx.restore();
}

function drawImageShape(ctx: CanvasRenderingContext2D, s: ImageShape, assets: Assets, shadow = false) {
  const img = assets.get(s.src);
  if (!img) return;
  withFrame(ctx, s, () => {
    ctx.globalAlpha *= s.opacity;
    if (s.flipX || s.flipY) {
      const cx = s.x + s.w / 2, cy = s.y + s.h / 2;
      ctx.translate(cx, cy);
      ctx.scale(s.flipX ? -1 : 1, s.flipY ? -1 : 1);
      ctx.translate(-cx, -cy);
    }
    if (shadow) {
      // Overlaid screenshots get a soft drop shadow so they read as a layer.
      ctx.shadowColor = 'rgba(0,0,0,0.35)';
      ctx.shadowBlur = Math.max(8, Math.min(s.w, s.h) * 0.03);
      ctx.shadowOffsetY = ctx.shadowBlur * 0.3;
    }
    ctx.drawImage(img, s.x, s.y, s.w, s.h);
  });
}

/** True if this screenshot sits on top of an earlier one. */
export function overlapsImageBelow(doc: Doc, s: ImageShape): boolean {
  for (const o of doc.shapes) {
    if (o === s) return false;
    if (o.type !== 'image' || !o.visible) continue;
    if (o.x < s.x + s.w - 1 && o.x + o.w > s.x + 1 && o.y < s.y + s.h - 1 && o.y + o.h > s.y + 1) return true;
  }
  return false;
}

// ---------- text measuring ----------
const measureCtx = document.createElement('canvas').getContext('2d')!;
export function textFont(size: number, weight = 500) {
  return `${weight} ${size}px ${FONT_STACK}`;
}
/** Greedy word wrap; words longer than the line are broken by character. */
function wrapParagraph(p: string, maxW: number): string[] {
  const width = (t: string) => measureCtx.measureText(t).width;
  if (!p || width(p) <= maxW) return [p];
  const out: string[] = [];
  let line = '';
  for (const tok of p.split(/(\s+)/)) {
    if (!tok) continue;
    if (width(line + tok) <= maxW) { line += tok; continue; }
    if (/^\s+$/.test(tok)) { out.push(line.trimEnd()); line = ''; continue; }
    if (line.trim()) out.push(line.trimEnd());
    line = '';
    if (width(tok) <= maxW) { line = tok; continue; }
    for (const ch of tok) {
      if (line && width(line + ch) > maxW) { out.push(line); line = ''; }
      line += ch;
    }
  }
  if (line.trim() || !out.length) out.push(line.trimEnd());
  return out;
}

export function measureText(text: string, size: number, weight = 500, maxW?: number) {
  measureCtx.font = textFont(size, weight);
  let lines = text.split('\n');
  if (maxW && maxW > 0) lines = lines.flatMap(l => wrapParagraph(l, maxW));
  let w = 0;
  for (const l of lines) w = Math.max(w, measureCtx.measureText(l || ' ').width);
  return { w, h: lines.length * size * 1.3, lines };
}

export const TEXT_PAD = 0.45; // × font size, padding when text has a background

function textLayout(s: TextShape) {
  const pad = s.bg ? s.size * TEXT_PAD : 0;
  return measureText(s.text || ' ', s.size, 500, s.maxW ? Math.max(s.size, s.maxW - pad * 2) : undefined);
}

export function textBox(s: TextShape) {
  const m = textLayout(s);
  const pad = s.bg ? s.size * TEXT_PAD : 0;
  return { w: m.w + pad * 2, h: m.h + pad * 2 - (s.bg ? s.size * 0.1 : 0) };
}

function luminance(hex: string) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return 0.5;
  const n = parseInt(m[1], 16);
  return (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
}
export function contrastOn(hex: string) {
  return luminance(hex) > 0.62 ? '#111216' : '#ffffff';
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, Math.min(r, w / 2, h / 2));
}

function drawText(ctx: CanvasRenderingContext2D, s: TextShape) {
  withFrame(ctx, s, () => {
    ctx.globalAlpha *= s.opacity;
    const sx = s.w / Math.max(1, textBox(s).w);
    ctx.translate(s.x, s.y);
    ctx.scale(sx, sx);
    const pad = s.bg ? s.size * TEXT_PAD : 0;
    const m = textLayout(s);
    if (s.bg) {
      ctx.shadowColor = 'rgba(0,0,0,0.25)';
      ctx.shadowBlur = s.size * 0.5;
      ctx.shadowOffsetY = s.size * 0.12;
      roundRect(ctx, 0, 0, m.w + pad * 2, m.h + pad * 2 - s.size * 0.1, s.size * 0.45);
      ctx.fillStyle = s.color;
      ctx.fill();
      ctx.shadowColor = 'transparent';
    }
    ctx.font = textFont(s.size);
    ctx.textBaseline = 'middle';
    ctx.fillStyle = s.bg ? contrastOn(s.color) : s.color;
    m.lines.forEach((l, i) => ctx.fillText(l, pad, pad + s.size * 0.65 + i * s.size * 1.3 - (s.bg ? s.size * 0.05 : 0)));
  });
}

export function markerGeom(s: MarkerShape) {
  const r = s.size / 2;
  const fs = Math.round(s.size * 0.6);
  const label = s.text.trim();
  if (!label) return { r, fs, pill: null as null | Rect, lines: [] as string[] };
  const m = measureText(label, fs, 500, s.maxW);
  const padL = s.size * 0.32, padR = s.size * 0.5;
  const ph = Math.max(s.size + padL * 0.9, m.h + s.size * 0.45);
  const pill = { x: s.x - r - padL * 0.6, y: s.y - ph / 2, w: s.size + padL * 0.6 + padL + m.w + padR, h: ph };
  return { r, fs, pill, lines: m.lines };
}

function drawMarker(ctx: CanvasRenderingContext2D, doc: Doc, s: MarkerShape) {
  const g = markerGeom(s);
  ctx.save();
  ctx.globalAlpha *= s.opacity;
  if (g.pill) {
    ctx.shadowColor = 'rgba(0,0,0,0.3)';
    ctx.shadowBlur = s.size * 0.5;
    ctx.shadowOffsetY = s.size * 0.1;
    roundRect(ctx, g.pill.x, g.pill.y, g.pill.w, g.pill.h, Math.min(g.pill.h / 2, s.size * 0.55));
    ctx.fillStyle = 'rgba(28,29,36,0.94)';
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.lineWidth = Math.max(1, s.size * 0.03);
    ctx.strokeStyle = 'rgba(255,255,255,0.14)';
    ctx.stroke();
    ctx.font = textFont(g.fs, 500);
    ctx.fillStyle = '#ffffff';
    ctx.textBaseline = 'middle';
    const lh = g.fs * 1.3;
    const top = s.y - ((g.lines.length - 1) * lh) / 2;
    g.lines.forEach((l, i) => ctx.fillText(l, s.x + g.r + s.size * 0.32, top + i * lh + g.fs * 0.04));
  } else {
    ctx.shadowColor = 'rgba(0,0,0,0.3)';
    ctx.shadowBlur = s.size * 0.35;
    ctx.shadowOffsetY = s.size * 0.08;
  }
  ctx.beginPath();
  ctx.arc(s.x, s.y, g.r, 0, Math.PI * 2);
  ctx.fillStyle = s.color;
  ctx.fill();
  ctx.shadowColor = 'transparent';
  ctx.lineWidth = Math.max(1.5, s.size * 0.07);
  ctx.strokeStyle = 'rgba(255,255,255,0.9)';
  ctx.stroke();
  ctx.fillStyle = contrastOn(s.color);
  ctx.font = textFont(Math.round(s.size * 0.56), 700);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(String(markerNumber(doc, s)), s.x, s.y + s.size * 0.03);
  ctx.restore();
}

export function arrowHead(width: number) {
  const len = Math.max(14, width * 4.2);
  return { len, half: len * 0.55 };
}

/** Ordered waypoints of a line/arrow: start, intermediate control points, end. */
export function lineWaypoints(s: LineShape): Pt[] {
  return [{ x: s.x1, y: s.y1 }, ...(s.pts ?? []), { x: s.x2, y: s.y2 }];
}

function elbowCorners(a: Pt, b: Pt, singleSpan: boolean): Pt[] {
  if (Math.abs(b.x - a.x) < 0.5 || Math.abs(b.y - a.y) < 0.5) return [];
  if (singleSpan) {
    if (Math.abs(b.x - a.x) >= Math.abs(b.y - a.y)) {
      const mx = (a.x + b.x) / 2;
      return [{ x: mx, y: a.y }, { x: mx, y: b.y }];
    }
    const my = (a.y + b.y) / 2;
    return [{ x: a.x, y: my }, { x: b.x, y: my }];
  }
  return Math.abs(b.x - a.x) >= Math.abs(b.y - a.y)
    ? [{ x: b.x, y: a.y }]
    : [{ x: a.x, y: b.y }];
}

function curvedSpans(w: Pt[]): [Pt, Pt, Pt, Pt][] {
  if (w.length === 2) {
    const [a, b] = w;
    if (Math.abs(b.x - a.x) >= Math.abs(b.y - a.y)) {
      const mx = (a.x + b.x) / 2;
      return [[a, { x: mx, y: a.y }, { x: mx, y: b.y }, b]];
    }
    const my = (a.y + b.y) / 2;
    return [[a, { x: a.x, y: my }, { x: b.x, y: my }, b]];
  }
  const spans: [Pt, Pt, Pt, Pt][] = [];
  for (let i = 0; i < w.length - 1; i++) {
    const p0 = w[Math.max(0, i - 1)];
    const p1 = w[i];
    const p2 = w[i + 1];
    const p3 = w[Math.min(w.length - 1, i + 2)];
    spans.push([
      p1,
      { x: p1.x + (p2.x - p0.x) / 6, y: p1.y + (p2.y - p0.y) / 6 },
      { x: p2.x - (p3.x - p1.x) / 6, y: p2.y - (p3.y - p1.y) / 6 },
      p2,
    ]);
  }
  return spans;
}

function evalCubic(p0: Pt, c1: Pt, c2: Pt, p3: Pt, t: number): Pt {
  const u = 1 - t;
  return {
    x: u * u * u * p0.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * p3.x,
    y: u * u * u * p0.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * p3.y,
  };
}

function simplifyPolyline(pts: Pt[]): Pt[] {
  const out: Pt[] = [];
  for (const p of pts) {
    const prev = out[out.length - 1];
    if (prev && Math.hypot(p.x - prev.x, p.y - prev.y) < 0.5) continue;
    if (out.length >= 2) {
      const a = out[out.length - 2], b = out[out.length - 1];
      const cross = Math.abs((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x));
      if (cross < 0.5 && (p.x - b.x) * (b.x - a.x) + (p.y - b.y) * (b.y - a.y) >= 0) {
        out[out.length - 1] = p;
        continue;
      }
    }
    out.push(p);
  }
  return out.length >= 2 ? out : pts.slice(0, 2);
}

/** Sampled polyline along the rendered path of a line/arrow (used for drawing, hit-testing, AABB, and outlines). */
export function linePathPoints(s: LineShape): Pt[] {
  const w = lineWaypoints(s);
  const style = s.style ?? 'straight';
  if (style === 'straight') return w;
  if (style === 'elbow') {
    const single = w.length === 2;
    const raw: Pt[] = [w[0]];
    for (let i = 0; i < w.length - 1; i++) {
      raw.push(...elbowCorners(w[i], w[i + 1], single), w[i + 1]);
    }
    return simplifyPolyline(raw);
  }
  const spans = curvedSpans(w);
  const STEPS = 28;
  const out: Pt[] = [spans[0][0]];
  for (const [p0, c1, c2, p3] of spans) {
    for (let j = 1; j <= STEPS; j++) out.push(evalCubic(p0, c1, c2, p3, j / STEPS));
  }
  return out;
}

/** Midpoint on the rendered path for each span (between consecutive waypoints), for add-control-point handles. */
export function lineSegmentMidpoints(s: LineShape): Pt[] {
  const w = lineWaypoints(s);
  const style = s.style ?? 'straight';
  if (style === 'curved') {
    return curvedSpans(w).map(([p0, c1, c2, p3]) => evalCubic(p0, c1, c2, p3, 0.5));
  }
  if (style === 'elbow') {
    const single = w.length === 2;
    const out: Pt[] = [];
    for (let i = 0; i < w.length - 1; i++) {
      const a = w[i], b = w[i + 1];
      const corners = elbowCorners(a, b, single);
      if (corners.length === 1) out.push(corners[0]);
      else out.push({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
    }
    return out;
  }
  const out: Pt[] = [];
  for (let i = 0; i < w.length - 1; i++) {
    out.push({ x: (w[i].x + w[i + 1].x) / 2, y: (w[i].y + w[i + 1].y) / 2 });
  }
  return out;
}

/** Polyline points belonging to a specific span `i` (between waypoint i and i+1). */
export function lineSpanPoints(s: LineShape, i: number): Pt[] {
  const w = lineWaypoints(s);
  const style = s.style ?? 'straight';
  if (style === 'straight') return [w[i], w[i + 1]];
  if (style === 'elbow') {
    return [w[i], ...elbowCorners(w[i], w[i + 1], w.length === 2), w[i + 1]];
  }
  const [p0, c1, c2, p3] = curvedSpans(w)[i];
  const out: Pt[] = [p0];
  for (let j = 1; j <= 20; j++) out.push(evalCubic(p0, c1, c2, p3, j / 20));
  return out;
}

function polylineLength(pts: Pt[]): number {
  let len = 0;
  for (let i = 1; i < pts.length; i++) len += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
  return len;
}

function trimPolylineEnd(pts: Pt[], dist: number): Pt[] {
  if (dist <= 0 || pts.length < 2) return pts;
  let rem = dist;
  for (let i = pts.length - 1; i >= 1; i--) {
    const a = pts[i - 1], b = pts[i];
    const seg = Math.hypot(b.x - a.x, b.y - a.y);
    if (seg >= rem && seg > 1e-6) {
      const t = (seg - rem) / seg;
      return [...pts.slice(0, i), { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }];
    }
    rem -= seg;
  }
  return [pts[0], pts[0]];
}

function drawLine(ctx: CanvasRenderingContext2D, s: LineShape) {
  ctx.save();
  ctx.globalAlpha *= s.opacity;
  ctx.strokeStyle = ctx.fillStyle = s.color;
  ctx.lineWidth = s.width;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const pts = linePathPoints(s);
  const totalLen = polylineLength(pts);
  let shaft = pts;
  if (s.type === 'arrow' && pts.length >= 2) {
    const end = pts[pts.length - 1];
    let prev = pts[pts.length - 2];
    for (let i = pts.length - 2; i >= 0; i--) {
      if (Math.hypot(end.x - pts[i].x, end.y - pts[i].y) >= 0.5) { prev = pts[i]; break; }
    }
    const dx = end.x - prev.x, dy = end.y - prev.y;
    const segLen = Math.hypot(dx, dy) || 1;
    const ux = dx / segLen, uy = dy / segLen;
    const h = arrowHead(s.width);
    const hl = Math.min(h.len, (totalLen || 1) * 0.6);
    const hw = hl * 0.55;
    shaft = trimPolylineEnd(pts, hl * 0.8);
    ctx.beginPath();
    ctx.moveTo(end.x, end.y);
    ctx.lineTo(end.x - ux * hl - uy * hw, end.y - uy * hl + ux * hw);
    ctx.quadraticCurveTo(end.x - ux * hl * 0.75, end.y - uy * hl * 0.75, end.x - ux * hl + uy * hw, end.y - uy * hl - ux * hw);
    ctx.closePath();
    ctx.lineWidth = Math.max(1, s.width * 0.5);
    ctx.fill();
    ctx.stroke();
    ctx.lineWidth = s.width;
  }
  ctx.beginPath();
  ctx.moveTo(shaft[0].x, shaft[0].y);
  if ((s.style ?? 'straight') === 'elbow' && shaft.length >= 3) {
    const maxR = Math.min(10, s.width * 1.6);
    for (let i = 1; i < shaft.length - 1; i++) {
      const a = shaft[i - 1], b = shaft[i], c = shaft[i + 1];
      const d1 = Math.hypot(b.x - a.x, b.y - a.y);
      const d2 = Math.hypot(c.x - b.x, c.y - b.y);
      const r = Math.min(maxR, d1 * 0.45, d2 * 0.45);
      if (r > 0.5) ctx.arcTo(b.x, b.y, c.x, c.y, r);
      else ctx.lineTo(b.x, b.y);
    }
    ctx.lineTo(shaft[shaft.length - 1].x, shaft[shaft.length - 1].y);
  } else {
    for (let i = 1; i < shaft.length; i++) ctx.lineTo(shaft[i].x, shaft[i].y);
  }
  ctx.stroke();
  ctx.restore();
}

export function strokePath(ctx: CanvasRenderingContext2D, pts: number[], sx = 1, sy = 1) {
  ctx.beginPath();
  const n = pts.length / 2;
  if (n === 0) return;
  ctx.moveTo(pts[0] * sx, pts[1] * sy);
  if (n === 1) { ctx.lineTo(pts[0] * sx + 0.01, pts[1] * sy); return; }
  for (let i = 1; i < n - 1; i++) {
    const x = pts[i * 2] * sx, y = pts[i * 2 + 1] * sy;
    const nx = pts[i * 2 + 2] * sx, ny = pts[i * 2 + 3] * sy;
    ctx.quadraticCurveTo(x, y, (x + nx) / 2, (y + ny) / 2);
  }
  ctx.lineTo(pts[(n - 1) * 2] * sx, pts[(n - 1) * 2 + 1] * sy);
}

function drawStroke(ctx: CanvasRenderingContext2D, s: StrokeShape) {
  withFrame(ctx, s, () => {
    ctx.translate(s.x, s.y);
    const sx = s.bw ? s.w / s.bw : 1, sy = s.bh ? s.h / s.bh : 1;
    ctx.globalAlpha *= s.opacity * (s.type === 'highlight' ? 0.42 : 1);
    ctx.strokeStyle = s.color;
    ctx.lineWidth = s.width;
    ctx.lineCap = s.type === 'highlight' ? 'butt' : 'round';
    ctx.lineJoin = 'round';
    if (s.type === 'highlight') ctx.lineCap = 'square';
    strokePath(ctx, s.pts, sx, sy);
    ctx.stroke();
  });
}

function drawBlur(ctx: CanvasRenderingContext2D, doc: Doc, s: BlurShape, assets: Assets) {
  const b = assets.blurred(doc, s);
  if (!b) return;
  // Clip to the (possibly rotated) frame, but draw the pixels below unrotated.
  ctx.save();
  if (s.rot) {
    const cx = s.x + s.w / 2, cy = s.y + s.h / 2;
    ctx.translate(cx, cy); ctx.rotate(s.rot); ctx.translate(-cx, -cy);
    ctx.beginPath(); ctx.rect(s.x, s.y, s.w, s.h);
    ctx.translate(cx, cy); ctx.rotate(-s.rot); ctx.translate(-cx, -cy);
  } else {
    ctx.beginPath(); ctx.rect(s.x, s.y, s.w, s.h);
  }
  ctx.clip();
  ctx.globalAlpha *= s.opacity;
  ctx.imageSmoothingEnabled = s.mode === 'blur';
  ctx.drawImage(b.canvas, b.aabb.x, b.aabb.y, b.aabb.w, b.aabb.h);
  ctx.restore();
}

function drawRect(ctx: CanvasRenderingContext2D, s: Shape & { type: 'rect' | 'ellipse' }) {
  withFrame(ctx, s, () => {
    ctx.globalAlpha *= s.opacity;
    ctx.beginPath();
    if (s.type === 'rect') {
      const hw = s.fill ? 0 : s.width / 2;
      ctx.roundRect(s.x + hw, s.y + hw, Math.max(0, s.w - hw * 2), Math.max(0, s.h - hw * 2), s.radius);
    } else {
      ctx.ellipse(s.x + s.w / 2, s.y + s.h / 2, Math.max(0.5, s.w / 2 - (s.fill ? 0 : s.width / 2)), Math.max(0.5, s.h / 2 - (s.fill ? 0 : s.width / 2)), 0, 0, Math.PI * 2);
    }
    if (s.fill) {
      ctx.fillStyle = s.color;
      ctx.fill();
    } else {
      ctx.strokeStyle = s.color;
      ctx.lineWidth = s.width;
      ctx.lineJoin = 'round';
      ctx.stroke();
    }
  });
}

export function drawShape(ctx: CanvasRenderingContext2D, doc: Doc, s: Shape, assets: Assets, refMode = false) {
  switch (s.type) {
    case 'image': return drawImageShape(ctx, s, assets, refMode || overlapsImageBelow(doc, s));
    case 'rect': case 'ellipse': return drawRect(ctx, s);
    case 'line': case 'arrow': return drawLine(ctx, s);
    case 'brush': case 'highlight': return drawStroke(ctx, s);
    case 'text': return drawText(ctx, s);
    case 'marker': return drawMarker(ctx, doc, s);
    case 'blur': return drawBlur(ctx, doc, s, assets);
  }
}

export interface RenderOpts {
  annotations?: boolean;   // false → only image layers ("original")
  hide?: Set<string>;      // shapes not to draw (e.g. text being edited)
  time?: number;           // video notes: playhead (seconds); only shapes active then are drawn
  refMode?: boolean;       // ReferenceSnap mode: give each image a soft elevation shadow
}

/** Draws the document in doc coordinates onto an already-transformed context. */
export function drawDoc(ctx: CanvasRenderingContext2D, doc: Doc, assets: Assets, opts: RenderOpts = {}) {
  const ann = opts.annotations !== false;
  const v = assets.videoFrame(doc);
  if (v) ctx.drawImage(v, 0, 0, v.videoWidth, v.videoHeight);
  for (const s of doc.shapes) {
    if (!s.visible || !activeAt(s, opts.time)) continue;
    if (!ann && s.type !== 'image') continue;
    if (opts.hide?.has(s.id)) continue;
    drawShape(ctx, doc, s, assets, !!opts.refMode);
  }
}

/** Render to a fresh canvas (for copy / export / thumbnails). */
export function renderToCanvas(doc: Doc, assets: Assets, opts: RenderOpts & { scale?: number; area?: Rect; background?: string | null } = {}) {
  const area = opts.area ?? doc.crop;
  const scale = opts.scale ?? 1;
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(area.w * scale));
  c.height = Math.max(1, Math.round(area.h * scale));
  const ctx = c.getContext('2d')!;
  // White page by default: clipboards on Windows drop alpha (transparent → black).
  const bg = opts.background === undefined ? '#ffffff' : opts.background;
  if (bg) { ctx.fillStyle = bg; ctx.fillRect(0, 0, c.width, c.height); }
  ctx.imageSmoothingQuality = 'high';
  ctx.scale(scale, scale);
  ctx.translate(-area.x, -area.y);
  drawDoc(ctx, doc, assets, opts);
  return c;
}
