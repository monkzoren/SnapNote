// Snap history strip and full gallery. Both are virtualized: only the cards in
// view exist in the DOM, so thousands of notes scroll at 60 fps. Thumbnails are
// small JPEGs loaded lazily by the browser.

import type { Entry, Platform } from '../platform';
import { icon } from './icons';
import { esc, relTime } from './dom';

export function matches(e: Entry, q: string, filter: string): boolean {
  if (filter === 'image' && e.kind !== 'image') return false;
  if (filter === 'video' && e.kind !== 'video') return false;
  if (filter === 'today' && new Date(e.created).toDateString() !== new Date().toDateString()) return false;
  if (filter === 'week' && Date.now() - e.created > 7 * 864e5) return false;
  if (!q) return true;
  const hay = `${e.title}\n${e.text}\n${new Date(e.created).toLocaleString()}`.toLowerCase();
  return q.toLowerCase().split(/\s+/).every(t => hay.includes(t));
}

type ThumbUrl = (e: Entry) => string | Promise<string>;

function card(e: Entry, active: boolean, thumb: ThumbUrl, compact: boolean): HTMLElement {
  const el = document.createElement('button');
  el.className = `snap-card${active ? ' active' : ''}${compact ? ' compact' : ''}`;
  el.dataset.id = e.id;
  el.title = e.title;
  const img = document.createElement('img');
  img.loading = 'lazy';
  img.decoding = 'async';
  img.alt = '';
  img.draggable = false;
  const u = thumb(e);
  if (typeof u === 'string') img.src = u; else void u.then(s => { img.src = s; });
  el.appendChild(img);
  el.insertAdjacentHTML('beforeend', compact
    ? `<span class="t">${esc(relTime(e.created))}</span>${e.kind === 'video' ? `<span class="badge">${icon('video', 12)}</span>` : ''}`
    : `<span class="meta"><span class="t">${esc(e.title)}</span><span class="s">${esc(relTime(e.created))}${e.markers ? ` · ${e.markers} note${e.markers > 1 ? 's' : ''}` : ''}${e.width ? ` · ${e.width}×${e.height}` : ''}</span></span>${e.kind === 'video' ? `<span class="badge">${icon('video', 12)}</span>` : ''}
       <span class="card-actions"><span class="mini" data-act="reveal" title="Show in folder">${icon('reveal', 14)}</span><span class="mini danger" data-act="delete" title="Delete">${icon('trash', 14)}</span></span>`);
  return el;
}

/** Horizontal virtual list of recent snaps. */
export class Strip {
  private items: Entry[] = [];
  private raf = 0;
  private readonly itemW = 108;
  activeId = '';
  constructor(private scroller: HTMLElement, private thumb: ThumbUrl, onOpen: (id: string) => void) {
    scroller.addEventListener('scroll', () => this.request(), { passive: true });
    scroller.addEventListener('wheel', e => {
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) { scroller.scrollLeft += e.deltaY; e.preventDefault(); }
    }, { passive: false });
    scroller.addEventListener('click', e => {
      const c = (e.target as HTMLElement).closest('.snap-card') as HTMLElement | null;
      if (c?.dataset.id) onOpen(c.dataset.id);
    });
    new ResizeObserver(() => this.request()).observe(scroller);
  }
  set(items: Entry[]) { this.items = items; this.request(true); }
  private request(force = false) {
    if (force) this.lastKey = '';
    if (!this.raf) this.raf = requestAnimationFrame(() => { this.raf = 0; this.render(); });
  }
  private lastKey = '';
  private render() {
    const s = this.scroller;
    const inner = s.firstElementChild as HTMLElement;
    inner.style.width = `${this.items.length * this.itemW}px`;
    const first = Math.max(0, Math.floor(s.scrollLeft / this.itemW) - 3);
    const last = Math.min(this.items.length, Math.ceil((s.scrollLeft + s.clientWidth) / this.itemW) + 3);
    const key = `${first}:${last}:${this.activeId}:${this.items.length}:${this.items[first]?.updated}`;
    if (key === this.lastKey) return;
    this.lastKey = key;
    const frag = document.createDocumentFragment();
    for (let i = first; i < last; i++) {
      const el = card(this.items[i], this.items[i].id === this.activeId, this.thumb, true);
      el.style.transform = `translateX(${i * this.itemW}px)`;
      frag.appendChild(el);
    }
    inner.replaceChildren(frag);
    inner.classList.toggle('empty', !this.items.length);
  }
  scrollToStart() { this.scroller.scrollLeft = 0; }
  page(dir: 1 | -1) { this.scroller.scrollBy({ left: dir * this.scroller.clientWidth * 0.8, behavior: 'smooth' }); }
}

