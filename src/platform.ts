// Backend abstraction: the Tauri (native) implementation, plus a browser
// fallback (IndexedDB + getDisplayMedia) used for UI development and as a
// starting point for a web build.

import type { Doc } from './editor/doc';

export interface Entry {
  id: string;
  title: string;
  created: number;
  updated: number;
  width: number;
  height: number;
  kind: 'image' | 'video';
  markers: number;
  text: string;
  app?: string;
  windowTitle?: string;
  device?: string;
  pinned?: boolean;
  tags?: string[];
}

export interface Settings {
  libraryDir?: string | null;
  deviceName?: string | null;
  hotkey: string;
  autoCopy: boolean;
  closeToTray: boolean;
  winShiftS?: boolean;
  startWithOs?: boolean;
  openEditor?: boolean;
  defaultMode: CaptureMode;
}

export interface LibraryInfo {
  dir: string;
  defaultDir: string;
  cloud: { name: string; path: string }[];
  settings: Settings;
  deviceName: string;
  detectedDeviceName: string;
}

export type CaptureMode = 'rect' | 'window' | 'free' | 'full';

export interface CaptureDone {
  noteId: string;
  imageId: string;
  width: number;
  height: number;
  append: boolean;
  app?: string;
  windowTitle?: string;
  device?: string;
}

export interface RawImage { width: number; height: number; data: Uint8ClampedArray }

export interface Platform {
  native: boolean;
  fileUrl(noteId: string, name: string, version?: number): string | Promise<string>;
  listNotes(): Promise<Entry[]>;
  loadNote(id: string): Promise<Doc | null>;
  saveNote(doc: Doc, meta: Entry): Promise<void>;
  writeNoteFile(noteId: string, name: string, bytes: Uint8Array): Promise<void>;
  deleteNote(id: string): Promise<void>;
  revealNote(id: string): Promise<void>;
  startCapture(mode: CaptureMode, delayMs: number, target: { noteId: string; append: boolean }): Promise<void>;
  takeCapture(): Promise<RawImage>;
  onCaptureDone(cb: (d: CaptureDone) => void): void;
  onHotkey(cb: () => void): void;
  copyImage(c: HTMLCanvasElement): Promise<void>;
  copyText(text: string, html: string): Promise<void>;
  /** Shows a save dialog, then asks `encode` for the bytes in the chosen format (by extension). */
  /** kind 'video' offers MP4 and WebM, 'video-webm' only WebM (MP4 can't be encoded here). */
  saveAs(defaultName: string, kind: 'image' | 'video' | 'video-webm', encode: (ext: string) => Promise<Uint8Array | null>): Promise<boolean>;
  libraryInfo(): Promise<LibraryInfo>;
  setLibraryDir(path: string, migrate: boolean): Promise<Entry[]>;
  pickFolder(): Promise<string | null>;
  setSettings(s: Settings): Promise<void>;
  /** Open a page of this project's GitHub repo in the browser. */
  openRepoPage(url: string): Promise<void>;
  /** True when the OS launched SnapNote at login (stay in the tray). */
  launchedHidden(): Promise<boolean>;
  win: {
    minimize(): void; toggleMaximize(): void; close(): void; show(): void; startDrag(): void;
    setRefMode(enabled: boolean, alwaysOnTop: boolean): Promise<void>;
    setAlwaysOnTop(on: boolean): Promise<void>;
    setOpacity(opacity: number): Promise<void>;
    setGhostMode(on: boolean): Promise<void>;
    moveBy(dx: number, dy: number): Promise<void>;
    onGhostChange(cb: (on: boolean) => void): void;
  };
}

export function canvasBytes(c: HTMLCanvasElement, type = 'image/png', quality?: number): Promise<Uint8Array> {
  return new Promise((res, rej) =>
    c.toBlob(async b => (b ? res(new Uint8Array(await b.arrayBuffer())) : rej(new Error('encode failed'))), type, quality),
  );
}

