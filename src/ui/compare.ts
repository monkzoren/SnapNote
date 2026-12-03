// Compare mode: two screenshots on top of each other with a draggable divider
// (Before on the left, After on the right). The After image is positioned by
// content-based auto-alignment and can be nudged by hand.

import { alignCanvases } from '../compare/align';
import { icon } from './icons';
import { esc, popup, toast } from './dom';

export interface CompareSource {
  key: string;
  title: string;
  sub: string;
  /** Section heading in the picker. */
  group: string;
  thumb?: () => string | Promise<string>;
  load(): Promise<HTMLCanvasElement>;
}

interface Side { src: CompareSource; img: HTMLCanvasElement }
type Drag =
  | { kind: 'split' }
  | { kind: 'pan'; sx: number; sy: number; vx: number; vy: number }
  | { kind: 'nudge'; sx: number; sy: number; dx: number; dy: number };

const CHANGE_THRESHOLD = 24; // per-channel difference that counts as "changed"

export class CompareView {
  private el: HTMLElement;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private menu: HTMLElement;
  private before: Side | null = null;
  private after: Side | null = null;
  /** Placement of After in Before's pixel space. */
  private tx = { dx: 0, dy: 0, scale: 1 };
  private aligned = false;
  private split = 0.5; // fraction of the view width
  private view = { zoom: 1, x: 0, y: 0 };
  private autoFit = true;
  private highlight = false;
  private diff: { key: string; canvas: HTMLCanvasElement; x: number; y: number; pct: number } | null = null;
  private drag: Drag | null = null;
  private raf = 0;
  private w = 0;
  private h = 0;
  private dpr = 1;
  private loadSeq = 0;
  private menuClosed = 0;
  isOpen = false;

  constructor(
    host: HTMLElement,
    private opts: {
      sources(): CompareSource[];
      copy(c: HTMLCanvasElement): Promise<void>;
      onClose(): void;
    },
  ) {
    this.el = document.createElement('div');
    this.el.className = 'compare';
    this.el.innerHTML = `
      <canvas tabindex="0" aria-label="Image comparison. Left and right arrow keys move the divider."></canvas>
      <div class="cmp-tag before">Before</div><div class="cmp-tag after">After</div>
      <div class="cmp-bar" role="toolbar" aria-label="Compare">
        <button class="cmp-pick" data-side="before" title="Choose the Before image"><small>Before</small><span></span>${icon('chevronDown', 12)}</button>
        <button class="mini" data-act="swap" title="Swap sides (S)">${icon('swap', 16)}</button>
        <button class="cmp-pick" data-side="after" title="Choose the After image"><small>After</small><span></span>${icon('chevronDown', 12)}</button>
        <span class="vsep"></span>
        <button class="pill-btn" data-act="align" title="Line the images up by their content (A)">${icon('align', 15)} Auto-align</button>
        <output class="cmp-offset" title="Position of After relative to Before"></output>
        <button class="mini" data-act="reset" title="Reset position (R)">${icon('undo', 15)}</button>
        <span class="vsep"></span>
        <button class="pill-btn" data-act="highlight" title="Highlight changed pixels (H)">${icon('highlight', 15)} Changes<b class="cmp-pct"></b></button>
        <span class="vsep"></span>
        <button class="mini" data-act="copy" title="Copy this comparison as an image">${icon('copy', 16)}</button>
        <button class="mini" data-act="close" title="Close compare (Esc)">${icon('close', 16)}</button>
      </div>
      <div class="cmp-status"></div>
      <div class="hint cmp-hint">Drag to slide · <kbd>Alt</kbd>+drag or arrow keys with <kbd>Alt</kbd> move After · wheel zooms · right-drag pans · <kbd>A</kbd> auto-align · <kbd>H</kbd> changes · <kbd>Esc</kbd> close</div>`;
    host.appendChild(this.el);
    this.canvas = this.el.querySelector('canvas')!;
    this.ctx = this.canvas.getContext('2d')!;
    this.menu = document.createElement('div');
    this.menu.className = 'menu cmp-menu';
    document.body.appendChild(this.menu);

    new ResizeObserver(() => this.resize()).observe(this.el);
    this.bind();
  }

