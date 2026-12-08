// Pure gallery & history organization logic: filtering, facet counting,
// grouping (Date / App / Window / Device / Flat), and session burst stacking.
// Kept DOM-free so it is fast, predictable, and straightforward to test.

import type { Entry } from '../platform';

export type GroupBy = 'date' | 'app' | 'window' | 'device' | 'none';
export type SmartFilter = 'all' | 'pinned' | 'annotated' | 'today' | 'week' | 'image' | 'video';

export interface GalleryQuery {
  q: string;
  smart: SmartFilter;
  app: string | null;
  device: string | null;
  tag: string | null;
}

export interface FacetItem {
  key: string;
  label: string;
  count: number;
}

export interface Facets {
  smart: Record<SmartFilter, number>;
  apps: FacetItem[];
  devices: FacetItem[];
  tags: FacetItem[];
}

export interface SingleItem {
  type: 'single';
  entry: Entry;
}

export interface StackItem {
  type: 'stack';
  id: string;
  label: string;
  app?: string;
  entries: Entry[];
  start: number;
  end: number;
  expanded: boolean;
}

export type GalleryItem = SingleItem | StackItem;

export interface GalleryGroup {
  key: string;
  label: string;
  totalEntries: number;
  collapsed: boolean;
  items: GalleryItem[];
}

export const UNATTRIBUTED_KEY = '__none__';

/** Max gap between consecutive snaps from the same app to form a session stack. */
export const SESSION_GAP_MS = 20 * 60 * 1000;
/** Tighter gap when app metadata is absent (legacy / pasted snaps). */
export const UNATTRIBUTED_SESSION_GAP_MS = 3 * 60 * 1000;

export function normalizeTags(tags: Iterable<string> | undefined): string[] {
  if (!tags) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const t = raw.trim().replace(/^#+/, '').toLowerCase().slice(0, 32);
    if (t && !seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  }
  return out;
}

export function isAnnotated(e: Entry): boolean {
  return e.markers > 0 || e.text.trim().length > 0;
}

/** Generate a clean default title when app/window metadata is available. */
export function defaultCaptureTitle(app?: string, windowTitle?: string, now = new Date()): string {
  const cleanApp = app?.trim() || '';
  let cleanWin = windowTitle?.trim() || '';
  if (cleanApp && cleanWin) {
    // Strip trailing " - AppName" or " — AppName" if the window title already ends with the app name.
    const sepRe = new RegExp(`\\s[-—–|·]\\s${escapeRe(cleanApp)}$`, 'i');
    cleanWin = cleanWin.replace(sepRe, '').trim();
    if (cleanWin && cleanWin.toLowerCase() !== cleanApp.toLowerCase()) {
      return truncate(`${cleanApp} — ${cleanWin}`, 72);
    }
    return truncate(cleanApp, 72);
  }
  if (cleanWin) return truncate(cleanWin, 72);
  if (cleanApp) return truncate(cleanApp, 72);
  return `Snap ${now.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}, ${now.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

/** Normalize a window title for the "Group by Window" view. */
export function normalizeWindowGroup(e: Entry): string {
  const raw = e.windowTitle?.trim() || '';
  if (!raw) return e.app?.trim() || 'Other';
  const app = e.app?.trim() || '';
  let cleaned = raw;
  if (app) {
    cleaned = cleaned.replace(new RegExp(`\\s[-—–|·]\\s${escapeRe(app)}$`, 'i'), '').trim();
  }
  // Drop leading unread-count markers like "(3) Inbox"
  cleaned = cleaned.replace(/^\(\d+\+?\)\s+/, '').trim();
  return truncate(cleaned || app || 'Other', 56);
}

export function matchesSmart(e: Entry, smart: SmartFilter, now = Date.now()): boolean {
  switch (smart) {
    case 'all': return true;
    case 'pinned': return !!e.pinned;
    case 'annotated': return isAnnotated(e);
    case 'image': return e.kind === 'image';
    case 'video': return e.kind === 'video';
    case 'today': return new Date(e.created).toDateString() === new Date(now).toDateString();
    case 'week': return now - e.created <= 7 * 864e5;
  }
}

export function matchesText(e: Entry, q: string): boolean {
  if (!q) return true;
  const hay = [
    e.title,
    e.text,
    e.app ?? '',
    e.windowTitle ?? '',
    e.device ?? '',
    (e.tags ?? []).map(t => `#${t} ${t}`).join(' '),
    new Date(e.created).toLocaleString(),
  ].join('\n').toLowerCase();
  return q.toLowerCase().split(/\s+/).filter(Boolean).every(t => hay.includes(t));
}