// ---------------------------------------------------------------- Tauri
async function tauriPlatform(): Promise<Platform> {
  const core = await import('@tauri-apps/api/core');
  const ev = await import('@tauri-apps/api/event');
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  const { invoke, convertFileSrc } = core;
  const w = getCurrentWindow();
  let info = await invoke<LibraryInfo>('library_info');
  const sep = () => (info.dir.includes('\\') ? '\\' : '/');
  const path = (...p: string[]) => [info.dir, ...p].join(sep());

  return {
    native: true,
    fileUrl: (note, name, v) => convertFileSrc(path('notes', note, name)) + (v ? `?v=${v}` : ''),
    listNotes: () => invoke('list_notes'),
    async loadNote(id) {
      try { return JSON.parse(await invoke<string>('load_note', { id })); } catch { return null; }
    },
    saveNote: (doc, meta) => invoke('save_note', { id: doc.id, json: JSON.stringify({ ...doc, meta }), meta }),
    writeNoteFile: (note, name, bytes) => invoke('write_note_file', bytes, { headers: { 'x-note': note, 'x-name': name } }),
    deleteNote: id => invoke('delete_note', { id }),
    revealNote: id => invoke('reveal_note', { id }),
    startCapture: (mode, delayMs, target) => invoke('start_capture', { mode, delayMs, target }),
    async takeCapture() {
      const buf = await invoke<ArrayBuffer>('take_capture');
      const dv = new DataView(buf);
      const width = dv.getUint32(0, true), height = dv.getUint32(4, true);
      return { width, height, data: new Uint8ClampedArray(buf, 8, width * height * 4) };
    },
    onCaptureDone: cb => void ev.listen<CaptureDone>('capture-done', e => cb(e.payload)),
    onHotkey: cb => void ev.listen('hotkey-capture', () => cb()),
    async copyImage(c) {
      const data = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
      await invoke('clipboard_image', new Uint8Array(data.buffer, data.byteOffset, data.byteLength), {
        headers: { 'x-width': String(c.width), 'x-height': String(c.height) },
      });
    },
    copyText: (text, html) => invoke('clipboard_text', { text, html }),
    async saveAs(defaultName, kind, encode) {
      const p = await invoke<string | null>('save_as_dialog', { defaultName, kind });
      if (!p) return false;
      const data = await encode((p.split('.').pop() || '').toLowerCase());
      if (!data) return false;
      await invoke('write_export', data, { headers: { 'x-path': encodeURIComponent(p) } });
      return true;
    },
    async libraryInfo() { info = await invoke<LibraryInfo>('library_info'); return info; },
    async setLibraryDir(p, migrate) {
      const entries = await invoke<Entry[]>('set_library_dir', { path: p, migrate });
      info = await invoke<LibraryInfo>('library_info');
      return entries;
    },
    pickFolder: () => invoke('pick_folder'),
    setSettings: settings => invoke('set_settings', { settings }),
    launchedHidden: () => invoke('launched_hidden'),
    openRepoPage: url => invoke('open_release_page', { url }),
    win: {
      minimize: () => void w.minimize(),
      toggleMaximize: () => void w.toggleMaximize(),
      close: () => void invoke('close_main'),
      show: () => { void w.show(); void w.setFocus(); },
      startDrag: () => void w.startDragging(),
      setRefMode: (enabled, alwaysOnTop) => invoke('set_ref_mode', { enabled, alwaysOnTop }),
      setAlwaysOnTop: on => invoke('set_always_on_top', { on }),
      setOpacity: opacity => invoke('set_window_opacity', { opacity }),
      setGhostMode: on => invoke('set_ghost_mode', { on }),
      moveBy: (dx, dy) => invoke('move_window_by', { dx, dy }),
      onGhostChange: cb => void ev.listen<boolean>('ghost-mode-changed', e => cb(e.payload)),
    },
  };
}