/** Full-window gallery grid (virtualized rows). */
export class Gallery {
  el: HTMLElement;
  private grid: HTMLElement;
  private inner: HTMLElement;
  private all: Entry[] = [];
  private items: Entry[] = [];
  private q = '';
  private filter = 'all';
  private raf = 0;
  private cols = 1;
  private cardW = 240;
  private rowH = 220;
  activeId = '';

  constructor(
    host: HTMLElement,
    private thumb: ThumbUrl,
    actions: { open(id: string): void; remove(id: string): void; reveal(id: string): void; close(): void },
    platform: Platform,
  ) {
    this.el = document.createElement('section');
    this.el.className = 'gallery';
    this.el.innerHTML = `
      <header>
        <h2>History</h2>
        <div class="search">${icon('search', 16)}<input type="search" placeholder="Search titles, notes and dates…" aria-label="Search snaps"></div>
        <div class="chips" role="tablist">
          <button class="chip on" data-f="all">All</button>
          <button class="chip" data-f="today">Today</button>
          <button class="chip" data-f="week">7 days</button>
          <button class="chip" data-f="image">Images</button>
          <button class="chip" data-f="video">Videos</button>
        </div>
        <span class="count"></span>
        <button class="icon-btn" data-act="close" title="Back to editor (Esc)">${icon('close')}</button>
      </header>
      <div class="grid-scroll"><div class="grid-inner"></div><div class="empty-msg">No snaps match.</div></div>`;
    host.appendChild(this.el);
    this.grid = this.el.querySelector('.grid-scroll')!;
    this.inner = this.el.querySelector('.grid-inner')!;
    const input = this.el.querySelector('input')!;
    input.addEventListener('input', () => { this.q = input.value.trim(); this.apply(); });
    input.addEventListener('keydown', e => { if (e.key === 'Escape') { if (input.value) { input.value = ''; this.q = ''; this.apply(); } else actions.close(); e.stopPropagation(); } });
    this.el.querySelectorAll<HTMLButtonElement>('.chip').forEach(b => b.addEventListener('click', () => {
      this.filter = b.dataset.f!;
      this.el.querySelectorAll('.chip').forEach(c => c.classList.toggle('on', c === b));
      this.apply();
    }));
    this.el.querySelector('[data-act=close]')!.addEventListener('click', () => actions.close());
    this.grid.addEventListener('scroll', () => this.request(), { passive: true });
    new ResizeObserver(() => this.request(true)).observe(this.grid);
    this.inner.addEventListener('click', e => {
      const t = e.target as HTMLElement;
      const c = t.closest('.snap-card') as HTMLElement | null;
      if (!c?.dataset.id) return;
      const act = (t.closest('[data-act]') as HTMLElement | null)?.dataset.act;
      if (act === 'delete') actions.remove(c.dataset.id);
      else if (act === 'reveal') actions.reveal(c.dataset.id);
      else actions.open(c.dataset.id);
    });
    if (!platform.native) this.el.classList.add('web');
  }

  focusSearch() { (this.el.querySelector('input') as HTMLInputElement).focus(); }
  set(items: Entry[]) { this.all = items; this.apply(); }
  private apply() {
    this.items = this.all.filter(e => matches(e, this.q, this.filter));
    this.el.querySelector('.count')!.textContent = `${this.items.length} of ${this.all.length}`;
    this.el.classList.toggle('none', !this.items.length);
    this.request(true);
  }
  private lastKey = '';
  private request(force = false) {
    if (force) this.lastKey = '';
    if (!this.raf) this.raf = requestAnimationFrame(() => { this.raf = 0; this.render(); });
  }
  private render() {
    const g = this.grid;
    const width = g.clientWidth - 32;
    this.cols = Math.max(1, Math.floor((width + 16) / (220 + 16)));
    this.cardW = (width - (this.cols - 1) * 16) / this.cols;
    this.rowH = Math.round(this.cardW * 0.62) + 64;
    const rows = Math.ceil(this.items.length / this.cols);
    this.inner.style.height = `${rows * this.rowH + 16}px`;
    const r0 = Math.max(0, Math.floor(g.scrollTop / this.rowH) - 2);
    const r1 = Math.min(rows, Math.ceil((g.scrollTop + g.clientHeight) / this.rowH) + 2);
    const key = `${r0}:${r1}:${this.cols}:${this.cardW}:${this.items.length}:${this.activeId}:${this.items[0]?.updated}`;
    if (key === this.lastKey) return;
    this.lastKey = key;
    const frag = document.createDocumentFragment();
    for (let r = r0; r < r1; r++) for (let c = 0; c < this.cols; c++) {
      const e = this.items[r * this.cols + c];
      if (!e) break;
      const el = card(e, e.id === this.activeId, this.thumb, false);
      el.style.width = `${this.cardW}px`;
      el.style.height = `${this.rowH - 16}px`;
      el.style.transform = `translate(${c * (this.cardW + 16)}px, ${r * this.rowH}px)`;
      frag.appendChild(el);
    }
    this.inner.replaceChildren(frag);
  }
}
