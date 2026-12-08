import {
  Doc, Shape, Tool, Pt, Rect, FramedShape, MarkerShape, LineShape, LineStyle, StrokeShape, TextShape,
  ImageShape, isFramed, uid, union, imageBounds, markersInOrder, activeAt, TYPE_LABEL,
} from './doc';
import {
  Assets, drawDoc, markerGeom, textBox, measureText, rotatedAABB, FONT_STACK, TEXT_PAD, contrastOn,
  lineWaypoints, linePathPoints, lineSegmentMidpoints, lineSpanPoints,
} from './render';

export interface ToolStyle {
  color: string;
  width: number;   // stroke width (brush size for brushes)
  opacity: number; // 0..1
  fill: boolean;
  size: number;    // font size (text) / diameter (marker)
  bg: boolean;     // text background
  blurMode: 'pixelate' | 'blur';
  strength: number;
  lineStyle: LineStyle;
}

const DEFAULT_STYLES: Record<Tool, ToolStyle> = (() => {
  const base: ToolStyle = { color: '#ef4444', width: 4, opacity: 1, fill: false, size: 22, bg: false, blurMode: 'pixelate', strength: 12, lineStyle: 'straight' };
  return {
    select: { ...base }, crop: { ...base },
    arrow: { ...base, width: 5 }, line: { ...base },
    rect: { ...base }, ellipse: { ...base },
    brush: { ...base, color: '#7c5cff', width: 5 },
    highlight: { ...base, color: '#facc15', width: 22 },
    text: { ...base, color: '#1c1d24', size: 22, bg: true },
    marker: { ...base, color: '#7c5cff', size: 30 },
    blur: { ...base },
  };
})();

type Handle =
  | { kind: 'resize'; hx: -1 | 0 | 1; hy: -1 | 0 | 1 }
  | { kind: 'rotate' }
  | { kind: 'p1' } | { kind: 'p2' }
  | { kind: 'pt'; index: number }
  | { kind: 'addPt'; index: number };

type Drag =
  | { kind: 'pan'; sx: number; sy: number; vx: number; vy: number }
  | { kind: 'windrag'; lx: number; ly: number }
  | { kind: 'move'; start: Pt; orig: Map<string, Shape>; moved: boolean }
  | { kind: 'handle'; handle: Handle; start: Pt; orig: Shape }
  | { kind: 'marquee'; start: Pt; cur: Pt; additive: Set<string> }
  | { kind: 'create'; start: Pt; id: string }
  | { kind: 'crop'; hx: number; hy: number; start: Pt; orig: Rect; mode: 'resize' | 'move' | 'new' };

const HANDLE_R = 6;
/** Video notes: how long a new annotation stays on screen (seconds). */
export const DEFAULT_SPAN = 3;
const ROT_OFFSET = 26;

function rot(p: Pt, a: number): Pt {
  const c = Math.cos(a), s = Math.sin(a);
  return { x: p.x * c - p.y * s, y: p.x * s + p.y * c };
}
function center(s: { x: number; y: number; w: number; h: number }): Pt {
  return { x: s.x + s.w / 2, y: s.y + s.h / 2 };
}
function toLocal(s: FramedShape, p: Pt): Pt {
  const c = center(s);
  const l = rot({ x: p.x - c.x, y: p.y - c.y }, -s.rot);
  return { x: l.x + s.w / 2, y: l.y + s.h / 2 };
}
function distSeg(p: Pt, ax: number, ay: number, bx: number, by: number) {
  const dx = bx - ax, dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 ? ((p.x - ax) * dx + (p.y - ay) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p.x - (ax + t * dx), p.y - (ay + t * dy));
}
const clone = <T>(v: T): T => structuredClone(v);

/** Snapshot-based undo; documents are small (images are referenced by name). */
class History {
  private stack: string[] = [];
  private pos = -1;
  reset(snap: string) { this.stack = [snap]; this.pos = 0; }
  push(snap: string) {
    if (this.stack[this.pos] === snap) return;
    this.stack.length = this.pos + 1;
    this.stack.push(snap);
    if (this.stack.length > 300) this.stack.shift();
    this.pos = this.stack.length - 1;
  }
  undo() { return this.pos > 0 ? this.stack[--this.pos] : null; }
  redo() { return this.pos < this.stack.length - 1 ? this.stack[++this.pos] : null; }
  get canUndo() { return this.pos > 0; }
  get canRedo() { return this.pos < this.stack.length - 1; }
}

export class Editor {
  readonly canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  doc: Doc;
  assets: Assets;
  tool: Tool = 'select';
  styles: Record<Tool, ToolStyle>;
  selection = new Set<string>();
  view = { zoom: 1, x: 0, y: 0 };
  private dpr = 1;
  private w = 0;
  private h = 0;
  private drag: Drag | null = null;
  private hover: string | null = null;
  private spaceDown = false;
  private raf = 0;
  private history = new History();
  private textEditor: HTMLTextAreaElement | null = null;
  private editingId: string | null = null;
  private fitted = false;
  /** Re-fit on resize until the user zooms or pans. */
  private autoFit = true;
  private colors = { bg: '#121318', accent: '#7c5cff', shadow: 'rgba(0,0,0,0.45)' };
  /** Video notes: the playhead (seconds). Undefined for image notes. */
  time: number | undefined = undefined;
  /** Set when Space was used to pan (so releasing it doesn't toggle playback). */
  spaceUsed = false;
  /** ReferenceSnap (PureRef-style) infinite board mode. */
  refMode = false;
  /** Desaturated view in ReferenceSnap mode. */
  grayscale = false;

  /** Fired after a committed change (undoable step). */
  onChange: () => void = () => {};
  onSelection: () => void = () => {};
  /** A different document was loaded (not an edit). */
  onLoad: () => void = () => {};
  onTool: () => void = () => {};
  onView: () => void = () => {};
  /** Asked to edit a marker's label (UI shows a popover). */
  onEditMarker: (m: MarkerShape, screen: Pt) => void = () => {};
  /** Fired on live keystrokes while editing a text shape on the canvas. */
  onTextInput: () => void = () => {};
  /** Right-drag window move delta (logical px) in ReferenceSnap mode. */
  onWindowDrag: (dx: number, dy: number) => void = () => {};

  constructor(private host: HTMLElement, doc: Doc, assets: Assets) {
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'stage-canvas';
    this.canvas.tabIndex = 0;
    host.appendChild(this.canvas);
    this.ctx = this.canvas.getContext('2d', { alpha: false, desynchronized: true })!;
    this.doc = doc;
    this.assets = assets;
    assets.onLoad = () => this.requestRender();
    this.styles = loadStyles();
    this.history.reset(this.snapshot());
    this.readColors();
    new ResizeObserver(() => this.resize()).observe(host);
    this.resize();
    this.bindPointer();
  }

  readColors() {
    const cs = getComputedStyle(document.documentElement);
    this.colors.bg = cs.getPropertyValue('--stage').trim() || this.colors.bg;
    this.colors.accent = cs.getPropertyValue('--accent').trim() || this.colors.accent;
    this.requestRender();
  }

  // ------------------------------------------------------------ document
  setDoc(doc: Doc) {
    this.finishTextEdit();
    this.doc = doc;
    this.time = doc.kind === 'video' ? 0 : undefined;
    this.selection.clear();
    this.history.reset(this.snapshot());
    this.fitted = false;
    this.fit();
    this.onSelection();
    this.onLoad();
  }