// ---------------------------------------------------------------- Browser
function idb(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open('snapnote', 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore('notes');
      r.result.createObjectStore('files');
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
function tx<T>(db: IDBDatabase, store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((res, rej) => {
    const req = fn(db.transaction(store, mode).objectStore(store));
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  });
}

async function browserPlatform(): Promise<Platform> {
  const db = await idb();
  const urls = new Map<string, string>();
  let captureCb: (d: CaptureDone) => void = () => {};
  let last: RawImage | null = null;
  const settings: Settings = { hotkey: '', autoCopy: false, closeToTray: false, defaultMode: 'rect' };

  return {
    native: false,
    async fileUrl(note, name, v) {
      const key = `${note}/${name}`;
      const cacheKey = `${key}?${v ?? ''}`;
      const hit = urls.get(cacheKey);
      if (hit) return hit;
      const blob = await tx<Blob | undefined>(db, 'files', 'readonly', s => s.get(key));
      if (!blob) return '';
      const u = URL.createObjectURL(blob);
      urls.set(cacheKey, u);
      return u;
    },
    async listNotes() {
      const all = await tx<any[]>(db, 'notes', 'readonly', s => s.getAll());
      return all.map(n => n.meta as Entry).sort((a, b) => b.created - a.created);
    },
    async loadNote(id) {
      return (await tx<any>(db, 'notes', 'readonly', s => s.get(id))) ?? null;
    },
    async saveNote(doc, meta) { await tx(db, 'notes', 'readwrite', s => s.put({ ...doc, meta }, doc.id)); },
    async writeNoteFile(note, name, bytes) {
      const type = name.endsWith('.png') ? 'image/png' : name.endsWith('.jpg') ? 'image/jpeg' : 'video/webm';
      await tx(db, 'files', 'readwrite', s => s.put(new Blob([bytes as BlobPart], { type }), `${note}/${name}`));
    },
    async deleteNote(id) {
      await tx(db, 'notes', 'readwrite', s => s.delete(id));
      await tx(db, 'files', 'readwrite', s => s.delete(IDBKeyRange.bound(`${id}/`, `${id}/￿`)));
    },
    async revealNote() {},
    async startCapture(_mode, delayMs, target) {
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      if (delayMs) await new Promise(r => setTimeout(r, delayMs));
      const v = document.createElement('video');
      v.srcObject = stream;
      v.muted = true;
      await v.play();
      await new Promise(r => requestAnimationFrame(r));
      const c = document.createElement('canvas');
      c.width = v.videoWidth; c.height = v.videoHeight;
      const ctx = c.getContext('2d')!;
      ctx.drawImage(v, 0, 0);
      stream.getTracks().forEach(t => t.stop());
      const id = await this.injectCapture(c, target);
      void id;
    },
    async takeCapture() {
      if (!last) throw new Error('no capture');
      const l = last; last = null; return l;
    },
    onCaptureDone: cb => { captureCb = cb; },
    onHotkey: () => {},
    async copyImage(c) {
      const blob = await new Promise<Blob>(r => c.toBlob(b => r(b!), 'image/png'));
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    },
    async copyText(text, html) {
      await navigator.clipboard.write([new ClipboardItem({
        'text/plain': new Blob([text], { type: 'text/plain' }),
        'text/html': new Blob([html], { type: 'text/html' }),
      })]);
    },
    async saveAs(defaultName, _kind, encode) {
      const data = await encode((defaultName.split('.').pop() || '').toLowerCase());
      if (!data) return false;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([data as BlobPart]));
      a.download = defaultName;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      return true;
    },
    async libraryInfo() {
      const detected = 'Browser';
      return {
        dir: 'Browser storage (IndexedDB)',
        defaultDir: '',
        cloud: [],
        settings,
        deviceName: settings.deviceName?.trim() || detected,
        detectedDeviceName: detected,
      };
    },
    async setLibraryDir() { return this.listNotes(); },
    async pickFolder() { return null; },
    async setSettings(s) { Object.assign(settings, s); },
    async launchedHidden() { return false; },
    async openRepoPage(url) { window.open(url, '_blank'); },
    win: {
      minimize() {}, toggleMaximize() {}, close() {}, show() {}, startDrag() {},
      async setRefMode() {}, async setAlwaysOnTop() {}, async setOpacity() {},
      async setGhostMode() {}, async moveBy() {}, onGhostChange() {},
    },
    // extra, browser-only helper used by startCapture and tests
    async injectCapture(
      c: HTMLCanvasElement,
      target: { noteId: string; append: boolean; app?: string; windowTitle?: string; device?: string },
    ) {
      const imageId = `img-${Date.now()}`;
      const data = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
      last = { width: c.width, height: c.height, data };
      await this.writeNoteFile(target.noteId, `${imageId}.png`, await canvasBytes(c));
      captureCb({
        noteId: target.noteId,
        imageId,
        width: c.width,
        height: c.height,
        append: target.append,
        app: target.app,
        windowTitle: target.windowTitle,
        device: target.device ?? (settings.deviceName?.trim() || 'Browser'),
      });
      return imageId;
    },
  } as Platform & {
    injectCapture: (
      c: HTMLCanvasElement,
      t: { noteId: string; append: boolean; app?: string; windowTitle?: string; device?: string },
    ) => Promise<string>;
  };
}

export const isTauri = '__TAURI_INTERNALS__' in window;
export const platformPromise: Promise<Platform> = isTauri ? tauriPlatform() : browserPlatform();