export function matchesQuery(e: Entry, query: GalleryQuery, now = Date.now()): boolean {
  if (!matchesSmart(e, query.smart, now)) return false;
  if (query.app !== null) {
    const k = e.app?.trim() || UNATTRIBUTED_KEY;
    if (k !== query.app) return false;
  }
  if (query.device !== null) {
    const k = e.device?.trim() || UNATTRIBUTED_KEY;
    if (k !== query.device) return false;
  }
  if (query.tag !== null) {
    if (!(e.tags ?? []).includes(query.tag)) return false;
  }
  return matchesText(e, query.q);
}

/** Backwards-compatible helper used by the history strip search. */
export function matches(e: Entry, q: string, filter: SmartFilter = 'all'): boolean {
  return matchesSmart(e, filter) && matchesText(e, q);
}

export function computeFacets(entries: Entry[], now = Date.now()): Facets {
  const smart: Record<SmartFilter, number> = {
    all: entries.length,
    pinned: 0,
    annotated: 0,
    today: 0,
    week: 0,
    image: 0,
    video: 0,
  };
  const todayStr = new Date(now).toDateString();
  const appMap = new Map<string, number>();
  const devMap = new Map<string, number>();
  const tagMap = new Map<string, number>();

  for (const e of entries) {
    if (e.pinned) smart.pinned++;
    if (isAnnotated(e)) smart.annotated++;
    if (new Date(e.created).toDateString() === todayStr) smart.today++;
    if (now - e.created <= 7 * 864e5) smart.week++;
    if (e.kind === 'video') smart.video++; else smart.image++;

    const app = e.app?.trim();
    if (app) appMap.set(app, (appMap.get(app) ?? 0) + 1);

    const dev = e.device?.trim();
    if (dev) devMap.set(dev, (devMap.get(dev) ?? 0) + 1);

    for (const t of e.tags ?? []) {
      tagMap.set(t, (tagMap.get(t) ?? 0) + 1);
    }
  }

  const toSorted = (m: Map<string, number>): FacetItem[] =>
    [...m.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([key, count]) => ({ key, label: key, count }));

  return {
    smart,
    apps: toSorted(appMap),
    devices: toSorted(devMap),
    tags: toSorted(tagMap),
  };
}

export function dateBucket(ms: number, nowMs = Date.now()): { key: string; label: string } {
  const d = new Date(ms);
  const now = new Date(nowMs);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfYesterday = startOfToday - 864e5;
  const startOfWeek = startOfToday - 6 * 864e5;
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1).getTime();

  if (ms >= startOfToday) return { key: 'date:today', label: 'Today' };
  if (ms >= startOfYesterday) return { key: 'date:yesterday', label: 'Yesterday' };
  if (ms >= startOfWeek) return { key: 'date:week', label: 'Last 7 days' };
  if (ms >= startOfMonth) return { key: 'date:month', label: 'Earlier this month' };

  const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  const label = d.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  return { key: `date:${ym}`, label };
}

/** Short day label for dividers in the horizontal history strip. */
export function stripDayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