  private snapshot() {
    return JSON.stringify({ shapes: this.doc.shapes, crop: this.doc.crop, title: this.doc.title, autoCrop: !!this.doc.autoCrop });
  }
  private restore(snap: string) {
    const s = JSON.parse(snap);
    this.doc.shapes = s.shapes;
    this.doc.crop = s.crop;
    this.doc.autoCrop = s.autoCrop;
    for (const id of [...this.selection]) if (!this.find(id)) this.selection.delete(id);
    this.onSelection();
    this.requestRender();
    this.onChange();
  }
  commit() {
    if (this.doc.autoCrop) {
      const b = imageBounds(this.doc);
      const c = this.doc.crop;
      if (b && (b.x !== c.x || b.y !== c.y || b.w !== c.w || b.h !== c.h)) {
        this.doc.crop = { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.w), h: Math.round(b.h) };
        if (this.autoFit) this.fit();
      }
    }
    this.relayout();
    this.history.push(this.snapshot());
    this.onChange();
    this.requestRender();
  }
  /**
   * Text boxes and marker labels wrap so they never run past the right edge
   * of the canvas (and text never past a width the user set with the side handles).
   */
  relayout(only?: Shape) {
    const right = this.doc.crop.x + this.doc.crop.w - Math.max(6, this.doc.crop.w * 0.01);
    for (const s of only ? [only] : this.doc.shapes) {
      if (s.type === 'text') this.layoutText(s, right);
      else if (s.type === 'marker') {
        const start = s.x + s.size / 2 + s.size * 0.32;
        s.maxW = Math.max(s.size * 2.5, right - start - s.size * 0.5);
      }
    }
  }

  private layoutText(s: TextShape, right = this.doc.crop.x + this.doc.crop.w - Math.max(6, this.doc.crop.w * 0.01)) {
    const room = right - s.x;
    const limit = Math.min(s.wrap || Infinity, room);
    s.maxW = Math.max(s.size * 3, limit);
    const b = textBox(s);
    s.w = b.w; s.h = b.h;
  }

  /** The document changed outside of editing (e.g. a video's size became known): new baseline. */
  rebase() {
    this.history.reset(this.snapshot());
    this.relayout();
    this.fitted = false;
    this.fit();
    this.onLoad();
  }

  // ------------------------------------------------------------ video time
  setTime(t: number) {
    if (this.doc.kind !== 'video' || t === this.time) { this.requestRender(); return; }
    this.time = t;
    if (this.hover && !this.isActive(this.find(this.hover))) this.hover = null;
    this.requestRender();
  }

  /** Time used for visibility; clamped so the last frame still shows annotations that end with the clip. */
  visibleTime(): number | undefined {
    if (this.doc.kind !== 'video' || this.time === undefined) return undefined;
    const d = this.doc.duration;
    return d ? Math.min(this.time, Math.max(0, d - 1e-3)) : this.time;
  }

  isActive(s: Shape | undefined): boolean {
    return !!s && activeAt(s, this.visibleTime());
  }

  /** Video notes: new annotations start at the playhead for DEFAULT_SPAN s; blur covers the whole clip. */
  private stampTime(s: Shape) {
    if (this.doc.kind !== 'video' || s.type === 'blur') return;
    const d = this.doc.duration || 0;
    const span = d ? Math.min(DEFAULT_SPAN, d) : DEFAULT_SPAN;
    let t0 = this.time ?? 0;
    if (d) t0 = Math.max(0, Math.min(t0, d - span));
    s.t0 = Math.round(t0 * 100) / 100;
    s.t1 = Math.round((t0 + span) * 100) / 100;
    if (d && s.t1 >= d - 0.02) s.t1 = undefined; // runs to the end
  }

  undo() { this.finishTextEdit(); const s = this.history.undo(); if (s) this.restore(s); }
  redo() { this.finishTextEdit(); const s = this.history.redo(); if (s) this.restore(s); }
  get canUndo() { return this.history.canUndo; }
  get canRedo() { return this.history.canRedo; }

  find(id: string) { return this.doc.shapes.find(s => s.id === id); }
  selected(): Shape[] { return this.doc.shapes.filter(s => this.selection.has(s.id)); }
  isEmpty() { return !this.doc.shapes.some(s => s.type === 'image') && this.doc.kind === 'image'; }

  /** Adds a screenshot layer. First image defines the canvas; later ones are appended below (or right in ReferenceSnap). */
  addImage(src: string, w: number, h: number, where: 'below' | 'right' = this.refMode ? 'right' : 'below') {
    const b = imageBounds(this.doc);
    let x = 0, y = 0;
    const gap = this.refMode ? 24 : 0;
    if (b) {
      if (where === 'below') { x = b.x; y = b.y + b.h + gap; } else { x = b.x + b.w + gap; y = b.y; }
    }
    const img: ImageShape = {
      id: uid('i'), type: 'image', name: b ? 'Appended screenshot' : 'Original screenshot',
      // The base screenshot is locked in normal mode; appended ones can be moved and overlaid.
      visible: true, locked: !b, opacity: 1, x, y, w, h, rot: 0, src, nw: w, nh: h,
    };
    const lastImg = this.doc.shapes.map(s => s.type).lastIndexOf('image');
    this.doc.shapes.splice(lastImg + 1, 0, img);
    const r = { x, y, w, h };
    this.doc.crop = b && this.doc.crop.w > 0 ? union(this.doc.crop, r) : r;
    if (!b) this.history.reset(this.snapshot()); // the first screenshot is the base: not undoable
    this.commit();
    if (this.refMode) this.select([img.id]);
    this.fitted = false;
    this.fit();
  }

  // ------------------------------------------------------------ ReferenceSnap
  /** In ReferenceSnap mode, image layers are always freely movable/scalable/rotatable. */
  private isLocked(s: Shape): boolean {
    return s.locked && !(this.refMode && s.type === 'image');
  }

  setRefMode(on: boolean) {
    if (this.refMode === on) return;
    this.finishTextEdit();
    this.refMode = on;
    this.drag = null;
    this.hover = null;
    if (on && this.tool !== 'select') this.setTool('select');
    if (!on) {
      // Clear selection of any base-locked image when returning to normal mode.
      for (const id of [...this.selection]) {
        const s = this.find(id);
        if (s && s.locked) this.selection.delete(id);
      }
      this.onSelection();
    }
    this.fitted = false;
    this.fit();
    this.updateCursor();
    this.requestRender();
  }

  setGrayscale(on: boolean) {
    if (this.grayscale === on) return;
    this.grayscale = on;
    this.requestRender();
  }

  /** Flip selected images (or all visible images if none selected in ReferenceSnap). */
  flipSelected(axis: 'x' | 'y'): boolean {
    let imgs = this.selected().filter(s => s.type === 'image' && !this.isLocked(s)) as ImageShape[];
    if (!imgs.length && this.refMode) {
      imgs = this.doc.shapes.filter(s => s.type === 'image' && s.visible) as ImageShape[];
    }
    if (!imgs.length) return false;
    for (const img of imgs) {
      if (axis === 'x') img.flipX = !img.flipX;
      else img.flipY = !img.flipY;
    }
    this.commit();
    return true;
  }

  /** Reset rotation & flip on selected images (or all visible images in ReferenceSnap). */
  resetSelectedTransform(): boolean {
    let imgs = this.selected().filter(s => s.type === 'image' && !this.isLocked(s)) as ImageShape[];
    if (!imgs.length && this.refMode) {
      imgs = this.doc.shapes.filter(s => s.type === 'image' && s.visible) as ImageShape[];
    }
    if (!imgs.length) return false;
    for (const img of imgs) {
      const c = center(img);
      img.rot = 0;
      img.flipX = false;
      img.flipY = false;
      if (img.nw && img.nh) {
        img.w = img.nw;
        img.h = img.nh;
        img.x = c.x - img.w / 2;
        img.y = c.y - img.h / 2;
      }
    }
    this.commit();
    return true;
  }

  /** PureRef-style shelf packing: arranges selected images (if ≥2) or all visible images into a neat grid. */
  packImages(gap = 24): boolean {
    const selImgs = this.selected().filter(s => s.type === 'image' && s.visible) as ImageShape[];
    const imgs = selImgs.length >= 2
      ? selImgs
      : (this.doc.shapes.filter(s => s.type === 'image' && s.visible) as ImageShape[]);
    if (imgs.length < 2) return false;

    // Preserve anchor origin (top-left of current group) and sort by height descending for tight rows.
    const originX = Math.min(...imgs.map(i => i.x));
    const originY = Math.min(...imgs.map(i => i.y));
    const sorted = [...imgs].sort((a, b) => b.h - a.h);
    const totalArea = sorted.reduce((acc, i) => acc + (i.w + gap) * (i.h + gap), 0);
    const maxW = Math.max(...sorted.map(i => i.w));
    const targetRowW = Math.max(maxW, Math.sqrt(totalArea * 1.45));

    let cx = originX, cy = originY, rowH = 0;
    for (const img of sorted) {
      if (cx > originX && cx - originX + img.w > targetRowW) {
        cx = originX;
        cy += rowH + gap;
        rowH = 0;
      }
      img.rot = 0;
      img.x = Math.round(cx);
      img.y = Math.round(cy);
      cx += img.w + gap;
      rowH = Math.max(rowH, img.h);
    }
    this.commit();
    this.fit();
    return true;
  }

  // ------------------------------------------------------------ view
  private resize() {
    const r = this.host.getBoundingClientRect();
    const prevW = this.w, prevH = this.h;
    if (!r.width || !r.height) return; // hidden window: fit once it's visible again
    this.dpr = window.devicePixelRatio || 1;
    this.w = r.width; this.h = r.height;
    this.canvas.width = Math.max(1, Math.round(r.width * this.dpr));
    this.canvas.height = Math.max(1, Math.round(r.height * this.dpr));
    this.canvas.style.width = r.width + 'px';
    this.canvas.style.height = r.height + 'px';
    // Stay fitted while the user hasn't zoomed/panned; otherwise keep the same spot centred.
    if (this.autoFit || !this.fitted) this.fit();
    else {
      this.view.x += (r.width - prevW) / 2;
      this.view.y += (r.height - prevH) / 2;
      this.positionTextEditor();
      this.render();
    }
  }

  fitRect(r: Rect, pad = this.refMode ? 18 : 56, allowUpscale = this.refMode) {
    if (!r.w || !r.h || !this.w || !this.h) { this.render(); return; }
    const availW = Math.max(20, this.w - pad * 2);
    const availH = Math.max(20, this.h - pad * 2);
    const rawZ = Math.min(availW / r.w, availH / r.h);
    const z = Math.max(0.02, allowUpscale ? Math.min(rawZ, 8) : Math.min(rawZ, 1));
    this.view = {
      zoom: z,
      x: this.w / 2 - (r.x + r.w / 2) * z,
      y: this.h / 2 - (r.y + r.h / 2) * z,
    };
    this.positionTextEditor();
    this.onView();
    this.requestRender();
  }

  fitShape(s: Shape) {
    this.autoFit = false;
    this.fitRect(shapeAABB(s), 18, true);
  }

  fit() {
    const r = this.refMode ? (this.contentBounds() ?? this.doc.crop) : this.doc.crop;
    if (!r.w || !this.w) { this.render(); return; }
    this.fitRect(r, this.refMode ? 18 : 56, this.refMode);
    this.fitted = true;
    this.autoFit = true;
  }

  setZoom(z: number, centerDoc = false, at?: Pt) {
    z = Math.max(0.02, Math.min(32, z));
    if (centerDoc) {
      const c = this.refMode ? (this.contentBounds() ?? this.doc.crop) : this.doc.crop;
      this.view = { zoom: z, x: this.w / 2 - (c.x + c.w / 2) * z, y: this.h / 2 - (c.y + c.h / 2) * z };
    } else {
      this.autoFit = false;
      const p = at ?? { x: this.w / 2, y: this.h / 2 };
      const d = this.toDoc(p);
      this.view.zoom = z;
      this.view.x = p.x - d.x * z;
      this.view.y = p.y - d.y * z;
    }
    this.positionTextEditor();
    this.onView();
    this.requestRender();
  }

  toDoc(p: Pt): Pt { return { x: (p.x - this.view.x) / this.view.zoom, y: (p.y - this.view.y) / this.view.zoom }; }
  toScreen(p: Pt): Pt { return { x: p.x * this.view.zoom + this.view.x, y: p.y * this.view.zoom + this.view.y }; }

  // ------------------------------------------------------------ tools & style
  setTool(t: Tool) {
    if (this.tool === t) return;
    this.finishTextEdit();
    if (this.tool === 'crop') {
      const b = imageBounds(this.doc), c = this.doc.crop;
      if (b && (Math.round(b.x) !== c.x || Math.round(b.y) !== c.y || Math.round(b.w) !== c.w || Math.round(b.h) !== c.h)) this.doc.autoCrop = false;
      this.commit();
    }
    this.tool = t;
    if (t !== 'select') { this.selection.clear(); this.onSelection(); }
    this.updateCursor();
    this.onTool();
    this.requestRender();
  }

  /** Style shown in the properties panel: selection's if any, otherwise the tool's. */
  currentStyle(): ToolStyle { return this.styles[this.tool]; }

  /** Apply a style change to the selection (if any) and the active tool defaults. */
  applyStyle(patch: Partial<ToolStyle>, commit = true) {
    const sel = this.selected();
    if (sel.length) {
      for (const s of sel) {
        if (this.isLocked(s)) continue;
        applyToShape(s, patch);
        Object.assign(this.styles[toolFor(s)], patch);
      }
      commit ? this.commit() : this.requestRender();
    } else {
      Object.assign(this.styles[this.tool], patch);
    }
    saveStyles(this.styles);
    this.onTool();
  }

  /** Photoshop-style [ and ]: grow/shrink the relevant size. */
  stepSize(dir: 1 | -1, big = false) {
    const f = big ? 1.5 : 1.15;
    const sel = this.selected().filter(s => !this.isLocked(s));
    const step = (v: number, min: number, max: number) =>
      Math.max(min, Math.min(max, Math.round((dir > 0 ? Math.max(v + 1, v * f) : Math.min(v - 1, v / f)) * 10) / 10));
    if (sel.length) {
      for (const s of sel) {
        if (s.type === 'text') this.resizeText(s, step(s.size, 6, 400));
        else if (s.type === 'marker') s.size = step(s.size, 12, 200);
        else if (s.type === 'blur') s.strength = step(s.strength, 2, 80);
        else if ('width' in s) s.width = step(s.width, 1, 120);
      }
      this.commit();
      this.onTool();
      return;
    }
    const st = this.styles[this.tool];
    if (this.tool === 'text' || this.tool === 'marker') st.size = step(st.size, this.tool === 'text' ? 6 : 12, 400);
    else if (this.tool === 'blur') st.strength = step(st.strength, 2, 80);
    else st.width = step(st.width, 1, 120);
    saveStyles(this.styles);
    this.onTool();
  }

  setOpacity(o: number) {
    const sel = this.selected();
    if (sel.length) {
      for (const s of sel) s.opacity = o;
      this.commit();
    } else {
      this.styles[this.tool].opacity = o;
      saveStyles(this.styles);
    }
    this.onTool();
  }

  private resizeText(s: TextShape, size: number) {
    const c = center(s);
    if (s.wrap) s.wrap *= size / s.size;
    s.size = size;
    this.layoutText(s);
    s.x = c.x - s.w / 2; s.y = c.y - s.h / 2;
    this.layoutText(s);
  }

  // ------------------------------------------------------------ layer ops
  select(ids: string[], additive = false) {
    if (!additive) this.selection.clear();
    for (const id of ids) this.selection.add(id);
    if (ids.length && this.tool !== 'select') { this.tool = 'select'; this.onTool(); this.updateCursor(); }
    this.onSelection();
    this.requestRender();
  }

  deleteSelected() {
    const del = new Set([...this.selection].filter(id => { const s = this.find(id); return s && !this.isLocked(s); }));
    if (!del.size) return;
    this.doc.shapes = this.doc.shapes.filter(s => !del.has(s.id));
    this.selection.clear();
    this.onSelection();
    this.commit();
  }

  duplicateSelected() {
    const add: Shape[] = [];
    for (const s of this.selected()) {
      const c = clone(s);
      c.id = uid();
      translate(c, 16, 16);
      if (c.type === 'marker') c.seq = this.nextSeq();
      add.push(c);
    }
    if (!add.length) return;
    this.doc.shapes.push(...add);
    this.select(add.map(s => s.id));
    this.commit();
  }

  reorder(dir: 'up' | 'down' | 'top' | 'bottom') {
    const arr = this.doc.shapes;
    const sel = this.selection;
    if (!sel.size) return;
    if (dir === 'top' || dir === 'bottom') {
      const picked = arr.filter(s => sel.has(s.id));
      const rest = arr.filter(s => !sel.has(s.id));
      this.doc.shapes = dir === 'top' ? [...rest, ...picked] : [...picked, ...rest];
    } else if (dir === 'up') {
      for (let i = arr.length - 2; i >= 0; i--) if (sel.has(arr[i].id) && !sel.has(arr[i + 1].id)) [arr[i], arr[i + 1]] = [arr[i + 1], arr[i]];
    } else {
      for (let i = 1; i < arr.length; i++) if (sel.has(arr[i].id) && !sel.has(arr[i - 1].id)) [arr[i], arr[i - 1]] = [arr[i - 1], arr[i]];
    }
    this.commit();
  }

  moveLayer(id: string, toIndex: number) {
    const i = this.doc.shapes.findIndex(s => s.id === id);
    if (i < 0) return;
    const [s] = this.doc.shapes.splice(i, 1);
    this.doc.shapes.splice(Math.max(0, Math.min(this.doc.shapes.length, toIndex > i ? toIndex - 1 : toIndex)), 0, s);
    this.commit();
  }

  /** Reorder an annotation in the layer stack; renumbers markers if a marker moved. */
  moveAnnotation(id: string, toIndex: number) {
    const i = this.doc.shapes.findIndex(s => s.id === id);
    if (i < 0) return;
    const [s] = this.doc.shapes.splice(i, 1);
    this.doc.shapes.splice(Math.max(0, Math.min(this.doc.shapes.length, toIndex > i ? toIndex - 1 : toIndex)), 0, s);
    if (s.type === 'marker') {
      let seq = 1;
      for (const x of this.doc.shapes) if (x.type === 'marker') x.seq = seq++;
    }
    this.commit();
  }

  patchShape(id: string, patch: Partial<Shape>, commit = true) {
    const s = this.find(id);
    if (!s) return;
    Object.assign(s, patch);
    if (s.type === 'text' && ('size' in patch || 'bg' in patch)) this.resizeText(s, s.size);
    this.relayout(s);
    commit ? this.commit() : this.requestRender();
  }

  /** Reorder markers (numbering) to the given id order. */
  setMarkerOrder(ids: string[]) {
    ids.forEach((id, i) => { const m = this.find(id); if (m?.type === 'marker') m.seq = i + 1; });
    this.commit();
  }

  private nextSeq() {
    return markersInOrder(this.doc).reduce((m, s) => Math.max(m, s.seq), 0) + 1;
  }

  selectAll() {
    this.select(this.doc.shapes.filter(s => !this.isLocked(s) && s.visible && this.isActive(s)).map(s => s.id));
  }

  nudge(dx: number, dy: number) {
    const sel = this.selected().filter(s => !this.isLocked(s));
    if (!sel.length) return;
    for (const s of sel) translate(s, dx, dy);
    this.commit();
  }

  resetCrop() {
    const b = this.contentBounds();
    if (b) { this.doc.crop = b; this.doc.autoCrop = true; this.commit(); this.fit(); }
  }

  contentBounds(): Rect | null {
    let r: Rect | null = imageBounds(this.doc);
    for (const s of this.doc.shapes) if (s.visible) r = r ? union(r, shapeAABB(s)) : shapeAABB(s);
    return r;
  }

  // ------------------------------------------------------------ text editing
  startTextEdit(s: TextShape) {
    this.finishTextEdit();
    this.editingId = s.id;
    const ta = document.createElement('textarea');
    ta.className = 'text-editor';
    ta.value = s.text;
    ta.spellcheck = false;
    this.textEditor = ta;
    this.host.appendChild(ta);
    const sync = () => {
      s.text = ta.value;
      this.layoutText(s);
      this.positionTextEditor();
      this.requestRender();
      this.onTextInput();
    };
    ta.addEventListener('input', sync);
    ta.addEventListener('keydown', e => {
      e.stopPropagation();
      if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) { e.preventDefault(); this.finishTextEdit(); this.canvas.focus(); }
    });
    ta.addEventListener('blur', () => this.finishTextEdit());
    this.positionTextEditor();
    this.requestRender();
    ta.focus(); // focus now so the very first keystroke lands in the text
    ta.select();
  }

  private positionTextEditor() {
    const ta = this.textEditor;
    const s = this.editingId ? this.find(this.editingId) : null;
    if (!ta || !s || s.type !== 'text') return;
    const z = this.view.zoom;
    const p = this.toScreen({ x: s.x, y: s.y });
    const pad = s.bg ? s.size * TEXT_PAD : 0;
    // Match the canvas wrap width exactly so editing looks like the result.
    const natural = measureText(s.text || ' ', s.size).w + pad * 2;
    const wraps = !!s.maxW && natural > s.maxW;
    const boxW = wraps ? s.maxW! : Math.max(natural, s.size);
    Object.assign(ta.style, {
      left: `${p.x}px`, top: `${p.y}px`,
      width: `${boxW * z + (wraps ? 0.5 : 8)}px`, height: `${s.h * z + 4}px`,
      font: `500 ${s.size * z}px ${FONT_STACK}`,
      lineHeight: `${s.size * 1.3 * z}px`,
      padding: `${pad * z - s.size * 0.05 * z}px ${pad * z}px`,
      color: s.bg ? contrastOn(s.color) : s.color,
      background: s.bg ? s.color : 'transparent',
      borderRadius: `${s.size * 0.45 * z}px`,
      transform: s.rot ? `rotate(${s.rot}rad)` : '',
      transformOrigin: `${s.w * z / 2}px ${s.h * z / 2}px`,
    });
  }

  finishTextEdit() {
    const ta = this.textEditor;
    if (!ta) return;
    this.textEditor = null;
    const id = this.editingId;
    this.editingId = null;
    ta.remove();
    const s = id ? this.find(id) : null;
    if (s && s.type === 'text') {
      if (!s.text.trim()) {
        this.doc.shapes = this.doc.shapes.filter(x => x.id !== s.id);
        this.selection.delete(s.id);
        this.onSelection();
      }
      this.commit();
    }
    this.requestRender();
  }

  get isEditingText() { return !!this.textEditor; }

  // ------------------------------------------------------------ hit testing
  private hitShape(p: Pt): Shape | null {
    const tol = 5 / this.view.zoom;
    for (let i = this.doc.shapes.length - 1; i >= 0; i--) {
      const s = this.doc.shapes[i];
      if (!s.visible || this.isLocked(s) || !this.isActive(s)) continue;
      if (hitTest(s, p, tol)) return s;
    }
    return null;
  }

  private hitHandle(sp: Pt): Handle | null {
    if (this.selection.size !== 1) return null;
    const s = this.selected()[0];
    if (!s || this.isLocked(s) || !this.isActive(s)) return null;
    for (const h of this.handles(s)) {
      if (Math.hypot(h.p.x - sp.x, h.p.y - sp.y) <= HANDLE_R + 3) return h.h;
    }
    return null;
  }

  /** Handles in screen space. */
  private handles(s: Shape): { h: Handle; p: Pt }[] {
    if (s.type === 'line' || s.type === 'arrow') {
      const out: { h: Handle; p: Pt }[] = [
        { h: { kind: 'p1' }, p: this.toScreen({ x: s.x1, y: s.y1 }) },
        { h: { kind: 'p2' }, p: this.toScreen({ x: s.x2, y: s.y2 }) },
      ];
      if (s.pts) {
        s.pts.forEach((pt, index) => out.push({ h: { kind: 'pt', index }, p: this.toScreen(pt) }));
      }
      const w = lineWaypoints(s);
      const mids = lineSegmentMidpoints(s);
      mids.forEach((m, index) => {
        const a = this.toScreen(w[index]), b = this.toScreen(w[index + 1]);
        if (Math.hypot(b.x - a.x, b.y - a.y) >= 24) {
          out.push({ h: { kind: 'addPt', index }, p: this.toScreen(m) });
        }
      });
      return out;
    }
    if (s.type === 'marker') return [];
    const out: { h: Handle; p: Pt }[] = [];
    const c = center(s);
    const z = this.view.zoom;
    const corners = false; // text: corners scale the font, sides set the wrap width
    for (const hy of [-1, 0, 1] as const) for (const hx of [-1, 0, 1] as const) {
      if (!hx && !hy) continue;
      if (corners && (!hx || !hy)) continue;
      if (s.type === 'text' && !hx) continue;
      const lp = rot({ x: (hx * s.w) / 2, y: (hy * s.h) / 2 }, s.rot);
      out.push({ h: { kind: 'resize', hx, hy }, p: this.toScreen({ x: c.x + lp.x, y: c.y + lp.y }) });
    }
    if (s.type !== 'blur') {
      const lp = rot({ x: 0, y: -s.h / 2 - ROT_OFFSET / z }, s.rot);
      out.push({ h: { kind: 'rotate' }, p: this.toScreen({ x: c.x + lp.x, y: c.y + lp.y }) });
    }
    return out;
  }

  private cropHit(sp: Pt): { hx: number; hy: number } | null {
    const c = this.doc.crop;
    const a = this.toScreen({ x: c.x, y: c.y }), b = this.toScreen({ x: c.x + c.w, y: c.y + c.h });
    const near = (v: number, t: number) => Math.abs(v - t) <= 8;
    const inX = sp.x > a.x - 8 && sp.x < b.x + 8, inY = sp.y > a.y - 8 && sp.y < b.y + 8;
    if (!inX || !inY) return null;
    const hx = near(sp.x, a.x) ? -1 : near(sp.x, b.x) ? 1 : 0;
    const hy = near(sp.y, a.y) ? -1 : near(sp.y, b.y) ? 1 : 0;
    return { hx, hy };
  }

  // ------------------------------------------------------------ pointer
  private bindPointer() {
    const cv = this.canvas;
    const local = (e: PointerEvent | WheelEvent | MouseEvent): Pt => {
      const r = cv.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    // We manage focus ourselves; the default mousedown focus would steal it
    // back from a text box that was just opened.
    cv.addEventListener('mousedown', e => e.preventDefault());
    cv.addEventListener('pointerdown', e => {
      cv.focus();
      cv.setPointerCapture(e.pointerId);
      this.pointerDown(local(e), e);
    });
    cv.addEventListener('pointermove', e => {
      const evs = (e as any).getCoalescedEvents?.() as PointerEvent[] | undefined;
      if (this.drag?.kind === 'create' && evs && evs.length > 1) {
        for (const ce of evs) this.pointerMove(local(ce), ce);
      } else this.pointerMove(local(e), e);
    });
    cv.addEventListener('pointerup', e => { this.pointerUp(local(e), e); });
    cv.addEventListener('pointercancel', e => { this.pointerUp(local(e), e); });
    cv.addEventListener('dblclick', e => {
      const sp = local(e);
      const p = this.toDoc(sp);
      if (this.tool === 'select') {
        const h = this.hitHandle(sp);
        if (h?.kind === 'pt') {
          const sel = this.selected()[0];
          if (sel && (sel.type === 'line' || sel.type === 'arrow') && sel.pts) {
            sel.pts.splice(h.index, 1);
            if (!sel.pts.length) delete sel.pts;
            this.commit();
            return;
          }
        }
      }
      const s = this.hitShape(p);
      if (this.refMode) {
        if (s) { this.select([s.id]); this.fitShape(s); }
        else this.fit();
        return;
      }
      if (s?.type === 'text') { this.select([s.id]); this.startTextEdit(s); }
      else if (s?.type === 'marker') this.onEditMarker(s, this.toScreen({ x: s.x, y: s.y }));
      else if (s && (s.type === 'line' || s.type === 'arrow')) {
        this.select([s.id]);
        const idx = nearestLineSpan(s, p);
        if (!s.pts) s.pts = [];
        s.pts.splice(idx, 0, { x: p.x, y: p.y });
        this.commit();
      }
      else if (this.tool === 'crop') this.setTool('select');
    });
    cv.addEventListener('wheel', e => {
      e.preventDefault();
      const p = local(e);
      if (this.refMode || e.ctrlKey || e.metaKey) {
        const factor = Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0022));
        this.setZoom(this.view.zoom * factor, false, p);
      } else {
        const k = e.deltaMode === 1 ? 20 : 1;
        this.autoFit = false;
        this.view.x -= (e.shiftKey ? e.deltaY : e.deltaX) * k;
        this.view.y -= (e.shiftKey ? 0 : e.deltaY) * k;
        this.positionTextEditor();
        this.requestRender();
      }
    }, { passive: false });
  }

  setSpace(down: boolean) {
    this.spaceDown = down;
    this.updateCursor();
  }

  private pointerDown(sp: Pt, e: PointerEvent) {
    if (this.textEditor) { this.finishTextEdit(); if (this.tool === 'text') return; }
    const p = this.toDoc(sp);
    if (this.refMode && e.button === 2) {
      // PureRef-style right-drag moves the floating window.
      this.drag = { kind: 'windrag', lx: e.screenX, ly: e.screenY };
      this.canvas.style.cursor = 'grabbing';
      return;
    }
    if (e.button === 1 || e.button === 2 || this.spaceDown) { // middle / right drag or Space+drag pans
      if (this.spaceDown) this.spaceUsed = true;
      this.drag = { kind: 'pan', sx: sp.x, sy: sp.y, vx: this.view.x, vy: this.view.y };
      this.updateCursor();
      return;
    }
    if (e.button !== 0) return;

    if (this.tool === 'crop') {
      const h = this.cropHit(sp);
      const c = this.doc.crop;
      if (h && (h.hx || h.hy)) this.drag = { kind: 'crop', hx: h.hx, hy: h.hy, start: p, orig: { ...c }, mode: 'resize' };
      else if (p.x > c.x && p.x < c.x + c.w && p.y > c.y && p.y < c.y + c.h) this.drag = { kind: 'crop', hx: 0, hy: 0, start: p, orig: { ...c }, mode: 'move' };
      else this.drag = { kind: 'crop', hx: 1, hy: 1, start: p, orig: { x: p.x, y: p.y, w: 0, h: 0 }, mode: 'new' };
      return;
    }

    if (this.tool === 'select') {
      const h = this.hitHandle(sp);
      if (h) {
        const sel = this.selected()[0];
        if (h.kind === 'addPt' && sel && (sel.type === 'line' || sel.type === 'arrow')) {
          if (!sel.pts) sel.pts = [];
          sel.pts.splice(h.index, 0, { x: p.x, y: p.y });
          this.drag = { kind: 'handle', handle: { kind: 'pt', index: h.index }, start: p, orig: clone(sel) };
          this.requestRender();
          return;
        }
        this.drag = { kind: 'handle', handle: h, start: p, orig: clone(sel) };
        return;
      }
      const s = this.hitShape(p);
      if (s) {
        if (e.shiftKey) {
          this.selection.has(s.id) ? this.selection.delete(s.id) : this.selection.add(s.id);
        } else if (!this.selection.has(s.id)) {
          this.selection.clear();
          this.selection.add(s.id);
        }
        this.onSelection();
        const orig = new Map<string, Shape>();
        for (const x of this.selected()) orig.set(x.id, clone(x));
        if (e.altKey) {
          // Alt-drag duplicates, like Photoshop.
          this.duplicateSelected();
          orig.clear();
          for (const x of this.selected()) orig.set(x.id, clone(x));
        }
        this.drag = { kind: 'move', start: p, orig, moved: false };
      } else if (this.refMode && !e.shiftKey) {
        // PureRef-style: left-drag on empty canvas pans the infinite board (Shift+drag still marquee-selects).
        if (this.selection.size) { this.selection.clear(); this.onSelection(); }
        this.drag = { kind: 'pan', sx: sp.x, sy: sp.y, vx: this.view.x, vy: this.view.y };
        this.canvas.style.cursor = 'grabbing';
      } else {
        this.drag = { kind: 'marquee', start: sp, cur: sp, additive: e.shiftKey ? new Set(this.selection) : new Set() };
        if (!e.shiftKey) { this.selection.clear(); this.onSelection(); }
      }
      this.requestRender();
      return;
    }

    // ----- creation tools
    const st = this.styles[this.tool];
    const base = { id: uid(), name: '', visible: true, locked: false, opacity: st.opacity };
    let shape: Shape;
    switch (this.tool) {
      case 'text': {
        const hit = this.hitShape(p);
        if (hit?.type === 'text') { this.select([hit.id]); this.startTextEdit(hit); return; }
        const t: TextShape = { ...base, type: 'text', x: p.x, y: p.y - st.size * 0.8, w: 0, h: 0, rot: 0, text: '', color: st.color, size: st.size, bg: st.bg };
        const b = textBox(t); t.w = b.w; t.h = b.h;
        this.stampTime(t);
        this.doc.shapes.push(t);
        this.selection.clear(); this.selection.add(t.id); this.onSelection();
        this.startTextEdit(t);
        return;
      }
      case 'marker': {
        const hit = this.hitShape(p);
        if (hit?.type === 'marker') {
          this.selection.clear(); this.selection.add(hit.id); this.onSelection();
          const orig = new Map<string, Shape>([[hit.id, clone(hit)]]);
          this.drag = { kind: 'move', start: p, orig, moved: false };
          return;
        }
        const m: MarkerShape = { ...base, type: 'marker', x: p.x, y: p.y, size: st.size, color: st.color, text: '', seq: this.nextSeq() };
        this.stampTime(m);
        this.doc.shapes.push(m);
        this.selection.clear(); this.selection.add(m.id); this.onSelection();
        this.commit();
        this.onEditMarker(m, this.toScreen(p));
        return;
      }
      case 'line': case 'arrow':
        shape = { ...base, type: this.tool, x1: p.x, y1: p.y, x2: p.x, y2: p.y, color: st.color, width: st.width, style: st.lineStyle };
        break;
      case 'rect':
        shape = { ...base, type: 'rect', x: p.x, y: p.y, w: 0, h: 0, rot: 0, color: st.color, width: st.width, fill: st.fill, radius: Math.min(8, st.width * 1.5) };
        break;
      case 'ellipse':
        shape = { ...base, type: 'ellipse', x: p.x, y: p.y, w: 0, h: 0, rot: 0, color: st.color, width: st.width, fill: st.fill };
        break;
      case 'blur':
        shape = { ...base, type: 'blur', x: p.x, y: p.y, w: 0, h: 0, rot: 0, mode: st.blurMode, strength: st.strength };
        break;
      case 'brush': case 'highlight':
        shape = { ...base, type: this.tool, x: 0, y: 0, w: 1, h: 1, rot: 0, bw: 1, bh: 1, color: st.color, width: st.width, pts: [p.x, p.y] };
        break;
      default: return;
    }
    shape.name = '';
    this.stampTime(shape);
    this.doc.shapes.push(shape);
    this.drag = { kind: 'create', start: p, id: shape.id };
    this.requestRender();
  }

  private pointerMove(sp: Pt, e: PointerEvent) {
    const p = this.toDoc(sp);
    const d = this.drag;
    if (!d) {
      // hover feedback
      if (this.tool === 'select') {
        const h = this.hitHandle(sp);
        const s = h ? null : this.hitShape(p);
        const id = s?.id ?? null;
        if (id !== this.hover) { this.hover = id; this.requestRender(); }
        this.canvas.style.cursor = h ? handleCursor(h, this.selected()[0]) : s ? 'move' : 'default';
      } else if (this.tool === 'crop') {
        const h = this.cropHit(sp);
        this.canvas.style.cursor = h && (h.hx || h.hy) ? cropCursor(h.hx, h.hy) : 'crosshair';
      }
      return;
    }
    switch (d.kind) {
      case 'pan':
        this.autoFit = false;
        this.view.x = d.vx + sp.x - d.sx;
        this.view.y = d.vy + sp.y - d.sy;
        this.positionTextEditor();
        break;
      case 'windrag': {
        const dx = e.screenX - d.lx, dy = e.screenY - d.ly;
        if (dx || dy) {
          d.lx = e.screenX; d.ly = e.screenY;
          this.onWindowDrag(dx, dy);
        }
        return;
      }
      case 'move': {
        let dx = p.x - d.start.x, dy = p.y - d.start.y;
        if (e.shiftKey) { if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0; }
        d.moved = true;
        if (!(e.ctrlKey || e.metaKey)) ({ dx, dy } = this.snapMove(d.orig, dx, dy));
        else this.guides = null;
        for (const [id, o] of d.orig) {
          const s = this.find(id);
          if (!s || this.isLocked(s)) continue;
          Object.assign(s, clone(o));
          translate(s, dx, dy);
        }
        break;
      }
      case 'handle': this.dragHandle(d, p, e); break;
      case 'marquee': {
        d.cur = sp;
        const a = this.toDoc(d.start), b = p;
        const r = { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
        this.selection = new Set(d.additive);
        for (const s of this.doc.shapes) {
          if (this.isLocked(s) || !s.visible || !this.isActive(s)) continue;
          const bb = shapeAABB(s);
          if (bb.x < r.x + r.w && bb.x + bb.w > r.x && bb.y < r.y + r.h && bb.y + bb.h > r.y) this.selection.add(s.id);
        }
        this.onSelection();
        break;
      }
      case 'create': this.dragCreate(d, p, e); break;
      case 'crop': {
        const o = d.orig;
        let x0 = o.x, y0 = o.y, x1 = o.x + o.w, y1 = o.y + o.h;
        const dx = p.x - d.start.x, dy = p.y - d.start.y;
        if (d.mode === 'move') { x0 += dx; x1 += dx; y0 += dy; y1 += dy; }
        else if (d.mode === 'new') { x0 = d.start.x; y0 = d.start.y; x1 = p.x; y1 = p.y; }
        else {
          if (d.hx < 0) x0 += dx; if (d.hx > 0) x1 += dx;
          if (d.hy < 0) y0 += dy; if (d.hy > 0) y1 += dy;
        }
        this.doc.crop = {
          x: Math.round(Math.min(x0, x1)), y: Math.round(Math.min(y0, y1)),
          w: Math.max(1, Math.round(Math.abs(x1 - x0))), h: Math.max(1, Math.round(Math.abs(y1 - y0))),
        };
        break;
      }
    }
    if (d.kind === 'move' || d.kind === 'handle' || d.kind === 'crop') this.relayout();
    this.requestRender();
  }

  /** Snap moving screenshots to other screenshots' edges/centres and the canvas. */
  private guides: { x?: number; y?: number } | null = null;
  private snapMove(orig: Map<string, Shape>, dx: number, dy: number) {
    const moving = [...orig.values()];
    if (!moving.some(s => s.type === 'image')) { this.guides = null; return { dx, dy }; }
    let box: Rect | null = null;
    for (const s of moving) box = box ? union(box, shapeAABB(s)) : shapeAABB(s);
    if (!box) return { dx, dy };
    const xs: number[] = [], ys: number[] = [];
    for (const s of this.doc.shapes) {
      if (s.type !== 'image' || !s.visible || orig.has(s.id)) continue;
      xs.push(s.x, s.x + s.w / 2, s.x + s.w); ys.push(s.y, s.y + s.h / 2, s.y + s.h);
    }
    if (!this.doc.autoCrop) {
      const c = this.doc.crop;
      xs.push(c.x, c.x + c.w / 2, c.x + c.w); ys.push(c.y, c.y + c.h / 2, c.y + c.h);
    }
    const tol = 7 / this.view.zoom;
    const best = (edges: number[], targets: number[]) => {
      let off = 0, at: number | undefined, dist = tol;
      for (const e of edges) for (const t of targets) if (Math.abs(t - e) < dist) { dist = Math.abs(t - e); off = t - e; at = t; }
      return { off, at };
    };
    const bx = best([box.x + dx, box.x + dx + box.w / 2, box.x + dx + box.w], xs);
    const by = best([box.y + dy, box.y + dy + box.h / 2, box.y + dy + box.h], ys);
    this.guides = bx.at !== undefined || by.at !== undefined ? { x: bx.at, y: by.at } : null;
    return { dx: dx + bx.off, dy: dy + by.off };
  }

  private dragCreate(d: Extract<Drag, { kind: 'create' }>, p: Pt, e: PointerEvent) {
    const s = this.find(d.id);
    if (!s) return;
    if (s.type === 'line' || s.type === 'arrow') {
      let x = p.x, y = p.y;
      if (e.shiftKey) {
        const a = Math.atan2(y - s.y1, x - s.x1);
        const snap = Math.round(a / (Math.PI / 12)) * (Math.PI / 12);
        const len = Math.hypot(x - s.x1, y - s.y1);
        x = s.x1 + Math.cos(snap) * len; y = s.y1 + Math.sin(snap) * len;
      }
      s.x2 = x; s.y2 = y;
    } else if (s.type === 'brush' || s.type === 'highlight') {
      const n = s.pts.length;
      const lx = s.pts[n - 2], ly = s.pts[n - 1];
      if (e.shiftKey) {
        // straight segment from the first point (Photoshop style)
        s.pts = [s.pts[0], s.pts[1], p.x, p.y];
      } else if (Math.hypot(p.x - lx, p.y - ly) > 1.2 / this.view.zoom) {
        s.pts.push(p.x, p.y);
      }
    } else if ('w' in s) {
      let w = p.x - d.start.x, h = p.y - d.start.y;
      if (e.shiftKey) { const m = Math.max(Math.abs(w), Math.abs(h)); w = Math.sign(w || 1) * m; h = Math.sign(h || 1) * m; }
      if (e.altKey) {
        s.x = d.start.x - Math.abs(w); s.y = d.start.y - Math.abs(h); s.w = Math.abs(w) * 2; s.h = Math.abs(h) * 2;
      } else {
        s.x = Math.min(d.start.x, d.start.x + w); s.y = Math.min(d.start.y, d.start.y + h);
        s.w = Math.abs(w); s.h = Math.abs(h);
      }
    }
  }

  private dragHandle(d: Extract<Drag, { kind: 'handle' }>, p: Pt, e: PointerEvent) {
    const s = this.find(d.orig.id);
    if (!s) return;
    const o = d.orig;
    if (d.handle.kind === 'p1' || d.handle.kind === 'p2') {
      if (s.type !== 'line' && s.type !== 'arrow') return;
      const anchor = d.handle.kind === 'p1'
        ? (s.pts?.[0] ?? { x: s.x2, y: s.y2 })
        : (s.pts?.[s.pts.length - 1] ?? { x: s.x1, y: s.y1 });
      let x = p.x, y = p.y;
      if (e.shiftKey) {
        const a = Math.round(Math.atan2(y - anchor.y, x - anchor.x) / (Math.PI / 12)) * (Math.PI / 12);
        const len = Math.hypot(x - anchor.x, y - anchor.y);
        x = anchor.x + Math.cos(a) * len; y = anchor.y + Math.sin(a) * len;
      }
      if (d.handle.kind === 'p1') { s.x1 = x; s.y1 = y; } else { s.x2 = x; s.y2 = y; }
      return;
    }
    if (d.handle.kind === 'pt') {
      if ((s.type !== 'line' && s.type !== 'arrow') || !s.pts?.[d.handle.index]) return;
      const idx = d.handle.index;
      const prev = idx > 0 ? s.pts[idx - 1] : { x: s.x1, y: s.y1 };
      const next = idx + 1 < s.pts.length ? s.pts[idx + 1] : { x: s.x2, y: s.y2 };
      let x = p.x, y = p.y;
      if (e.shiftKey && (s.style ?? 'straight') === 'straight') {
        const a = Math.round(Math.atan2(y - prev.y, x - prev.x) / (Math.PI / 12)) * (Math.PI / 12);
        const len = Math.hypot(x - prev.x, y - prev.y);
        x = prev.x + Math.cos(a) * len; y = prev.y + Math.sin(a) * len;
      } else if (s.style === 'elbow' && !(e.ctrlKey || e.metaKey)) {
        const tol = 6 / this.view.zoom;
        if (Math.abs(x - prev.x) < tol) x = prev.x;
        else if (Math.abs(x - next.x) < tol) x = next.x;
        if (Math.abs(y - prev.y) < tol) y = prev.y;
        else if (Math.abs(y - next.y) < tol) y = next.y;
      }
      s.pts[idx] = { x, y };
      return;
    }
    if (!isFramed(o) || !isFramed(s)) return;
    const c0 = center(o);
    if (d.handle.kind === 'rotate') {
      let a = Math.atan2(p.y - c0.y, p.x - c0.x) + Math.PI / 2;
      if (e.shiftKey) a = Math.round(a / (Math.PI / 12)) * (Math.PI / 12);
      s.rot = a;
      return;
    }
    if (d.handle.kind !== 'resize') return;
    const { hx, hy } = d.handle;
    const lp = rot({ x: p.x - c0.x, y: p.y - c0.y }, -o.rot);
    if (s.type === 'text' && o.type === 'text' && !hy) {
      // Side handle: set the wrap width, keep the opposite edge and the top in place.
      const w = Math.max(s.size * 3, hx > 0 ? lp.x + o.w / 2 : o.w / 2 - lp.x);
      s.wrap = w;
      if (hx < 0) s.x = o.x + o.w - w; // approximate while unrotated; refined below
      this.layoutText(s);
      const lc = rot({ x: hx > 0 ? -o.w / 2 + s.w / 2 : o.w / 2 - s.w / 2, y: -o.h / 2 + s.h / 2 }, o.rot);
      s.x = c0.x + lc.x - s.w / 2; s.y = c0.y + lc.y - s.h / 2;
      this.layoutText(s);
      return;
    }
    let x0 = -o.w / 2, x1 = o.w / 2, y0 = -o.h / 2, y1 = o.h / 2;
    if (hx > 0) x1 = lp.x; if (hx < 0) x0 = lp.x;
    if (hy > 0) y1 = lp.y; if (hy < 0) y0 = lp.y;
    const keep = s.type === 'text' || s.type === 'image' ? !e.shiftKey : e.shiftKey;
    if (keep && hx && hy && o.w && o.h) {
      const ratio = o.w / o.h;
      let w = x1 - x0, h = y1 - y0;
      if (Math.abs(w) / ratio > Math.abs(h)) h = Math.sign(h || 1) * Math.abs(w) / ratio; else w = Math.sign(w || 1) * Math.abs(h) * ratio;
      if (hx > 0) x1 = x0 + w; else x0 = x1 - w;
      if (hy > 0) y1 = y0 + h; else y0 = y1 - h;
    }
    if (e.altKey) { // resize around centre
      if (hx) { const m = Math.max(Math.abs(x0), Math.abs(x1)); x0 = -m; x1 = m; }
      if (hy) { const m = Math.max(Math.abs(y0), Math.abs(y1)); y0 = -m; y1 = m; }
    }
    const w = Math.max(2, Math.abs(x1 - x0)), h = Math.max(2, Math.abs(y1 - y0));
    const lc = rot({ x: (x0 + x1) / 2, y: (y0 + y1) / 2 }, o.rot);
    const cx = c0.x + lc.x, cy = c0.y + lc.y;
    if (s.type === 'text' && o.type === 'text') {
      const k = w / o.w;
      s.size = Math.max(4, o.size * k);
      if (o.wrap) s.wrap = o.wrap * k;
      this.layoutText(s);
    } else {
      s.w = w; s.h = h;
    }
    s.x = cx - s.w / 2; s.y = cy - s.h / 2;
  }

  private pointerUp(_sp: Pt, _e: PointerEvent) {
    const d = this.drag;
    this.drag = null;
    if (!d) return;
    switch (d.kind) {
      case 'pan': case 'windrag': this.updateCursor(); break;
      case 'move': this.guides = null; if (d.moved) this.commit(); else this.requestRender(); break;
      case 'handle': this.commit(); break;
      case 'marquee': this.requestRender(); break;
      case 'crop': this.requestRender(); this.onTool(); break;
      case 'create': {
        const s = this.find(d.id);
        if (!s) break;
        const tiny = (s.type === 'line' || s.type === 'arrow') ? Math.hypot(s.x2 - s.x1, s.y2 - s.y1) < 3 / this.view.zoom
          : (s.type === 'brush' || s.type === 'highlight') ? false
          : 'w' in s ? s.w < 3 / this.view.zoom || s.h < 3 / this.view.zoom : false;
        if (tiny) {
          this.doc.shapes = this.doc.shapes.filter(x => x.id !== s.id);
          this.requestRender();
          break;
        }
        if (s.type === 'brush' || s.type === 'highlight') finalizeStroke(s);
        this.commit();
        break;
      }
    }
  }

  private updateCursor() {
    const c = this.spaceDown ? (this.drag?.kind === 'pan' ? 'grabbing' : 'grab')
      : this.tool === 'select' ? 'default'
      : this.tool === 'text' ? 'text'
      : 'crosshair';
    this.canvas.style.cursor = c;
  }

  // ------------------------------------------------------------ rendering
  requestRender() {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => { this.raf = 0; this.render(); });
  }

  render() {
    const ctx = this.ctx;
    const z = this.view.zoom;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = this.colors.bg;
    ctx.fillRect(0, 0, this.w, this.h);
    const c = this.doc.crop;
    if (!c.w && !this.doc.shapes.length) return;

    ctx.save();
    ctx.translate(this.view.x, this.view.y);
    ctx.scale(z, z);
    ctx.imageSmoothingEnabled = z < 2;
    ctx.imageSmoothingQuality = z < 0.5 ? 'medium' : 'high';
    const hide = this.editingId ? new Set([this.editingId]) : undefined;
    const time = this.visibleTime();

    if (this.refMode) {
      // Infinite PureRef-style canvas: no page box, no crop clipping, optional grayscale.
      if (this.grayscale) ctx.filter = 'grayscale(1)';
      drawDoc(ctx, this.doc, this.assets, { hide, time, refMode: true });
      ctx.filter = 'none';
    } else {
      // page shadow
      ctx.save();
      ctx.shadowColor = this.colors.shadow;
      ctx.shadowBlur = 28;
      ctx.shadowOffsetY = 8;
      ctx.fillStyle = this.doc.kind === 'video' ? '#000000' : '#ffffff';
      ctx.fillRect(c.x, c.y, c.w, c.h);
      ctx.restore();

      if (this.tool === 'crop') {
        ctx.globalAlpha = 0.35;
        drawDoc(ctx, this.doc, this.assets, { hide, time });
        ctx.globalAlpha = 1;
      }
      ctx.save();
      ctx.beginPath();
      ctx.rect(c.x, c.y, c.w, c.h);
      ctx.clip();
      drawDoc(ctx, this.doc, this.assets, { hide, time });
      ctx.restore();
    }
    ctx.restore();

    this.drawOverlay();
  }

  private drawOverlay() {
    const ctx = this.ctx;
    const accent = this.colors.accent;
    ctx.save();
    ctx.lineWidth = 1.5;

    if (this.tool === 'crop') {
      const c = this.doc.crop;
      const a = this.toScreen({ x: c.x, y: c.y }), b = this.toScreen({ x: c.x + c.w, y: c.y + c.h });
      ctx.strokeStyle = '#fff';
      ctx.setLineDash([]);
      ctx.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y);
      // rule of thirds
      ctx.strokeStyle = 'rgba(255,255,255,0.35)';
      ctx.lineWidth = 1;
      for (const t of [1 / 3, 2 / 3]) {
        ctx.beginPath();
        ctx.moveTo(a.x + (b.x - a.x) * t, a.y); ctx.lineTo(a.x + (b.x - a.x) * t, b.y);
        ctx.moveTo(a.x, a.y + (b.y - a.y) * t); ctx.lineTo(b.x, a.y + (b.y - a.y) * t);
        ctx.stroke();
      }
      ctx.fillStyle = '#fff';
      const L = 18, T = 4;
      for (const [x, y, sx, sy] of [[a.x, a.y, 1, 1], [b.x, a.y, -1, 1], [a.x, b.y, 1, -1], [b.x, b.y, -1, -1]]) {
        ctx.fillRect(x - (sx < 0 ? T : 0), y - (sy < 0 ? T : 0), sx * L + (sx < 0 ? T : 0), T);
        ctx.fillRect(x - (sx < 0 ? T : 0), y - (sy < 0 ? T : 0), T, sy * L + (sy < 0 ? T : 0));
      }
      label(ctx, `${c.w} × ${c.h}`, a.x, b.y + 10, accent);
      ctx.restore();
      return;
    }

    // hover outline
    if (this.hover && !this.selection.has(this.hover) && !this.drag) {
      const s = this.find(this.hover);
      if (s) { ctx.strokeStyle = accent; ctx.globalAlpha = 0.6; this.outline(s); ctx.globalAlpha = 1; }
    }
    // selection
    ctx.strokeStyle = accent;
    for (const s of this.selected()) if (this.isActive(s)) this.outline(s);
    if (this.selection.size === 1 && !this.editingId && this.drag?.kind !== 'move') {
      const s = this.selected()[0];
      if (!this.isLocked(s) && this.isActive(s)) {
        const hs = this.handles(s);
        const rh = hs.find(h => h.h.kind === 'rotate');
        if (rh && isFramed(s)) {
          const c = center(s);
          const top = this.toScreen({ x: c.x + rot({ x: 0, y: -s.h / 2 }, s.rot).x, y: c.y + rot({ x: 0, y: -s.h / 2 }, s.rot).y });
          ctx.beginPath(); ctx.moveTo(top.x, top.y); ctx.lineTo(rh.p.x, rh.p.y); ctx.stroke();
        }
        for (const h of hs) {
          if (h.h.kind === 'addPt') {
            ctx.save();
            ctx.beginPath();
            ctx.arc(h.p.x, h.p.y, HANDLE_R - 2, 0, Math.PI * 2);
            ctx.fillStyle = accent;
            ctx.globalAlpha = 0.72;
            ctx.fill();
            ctx.globalAlpha = 1;
            ctx.strokeStyle = '#fff';
            ctx.lineWidth = 1.5;
            ctx.stroke();
            ctx.restore();
            continue;
          }
          ctx.beginPath();
          ctx.arc(h.p.x, h.p.y, h.h.kind === 'rotate' ? HANDLE_R - 0.5 : HANDLE_R - 1.5, 0, Math.PI * 2);
          ctx.fillStyle = h.h.kind === 'rotate' ? accent : '#fff';
          ctx.fill();
          ctx.stroke();
          if (h.h.kind === 'pt') {
            ctx.beginPath();
            ctx.arc(h.p.x, h.p.y, 2, 0, Math.PI * 2);
            ctx.fillStyle = accent;
            ctx.fill();
          }
        }
      }
    }
    if (this.guides && this.drag?.kind === 'move') {
      ctx.save();
      ctx.strokeStyle = this.colors.accent;
      ctx.lineWidth = 1;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      if (this.guides.x !== undefined) { const x = this.toScreen({ x: this.guides.x, y: 0 }).x; ctx.moveTo(x, 0); ctx.lineTo(x, this.h); }
      if (this.guides.y !== undefined) { const y = this.toScreen({ x: 0, y: this.guides.y }).y; ctx.moveTo(0, y); ctx.lineTo(this.w, y); }
      ctx.stroke();
      ctx.restore();
    }
    if (this.drag?.kind === 'marquee') {
      const d = this.drag;
      ctx.fillStyle = accent + '22';
      ctx.setLineDash([4, 3]);
      const x = Math.min(d.start.x, d.cur.x), y = Math.min(d.start.y, d.cur.y);
      ctx.fillRect(x, y, Math.abs(d.cur.x - d.start.x), Math.abs(d.cur.y - d.start.y));
      ctx.strokeRect(x, y, Math.abs(d.cur.x - d.start.x), Math.abs(d.cur.y - d.start.y));
    }
    if (this.drag?.kind === 'create') {
      const s = this.find(this.drag.id);
      if (s && 'w' in s && s.type !== 'brush' && s.type !== 'highlight') {
        const b = this.toScreen({ x: s.x + s.w, y: s.y + s.h });
        label(ctx, `${Math.round(s.w)} × ${Math.round(s.h)}`, b.x + 8, b.y + 8, accent);
      }
    }
    ctx.restore();
  }

  private outline(s: Shape) {
    const ctx = this.ctx;
    if (s.type === 'line' || s.type === 'arrow') {
      const pts = linePathPoints(s);
      ctx.beginPath();
      pts.forEach((pt, i) => {
        const sp = this.toScreen(pt);
        i ? ctx.lineTo(sp.x, sp.y) : ctx.moveTo(sp.x, sp.y);
      });
      ctx.stroke();
      return;
    }
    if (s.type === 'marker') {
      const r = shapeAABB(s);
      const a = this.toScreen({ x: r.x, y: r.y });
      ctx.beginPath();
      ctx.roundRect(a.x - 3, a.y - 3, r.w * this.view.zoom + 6, r.h * this.view.zoom + 6, 8);
      ctx.stroke();
      return;
    }
    const c = center(s);
    const pts = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([x, y]) => {
      const l = rot({ x: (x * s.w) / 2, y: (y * s.h) / 2 }, s.rot);
      return this.toScreen({ x: c.x + l.x, y: c.y + l.y });
    });
    ctx.beginPath();
    pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
    ctx.closePath();
    ctx.stroke();
  }
}

