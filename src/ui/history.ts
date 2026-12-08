// Snap history strip and full gallery. Both are virtualized: only the cards and
// section headers in view exist in the DOM, so thousands of notes scroll at 60 fps.
// Thumbnails are small JPEGs loaded lazily by the browser.

import type { Entry, Platform } from '../platform';
import { icon } from './icons';
import { esc, relTime, popup } from './dom';
import {
  type GroupBy,
  type SmartFilter,
  type GalleryQuery,
  type GalleryGroup,
  type GalleryItem,
  type StackItem,
  matches,
  matchesQuery,
  computeFacets,
  buildGroups,
  stripDayKey,
  stripDayLabel,
  formatTimeSpan,
  normalizeTags,
} from './organize';

export { matches };

type ThumbUrl = (e: Entry) => string | Promise<string>;

function loadPref<T>(k: string, fallback: T): T {
  try {
    const v = localStorage.getItem(`snapnote.gal.${k}`);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
}

function storePref(k: string, v: unknown) {
  try {
    localStorage.setItem(`snapnote.gal.${k}`, JSON.stringify(v));
  } catch { /* ignore storage quota errors */ }
}

function entryTooltip(e: Entry): string {
  const parts = [e.title];
  const ctx = [e.app, e.device].filter(Boolean).join(' · ');
  if (ctx) parts.push(ctx);
  if (e.windowTitle && e.windowTitle !== e.title) parts.push(e.windowTitle);
  parts.push(new Date(e.created).toLocaleString());
  return parts.join('\n');
}

function setThumb(img: HTMLImageElement, e: Entry, thumb: ThumbUrl) {
  img.loading = 'lazy';
  img.decoding = 'async';
  img.alt = '';
  img.draggable = false;
  const u = thumb(e);
  if (typeof u === 'string') img.src = u;
  else void u.then(s => { img.src = s; });
}

function card(e: Entry, active: boolean, thumb: ThumbUrl, compact: boolean, inStack = false): HTMLElement {
  const el = document.createElement('button');
  el.className = `snap-card${active ? ' active' : ''}${compact ? ' compact' : ''}${inStack ? ' in-stack' : ''}`;
  el.dataset.id = e.id;
  el.title = entryTooltip(e);
  const img = document.createElement('img');
  setThumb(img, e, thumb);
  el.appendChild(img);

  if (compact) {
    el.insertAdjacentHTML('beforeend',
      `<span class="t">${esc(relTime(e.created))}</span>` +
      (e.kind === 'video' ? `<span class="badge">${icon('video', 12)}</span>` : '') +
      (e.pinned ? `<span class="pin-dot" title="Pinned">${icon('starFilled', 10)}</span>` : '') +
      (e.app ? `<span class="strip-app">${esc(e.app)}</span>` : ''),
    );
    return el;
  }

  const subParts: string[] = [relTime(e.created)];
  if (e.app) subParts.push(e.app);
  if (e.device) subParts.push(e.device);
  if (e.markers) subParts.push(`${e.markers} note${e.markers > 1 ? 's' : ''}`);
  else if (e.width) subParts.push(`${e.width}×${e.height}`);

  const tagsHtml = e.tags?.length
    ? `<span class="card-tags">${e.tags.slice(0, 3).map(t => `<span class="ctag">#${esc(t)}</span>`).join('')}${e.tags.length > 3 ? `<span class="ctag">+${e.tags.length - 3}</span>` : ''}</span>`
    : '';

  el.insertAdjacentHTML('beforeend',
    `<span class="meta">` +
      `<span class="t">${esc(e.title)}</span>` +
      `<span class="s">${esc(subParts.join(' · '))}</span>` +
      tagsHtml +
    `</span>` +
    (e.kind === 'video' ? `<span class="badge">${icon('video', 12)}</span>` : '') +
    (e.pinned ? `<span class="badge pin-badge" title="Pinned">${icon('starFilled', 11)}</span>` : '') +
    `<span class="card-actions">` +
      `<span class="mini${e.pinned ? ' on' : ''}" data-act="pin" title="${e.pinned ? 'Unpin' : 'Pin'}">${icon(e.pinned ? 'starFilled' : 'star', 13)}</span>` +
      `<span class="mini${e.tags?.length ? ' on' : ''}" data-act="tag" title="Edit tags">${icon('tag', 13)}</span>` +
      `<span class="mini" data-act="reveal" title="Show in folder">${icon('reveal', 14)}</span>` +
      `<span class="mini danger" data-act="delete" title="Delete">${icon('trash', 14)}</span>` +
    `</span>`,
  );
  return el;
}

function stackCard(st: StackItem, activeId: string, thumb: ThumbUrl): HTMLElement {
  const lead = st.entries[0];
  const hasActive = st.entries.some(e => e.id === activeId);
  const imgEntries = st.entries.filter(e => e.kind === 'image');
  const canCompare = imgEntries.length >= 2;
  const el = document.createElement('button');
  el.className = `snap-card stack-card${hasActive ? ' active' : ''}`;
  el.dataset.stack = st.id;
  el.title = `${st.label} · ${st.entries.length} snaps (${formatTimeSpan(st.start, st.end)})\nClick to expand stack`;

  const img = document.createElement('img');
  setThumb(img, lead, thumb);
  el.appendChild(img);

  el.insertAdjacentHTML('beforeend',
    `<span class="badge stack-badge">${icon('stack', 12)}<span>${st.entries.length} snaps</span></span>` +
    `<span class="meta">` +
      `<span class="t">${esc(st.label)}</span>` +
      `<span class="s">${esc(formatTimeSpan(st.start, st.end))} · ${st.entries.length} captures</span>` +
    `</span>` +
    `<span class="card-actions">` +
      (canCompare ? `<span class="mini" data-act="compare-stack" data-before="${esc(imgEntries[1].id)}" data-after="${esc(imgEntries[0].id)}" title="Compare latest two in stack">${icon('compare', 14)}</span>` : '') +
    `</span>`,
  );
  return el;
}

// ------------------------------------------------------------------ Strip (D)

type StripSlot =
  | { kind: 'card'; x: number; w: number; entry: Entry }
  | { kind: 'day'; x: number; w: number; label: string };

/** Horizontal virtual list of recent snaps with subtle day dividers. */
export class Strip {
  private items: Entry[] = [];
  private slots: StripSlot[] = [];
  private totalW = 0;
  private raf = 0;
  private readonly cardW = 108;
  private readonly divW = 34;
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

  set(items: Entry[]) {
    this.items = items;
    this.layout();
    this.request(true);
  }

  private layout() {
    const slots: StripSlot[] = [];
    let x = 0;
    const now = Date.now();
    let prevDay = '';
    for (let i = 0; i < this.items.length; i++) {
      const e = this.items[i];
      const day = stripDayKey(e.created);
      if (i > 0 && day !== prevDay) {
        slots.push({ kind: 'day', x, w: this.divW, label: stripDayLabel(e.created, now) });
        x += this.divW;
      }
      prevDay = day;
      slots.push({ kind: 'card', x, w: this.cardW, entry: e });
      x += this.cardW;
    }
    this.slots = slots;
    this.totalW = x;
  }

  private request(force = false) {
    if (force) this.lastKey = '';
    if (!this.raf) this.raf = requestAnimationFrame(() => { this.raf = 0; this.render(); });
  }

  private lastKey = '';
  private render() {
    const s = this.scroller;
    const inner = s.firstElementChild as HTMLElement;
    inner.style.width = `${this.totalW}px`;
    const minX = s.scrollLeft - this.cardW * 3;
    const maxX = s.scrollLeft + s.clientWidth + this.cardW * 3;

    // Binary search for first slot whose right edge >= minX
    let lo = 0, hi = this.slots.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.slots[mid].x + this.slots[mid].w < minX) lo = mid + 1;
      else hi = mid;
    }
    const first = lo;
    let last = first;
    while (last < this.slots.length && this.slots[last].x <= maxX) last++;

    const firstEntry = this.slots[first]?.kind === 'card' ? this.slots[first].entry.updated : 0;
    const key = `${first}:${last}:${this.activeId}:${this.items.length}:${firstEntry}`;
    if (key === this.lastKey) return;
    this.lastKey = key;

    const frag = document.createDocumentFragment();
    for (let i = first; i < last; i++) {
      const sl = this.slots[i];
      if (sl.kind === 'day') {
        const div = document.createElement('div');
        div.className = 'strip-day';
        div.style.transform = `translateX(${sl.x}px)`;
        div.innerHTML = `<span>${esc(sl.label)}</span>`;
        frag.appendChild(div);
      } else {
        const el = card(sl.entry, sl.entry.id === this.activeId, this.thumb, true);
        el.style.transform = `translateX(${sl.x}px)`;
        frag.appendChild(el);
      }
    }
    inner.replaceChildren(frag);
    inner.classList.toggle('empty', !this.items.length);
  }

  scrollToStart() { this.scroller.scrollLeft = 0; }
  page(dir: 1 | -1) { this.scroller.scrollBy({ left: dir * this.scroller.clientWidth * 0.8, behavior: 'smooth' }); }
}