export function stripDayLabel(ms: number, nowMs = Date.now()): string {
  const d = new Date(ms);
  const now = new Date(nowMs);
  if (d.toDateString() === now.toDateString()) return 'Today';
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'Yest.';
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/**
 * Collapse consecutive burst captures from the same app within SESSION_GAP_MS
 * into a visual StackItem. Entries must already be ordered newest-first.
 */
export function buildStacks(
  entries: Entry[],
  expandedStacks: ReadonlySet<string>,
  enabled: boolean,
): GalleryItem[] {
  if (!enabled || entries.length < 2) {
    return entries.map(entry => ({ type: 'single', entry }));
  }
  const out: GalleryItem[] = [];
  let i = 0;
  while (i < entries.length) {
    const run: Entry[] = [entries[i]];
    const app0 = entries[i].app?.trim() || '';
    const gapLimit = app0 ? SESSION_GAP_MS : UNATTRIBUTED_SESSION_GAP_MS;
    let j = i + 1;
    while (j < entries.length) {
      const prev = run[run.length - 1];
      const next = entries[j];
      const nextApp = next.app?.trim() || '';
      const sameApp = nextApp === app0;
      const gap = Math.abs(prev.created - next.created);
      if (sameApp && gap <= gapLimit) {
        run.push(next);
        j++;
      } else {
        break;
      }
    }
    if (run.length >= 2) {
      const id = `stack:${run[0].id}:${run[run.length - 1].id}`;
      const label = app0 || 'Capture burst';
      out.push({
        type: 'stack',
        id,
        label,
        app: app0 || undefined,
        entries: run,
        start: run[run.length - 1].created,
        end: run[0].created,
        expanded: expandedStacks.has(id),
      });
    } else {
      out.push({ type: 'single', entry: run[0] });
    }
    i = j;
  }
  return out;
}

export function buildGroups(
  entries: Entry[],
  groupBy: GroupBy,
  collapsedGroups: ReadonlySet<string>,
  expandedStacks: ReadonlySet<string>,
  stackSessions: boolean,
  nowMs = Date.now(),
): GalleryGroup[] {
  if (groupBy === 'none') {
    return [{
      key: 'all',
      label: '',
      totalEntries: entries.length,
      collapsed: false,
      items: buildStacks(entries, expandedStacks, stackSessions),
    }];
  }

  const buckets = new Map<string, { key: string; label: string; entries: Entry[] }>();
  for (const e of entries) {
    let key: string;
    let label: string;
    if (groupBy === 'date') {
      ({ key, label } = dateBucket(e.created, nowMs));
    } else if (groupBy === 'app') {
      const a = e.app?.trim() || '';
      key = a ? `app:${a}` : `app:${UNATTRIBUTED_KEY}`;
      label = a || 'Other / Unknown app';
    } else if (groupBy === 'window') {
      const w = normalizeWindowGroup(e);
      key = `win:${w}`;
      label = w;
    } else {
      const d = e.device?.trim() || '';
      key = d ? `dev:${d}` : `dev:${UNATTRIBUTED_KEY}`;
      label = d || 'Unknown machine';
    }
    let b = buckets.get(key);
    if (!b) {
      b = { key, label, entries: [] };
      buckets.set(key, b);
    }
    b.entries.push(e);
  }

  const list = [...buckets.values()];
  // Date buckets preserve chronological insertion order (entries are newest-first);
  // App / Window / Device sort by count descending, pushing "Other/Unknown" to the bottom.
  if (groupBy !== 'date') {
    list.sort((a, b) => {
      const aUnk = a.key.endsWith(UNATTRIBUTED_KEY) || a.label === 'Other';
      const bUnk = b.key.endsWith(UNATTRIBUTED_KEY) || b.label === 'Other';
      if (aUnk !== bUnk) return aUnk ? 1 : -1;
      return b.entries.length - a.entries.length || a.label.localeCompare(b.label);
    });
  }

  return list.map(b => {
    const collapsed = collapsedGroups.has(b.key);
    return {
      key: b.key,
      label: b.label,
      totalEntries: b.entries.length,
      collapsed,
      items: collapsed ? [] : buildStacks(b.entries, expandedStacks, stackSessions),
    };
  });
}

/** Format a compact time span for a session stack (e.g. "14:10–14:16"). */
export function formatTimeSpan(startMs: number, endMs: number): string {
  const fmt = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  const a = fmt(startMs);
  const b = fmt(endMs);
  return a === b ? a : `${a} – ${b}`;
}