// ------------------------------------------------------------ helpers
function nearestLineSpan(s: LineShape, p: Pt): number {
  const spans = lineWaypoints(s).length - 1;
  let bestIdx = 0, bestDist = Infinity;
  for (let i = 0; i < spans; i++) {
    const pts = lineSpanPoints(s, i);
    for (let j = 0; j + 1 < pts.length; j++) {
      const d = distSeg(p, pts[j].x, pts[j].y, pts[j + 1].x, pts[j + 1].y);
      if (d < bestDist) { bestDist = d; bestIdx = i; }
    }
  }
  return bestIdx;
}

function label(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, bg: string) {
  ctx.save();
  ctx.font = `600 11px ${FONT_STACK}`;
  const w = ctx.measureText(text).width + 12;
  ctx.fillStyle = bg;
  ctx.beginPath(); ctx.roundRect(x, y, w, 20, 6); ctx.fill();
  ctx.fillStyle = '#fff'; ctx.textBaseline = 'middle';
  ctx.fillText(text, x + 6, y + 10.5);
  ctx.restore();
}

function handleCursor(h: Handle, s: Shape | undefined): string {
  if (h.kind === 'rotate') return 'grab';
  if (h.kind === 'pt') return 'move';
  if (h.kind === 'addPt') return 'copy';
  if (h.kind !== 'resize') return 'crosshair';
  const angle = (Math.atan2(h.hy, h.hx) + (s && 'rot' in s ? s.rot : 0)) * 180 / Math.PI;
  const a = ((Math.round(angle / 45) % 4) + 4) % 4;
  return ['ew-resize', 'nwse-resize', 'ns-resize', 'nesw-resize'][a];
}
function cropCursor(hx: number, hy: number) {
  if (hx && hy) return hx === hy ? 'nwse-resize' : 'nesw-resize';
  return hx ? 'ew-resize' : 'ns-resize';
}