// ------------------------------------------------------------------ Gallery (A, B, C)

export interface GalleryActions {
  open(id: string): void;
  remove(id: string): void;
  reveal(id: string): void;
  close(): void;
  togglePin(id: string): void;
  setTags(id: string, tags: string[]): void;
  compare(beforeId: string, afterId: string): void;
}

type VirtualRow =
  | { kind: 'header'; y: number; h: number; group: GalleryGroup }
  | { kind: 'stack-bar'; y: number; h: number; stack: StackItem }
  | { kind: 'cards'; y: number; h: number; items: { item: GalleryItem; inStack?: boolean }[] };

const GROUP_OPTIONS: { id: GroupBy; label: string }[] = [
  { id: 'date', label: 'Date' },
  { id: 'app', label: 'App' },
  { id: 'window', label: 'Window' },
  { id: 'device', label: 'Machine' },
  { id: 'none', label: 'Flat' },
];

const SMART_VIEWS: { id: SmartFilter; label: string; ic: string }[] = [
  { id: 'all', label: 'All snaps', ic: 'gallery' },
  { id: 'pinned', label: 'Pinned', ic: 'star' },
  { id: 'annotated', label: 'Annotated', ic: 'marker' },
  { id: 'today', label: 'Today', ic: 'calendar' },
  { id: 'week', label: 'Last 7 days', ic: 'timer' },
  { id: 'image', label: 'Images', ic: 'image' },
  { id: 'video', label: 'Videos', ic: 'video' },
];