  // ------------------------------------------------------------------ open / close
  async open(beforeKey: string, afterKey: string) {
    this.isOpen = true;
    this.el.classList.add('open');
    this.split = 0.5;
    this.autoFit = true;
    this.before = this.after = null;
    this.resize();
    this.canvas.focus();
    await this.load(beforeKey, afterKey, true);
  }

  close() {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.loadSeq++;
    this.el.classList.remove('open');
    this.menu.classList.remove('open');
    this.before = this.after = this.diff = null;
    this.opts.onClose();
  }

  private status(msg: string) {
    const s = this.el.querySelector('.cmp-status') as HTMLElement;
    s.textContent = msg;
    s.classList.toggle('show', !!msg);
  }

  private async load(beforeKey: string, afterKey: string, autoAlign: boolean) {
    const seq = ++this.loadSeq;
    const list = this.opts.sources();
    const b = list.find(s => s.key === beforeKey), a = list.find(s => s.key === afterKey);
    if (!b || !a) { toast('That snap is no longer available', 'err'); return; }
    this.status('Loading…');
    try {
      const reuse = (s: CompareSource) => [this.before, this.after].find(x => x?.src.key === s.key)?.img;
      const [bi, ai] = await Promise.all([reuse(b) ?? b.load(), reuse(a) ?? a.load()]);
      if (seq !== this.loadSeq) return;
      this.before = { src: b, img: bi };
      this.after = { src: a, img: ai };
    } catch (e) {
      if (seq !== this.loadSeq) return;
      this.status('');
      toast(`Could not load the image: ${String(e).replace(/^Error: /, '')}`, 'err');
      return;
    }
    this.tx = { dx: 0, dy: 0, scale: 1 };
    this.aligned = false;
    this.diff = null;
    this.refreshBar();
    if (this.autoFit) this.fit();
    this.status('');
    if (autoAlign) await this.autoAlign(false);
    this.render();
  }

  // ------------------------------------------------------------------ alignment
  async autoAlign(announce = true) {
    if (!this.before || !this.after) return;
    const seq = this.loadSeq;
    this.status('Aligning…');
    // Let the status paint before the (synchronous) search runs.
    await new Promise(r => requestAnimationFrame(() => setTimeout(r)));
    if (seq !== this.loadSeq || !this.before || !this.after) return;
    const r = alignCanvases(this.before.img, this.after.img);
    this.status('');
    if (r.ok) {
      this.tx = { dx: r.dx, dy: r.dy, scale: r.scale };
      this.aligned = true;
      if (announce) toast('Aligned');
    } else {
      this.aligned = false;
      toast('No matching content found – hold Alt and drag to line them up by hand', 'err');
    }
    this.changed();
  }

  private changed() {
    this.diff = null;
    this.refreshBar();
    if (this.autoFit) this.fit();
    this.requestRender();
  }

  private nudge(dx: number, dy: number) {
    this.tx.dx += dx; this.tx.dy += dy;
    this.aligned = false;
    this.changed();
  }

  // ------------------------------------------------------------------ geometry
  private afterRect() {
    const a = this.after!.img;
    return { x: this.tx.dx, y: this.tx.dy, w: Math.round(a.width * this.tx.scale), h: Math.round(a.height * this.tx.scale) };
  }

  private bounds() {
    const b = this.before!.img, a = this.afterRect();
    const x = Math.min(0, a.x), y = Math.min(0, a.y);
    return { x, y, w: Math.max(b.width, a.x + a.w) - x, h: Math.max(b.height, a.y + a.h) - y };
  }