function translate(s: Shape, dx: number, dy: number) {
  if (s.type === 'line' || s.type === 'arrow') {
    s.x1 += dx; s.y1 += dy; s.x2 += dx; s.y2 += dy;
    if (s.pts) for (const pt of s.pts) { pt.x += dx; pt.y += dy; }
  }
  else { s.x += dx; s.y += dy; }
}

function finalizeStroke(s: StrokeShape) {
  let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
  for (let i = 0; i < s.pts.length; i += 2) {
    minx = Math.min(minx, s.pts[i]); maxx = Math.max(maxx, s.pts[i]);
    miny = Math.min(miny, s.pts[i + 1]); maxy = Math.max(maxy, s.pts[i + 1]);
  }
  const w = Math.max(1, maxx - minx), h = Math.max(1, maxy - miny);
  s.pts = s.pts.map((v, i) => Math.round((i % 2 ? v - miny : v - minx) * 10) / 10);
  s.x = minx; s.y = miny; s.w = w; s.h = h; s.bw = w; s.bh = h;
}

export function shapeAABB(s: Shape): Rect {
  switch (s.type) {
    case 'line': case 'arrow': {
      const pad = s.width / 2;
      let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
      for (const pt of linePathPoints(s)) {
        minx = Math.min(minx, pt.x); maxx = Math.max(maxx, pt.x);
        miny = Math.min(miny, pt.y); maxy = Math.max(maxy, pt.y);
      }
      return { x: minx - pad, y: miny - pad, w: maxx - minx + pad * 2, h: maxy - miny + pad * 2 };
    }
    case 'marker': {
      const g = markerGeom(s);
      const c = { x: s.x - g.r, y: s.y - g.r, w: g.r * 2, h: g.r * 2 };
      return g.pill ? union(c, g.pill) : c;
    }
    default: return rotatedAABB(s);
  }
}