/** Full-window gallery with collapsible facet sidebar, grouped virtualized sections, and session stacks. */
export class Gallery {
  el: HTMLElement;
  private side: HTMLElement;
  private activeFiltersEl: HTMLElement;
  private grid: HTMLElement;
  private inner: HTMLElement;
  private tagMenu: HTMLElement;
  private all: Entry[] = [];
  private filtered: Entry[] = [];
  private groups: GalleryGroup[] = [];
  private rows: VirtualRow[] = [];
  private totalH = 0;

  private query: GalleryQuery = { q: '', smart: 'all', app: null, device: null, tag: null };
  private groupBy: GroupBy = loadPref<GroupBy>('groupBy', 'date');
  private stackSessions: boolean = loadPref<boolean>('stacks', true);
  private sidebarOpen: boolean = loadPref<boolean>('sidebar', true);
  private collapsedGroups = new Set<string>();
  private expandedStacks = new Set<string>();
  private knownTags: string[] = [];

  private raf = 0;
  private cols = 1;
  private cardW = 240;
  private rowH = 228;
  activeId = '';

  constructor(
    host: HTMLElement,
    private thumb: ThumbUrl,
    private actions: GalleryActions,
    platform: Platform,
  ) {
    this.el = document.createElement('section');
    this.el.className = `gallery${this.sidebarOpen ? '' : ' side-collapsed'}`;
    this.el.innerHTML = `
      <header class="gal-head">
        <button class="icon-btn${this.sidebarOpen ? ' on' : ''}" data-act="toggle-sidebar" title="Toggle sidebar">${icon('sidebar', 18)}</button>
        <h2>History</h2>
        <div class="search">${icon('search', 16)}<input type="search" placeholder="Search titles, apps, windows, notes, #tags…" aria-label="Search snaps"></div>
        <div class="gal-controls">
          <div class="seg gal-group" role="tablist" aria-label="Group by">
            ${GROUP_OPTIONS.map(g => `<button class="${g.id === this.groupBy ? 'on' : ''}" data-group="${g.id}" role="tab" aria-selected="${g.id === this.groupBy}">${g.label}</button>`).join('')}
          </div>
          <button class="pill-btn${this.stackSessions ? ' on' : ''}" data-act="toggle-stacks" title="Group rapid captures from the same app into stacks">${icon('stack', 14)}<span>Stacks</span></button>
        </div>
        <span class="count"></span>
        <button class="icon-btn" data-act="close" title="Back to editor (Esc)">${icon('close')}</button>
      </header>
      <div class="gal-body">
        <aside class="gal-side" aria-label="Filters"></aside>
        <div class="gal-main">
          <div class="gal-active-filters"></div>
          <div class="grid-scroll"><div class="grid-inner"></div><div class="empty-msg">No snaps match.</div></div>
        </div>
      </div>`;
    host.appendChild(this.el);

    this.tagMenu = document.createElement('div');
    this.tagMenu.className = 'menu tag-menu';
    document.body.appendChild(this.tagMenu);

    this.side = this.el.querySelector('.gal-side')!;
    this.activeFiltersEl = this.el.querySelector('.gal-active-filters')!;
    this.grid = this.el.querySelector('.grid-scroll')!;
    this.inner = this.el.querySelector('.grid-inner')!;

    const input = this.el.querySelector<HTMLInputElement>('.gal-head input')!;
    input.addEventListener('input', () => { this.query.q = input.value.trim(); this.apply(); });
    input.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        if (input.value) { input.value = ''; this.query.q = ''; this.apply(); }
        else actions.close();
        e.stopPropagation();
      }
    });

    this.el.querySelector('[data-act=toggle-sidebar]')!.addEventListener('click', e => {
      this.sidebarOpen = !this.sidebarOpen;
      storePref('sidebar', this.sidebarOpen);
      this.el.classList.toggle('side-collapsed', !this.sidebarOpen);
      (e.currentTarget as HTMLElement).classList.toggle('on', this.sidebarOpen);
      this.request(true);
    });

    this.el.querySelector('.gal-group')!.addEventListener('click', e => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-group]');
      if (!b) return;
      this.groupBy = b.dataset.group as GroupBy;
      storePref('groupBy', this.groupBy);
      this.el.querySelectorAll<HTMLButtonElement>('[data-group]').forEach(btn => {
        const on = btn === b;
        btn.classList.toggle('on', on);
        btn.setAttribute('aria-selected', String(on));
      });
      this.grid.scrollTop = 0;
      this.apply();
    });

    this.el.querySelector('[data-act=toggle-stacks]')!.addEventListener('click', e => {
      this.stackSessions = !this.stackSessions;
      storePref('stacks', this.stackSessions);
      (e.currentTarget as HTMLElement).classList.toggle('on', this.stackSessions);
      this.apply();
    });

    this.el.querySelector('[data-act=close]')!.addEventListener('click', () => actions.close());

    // Sidebar clicks
    this.side.addEventListener('click', e => {
      const b = (e.target as HTMLElement).closest<HTMLElement>('[data-smart],[data-app],[data-device],[data-tag]');
      if (!b) return;
      if (b.dataset.smart) {
        this.query.smart = b.dataset.smart as SmartFilter;
      } else if (b.dataset.app !== undefined) {
        this.query.app = this.query.app === b.dataset.app ? null : b.dataset.app;
      } else if (b.dataset.device !== undefined) {
        this.query.device = this.query.device === b.dataset.device ? null : b.dataset.device;
      } else if (b.dataset.tag !== undefined) {
        this.query.tag = this.query.tag === b.dataset.tag ? null : b.dataset.tag;
      }
      this.grid.scrollTop = 0;
      this.apply();
    });

    // Active filter pill removals
    this.activeFiltersEl.addEventListener('click', e => {
      const b = (e.target as HTMLElement).closest<HTMLElement>('[data-clear]');
      if (!b) return;
      const k = b.dataset.clear!;
      if (k === 'all') {
        this.query = { q: '', smart: 'all', app: null, device: null, tag: null };
        input.value = '';
      } else if (k === 'smart') this.query.smart = 'all';
      else if (k === 'app') this.query.app = null;
      else if (k === 'device') this.query.device = null;
      else if (k === 'tag') this.query.tag = null;
      else if (k === 'q') { this.query.q = ''; input.value = ''; }
      this.grid.scrollTop = 0;
      this.apply();
    });

    this.grid.addEventListener('scroll', () => this.request(), { passive: true });
    new ResizeObserver(() => this.request(true)).observe(this.grid);

    // Grid interactions (group headers, stack cards, stack banners, snap cards)
    this.inner.addEventListener('click', e => {
      const t = e.target as HTMLElement;

      const hdr = t.closest<HTMLElement>('.gal-group-hdr');
      if (hdr?.dataset.gkey) {
        const k = hdr.dataset.gkey;
        if (this.collapsedGroups.has(k)) this.collapsedGroups.delete(k);
        else this.collapsedGroups.add(k);
        this.rebuildLayout();
        this.request(true);
        return;
      }

      const cmpBtn = t.closest<HTMLElement>('[data-act=compare-stack]');
      if (cmpBtn?.dataset.before && cmpBtn.dataset.after) {
        e.stopPropagation();
        actions.compare(cmpBtn.dataset.before, cmpBtn.dataset.after);
        return;
      }

      const collapseBtn = t.closest<HTMLElement>('[data-act=collapse-stack]');
      if (collapseBtn?.dataset.stack) {
        this.expandedStacks.delete(collapseBtn.dataset.stack);
        this.rebuildLayout();
        this.request(true);
        return;
      }

      const sc = t.closest<HTMLElement>('.stack-card');
      if (sc?.dataset.stack) {
        this.expandedStacks.add(sc.dataset.stack);
        this.rebuildLayout();
        this.request(true);
        return;
      }

      const c = t.closest<HTMLElement>('.snap-card');
      if (!c?.dataset.id) return;
      const act = t.closest<HTMLElement>('[data-act]')?.dataset.act;
      if (act === 'delete') actions.remove(c.dataset.id);
      else if (act === 'reveal') actions.reveal(c.dataset.id);
      else if (act === 'pin') actions.togglePin(c.dataset.id);
      else if (act === 'tag') this.openTagPopover(c.dataset.id, t.closest<HTMLElement>('[data-act=tag]')!);
      else actions.open(c.dataset.id);
    });

    if (!platform.native) this.el.classList.add('web');
  }

  focusSearch() { (this.el.querySelector('.gal-head input') as HTMLInputElement).focus(); }

  set(items: Entry[]) {
    this.all = items;
    this.apply();
  }

  private renderSidebar() {
    const f = computeFacets(this.all);
    this.knownTags = f.tags.map(t => t.key);

    // Auto-clear stale filters if the selected app/device/tag no longer exists
    if (this.query.app && !f.apps.some(a => a.key === this.query.app)) this.query.app = null;
    if (this.query.device && !f.devices.some(d => d.key === this.query.device)) this.query.device = null;
    if (this.query.tag && !f.tags.some(t => t.key === this.query.tag)) this.query.tag = null;

    const smartHtml = SMART_VIEWS.map(v =>
      `<button class="facet-item${this.query.smart === v.id ? ' on' : ''}" data-smart="${v.id}">` +
        `${icon(v.ic, 15)}<span class="flabel">${v.label}</span><span class="fcount">${f.smart[v.id]}</span>` +
      `</button>`,
    ).join('');

    const appsHtml = f.apps.length
      ? `<div class="facet-sec"><h4>Apps</h4>${f.apps.slice(0, 15).map(a =>
          `<button class="facet-item${this.query.app === a.key ? ' on' : ''}" data-app="${esc(a.key)}" title="${esc(a.label)}">` +
            `${icon('window', 14)}<span class="flabel">${esc(a.label)}</span><span class="fcount">${a.count}</span>` +
          `</button>`,
        ).join('')}</div>`
      : '';

    const showDevices = f.devices.length > 1 || this.query.device !== null;
    const devicesHtml = showDevices
      ? `<div class="facet-sec"><h4>Machines</h4>${f.devices.map(d =>
          `<button class="facet-item${this.query.device === d.key ? ' on' : ''}" data-device="${esc(d.key)}" title="${esc(d.label)}">` +
            `${icon('monitor', 14)}<span class="flabel">${esc(d.label)}</span><span class="fcount">${d.count}</span>` +
          `</button>`,
        ).join('')}</div>`
      : '';

    const tagsHtml = f.tags.length
      ? `<div class="facet-sec"><h4>Tags</h4>${f.tags.map(t =>
          `<button class="facet-item${this.query.tag === t.key ? ' on' : ''}" data-tag="${esc(t.key)}">` +
            `${icon('tag', 13)}<span class="flabel">#${esc(t.label)}</span><span class="fcount">${t.count}</span>` +
          `</button>`,
        ).join('')}</div>`
      : '';

    this.side.innerHTML = `<div class="facet-sec"><h4>Library</h4>${smartHtml}</div>${appsHtml}${devicesHtml}${tagsHtml}`;
  }

  private renderActiveFilters() {
    const pills: string[] = [];
    if (this.query.smart !== 'all') {
      const label = SMART_VIEWS.find(v => v.id === this.query.smart)?.label ?? this.query.smart;
      pills.push(`<button class="af-pill" data-clear="smart">${esc(label)} ${icon('close', 11)}</button>`);
    }
    if (this.query.app) {
      pills.push(`<button class="af-pill" data-clear="app">App: ${esc(this.query.app)} ${icon('close', 11)}</button>`);
    }
    if (this.query.device) {
      pills.push(`<button class="af-pill" data-clear="device">Machine: ${esc(this.query.device)} ${icon('close', 11)}</button>`);
    }
    if (this.query.tag) {
      pills.push(`<button class="af-pill" data-clear="tag">#${esc(this.query.tag)} ${icon('close', 11)}</button>`);
    }
    if (this.query.q) {
      pills.push(`<button class="af-pill" data-clear="q">“${esc(this.query.q)}” ${icon('close', 11)}</button>`);
    }
    if (pills.length) {
      this.activeFiltersEl.innerHTML = `${pills.join('')}<button class="af-clear" data-clear="all">Clear all</button>`;
      this.activeFiltersEl.classList.add('show');
    } else {
      this.activeFiltersEl.innerHTML = '';
      this.activeFiltersEl.classList.remove('show');
    }
  }

  private apply() {
    this.renderSidebar();
    this.renderActiveFilters();
    this.filtered = this.all.filter(e => matchesQuery(e, this.query));
    this.el.querySelector('.count')!.textContent = `${this.filtered.length} of ${this.all.length}`;
    this.el.classList.toggle('none', !this.filtered.length);
    this.rebuildLayout();
    this.request(true);
  }

  private rebuildLayout() {
    this.groups = buildGroups(
      this.filtered,
      this.groupBy,
      this.collapsedGroups,
      this.expandedStacks,
      this.stackSessions,
    );
    this.computeRows();
  }

  private computeRows() {
    const width = Math.max(200, this.grid.clientWidth - 32);
    this.cols = Math.max(1, Math.floor((width + 16) / (220 + 16)));
    this.cardW = (width - (this.cols - 1) * 16) / this.cols;
    this.rowH = Math.round(this.cardW * 0.60) + 74;

    const rows: VirtualRow[] = [];
    let y = 4;
    const showHeaders = this.groupBy !== 'none';

    for (const group of this.groups) {
      if (showHeaders) {
        rows.push({ kind: 'header', y, h: 40, group });
        y += 40;
      }
      if (group.collapsed) continue;

      let buf: { item: GalleryItem; inStack?: boolean }[] = [];
      const flushBuf = () => {
        for (let i = 0; i < buf.length; i += this.cols) {
          rows.push({ kind: 'cards', y, h: this.rowH, items: buf.slice(i, i + this.cols) });
          y += this.rowH;
        }
        buf = [];
      };

      for (const item of group.items) {
        if (item.type === 'stack' && item.expanded) {
          flushBuf();
          rows.push({ kind: 'stack-bar', y, h: 36, stack: item });
          y += 36;
          const expandedItems = item.entries.map(entry => ({
            item: { type: 'single' as const, entry },
            inStack: true,
          }));
          for (let i = 0; i < expandedItems.length; i += this.cols) {
            rows.push({ kind: 'cards', y, h: this.rowH, items: expandedItems.slice(i, i + this.cols) });
            y += this.rowH;
          }
        } else {
          buf.push({ item });
        }
      }
      flushBuf();
      if (showHeaders) y += 6;
    }

    this.rows = rows;
    this.totalH = y + 16;
  }

  private openTagPopover(id: string, anchor: HTMLElement) {
    const entry = this.all.find(e => e.id === id);
    if (!entry) return;
    let current = normalizeTags(entry.tags);

    const renderMenu = () => {
      const suggestions = this.knownTags.filter(t => !current.includes(t)).slice(0, 8);
      this.tagMenu.innerHTML =
        `<div class="menu-label">Tags</div>` +
        `<div class="tag-pills">${
          current.length
            ? current.map(t => `<button class="tag-pill" data-rm="${esc(t)}">#${esc(t)} ${icon('close', 11)}</button>`).join('')
            : '<span class="muted small">No tags yet</span>'
        }</div>` +
        `<div class="tag-add"><input type="text" placeholder="Add tag… (Enter)" aria-label="Add tag"></div>` +
        (suggestions.length
          ? `<div class="menu-label">Existing</div><div class="tag-sugs">${suggestions.map(t => `<button class="tag-sug" data-add="${esc(t)}">#${esc(t)}</button>`).join('')}</div>`
          : '');
      const inp = this.tagMenu.querySelector<HTMLInputElement>('input')!;
      inp.focus();
      inp.onkeydown = e => {
        e.stopPropagation();
        if (e.key === 'Enter' || e.key === ',') {
          e.preventDefault();
          const next = normalizeTags([...current, ...inp.value.split(/[,\s]+/)]);
          if (next.length !== current.length) {
            current = next;
            this.actions.setTags(id, current);
            renderMenu();
          } else {
            inp.value = '';
          }
        } else if (e.key === 'Escape') {
          closePop();
        }
      };
    };

    const closePop = popup(this.tagMenu, anchor);
    this.tagMenu.onclick = e => {
      const b = (e.target as HTMLElement).closest<HTMLElement>('[data-rm],[data-add]');
      if (!b) return;
      if (b.dataset.rm) {
        current = current.filter(t => t !== b.dataset.rm);
        this.actions.setTags(id, current);
        renderMenu();
      } else if (b.dataset.add) {
        current = normalizeTags([...current, b.dataset.add]);
        this.actions.setTags(id, current);
        renderMenu();
      }
    };
    renderMenu();
  }

  private lastKey = '';
  private lastWidth = 0;

  private request(force = false) {
    if (force) this.lastKey = '';
    if (!this.raf) this.raf = requestAnimationFrame(() => { this.raf = 0; this.render(); });
  }

  private render() {
    const g = this.grid;
    if (g.clientWidth !== this.lastWidth) {
      this.lastWidth = g.clientWidth;
      this.computeRows();
    }
    this.inner.style.height = `${this.totalH}px`;

    const minY = g.scrollTop - this.rowH * 2;
    const maxY = g.scrollTop + g.clientHeight + this.rowH * 2;

    // Binary search for first visible row
    let lo = 0, hi = this.rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.rows[mid].y + this.rows[mid].h < minY) lo = mid + 1;
      else hi = mid;
    }
    const r0 = lo;
    let r1 = r0;
    while (r1 < this.rows.length && this.rows[r1].y <= maxY) r1++;

    const key = `${r0}:${r1}:${this.cols}:${Math.round(this.cardW)}:${this.rows.length}:${this.totalH}:${this.activeId}:${this.filtered[0]?.updated ?? 0}`;
    if (key === this.lastKey) return;
    this.lastKey = key;

    const frag = document.createDocumentFragment();
    for (let i = r0; i < r1; i++) {
      const row = this.rows[i];
      if (row.kind === 'header') {
        const hdr = document.createElement('button');
        hdr.className = `gal-group-hdr${row.group.collapsed ? ' collapsed' : ''}`;
        hdr.dataset.gkey = row.group.key;
        hdr.style.transform = `translateY(${row.y}px)`;
        hdr.innerHTML =
          `${icon(row.group.collapsed ? 'chevronRight' : 'chevronDown', 15)}` +
          `<span class="glabel">${esc(row.group.label)}</span>` +
          `<span class="gcount">${row.group.totalEntries}</span>`;
        frag.appendChild(hdr);
      } else if (row.kind === 'stack-bar') {
        const st = row.stack;
        const imgEntries = st.entries.filter(e => e.kind === 'image');
        const bar = document.createElement('div');
        bar.className = 'stack-bar';
        bar.style.transform = `translateY(${row.y}px)`;
        bar.innerHTML =
          `${icon('stack', 14)}<b>${esc(st.label)}</b>` +
          `<span class="muted">${st.entries.length} snaps · ${esc(formatTimeSpan(st.start, st.end))}</span>` +
          `<span class="stack-bar-actions">` +
            (imgEntries.length >= 2
              ? `<button class="pill-btn" data-act="compare-stack" data-before="${esc(imgEntries[1].id)}" data-after="${esc(imgEntries[0].id)}">${icon('compare', 13)} Compare</button>`
              : '') +
            `<button class="pill-btn" data-act="collapse-stack" data-stack="${esc(st.id)}">Collapse</button>` +
          `</span>`;
        frag.appendChild(bar);
      } else {
        for (let c = 0; c < row.items.length; c++) {
          const { item, inStack } = row.items[c];
          const el = item.type === 'stack'
            ? stackCard(item, this.activeId, this.thumb)
            : card(item.entry, item.entry.id === this.activeId, this.thumb, false, !!inStack);
          el.style.width = `${this.cardW}px`;
          el.style.height = `${this.rowH - 16}px`;
          el.style.transform = `translate(${c * (this.cardW + 16)}px, ${row.y}px)`;
          frag.appendChild(el);
        }
      }
    }
    this.inner.replaceChildren(frag);
  }
}