  private resize() {
    const r = this.el.getBoundingClientRect();
    if (!r.width || !r.height) return;
    this.dpr = window.devicePixelRatio || 1;
    this.w = r.width; this.h = r.height;
    this.canvas.width = Math.round(r.width * this.dpr);
    this.canvas.height = Math.round(r.height * this.dpr);
    this.canvas.style.width = `${r.width}px`;
    this.canvas.style.height = `${r.height}px`;
    if (this.autoFit) this.fit();
    this.render();
  }

  fit() {
    if (!this.before || !this.after || !this.w) return;
    const b = this.bounds();
    const z = Math.min(1, (this.w - 48) / b.w, (this.h - 130) / b.h);
    this.view.zoom = Math.max(0.02, z);
    this.view.x = (this.w - b.w * this.view.zoom) / 2 - b.x * this.view.zoom;
    this.view.y = 58 + (this.h - 88 - b.h * this.view.zoom) / 2 - b.y * this.view.zoom;
    this.autoFit = true;
    this.requestRender();
  }

  private zoomAt(factor: number, sx: number, sy: number) {
    const z = Math.min(16, Math.max(0.05, this.view.zoom * factor));
    const k = z / this.view.zoom;
    this.view.x = sx - (sx - this.view.x) * k;
    this.view.y = sy - (sy - this.view.y) * k;
    this.view.zoom = z;
    this.autoFit = false;
    this.requestRender();
  }

  // ------------------------------------------------------------------ difference overlay
  private computeDiff() {
    const key = `${this.before!.src.key}|${this.after!.src.key}|${this.tx.dx},${this.tx.dy},${this.tx.scale}`;
    if (this.diff?.key === key) return this.diff;
    const b = this.before!.img, a = this.afterRect();
    const x0 = Math.max(0, a.x), y0 = Math.max(0, a.y);
    const w = Math.min(b.width, a.x + a.w) - x0, h = Math.min(b.height, a.y + a.h) - y0;
    const c = document.createElement('canvas');
    c.width = Math.max(1, w); c.height = Math.max(1, h);
    let pct = 0;
    if (w > 0 && h > 0) {
      const g = c.getContext('2d', { willReadFrequently: true })!;
      g.drawImage(b, -x0, -y0);
      const pb = g.getImageData(0, 0, w, h).data;
      g.clearRect(0, 0, w, h);
      g.drawImage(this.after!.img, a.x - x0, a.y - y0, a.w, a.h);
      const out = g.getImageData(0, 0, w, h);
      const pa = out.data;
      let n = 0;
      for (let i = 0; i < pa.length; i += 4) {
        const d = Math.max(Math.abs(pa[i] - pb[i]), Math.abs(pa[i + 1] - pb[i + 1]), Math.abs(pa[i + 2] - pb[i + 2]), Math.abs(pa[i + 3] - pb[i + 3]));
        if (d > CHANGE_THRESHOLD) { pa[i] = 255; pa[i + 1] = 0; pa[i + 2] = 170; pa[i + 3] = 200; n++; }
        else pa[i + 3] = 0;
      }
      g.putImageData(out, 0, 0);
      pct = (n / (w * h)) * 100;
    }
    this.diff = { key, canvas: c, x: x0, y: y0, pct };
    return this.diff;
  }

  // ------------------------------------------------------------------ drawing
  /** Draws both sides in Before's pixel space; `splitX` is in that space too. */
  private paint(ctx: CanvasRenderingContext2D, splitX: number, top: number, bottom: number) {
    const b = this.before!.img, a = this.afterRect();
    ctx.save();
    ctx.beginPath(); ctx.rect(-1e6, top, splitX + 1e6, bottom - top); ctx.clip();
    ctx.drawImage(b, 0, 0);
    ctx.restore();
    ctx.save();
    ctx.beginPath(); ctx.rect(splitX, top, 1e6, bottom - top); ctx.clip();
    ctx.drawImage(this.after!.img, a.x, a.y, a.w, a.h);
    ctx.restore();
    if (this.highlight) {
      const d = this.computeDiff();
      ctx.drawImage(d.canvas, d.x, d.y);
    }
  }