function hitTest(s: Shape, p: Pt, tol: number): boolean {
  switch (s.type) {
    case 'line': case 'arrow': {
      const r = tol + s.width / 2 + 2;
      const pts = linePathPoints(s);
      for (let i = 0; i + 1 < pts.length; i++) {
        if (distSeg(p, pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y) <= r) return true;
      }
      return false;
    }
    case 'marker': {
      const g = markerGeom(s);
      if (Math.hypot(p.x - s.x, p.y - s.y) <= g.r + tol) return true;
      return !!g.pill && p.x >= g.pill.x && p.x <= g.pill.x + g.pill.w && p.y >= g.pill.y && p.y <= g.pill.y + g.pill.h;
    }
  }
  const l = toLocal(s, p);
  const inside = l.x >= -tol && l.y >= -tol && l.x <= s.w + tol && l.y <= s.h + tol;
  switch (s.type) {
    case 'image': case 'blur': case 'text': return inside;
    case 'rect': {
      if (!inside) return false;
      if (s.fill) return true;
      const e = tol + s.width;
      return l.x < e || l.y < e || l.x > s.w - e || l.y > s.h - e;
    }
    case 'ellipse': {
      const a = s.w / 2, b = s.h / 2;
      const nx = (l.x - a) / Math.max(1, a), ny = (l.y - b) / Math.max(1, b);
      const r = Math.hypot(nx, ny);
      if (s.fill) return r <= 1 + tol / Math.min(a, b);
      return Math.abs(r - 1) * Math.min(a, b) <= tol + s.width;
    }
    case 'brush': case 'highlight': {
      if (!inside && !(l.x >= -s.width && l.y >= -s.width && l.x <= s.w + s.width && l.y <= s.h + s.width)) return false;
      const sx = s.bw ? s.w / s.bw : 1, sy = s.bh ? s.h / s.bh : 1;
      const r = tol + s.width / 2;
      const pts = s.pts;
      if (pts.length === 2) return Math.hypot(l.x - pts[0] * sx, l.y - pts[1] * sy) <= r;
      for (let i = 0; i + 3 < pts.length; i += 2) {
        if (distSeg(l, pts[i] * sx, pts[i + 1] * sy, pts[i + 2] * sx, pts[i + 3] * sy) <= r) return true;
      }
      return false;
    }
  }
  return false;
}