  private requestRender() {
    if (!this.raf) this.raf = requestAnimationFrame(() => { this.raf = 0; this.render(); });
  }

  private render() {
    if (!this.isOpen || !this.w) return;
    const ctx = this.ctx, v = this.view;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    const sx = Math.round(this.split * this.w);
    const tagB = this.el.querySelector('.cmp-tag.before') as HTMLElement, tagA = this.el.querySelector('.cmp-tag.after') as HTMLElement;
    tagB.style.right = `${this.w - sx + 12}px`;
    tagA.style.left = `${sx + 12}px`;
    if (!this.before || !this.after) return;
    ctx.setTransform(v.zoom * this.dpr, 0, 0, v.zoom * this.dpr, v.x * this.dpr, v.y * this.dpr);
    // Crisp pixels when zoomed in, smooth when zoomed out.
    ctx.imageSmoothingEnabled = v.zoom < 1 || this.tx.scale !== 1;
    ctx.imageSmoothingQuality = 'high';
    const bd = this.bounds();
    ctx.shadowColor = 'rgba(0,0,0,0.35)'; ctx.shadowBlur = 24 / v.zoom; ctx.shadowOffsetY = 6 * this.dpr;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, this.before.img.width, this.before.img.height);
    ctx.shadowColor = 'transparent';
    this.paint(ctx, (sx - v.x) / v.zoom, bd.y - 1, bd.y + bd.h + 1);

    // Divider + handle, in screen space.
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    const accent = getComputedStyle(this.el).getPropertyValue('--accent').trim() || '#7c5cff';
    ctx.fillStyle = 'rgba(0,0,0,0.35)'; ctx.fillRect(sx - 2, 0, 4, this.h);
    ctx.fillStyle = '#fff'; ctx.fillRect(sx - 1, 0, 2, this.h);
    const hy = this.h / 2;
    ctx.beginPath(); ctx.arc(sx, hy, 17, 0, Math.PI * 2);
    ctx.fillStyle = accent; ctx.shadowColor = 'rgba(0,0,0,0.4)'; ctx.shadowBlur = 10; ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.lineWidth = 2; ctx.strokeStyle = '#fff'; ctx.stroke();
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(sx - 4, hy - 5); ctx.lineTo(sx - 9, hy); ctx.lineTo(sx - 4, hy + 5);
    ctx.moveTo(sx + 4, hy - 5); ctx.lineTo(sx + 9, hy); ctx.lineTo(sx + 4, hy + 5);
    ctx.stroke();
    if (this.highlight) (this.el.querySelector('.cmp-pct') as HTMLElement).textContent = fmtPct(this.computeDiff().pct);
  }

  /** The comparison at full resolution, split where the divider currently is. */
  private exportCanvas(): HTMLCanvasElement {
    const bd = this.bounds();
    const c = document.createElement('canvas');
    c.width = bd.w; c.height = bd.h;
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    ctx.translate(-bd.x, -bd.y);
    const splitX = Math.min(bd.x + bd.w, Math.max(bd.x, (this.split * this.w - this.view.x) / this.view.zoom));
    this.paint(ctx, splitX, bd.y, bd.y + bd.h);
    const lw = Math.max(2, Math.round(bd.w / 600));
    ctx.fillStyle = '#7c5cff';
    ctx.fillRect(splitX - lw / 2, bd.y, lw, bd.h);
    return c;
  }

  // ------------------------------------------------------------------ toolbar
  private refreshBar() {
    for (const side of ['before', 'after'] as const) {
      const s = this[side];
      const same = this.before?.src.title === this.after?.src.title;
      (this.el.querySelector(`.cmp-pick[data-side=${side}] span`) as HTMLElement).textContent = !s ? '…' : same ? s.src.sub.split(' · ')[0] : s.src.title;
    }
    const o = this.el.querySelector('.cmp-offset') as HTMLElement;
    const sign = (n: number) => (n > 0 ? `+${n}` : n < 0 ? `−${-n}` : '0');
    o.textContent = `x ${sign(this.tx.dx)}  y ${sign(this.tx.dy)}${this.tx.scale !== 1 ? `  ×${this.tx.scale.toFixed(2)}` : ''}`;
    this.el.querySelector('[data-act=align]')!.classList.toggle('on', this.aligned);
    this.el.querySelector('[data-act=highlight]')!.classList.toggle('on', this.highlight);
    if (!this.highlight) (this.el.querySelector('.cmp-pct') as HTMLElement).textContent = '';
  }

  private openPicker(side: 'before' | 'after', anchor: HTMLElement) {
    const list = this.opts.sources();
    const cur = this[side]?.src.key;
    let html = '', group = '';
    for (const s of list) {
      if (s.group !== group) { group = s.group; html += `<div class="menu-label">${esc(group)}</div>`; }
      html += `<button class="menu-item cmp-item${s.key === cur ? ' on' : ''}" data-key="${esc(s.key)}"><img alt="" loading="lazy"><span><b>${esc(s.title)}</b><small>${esc(s.sub)}</small></span>${s.key === cur ? icon('check', 14) : ''}</button>`;
    }
    this.menu.innerHTML = html || '<div class="menu-label">No screenshots yet</div>';
    this.menu.dataset.side = side;
    this.menu.querySelectorAll<HTMLElement>('.cmp-item').forEach((b, i) => {
      const u = list[i].thumb?.();
      const img = b.querySelector('img')!;
      if (typeof u === 'string') img.src = u; else if (u) void u.then(x => { img.src = x; }); else img.hidden = true;
    });
    popup(this.menu, anchor, () => { this.menuClosed = performance.now(); this.canvas.focus(); });
    this.menu.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
  }

  private act(a: string) {
    if (a === 'close') this.close();
    else if (a === 'align') void this.autoAlign();
    else if (a === 'reset') { this.tx = { dx: 0, dy: 0, scale: 1 }; this.aligned = false; this.changed(); }
    else if (a === 'highlight') { this.highlight = !this.highlight; this.refreshBar(); this.requestRender(); }
    else if (a === 'swap' && this.before && this.after) {
      // Keep the current alignment: express Before's place in After's space.
      const { dx, dy, scale } = this.tx;
      [this.before, this.after] = [this.after, this.before];
      this.tx = { dx: Math.round(-dx / scale), dy: Math.round(-dy / scale), scale: 1 / scale };
      this.changed();
    } else if (a === 'copy' && this.before && this.after) {
      void this.opts.copy(this.exportCanvas()).then(() => toast('Comparison copied'), e => toast(`Copy failed: ${e}`, 'err'));
    }
  }

  // ------------------------------------------------------------------ input
  private bind() {
    const c = this.canvas;
    this.el.querySelector('.cmp-bar')!.addEventListener('click', e => {
      const t = e.target as HTMLElement;
      const pick = t.closest('.cmp-pick') as HTMLElement | null;
      if (pick) { this.openPicker(pick.dataset.side as 'before' | 'after', pick); return; }
      const a = (t.closest('[data-act]') as HTMLElement | null)?.dataset.act;
      if (a) { this.act(a); if (a !== 'close') c.focus(); }
    });
    this.menu.addEventListener('click', e => {
      const key = ((e.target as HTMLElement).closest('[data-key]') as HTMLElement | null)?.dataset.key;
      if (!key || !this.before || !this.after) return;
      this.menu.classList.remove('open');
      const side = this.menu.dataset.side as 'before' | 'after';
      const other = side === 'before' ? this.after.src.key : this.before.src.key;
      if (key === other) { toast('Pick two different images'); return; }
      void this.load(side === 'before' ? key : this.before.src.key, side === 'after' ? key : this.after.src.key, true);
      c.focus();
    });

    const pos = (e: PointerEvent | WheelEvent) => { const r = c.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
    c.addEventListener('pointerdown', e => {
      if (!this.before || !this.after) return;
      const p = pos(e);
      c.setPointerCapture(e.pointerId);
      c.focus();
      if (e.button === 1 || e.button === 2) this.drag = { kind: 'pan', sx: p.x, sy: p.y, vx: this.view.x, vy: this.view.y };
      else if (e.altKey) this.drag = { kind: 'nudge', sx: p.x, sy: p.y, dx: this.tx.dx, dy: this.tx.dy };
      else { this.drag = { kind: 'split' }; this.setSplit(p.x / this.w); }
      this.cursor(e);
    });
    c.addEventListener('pointermove', e => {
      const d = this.drag, p = pos(e);
      if (!d) { this.cursor(e); return; }
      if (d.kind === 'split') this.setSplit(p.x / this.w);
      else if (d.kind === 'pan') { this.view.x = d.vx + p.x - d.sx; this.view.y = d.vy + p.y - d.sy; this.autoFit = false; this.requestRender(); }
      else {
        this.tx.dx = d.dx + Math.round((p.x - d.sx) / this.view.zoom);
        this.tx.dy = d.dy + Math.round((p.y - d.sy) / this.view.zoom);
        this.aligned = false;
        this.diff = null;
        this.refreshBar();
        this.requestRender();
      }
    });
    const up = (e: PointerEvent) => { this.drag = null; this.cursor(e); };
    c.addEventListener('pointerup', up);
    c.addEventListener('pointercancel', up);
    c.addEventListener('dblclick', () => this.fit());
    c.addEventListener('wheel', e => {
      e.preventDefault();
      const p = pos(e);
      this.zoomAt(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)), p.x, p.y);
    }, { passive: false });
  }

  private cursor(e: PointerEvent) {
    this.canvas.style.cursor = this.drag?.kind === 'pan' ? 'grabbing' : this.drag?.kind === 'nudge' || e.altKey ? 'move' : 'ew-resize';
  }

  private setSplit(f: number) {
    this.split = Math.min(1, Math.max(0, f));
    this.requestRender();
  }

  /** Keyboard handling while compare is open. Returns true when the key was used. */
  key(e: KeyboardEvent): boolean {
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    const step = e.shiftKey ? 10 : 1;
    // The picker closes itself on Escape (before this runs); that press shouldn't also close compare.
    if (e.key === 'Escape') { if (performance.now() - this.menuClosed > 100) this.close(); return true; }
    if (mod) {
      if (k === 'c') this.act('copy');
      else if (k === '0') this.fit();
      else if (k === '1') { this.zoomAt(1 / this.view.zoom, this.w / 2, this.h / 2); }
      else if (k === '=' || k === '+') this.zoomAt(1.25, this.w / 2, this.h / 2);
      else if (k === '-') this.zoomAt(0.8, this.w / 2, this.h / 2);
      else return false;
      return true;
    }
    if (e.key.startsWith('Arrow')) {
      const dx = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
      const dy = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0;
      if (e.altKey) this.nudge(dx * step, dy * step);
      else if (dx) this.setSplit(this.split + dx * (e.shiftKey ? 0.1 : 0.01));
      return true;
    }
    if (e.altKey) return false;
    if (k === 'a') this.act('align');
    else if (k === 'h') this.act('highlight');
    else if (k === 's') this.act('swap');
    else if (k === 'r') this.act('reset');
    else return false;
    return true;
  }
}

function fmtPct(p: number) {
  return p === 0 ? 'none' : p < 0.1 ? '<0.1%' : `${p.toFixed(1)}%`;
}