function toolFor(s: Shape): Tool {
  return s.type === 'image' ? 'select' : s.type;
}

function applyToShape(s: Shape, p: Partial<ToolStyle>) {
  if (p.opacity !== undefined) s.opacity = p.opacity;
  if (p.color !== undefined && 'color' in s) s.color = p.color;
  if (p.width !== undefined && 'width' in s) s.width = p.width;
  if (p.fill !== undefined && (s.type === 'rect' || s.type === 'ellipse')) s.fill = p.fill;
  if ((s.type === 'line' || s.type === 'arrow') && p.lineStyle !== undefined) s.style = p.lineStyle;
  if (s.type === 'text') {
    if (p.bg !== undefined) s.bg = p.bg;
    if (p.size !== undefined) s.size = p.size;
    const c = { x: s.x, y: s.y };
    const b = textBox(s); s.w = b.w; s.h = b.h; s.x = c.x; s.y = c.y;
  }
  if (s.type === 'marker' && p.size !== undefined) s.size = p.size;
  if (s.type === 'blur') {
    if (p.blurMode !== undefined) s.mode = p.blurMode;
    if (p.strength !== undefined) s.strength = p.strength;
  }
}

/** Style values of a shape, for the properties panel. */
export function styleOf(s: Shape, fallback: ToolStyle): ToolStyle {
  const st = { ...fallback, opacity: s.opacity };
  if ('color' in s) st.color = s.color;
  if ('width' in s) st.width = s.width;
  if (s.type === 'rect' || s.type === 'ellipse') st.fill = s.fill;
  if (s.type === 'line' || s.type === 'arrow') st.lineStyle = s.style ?? 'straight';
  if (s.type === 'text') { st.size = s.size; st.bg = s.bg; }
  if (s.type === 'marker') st.size = s.size;
  if (s.type === 'blur') { st.blurMode = s.mode; st.strength = s.strength; }
  return st;
}

export function layerName(s: Shape, doc: Doc): string {
  if (s.name) return s.name;
  if (s.type === 'text') return s.text.split('\n')[0].slice(0, 40) || 'Text';
  if (s.type === 'marker') {
    let n = 1; for (const x of doc.shapes) if (x.type === 'marker' && x.seq < s.seq) n++;
    return s.text ? `${n}. ${s.text.split('\n')[0].slice(0, 36)}` : `Marker ${n}`;
  }
  return TYPE_LABEL[s.type];
}

function loadStyles(): Record<Tool, ToolStyle> {
  const out = structuredClone(DEFAULT_STYLES);
  try {
    const saved = JSON.parse(localStorage.getItem('snapnote.styles') || '{}');
    for (const k of Object.keys(out) as Tool[]) if (saved[k]) Object.assign(out[k], saved[k]);
  } catch { /* ignore */ }
  return out;
}
function saveStyles(s: Record<Tool, ToolStyle>) {
  try { localStorage.setItem('snapnote.styles', JSON.stringify(s)); } catch { /* ignore */ }
}

export type { LineShape };
