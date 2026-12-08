import { Editor } from './editor/editor';
import { VideoClip, exportVideo, exportMime, type VideoFormat } from './editor/video';
import { withWebmDuration } from './editor/webm';
import { Timeline } from './ui/timeline';
import { Assets, renderToCanvas } from './editor/render';
import {
  Doc, Tool, newDoc, newNoteId, annotationsInOrder, markersInOrder, markerNumber, imageBounds, fmtTime,
  type AnnotationShape, type MarkerShape, type ImageShape,
} from './editor/doc';
import { canvasBytes, type Platform, type Entry, type CaptureMode, type LibraryInfo } from './platform';
import { icon } from './ui/icons';
import { $, $$, h, esc, toast, popup } from './ui/dom';
import { Strip, Gallery, matches } from './ui/history';
import { defaultCaptureTitle, normalizeTags } from './ui/organize';
import { CompareView, type CompareSource } from './ui/compare';
import {
  renderLayers, bindLayers, renderAnnotations, bindAnnotations, renderContextBar, bindContextBar,
} from './ui/panels';
import { Recorder, posterFrame } from './recorder';
import { checkForUpdate, currentVersion, type UpdateInfo } from './updater';

const TOOLS: { id: Tool; key: string; label: string; icon: string }[] = [
  { id: 'select', key: 'V', label: 'Select & move', icon: 'select' },
  { id: 'crop', key: 'C', label: 'Crop', icon: 'crop' },
  { id: 'arrow', key: 'A', label: 'Arrow', icon: 'arrow' },
  { id: 'line', key: 'L', label: 'Line', icon: 'line' },
  { id: 'rect', key: 'R', label: 'Rectangle', icon: 'rect' },
  { id: 'ellipse', key: 'E', label: 'Ellipse', icon: 'ellipse' },
  { id: 'brush', key: 'B', label: 'Brush', icon: 'brush' },
  { id: 'highlight', key: 'H', label: 'Highlighter', icon: 'highlight' },
  { id: 'text', key: 'T', label: 'Text', icon: 'text' },
  { id: 'marker', key: 'N', label: 'Numbered marker', icon: 'marker' },
  { id: 'blur', key: 'X', label: 'Blur / pixelate', icon: 'blur' },
];
const TOOL_GROUPS = [['select', 'crop'], ['arrow', 'line', 'rect', 'ellipse'], ['brush', 'highlight', 'text'], ['marker', 'blur']];

const MODES: { id: CaptureMode; label: string; icon: string }[] = [
  { id: 'rect', label: 'Rectangle', icon: 'rect' },
  { id: 'window', label: 'Window', icon: 'window' },
  { id: 'free', label: 'Free-form', icon: 'freeform' },
  { id: 'full', label: 'Full screen', icon: 'fullscreen' },
];

const isMac = /Mac/.test(navigator.platform);
const MOD = isMac ? '⌘' : 'Ctrl';

function load<T>(k: string, d: T): T {
  try { const v = localStorage.getItem(`snapnote.${k}`); return v ? JSON.parse(v) : d; } catch { return d; }
}
function store(k: string, v: unknown) { try { localStorage.setItem(`snapnote.${k}`, JSON.stringify(v)); } catch { /* */ } }

export async function startApp(p: Platform) {
  document.body.classList.add(p.native ? 'native' : 'web');
  if (isMac) document.body.classList.add('mac');
  document.body.innerHTML = shell(p);

  let info: LibraryInfo = await p.libraryInfo();
  let entries: Entry[] = await p.listNotes();
  let doc: Doc = newDoc();
  let captureMode: CaptureMode = load('mode', info.settings.defaultMode || 'rect');
  let delay = load('delay', 0);
  const assets = new Assets(src => p.fileUrl(doc.id, src));

  const stage = $('#stage');
  const editor = new Editor($('#canvas-host'), doc, assets);
  const ctxbar = $('#ctxbar');
  const layersEl = $('#layers');
  const annEl = $('#annotations');
  const side = $('#side');
  const historyPanel = $('#history');
  const recorder = new Recorder();
  const clip = new VideoClip(stage, assets);
  const timeline = new Timeline($('#timeline'), editor, clip);
  clip.onTime = t => { editor.setTime(t); timeline.setTime(t); };
  clip.onState = () => timeline.renderState();
  // Keep the canvas clear of the timeline.
  new ResizeObserver(() => stage.style.setProperty('--tl-h', `${$('#timeline').offsetHeight}px`)).observe($('#timeline'));

  const thumbUrl = (e: Entry) => p.fileUrl(e.id, 'thumb.jpg', e.updated);
  const strip = new Strip($('#strip'), thumbUrl, id => void openNote(id));
  const gallery = new Gallery($('#gallery-host'), thumbUrl, {
    open: id => { void openNote(id); showGallery(false); },
    remove: id => void removeNote(id),
    reveal: id => void p.revealNote(id),
    close: () => showGallery(false),
    togglePin: id => void patchNoteMeta(id, d => { d.pinned = !d.pinned; }),
    setTags: (id, tags) => void patchNoteMeta(id, d => {
      const clean = normalizeTags(tags);
      d.tags = clean.length ? clean : undefined;
    }),
    compare: (beforeId, afterId) => void startComparePair(beforeId, afterId),
  }, p);

  // ------------------------------------------------------------------ state → UI
  let stripQuery = '';
  function refreshLists() {
    const list = stripQuery ? entries.filter(e => matches(e, stripQuery, 'all')) : entries;
    strip.activeId = gallery.activeId = doc.id;
    strip.set(list);
    gallery.set(entries);
    $('#history-count').textContent = entries.length ? String(entries.length) : '';
  }

  function refreshPanels() {
    renderLayers(layersEl, editor);
    const active = document.activeElement;
    if (!(active && annEl.contains(active))) renderAnnotations(annEl, editor);
    $('#ann-count').textContent = String(annotationsInOrder(doc).length || '');
    if (doc.kind === 'video') timeline.render();
  }

  function refreshChrome() {
    $<HTMLButtonElement>('#btn-undo').disabled = !editor.canUndo;
    $<HTMLButtonElement>('#btn-redo').disabled = !editor.canRedo;
    const empty = editor.isEmpty() && doc.kind === 'image';
    document.body.classList.toggle('is-empty', empty);
    const video = doc.kind === 'video';
    document.body.classList.toggle('is-video', video);
    $('#copy-menu [data-act=image] span').textContent = video ? 'Copy frame' : 'Copy image';
    $('#copy-menu [data-act=original] span').textContent = video ? 'Copy original frame' : 'Copy original';
    $('#copy-menu [data-act=save] span').textContent = video ? 'Export video…' : 'Save as…';
    $('#btn-copy').title = video ? `Copy this frame with annotations (${MOD}+C)` : `Copy image with annotations (${MOD}+C)`;
    renderHint();
    const t = $<HTMLInputElement>('#doc-title');
    if (document.activeElement !== t) t.value = empty ? '' : doc.title;
  }

  function refreshContext() {
    const a = document.activeElement as HTMLInputElement | null;
    if (a && ctxbar.contains(a) && (a.type === 'range' || a.type === 'color')) return; // don't rebuild mid-drag
    renderContextBar(ctxbar, editor);
  }

  function refreshTools() {
    $$('.rail [data-tool]').forEach(b => b.classList.toggle('on', b.dataset.tool === editor.tool));
    refreshContext();
    renderHint();
  }
  function renderHint() {
    const v = doc.kind === 'video'
      ? `<kbd>Space</kbd> play · <kbd>,</kbd> <kbd>.</kbd> frame · <kbd>←</kbd> <kbd>→</kbd> 1 s · `
      : '';
    $('#hint').innerHTML = v + hintFor(editor.tool);
  }

  editor.onChange = () => { refreshPanels(); refreshChrome(); refreshContext(); scheduleSave(); scheduleAutoCopy(); };
  editor.onSelection = () => {
    // Picking an annotation that isn't on screen (layers panel, timeline) jumps to it.
    const sel = editor.selected();
    if (doc.kind === 'video' && sel.length === 1 && !editor.isActive(sel[0])) { clip.pause(); clip.seek(sel[0].t0 ?? 0); }
    refreshPanels(); refreshContext();
  };
  editor.onLoad = () => { refreshPanels(); refreshChrome(); refreshContext(); };
  editor.onTool = () => refreshTools();
  editor.onView = () => { $('#zoom-val').textContent = `${Math.round(editor.view.zoom * 100)}%`; };
  editor.onEditMarker = (m, sp) => openMarkerPopover(m, sp);
  editor.onTextInput = () => refreshPanels();

  bindLayers(layersEl, editor);
  bindAnnotations(annEl, editor);
  bindContextBar(ctxbar, editor);

  // ------------------------------------------------------------------ persistence
  let saveTimer = 0;
  let dirty = false;
  function scheduleSave() {
    if (editor.isEmpty() && doc.kind === 'image') return;
    dirty = true;
    clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => void flush(), 600);
  }

  function metaOf(d: Doc): Entry {
    const anns = annotationsInOrder(d);
    const entry: Entry = {
      id: d.id, title: d.title, created: d.created, updated: Date.now(),
      width: Math.round(d.crop.w), height: Math.round(d.crop.h), kind: d.kind,
      markers: anns.length, text: anns.map(s => s.text).join('\n').slice(0, 4000),
    };
    if (d.app) entry.app = d.app;
    if (d.windowTitle) entry.windowTitle = d.windowTitle;
    if (d.device) entry.device = d.device;
    if (d.pinned) entry.pinned = true;
    const tags = normalizeTags(d.tags);
    if (tags.length) entry.tags = tags;
    return entry;
  }

  /** Update lightweight metadata (pin, tags) on any note without switching the active editor doc. */
  async function patchNoteMeta(id: string, mutate: (d: Doc) => void) {
    try {
      const targetDoc = id === doc.id ? doc : await p.loadNote(id);
      if (!targetDoc) return;
      if (targetDoc !== doc) delete (targetDoc as any).meta;
      mutate(targetDoc);
      const meta = metaOf(targetDoc);
      await p.saveNote(targetDoc, meta);
      const idx = entries.findIndex(e => e.id === id);
      if (idx >= 0) entries[idx] = meta;
      refreshLists();
    } catch (e) {
      console.error(e);
      toast(`Could not update snap: ${String(e).replace(/^Error: /, '')}`, 'err');
    }
  }

  async function flush() {
    clearTimeout(saveTimer);
    if (!dirty) return;
    dirty = false;
    const d = doc;
    try {
      // Videos: thumbnail of the current frame with its annotations (once the video is playable).
      if (d.kind === 'image' || (d === doc && assets.videoFrame(d))) {
        await assets.whenLoaded(d);
        const k = Math.min(1, 480 / Math.max(1, d.crop.w), 360 / Math.max(1, d.crop.h));
        const c = renderToCanvas(d, assets, { scale: k, background: '#ffffff', time: editor.visibleTime() });
        await p.writeNoteFile(d.id, 'thumb.jpg', await canvasBytes(c, 'image/jpeg', 0.82));
      }
      const meta = metaOf(d);
      await p.saveNote(d, meta);
      const i = entries.findIndex(e => e.id === d.id);
      if (i >= 0) entries[i] = meta; else entries.unshift(meta);
      entries.sort((a, b) => b.created - a.created);
      refreshLists();
      setSync('saved');
    } catch (e) {
      console.error(e);
      setSync('error');
      toast(`Could not save: ${String(e).replace(/^Error: /, '')}`, 'err');
    }
  }

  async function openNote(id: string) {
    compare.close();
    if (id === doc.id) return;
    await flush();
    const d = await p.loadNote(id);
    if (!d) { toast('Snap not found', 'err'); return; }
    delete (d as any).meta;
    assets.clear();
    doc = d;
    editor.setDoc(d);
    showVideo();
    refreshLists();
    refreshChrome();
  }

  async function removeNote(id: string) {
    const e = entries.find(x => x.id === id);
    if (!e) return;
    if (!confirm(`Delete "${e.title}"? This removes it from the library folder.`)) return;
    await p.deleteNote(id);
    entries = entries.filter(x => x.id !== id);
    if (id === doc.id) {
      dirty = false;
      doc = newDoc();
      assets.clear();
      editor.setDoc(doc);
      showVideo();
    }
    refreshLists();
    toast('Deleted');
  }

  // ------------------------------------------------------------------ capture
  async function capture(append: boolean, mode = captureMode) {
    if (append && editor.isEmpty()) append = false;
    if (append && doc.kind === 'video') append = false;
    await flush();
    try {
      await p.startCapture(mode, delay * 1000, { noteId: append ? doc.id : newNoteId(), append });
    } catch (e) {
      if (String(e).includes('NotAllowed') || String(e).includes('Permission')) return;
      toast(String(e).replace(/^Error: /, ''), 'err');
    }
  }

  p.onCaptureDone(async d => {
    const raw = await p.takeCapture();
    const bmp = await createImageBitmap(new ImageData(raw.data as any, raw.width, raw.height));
    const src = `${d.imageId}.png`;
    compare.close();
    if (!(d.append && d.noteId === doc.id)) {
      await flush();
      assets.clear();
      doc = newDoc(d.noteId);
      if (d.app) doc.app = d.app;
      if (d.windowTitle) doc.windowTitle = d.windowTitle;
      doc.device = d.device || info.deviceName;
      if (d.app || d.windowTitle) doc.title = defaultCaptureTitle(d.app, d.windowTitle);
      editor.setDoc(doc);
      showVideo();
    } else {
      if (!doc.app && d.app) doc.app = d.app;
      if (!doc.windowTitle && d.windowTitle) doc.windowTitle = d.windowTitle;
      if (!doc.device) doc.device = d.device || info.deviceName;
    }
    assets.set(src, bmp);
    editor.addImage(src, raw.width, raw.height);
    showGallery(false);
    refreshChrome();
    editor.canvas.focus();
    toast(d.append ? 'Appended to this SnapNote' : info.settings.autoCopy && p.native ? 'Captured · copied to clipboard' : 'Captured');
  });
  p.onHotkey(() => void capture(refMode));

  /** Paste / drop an image file: new note if empty, otherwise append. */
  async function addExternalImage(blob: Blob) {
    compare.close();
    const bmp = await createImageBitmap(blob);
    const c = document.createElement('canvas');
    c.width = bmp.width; c.height = bmp.height;
    c.getContext('2d')!.drawImage(bmp, 0, 0);
    if (editor.isEmpty() || doc.kind === 'video') {
      await flush();
      assets.clear();
      doc = newDoc();
      doc.device = info.deviceName;
      editor.setDoc(doc);
      showVideo();
    }
    const imageId = `img-${Date.now()}`;
    await p.writeNoteFile(doc.id, `${imageId}.png`, blob.type === 'image/png' ? new Uint8Array(await blob.arrayBuffer()) : await canvasBytes(c));
    assets.set(`${imageId}.png`, bmp);
    editor.addImage(`${imageId}.png`, bmp.width, bmp.height);
    refreshChrome();
    toast('Image added');
  }

  window.addEventListener('paste', e => {
    if ((e.target as HTMLElement).closest('input,textarea')) return;
    const item = [...(e.clipboardData?.items ?? [])].find(i => i.type.startsWith('image/'));
    const f = item?.getAsFile();
    if (f) { e.preventDefault(); void addExternalImage(f); }
  });
  stage.addEventListener('dragover', e => { e.preventDefault(); stage.classList.add('drop'); });
  stage.addEventListener('dragleave', () => stage.classList.remove('drop'));
  stage.addEventListener('drop', async e => {
    e.preventDefault();
    stage.classList.remove('drop');
    const files = [...(e.dataTransfer?.files ?? [])].filter(x => x.type.startsWith('image/'));
    for (const f of files) await addExternalImage(f);
  });

  // ------------------------------------------------------------------ video
  async function toggleRecording() {
    if (recorder.active) { recorder.stop(); return; }
    await flush();
    const id = newNoteId();
    try {
      await recorder.start(async blob => {
        $('#recbar').classList.remove('show');
        clearInterval(recTimer);
        const d = newDoc(id);
        d.kind = 'video';
        d.video = 'video.webm';
        d.device = info.deviceName;
        d.title = d.title.replace('Snap', 'Recording');
        // Recordings come out without a length: write it in, and keep it on the note.
        const fixed = withWebmDuration(new Uint8Array(await blob.arrayBuffer()));
        if (fixed.duration) d.duration = Math.round(fixed.duration * 100) / 100;
        await p.writeNoteFile(id, 'video.webm', fixed.bytes);
        const poster = await posterFrame(blob);
        if (poster) {
          d.vw = poster.vw; d.vh = poster.vh;
          d.crop = { x: 0, y: 0, w: poster.vw, h: poster.vh };
          await p.writeNoteFile(id, 'thumb.jpg', await canvasBytes(poster.canvas, 'image/jpeg', 0.8));
        }
        assets.clear();
        doc = d;
        editor.setDoc(d);
        dirty = true;
        await flush();
        showVideo();
        p.win.show();
        toast('Recording saved');
      });
    } catch {
      return; // user cancelled the picker
    }
    $('#recbar').classList.add('show');
    const tick = () => {
      const s = Math.floor((Date.now() - recorder.started) / 1000);
      $('#rec-time').textContent = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
    };
    tick();
    const recTimer = window.setInterval(tick, 500);
    p.win.minimize();
  }

  /** Load the current note's video into the player (or unload it for image notes). */
  async function showVideo() {
    const d = doc;
    if (d.kind !== 'video' || !d.video) { clip.unload(); return; }
    timeline.render();
    try {
      const v = await clip.load(await p.fileUrl(d.id, d.video), d.duration);
      if (!v || d !== doc) return;
      const sized = d.vw !== v.w || d.vh !== v.h;
      const dur = Math.round(v.duration * 100) / 100;
      if (sized || (dur && dur !== d.duration)) {
        d.vw = v.w; d.vh = v.h;
        if (dur) d.duration = dur;
        // Older recordings stored the thumbnail size as the canvas.
        if (sized && d.autoCrop !== false) d.crop = { x: 0, y: 0, w: v.w, h: v.h };
        editor.rebase();
        dirty = true;
        scheduleSave();
      }
      timeline.render();
      refreshContext();
    } catch (e) {
      console.error(e);
      toast('Could not load the video', 'err');
    }
  }

  // Interacting with the picture pauses playback.
  editor.canvas.addEventListener('pointerdown', () => { if (clip.playing) clip.pause(); }, true);

  // ------------------------------------------------------------------ video export
  let exportJob: ReturnType<typeof exportVideo> | null = null;
  const hasAnnotations = () => doc.shapes.some(s => s.visible && s.type !== 'image');

  async function exportAnnotated(format: VideoFormat, original = false): Promise<Uint8Array | null> {
    if (exportJob) return null;
    const bar = $('#exportbar');
    const label = $('#export-text');
    label.textContent = 'Exporting video… 0%';
    bar.classList.add('show');
    clip.pause();
    const snap = structuredClone(doc);
    const name = format.toUpperCase();
    label.textContent = `Exporting ${name}… 0%`;
    const job = exportVideo(snap, src => p.fileUrl(snap.id, src), f => { label.textContent = `Exporting ${name}… ${Math.round(f * 100)}%`; }, { format, original });
    exportJob = job;
    try {
      const blob = await job.promise;
      if (!blob) return null;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      // The encoder writes WebM as a stream, without its length.
      return format === 'webm' ? withWebmDuration(bytes).bytes : bytes;
    } catch (e) {
      console.error(e);
      toast(`Export failed: ${String(e).replace(/^Error: /, '')}`, 'err');
      return null;
    } finally {
      exportJob = null;
      bar.classList.remove('show');
    }
  }

  async function saveVideo(original: boolean) {
    const base = doc.title.replace(/[\\/:*?"<>|]+/g, '-').trim() || 'SnapNote';
    // Nothing drawn and not cropped: the recording itself is the result.
    const frame = imageBounds(doc);
    const cropped = !!frame && (doc.crop.x !== frame.x || doc.crop.y !== frame.y || doc.crop.w !== frame.w || doc.crop.h !== frame.h);
    const raw = original || (!hasAnnotations() && !cropped);
    // MP4 (H.264) is the default where the WebView can encode it: it plays everywhere.
    const mp4 = !!exportMime('mp4');
    let format: VideoFormat = 'webm';
    const ok = await p.saveAs(`${base}.${mp4 ? 'mp4' : 'webm'}`, mp4 ? 'video' : 'video-webm', async ext => {
      format = ext === 'mp4' && mp4 ? 'mp4' : 'webm';
      // Recordings are WebM: an MP4 always needs a re-encode.
      if (!raw || format === 'mp4') return exportAnnotated(format, original);
      const r = await fetch(await p.fileUrl(doc.id, doc.video!));
      // Older recordings lack their length; other players need it to seek.
      return withWebmDuration(new Uint8Array(await r.arrayBuffer())).bytes;
    });
    if (ok) toast(`${raw ? 'Video' : 'Annotated video'} saved as ${format.toUpperCase()}`);
  }

  // ------------------------------------------------------------------ compare
  const COMPARE_HISTORY = 80; // most recent snaps offered in the pickers
  function imageLayers() {
    return doc.kind === 'image' ? doc.shapes.filter(s => s.type === 'image') as ImageShape[] : [];
  }
  /** A whole snap as one image: its screenshots without annotations. */
  async function noteImage(id: string): Promise<HTMLCanvasElement> {
    if (id === doc.id) {
      await assets.whenLoaded(doc);
      return renderToCanvas(doc, assets, { annotations: false });
    }
    const d = await p.loadNote(id);
    if (!d) throw new Error('Snap not found');
    const a = new Assets(src => p.fileUrl(id, src));
    await a.whenLoaded(d);
    return renderToCanvas(d, a, { annotations: false });
  }
  function compareSources(): CompareSource[] {
    const out: CompareSource[] = [];
    const layers = imageLayers();
    if (layers.length > 1) {
      for (const s of layers) {
        out.push({
          key: `layer:${s.id}`, title: s.name, sub: `${s.nw}×${s.nh}`, group: 'Screenshots in this snap',
          async load() {
            await assets.whenLoaded(doc);
            const img = assets.get(s.src);
            if (!img) throw new Error('Screenshot not found');
            const c = document.createElement('canvas');
            c.width = s.nw; c.height = s.nh;
            c.getContext('2d')!.drawImage(img, 0, 0, s.nw, s.nh);
            return c;
          },
        });
      }
    }
    for (const e of entries.filter(e => e.kind === 'image').slice(0, COMPARE_HISTORY)) {
      out.push({
        key: `note:${e.id}`, title: e.title, group: 'History',
        // With seconds: two snaps taken moments apart share a title.
        sub: `${new Date(e.created).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' })}${e.width ? ` · ${e.width}×${e.height}` : ''}`,
        thumb: () => thumbUrl(e),
        load: () => noteImage(e.id),
      });
    }
    return out;
  }
  const compare = new CompareView(stage, {
    sources: compareSources,
    copy: c => p.copyImage(c),
    onClose: () => {
      document.body.classList.remove('show-compare');
      $('#btn-compare').classList.remove('on');
      editor.canvas.focus();
    },
  });
  /** Appended screenshots in this snap if there are any, otherwise this snap against the one before it. */
  async function startCompare() {
    if (compare.isOpen) { compare.close(); return; }
    editor.finishTextEdit();
    await flush();
    const layers = imageLayers();
    const notes = entries.filter(e => e.kind === 'image').slice(0, COMPARE_HISTORY);
    let before = '', after = '';
    if (layers.length > 1) {
      before = `layer:${layers[layers.length - 2].id}`;
      after = `layer:${layers[layers.length - 1].id}`;
    } else if (notes.length > 1) {
      const i = Math.max(0, notes.findIndex(e => e.id === doc.id));
      const older = i + 1 < notes.length;
      before = `note:${notes[older ? i + 1 : i].id}`;
      after = `note:${notes[older ? i : i - 1].id}`;
    } else {
      toast('Take two screenshots first – compare needs a before and an after');
      return;
    }
    showGallery(false);
    clip.pause();
    document.body.classList.add('show-compare');
    $('#btn-compare').classList.add('on');
    await compare.open(before, after);
  }
  async function startComparePair(beforeId: string, afterId: string) {
    editor.finishTextEdit();
    await flush();
    showGallery(false);
    clip.pause();
    document.body.classList.add('show-compare');
    $('#btn-compare').classList.add('on');
    await compare.open(`note:${beforeId}`, `note:${afterId}`);
  }

  // ------------------------------------------------------------------ ReferenceSnap (PureRef-style mode)
  let refMode = false;
  let refAlwaysOnTop = load('ref.aot', true);
  let refOpacity = load('ref.opacity', 1);
  let refGhost = false;

  const refHud = $('#ref-hud');
  const refOpacityInput = $<HTMLInputElement>('#ref-opacity');
  const refOpacityVal = $('#ref-opacity-val');

  function syncRefHud() {
    $('#ref-aot').classList.toggle('on', refAlwaysOnTop);
    $('#ref-gray').classList.toggle('on', editor.grayscale);
    $('#ref-ghost')?.classList.toggle('on', refGhost);
    const pct = Math.round(refOpacity * 100);
    refOpacityInput.value = String(pct);
    refOpacityVal.textContent = `${pct}%`;
  }

  async function applyRefOpacity(v: number) {
    refOpacity = Math.max(0.2, Math.min(1, v));
    store('ref.opacity', refOpacity);
    syncRefHud();
    if (refMode) {
      await p.win.setOpacity(refOpacity);
      if (!p.native) $('#canvas-host').style.opacity = String(refOpacity);
    }
  }

  async function toggleRefAlwaysOnTop() {
    refAlwaysOnTop = !refAlwaysOnTop;
    store('ref.aot', refAlwaysOnTop);
    if (refMode) await p.win.setAlwaysOnTop(refAlwaysOnTop);
    syncRefHud();
    toast(refAlwaysOnTop ? 'Always on top' : 'Always on top off');
  }

  async function setRefGhost(on: boolean) {
    if (on && !refMode) return;
    refGhost = on;
    document.body.classList.toggle('ghost-mode', on);
    syncRefHud();
    await p.win.setGhostMode(on);
    toast(on ? `Ghost mode on – press ${MOD}+Shift+G to interact` : 'Ghost mode off');
  }

  async function setRefMode(on: boolean) {
    if (refMode === on) return;
    if (on && doc.kind === 'video') {
      toast('ReferenceSnap is for image snaps');
      return;
    }
    if (on) {
      compare.close();
      showGallery(false);
      closeMarkerPopover();
      editor.finishTextEdit();
    }
    refMode = on;
    document.body.classList.toggle('ref-mode', on);
    $('#btn-ref').classList.toggle('on', on);
    if (!on) {
      refGhost = false;
      document.body.classList.remove('ghost-mode');
      $('#canvas-host').style.opacity = '';
    }
    editor.setRefMode(on);
    await p.win.setRefMode(on, refAlwaysOnTop);
    if (on) {
      await applyRefOpacity(refOpacity);
      syncRefHud();
      editor.canvas.focus();
      toast(`ReferenceSnap · Right-drag moves window · Scroll zooms · ${MOD}+Shift+R exits`);
    } else {
      editor.canvas.focus();
    }
  }

  editor.onWindowDrag = (dx, dy) => { void p.win.moveBy(dx, dy); };
  p.win.onGhostChange(on => {
    refGhost = on;
    document.body.classList.toggle('ghost-mode', on);
    syncRefHud();
    if (!on && refMode) toast('Ghost mode off');
  });

  // Hover-only ReferenceSnap HUD: appears when pointer moves near top of window.
  let refHudTimer = 0;
  const showRefHud = () => { clearTimeout(refHudTimer); refHud.classList.add('show'); };
  const hideRefHud = () => {
    clearTimeout(refHudTimer);
    refHudTimer = window.setTimeout(() => {
      if (refHud.matches(':hover') || refHud.contains(document.activeElement)) return;
      refHud.classList.remove('show');
    }, 450);
  };
  document.addEventListener('mousemove', e => {
    if (!refMode || refGhost) return;
    if (e.clientY <= 48) showRefHud();
    else if (!refHud.matches(':hover')) hideRefHud();
  });
  refHud.addEventListener('mouseenter', showRefHud);
  refHud.addEventListener('mouseleave', hideRefHud);
  refHud.addEventListener('click', e => {
    const b = (e.target as HTMLElement).closest('button') as HTMLElement | null;
    if (!b) return;
    switch (b.id) {
      case 'ref-aot': void toggleRefAlwaysOnTop(); break;
      case 'ref-gray': editor.setGrayscale(!editor.grayscale); syncRefHud(); toast(editor.grayscale ? 'Grayscale on' : 'Grayscale off'); break;
      case 'ref-fliph': if (editor.flipSelected('x')) toast('Flipped horizontal'); break;
      case 'ref-flipv': if (editor.flipSelected('y')) toast('Flipped vertical'); break;
      case 'ref-pack': toast(editor.packImages() ? 'Images arranged' : 'Add 2+ images to auto-arrange'); break;
      case 'ref-reset': if (editor.resetSelectedTransform()) toast('Reset transform'); break;
      case 'ref-fit': editor.fit(); break;
      case 'ref-cap': void capture(true); break;
      case 'ref-ghost': void setRefGhost(!refGhost); break;
      case 'ref-exit': void setRefMode(false); break;
    }
    editor.canvas.focus();
  });
  refOpacityInput.addEventListener('input', () => void applyRefOpacity(Number(refOpacityInput.value) / 100));
  syncRefHud();

  // ------------------------------------------------------------------ copy & export
  async function copyImage(original = false) {
    if (editor.isEmpty()) { toast('Nothing to copy yet'); return; }
    const video = doc.kind === 'video';
    if (video && !assets.videoFrame(doc)) { toast('The video is still loading'); return; }
    editor.finishTextEdit();
    await assets.whenLoaded(doc);
    const area = original ? imageBounds(doc)! : doc.crop;
    const c = renderToCanvas(doc, assets, { annotations: !original, area, time: editor.visibleTime() });
    try {
      await p.copyImage(c);
      flashCopy();
      toast(video ? (original ? 'Original frame copied' : `Frame at ${fmtTime(clip.time, true)} copied`) : original ? 'Original screenshot copied' : 'Image copied');
    } catch (e) { toast(`Copy failed: ${e}`, 'err'); }
  }

  async function copyText() {
    editor.finishTextEdit();
    const items = annotationsInOrder(doc).filter(s => s.text.trim());
    if (!items.length) { toast('Add text (T) or numbered markers (N) first'); return; }
    // Video notes: prefix each note with when it appears.
    const at = (s: AnnotationShape) => doc.kind === 'video' ? `[${fmtTime(s.t0 ?? 0)}] ` : '';
    const text = items.map(s => {
      const body = s.text.trim();
      if (s.type === 'marker') return `${markerNumber(doc, s)}. ${at(s)}${body.replace(/\n/g, '\n   ')}`;
      return `${at(s)}${body}`;
    }).join('\n');
    const htmlParts: string[] = [];
    let i = 0;
    while (i < items.length) {
      if (items[i].type === 'marker') {
        const firstNum = markerNumber(doc, items[i] as MarkerShape);
        const lis: string[] = [];
        while (i < items.length && items[i].type === 'marker') {
          const m = items[i] as MarkerShape;
          const n = markerNumber(doc, m);
          lis.push(`<li value="${n}">${esc(at(m))}${esc(m.text.trim()).replace(/\n/g, '<br>')}</li>`);
          i++;
        }
        htmlParts.push(`<ol${firstNum !== 1 ? ` start="${firstNum}"` : ''}>${lis.join('')}</ol>`);
      } else {
        const s = items[i];
        htmlParts.push(`<p>${esc(at(s))}${esc(s.text.trim()).replace(/\n/g, '<br>')}</p>`);
        i++;
      }
    }
    const html = htmlParts.join('');
    const allMarkers = items.every(s => s.type === 'marker');
    try {
      await p.copyText(text, html);
      flashCopy();
      toast(allMarkers
        ? `${items.length} note${items.length > 1 ? 's' : ''} copied as a numbered list`
        : `${items.length} annotation${items.length > 1 ? 's' : ''} copied`);
    } catch (e) { toast(`Copy failed: ${e}`, 'err'); }
  }

  // Keep the clipboard in sync with the annotated image: annotate, then just paste.
  let autoCopyTimer = 0;
  function scheduleAutoCopy() {
    if (!info.settings.autoCopy || !p.native || doc.kind !== 'image' || editor.isEmpty()) return;
    clearTimeout(autoCopyTimer);
    autoCopyTimer = window.setTimeout(async () => {
      if (editor.isEditingText) { scheduleAutoCopy(); return; }
      await assets.whenLoaded(doc);
      try {
        await p.copyImage(renderToCanvas(doc, assets));
        flashCopy();
      } catch (e) { console.warn('auto-copy failed', e); }
    }, 350);
  }

  function flashCopy() {
    const b = $('#btn-copy');
    b.classList.add('done');
    setTimeout(() => b.classList.remove('done'), 900);
  }

  async function saveAs() {
    if (editor.isEmpty() && doc.kind === 'image') return;
    const base = doc.title.replace(/[\\/:*?"<>|]+/g, '-').trim() || 'SnapNote';
    if (doc.kind === 'video') { editor.finishTextEdit(); await saveVideo(false); return; }
    editor.finishTextEdit();
    await assets.whenLoaded(doc);
    const ok = await p.saveAs(`${base}.png`, 'image', async ext => {
      const jpg = ext === 'jpg' || ext === 'jpeg';
      const c = renderToCanvas(doc, assets);
      return canvasBytes(c, jpg ? 'image/jpeg' : 'image/png', 0.92);
    });
    if (ok) toast('Saved');
  }

  // ------------------------------------------------------------------ marker popover
  const pop = $('#marker-pop');
  const popInput = $<HTMLTextAreaElement>('#marker-pop textarea');
  let popId = '';
  function openMarkerPopover(m: MarkerShape, sp: { x: number; y: number }) {
    popId = m.id;
    const n = markersInOrder(doc).findIndex(x => x.id === m.id) + 1;
    $('#marker-pop .lnum').textContent = String(n);
    ($('#marker-pop .lnum') as HTMLElement).style.background = m.color;
    popInput.value = m.text;
    const r = stage.getBoundingClientRect();
    const x = Math.min(Math.max(8, sp.x - 20), r.width - 300);
    const y = sp.y + m.size * editor.view.zoom * 0.5 + 10;
    pop.style.left = `${x}px`;
    pop.style.top = `${y > r.height - 90 ? sp.y - m.size * editor.view.zoom * 0.5 - 70 : y}px`;
    pop.classList.add('show');
    requestAnimationFrame(() => { popInput.focus(); popInput.select(); });
  }
  function closeMarkerPopover() {
    if (!popId) return;
    popId = '';
    pop.classList.remove('show');
    editor.commit();
    editor.canvas.focus();
  }
  popInput.addEventListener('input', () => { if (popId) editor.patchShape(popId, { text: popInput.value }, false); refreshPanels(); });
  popInput.addEventListener('keydown', e => {
    e.stopPropagation();
    if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); closeMarkerPopover(); }
  });
  popInput.addEventListener('blur', () => closeMarkerPopover());

  // ------------------------------------------------------------------ chrome wiring
  $('#rail-tools').addEventListener('click', e => {
    const b = (e.target as HTMLElement).closest('[data-tool]') as HTMLElement | null;
    if (b) { editor.setTool(b.dataset.tool as Tool); editor.canvas.focus(); }
  });
  $('#btn-capture').addEventListener('click', () => void capture(false));
  $('#btn-append').addEventListener('click', () => void capture(true));
  $('#btn-compare').addEventListener('click', () => void startCompare());
  $('#btn-ref').addEventListener('click', () => void setRefMode(!refMode));
  $('#btn-video').addEventListener('click', () => void toggleRecording());
  $('#rec-stop').addEventListener('click', () => recorder.stop());
  $('#export-cancel').addEventListener('click', () => exportJob?.cancel());
  $('#btn-undo').addEventListener('click', () => editor.undo());
  $('#btn-redo').addEventListener('click', () => editor.redo());
  $('#btn-copy').addEventListener('click', () => void copyImage());
  $('#btn-gallery').addEventListener('click', () => showGallery(!document.body.classList.contains('show-gallery')));
  $('#btn-cloud').addEventListener('click', () => void openSettings());
  $('#btn-settings').addEventListener('click', () => void openSettings());
  $('#btn-layers').addEventListener('click', () => togglePin(side, 'side'));
  $('#empty-capture').addEventListener('click', () => void capture(false));
  $('#zoom-in').addEventListener('click', () => editor.setZoom(editor.view.zoom * 1.25));
  $('#zoom-out').addEventListener('click', () => editor.setZoom(editor.view.zoom / 1.25));
  $('#zoom-val').addEventListener('click', () => editor.fit());
  $('#zoom-fit').addEventListener('click', () => editor.fit());
  $('#strip-prev').addEventListener('click', () => strip.page(-1));
  $('#strip-next').addEventListener('click', () => strip.page(1));
  $('#copy-text').addEventListener('click', () => void copyText());
  $$('.pin').forEach(b => b.addEventListener('click', () => togglePin(b.closest('.autohide') as HTMLElement, b.dataset.pin!)));
  const stripSearch = $<HTMLInputElement>('#strip-search');
  stripSearch.addEventListener('input', () => { stripQuery = stripSearch.value.trim(); strip.scrollToStart(); refreshLists(); });
  stripSearch.addEventListener('keydown', e => {
    e.stopPropagation();
    if (e.key === 'Enter' && stripQuery) { showGallery(true); }
    if (e.key === 'Escape') { stripSearch.value = ''; stripQuery = ''; refreshLists(); stripSearch.blur(); }
  });

  const title = $<HTMLInputElement>('#doc-title');
  title.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter' || e.key === 'Escape') title.blur(); });
  title.addEventListener('change', () => {
    if (editor.isEmpty() && doc.kind === 'image') return;
    doc.title = title.value.trim() || doc.title;
    editor.commit();
  });

  // capture menu
  const capMenu = $('#capture-menu');
  const renderCapMenu = () => {
    capMenu.innerHTML = `<div class="menu-label">Mode</div>${MODES.map(m => `<button class="menu-item${m.id === captureMode ? ' on' : ''}" data-mode="${m.id}">${icon(m.icon, 16)}<span>${m.label}</span>${m.id === captureMode ? icon('check', 14) : ''}</button>`).join('')}
      <div class="menu-sep"></div><div class="menu-label">Delay</div>
      <div class="seg wide">${[0, 3, 5, 10].map(s => `<button class="${s === delay ? 'on' : ''}" data-delay="${s}">${s ? `${s}s` : 'None'}</button>`).join('')}</div>`;
  };
  $('#btn-capture-menu').addEventListener('click', e => { renderCapMenu(); popup(capMenu, e.currentTarget as HTMLElement); });
  capMenu.addEventListener('click', e => {
    const b = (e.target as HTMLElement).closest('button') as HTMLElement | null;
    if (!b) return;
    if (b.dataset.mode) { captureMode = b.dataset.mode as CaptureMode; store('mode', captureMode); capMenu.classList.remove('open'); void capture(false); }
    if (b.dataset.delay) { delay = Number(b.dataset.delay); store('delay', delay); renderCapMenu(); }
  });

  // copy menu
  const copyMenu = $('#copy-menu');
  $('#btn-copy-menu').addEventListener('click', e => popup(copyMenu, e.currentTarget as HTMLElement));
  copyMenu.addEventListener('click', e => {
    const a = ((e.target as HTMLElement).closest('[data-act]') as HTMLElement | null)?.dataset.act;
    copyMenu.classList.remove('open');
    if (a === 'image') void copyImage();
    if (a === 'text') void copyText();
    if (a === 'original') void copyImage(true);
    if (a === 'save') void saveAs();
    if (a === 'save-original') void saveVideo(true);
  });

  // window controls
  $('#win-min').addEventListener('click', () => p.win.minimize());
  $('#win-max').addEventListener('click', () => p.win.toggleMaximize());
  $('#win-close').addEventListener('click', () => { void flush(); p.win.close(); });
  $('.topbar').addEventListener('dblclick', e => { if ((e.target as HTMLElement).hasAttribute('data-tauri-drag-region')) p.win.toggleMaximize(); });
  window.addEventListener('blur', () => void flush());
  document.addEventListener('visibilitychange', () => { if (document.hidden) void flush(); });

  // ------------------------------------------------------------------ auto-hide panels
  const pins = load<Record<string, boolean>>('pins', { side: false, history: false });
  function applyPins() {
    // Focus mode tucks pinned panels away too (they still slide in at the edges).
    const zen = document.body.classList.contains('zen');
    side.classList.toggle('pinned', !!pins.side && !zen);
    historyPanel.classList.toggle('pinned', !!pins.history && !zen);
    $('#btn-layers').classList.toggle('on', !!pins.side);
    $$('.pin').forEach(b => b.classList.toggle('on', !!pins[b.dataset.pin!]));
  }
  function toggleFocusMode() {
    const on = document.body.classList.toggle('zen');
    applyPins();
    toast(on ? 'Focus mode – move to an edge to show panels · Tab to exit' : 'Focus mode off');
  }
  function togglePin(panel: HTMLElement, key: string) {
    pins[key] = !pins[key];
    store('pins', pins);
    panel.classList.remove('reveal');
    applyPins();
  }
  applyPins();
  for (const [panel, edge] of [[side, 'right'], [historyPanel, 'bottom']] as const) {
    let t = 0;
    const show = () => { clearTimeout(t); panel.classList.add('reveal'); };
    const hide = () => {
      clearTimeout(t);
      t = window.setTimeout(() => {
        if (panel.contains(document.activeElement) || panel.matches(':hover')) return;
        panel.classList.remove('reveal');
      }, 380);
    };
    document.addEventListener('mousemove', e => {
      if (refMode || panel.classList.contains('pinned') || document.body.classList.contains('show-gallery')) return;
      const r = stage.getBoundingClientRect();
      const near = edge === 'right'
        ? e.clientX >= r.right - 18 && e.clientY > r.top && e.clientY < r.bottom
        : e.clientY >= window.innerHeight - 18;
      if (near) show();
    });
    panel.addEventListener('mouseenter', show);
    panel.addEventListener('mouseleave', hide);
    panel.addEventListener('focusout', hide);
  }

  function showGallery(on: boolean) {
    document.body.classList.toggle('show-gallery', on);
    $('#btn-gallery').classList.toggle('on', on);
    if (on) { compare.close(); gallery.set(entries); requestAnimationFrame(() => gallery.focusSearch()); }
    else editor.canvas.focus();
  }

  // ------------------------------------------------------------------ settings
  async function openSettings() {
    info = await p.libraryInfo();
    const s = info.settings;
    const m = $('#settings');
    const cloudBtns = info.cloud.map(c => `<button class="cloud-opt${info.dir.startsWith(c.path) ? ' on' : ''}" data-path="${esc(c.path)}">${icon('cloud', 18)}<span><b>${esc(c.name)}</b><small>${esc(c.path)}</small></span></button>`).join('');
    m.innerHTML = `<div class="modal" role="dialog" aria-label="Settings">
      <header><h2>Settings</h2><button class="icon-btn" data-act="close">${icon('close')}</button></header>
      <section>
        <h3>Library & cloud sync</h3>
        <p class="muted">SnapNote stores every snap as files in one folder. Put that folder inside Google Drive, Dropbox or OneDrive and your history syncs across devices – no extra sign-in.</p>
        <div class="path">${icon('folder', 16)}<code>${esc(info.dir)}</code></div>
        <div class="field"><span>Device name</span><input class="text-in" id="devicename" value="${esc(s.deviceName ?? '')}" placeholder="${esc(info.detectedDeviceName)}"><small class="muted">Recorded on new captures so you can filter by machine across synced libraries.</small></div>
        ${p.native ? `<div class="cloud-list">${cloudBtns || '<p class="muted small">No Google Drive, Dropbox or OneDrive folder found on this computer. Install the desktop app of your cloud drive, or pick any folder.</p>'}</div>
        <div class="row"><button class="pill-btn" data-act="pick">${icon('folder', 16)} Choose folder…</button>
          <button class="pill-btn" data-act="default">Use default</button>
          <label class="check"><input type="checkbox" id="migrate" checked> Copy existing snaps to the new folder</label></div>` : ''}
      </section>
      <section>
        <h3>Appearance</h3>
        <div class="field"><span>Theme</span><div class="seg" id="theme">${(['system', 'light', 'dark'] as const).map(t => `<button data-theme="${t}" class="${theme() === t ? 'on' : ''}">${t[0].toUpperCase() + t.slice(1)}</button>`).join('')}</div></div>
      </section>
      ${p.native ? `<section>
        <h3>Capture</h3>
        <div class="field"><span>Global shortcut</span><input id="hotkey" value="${esc(s.hotkey)}" placeholder="Press keys…" readonly><small class="muted">Click, then press a combination. Works while SnapNote runs in the tray.</small></div>
        ${isWindows ? `<label class="check"><input type="checkbox" id="winshifts" ${s.winShiftS !== false ? 'checked' : ''}> Replace Snipping Tool: <kbd>Win</kbd>+<kbd>Shift</kbd>+<kbd>S</kbd> and <kbd>Print Screen</kbd> open SnapNote</label>` : ''}
        <label class="check"><input type="checkbox" id="startos" ${s.startWithOs !== false ? 'checked' : ''}> Start SnapNote when I sign in (in the tray)</label>
        <label class="check"><input type="checkbox" id="openeditor" ${s.openEditor !== false ? 'checked' : ''}> Open the editor after a capture <span class="muted">– off: just copy and keep it in history, like Snipping Tool</span></label>
        <label class="check"><input type="checkbox" id="autocopy" ${s.autoCopy ? 'checked' : ''}> Keep the clipboard up to date – copy every capture and every edit automatically</label>
        <label class="check"><input type="checkbox" id="tray" ${s.closeToTray ? 'checked' : ''}> Keep running in the tray when the window is closed</label>
      </section>` : ''}
      ${p.native ? `<section>
        <h3>Updates</h3>
        <div class="row"><span>SnapNote <b id="app-version"></b></span>
          <button class="pill-btn" data-act="check-update">Check for updates</button></div>
        <label class="check"><input type="checkbox" id="autoupdate" ${load('autoUpdate', true) ? 'checked' : ''}> Check for updates automatically</label>
      </section>` : ''}
      <section>
        <h3>Keyboard shortcuts</h3>
        <div class="keys">${shortcutTable()}</div>
      </section>
    </div>`;
    m.classList.add('open');
    const close = () => m.classList.remove('open');
    m.onclick = async e => {
      if (e.target === m) return close();
      const b = (e.target as HTMLElement).closest('[data-act],[data-path],button[data-theme]') as HTMLElement | null;
      if (!b) return;
      const migrate = ($('#migrate') as HTMLInputElement | null)?.checked ?? true;
      const switchTo = async (path: string) => {
        await flush();
        try {
          entries = await p.setLibraryDir(path, migrate);
          info = await p.libraryInfo();
          refreshLists();
          setSync('saved');
          toast('Library folder updated');
          void openSettings();
        } catch (err) { toast(String(err), 'err'); }
      };
      if (b.dataset.theme) { setTheme(b.dataset.theme as Theme); void openSettings(); return; }
      if (b.dataset.act === 'check-update') { void runUpdateCheck(true); return; }
      if (b.dataset.act === 'close') close();
      else if (b.dataset.path) await switchTo(b.dataset.path);
      else if (b.dataset.act === 'pick') { const f = await p.pickFolder(); if (f) await switchTo(f); }
      else if (b.dataset.act === 'default') await switchTo(info.defaultDir);
    };
    m.onkeydown = e => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
    const save = async () => {
      const devRaw = ($('#devicename') as HTMLInputElement | null)?.value.trim() || '';
      const next = {
        ...s,
        deviceName: devRaw || null,
        hotkey: ($('#hotkey') as HTMLInputElement | null)?.value ?? s.hotkey,
        autoCopy: ($('#autocopy') as HTMLInputElement | null)?.checked ?? s.autoCopy,
        closeToTray: ($('#tray') as HTMLInputElement | null)?.checked ?? s.closeToTray,
        winShiftS: ($('#winshifts') as HTMLInputElement | null)?.checked ?? s.winShiftS,
        startWithOs: ($('#startos') as HTMLInputElement | null)?.checked ?? s.startWithOs,
        openEditor: ($('#openeditor') as HTMLInputElement | null)?.checked ?? s.openEditor,
      };
      try {
        await p.setSettings(next);
        info.settings = { ...next, libraryDir: info.settings.libraryDir };
        info.deviceName = devRaw || info.detectedDeviceName;
        toast('Settings saved');
      } catch (err) { toast(String(err), 'err'); }
    };
    $('#devicename').addEventListener('change', () => void save());
    $('#devicename').addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter') ($('#devicename') as HTMLInputElement).blur(); });
    if (p.native) {
      const hk = $('#hotkey') as HTMLInputElement;
      hk.addEventListener('keydown', e => {
        e.preventDefault(); e.stopPropagation();
        if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return;
        if (e.key === 'Backspace' || e.key === 'Delete') { hk.value = ''; void save(); return; }
        const parts = [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Super'].filter(Boolean) as string[];
        const key = e.code.startsWith('Key') ? e.code.slice(3) : e.code.startsWith('Digit') ? e.code.slice(5) : e.code;
        hk.value = [...parts, key].join('+');
        void save();
      });
      $('#autocopy').addEventListener('change', () => void save());
      $('#tray').addEventListener('change', () => void save());
      $('#winshifts')?.addEventListener('change', () => void save());
      $('#startos').addEventListener('change', () => void save());
      $('#autoupdate').addEventListener('change', e => store('autoUpdate', (e.target as HTMLInputElement).checked));
      void currentVersion().then(v => { $('#app-version').textContent = `v${v}`; });
      $('#openeditor').addEventListener('change', () => void save());
    }
    ($('.modal [data-act=close]') as HTMLElement).focus();
  }

  function setSync(state: 'saved' | 'error') {
    const c = info.cloud.find(c => info.dir.startsWith(c.path));
    $('#cloud-name').textContent = c ? c.name : p.native ? 'Local folder' : 'Browser';
    $('#cloud-state').textContent = state === 'error' ? 'Save failed' : c ? 'Synced folder' : 'Not synced';
    $('#btn-cloud').classList.toggle('err', state === 'error');
  }

  // ------------------------------------------------------------------ updates
  let pendingUpdate: UpdateInfo | null = null;
  const pill = $<HTMLButtonElement>('#update-pill');
  function renderUpdatePill() {
    pill.hidden = !pendingUpdate;
    if (!pendingUpdate) return;
    const v = pendingUpdate.version;
    pill.innerHTML = `${icon('save', 15)}<span>${pendingUpdate.install ? `Update to ${esc(v)} · restart` : `${esc(v)} available · download`}</span>`;
    pill.title = pendingUpdate.install ? 'Download, install and restart SnapNote' : 'Open the download page on GitHub';
  }
  async function runUpdateCheck(manual: boolean) {
    if (!p.native) return;
    try {
      pendingUpdate = await checkForUpdate();
      renderUpdatePill();
      if (manual) toast(pendingUpdate ? `SnapNote ${pendingUpdate.version} is available` : `You're up to date (v${await currentVersion()})`);
    } catch (e) {
      if (manual) toast(`Couldn't check for updates: ${e}`, 'err');
    }
  }
  pill.addEventListener('click', async () => {
    const u = pendingUpdate;
    if (!u) return;
    if (!u.install) { await p.openRepoPage(u.url); return; }
    await flush();
    pill.disabled = true;
    try {
      await u.install(pct => { pill.querySelector('span')!.textContent = `Updating… ${pct}%`; });
    } catch (e) {
      pill.disabled = false;
      toast(`Update failed – opening the download page`, 'err');
      renderUpdatePill();
      await p.openRepoPage(u.url);
    }
  });
  if (p.native && load('autoUpdate', true)) {
    setTimeout(() => void runUpdateCheck(false), 8000);
    setInterval(() => { if (load('autoUpdate', true)) void runUpdateCheck(false); }, 6 * 3600 * 1000);
  }

  // ------------------------------------------------------------------ keyboard
  let spaceArmed = false;
  window.addEventListener('keydown', e => {
    const t = e.target instanceof HTMLElement ? e.target : document.body;
    if (t.closest('input,textarea,select') || editor.isEditingText) return;
    if ($('#settings').classList.contains('open')) return;
    // AltGr (reported as Ctrl+Alt on Windows) types [ ] on many European layouts.
    const altGr = e.getModifierState?.('AltGraph') || (e.ctrlKey && e.altKey && /^[[\]{}]$/.test(e.key));
    const mod = (e.ctrlKey || e.metaKey) && !altGr;
    const k = e.key.toLowerCase();
    // Match brackets by character so every keyboard layout works.
    const fwd = e.key === ']' || e.key === '}' || (!altGr && e.code === 'BracketRight' && mod);
    const back = e.key === '[' || e.key === '{' || (!altGr && e.code === 'BracketLeft' && mod);
    if (document.body.classList.contains('show-gallery')) {
      if (e.key === 'Escape') showGallery(false);
      if (mod && k === 'f') { e.preventDefault(); gallery.focusSearch(); }
      return;
    }
    if (compare.isOpen) {
      if (mod && k === 'd' && e.shiftKey) { e.preventDefault(); compare.close(); }
      else if (compare.key(e)) e.preventDefault();
      return;
    }
    if (mod && e.shiftKey && k === 'r') {
      e.preventDefault();
      void setRefMode(!refMode);
      return;
    }
    if (refMode) {
      if (e.key === ' ') { if (!e.repeat) { spaceArmed = true; editor.spaceUsed = false; editor.setSpace(true); } e.preventDefault(); return; }
      if (mod) {
        if (k === 'g' && e.shiftKey) { e.preventDefault(); void setRefGhost(!refGhost); return; }
        if (k === 'z' && !e.shiftKey) { e.preventDefault(); editor.undo(); return; }
        if ((k === 'z' && e.shiftKey) || k === 'y') { e.preventDefault(); editor.redo(); return; }
        if (k === 'c') { e.preventDefault(); void copyImage(); return; }
        if (k === 'n') { e.preventDefault(); void capture(true); return; }
        if (k === 'a') { e.preventDefault(); editor.selectAll(); return; }
        if (k === '0') { e.preventDefault(); editor.fit(); return; }
        if (k === '1') { e.preventDefault(); editor.setZoom(1); return; }
        if (k === '=' || k === '+') { e.preventDefault(); editor.setZoom(editor.view.zoom * 1.25); return; }
        if (k === '-') { e.preventDefault(); editor.setZoom(editor.view.zoom / 1.25); return; }
        if (k === 'j' || k === 'd') { e.preventDefault(); editor.duplicateSelected(); return; }
        if (fwd || e.key === 'ArrowUp') { e.preventDefault(); editor.reorder(e.shiftKey ? 'top' : 'up'); return; }
        if (back || e.key === 'ArrowDown') { e.preventDefault(); editor.reorder(e.shiftKey ? 'bottom' : 'down'); return; }
        if (k === 'v') return; // paste handled by paste event
        return;
      }
      if (e.altKey) return;
      switch (k) {
        case 'g': editor.setGrayscale(!editor.grayscale); syncRefHud(); toast(editor.grayscale ? 'Grayscale on' : 'Grayscale off'); return;
        case 'h': if (editor.flipSelected('x')) toast('Flipped horizontal'); return;
        case 'v': if (editor.flipSelected('y')) toast('Flipped vertical'); return;
        case 'p': toast(editor.packImages() ? 'Images arranged' : 'Add 2+ images to auto-arrange'); return;
        case 't': void toggleRefAlwaysOnTop(); return;
        case 'r': if (editor.resetSelectedTransform()) toast('Reset transform'); return;
        case 'f': {
          const sel = editor.selected();
          if (sel.length === 1) editor.fitShape(sel[0]); else editor.fit();
          return;
        }
        case '0': editor.fit(); return;
        case '1': editor.setZoom(1); return;
        case '=': case '+': editor.setZoom(editor.view.zoom * 1.25); return;
        case '-': editor.setZoom(editor.view.zoom / 1.25); return;
      }
      switch (e.key) {
        case 'Escape': if (editor.selection.size) editor.select([]); return;
        case 'Delete': case 'Backspace': editor.deleteSelected(); e.preventDefault(); return;
        case 'ArrowLeft': editor.nudge(e.shiftKey ? -10 : -1, 0); e.preventDefault(); return;
        case 'ArrowRight': editor.nudge(e.shiftKey ? 10 : 1, 0); e.preventDefault(); return;
        case 'ArrowUp': editor.nudge(0, e.shiftKey ? -10 : -1); e.preventDefault(); return;
        case 'ArrowDown': editor.nudge(0, e.shiftKey ? 10 : 1); e.preventDefault(); return;
      }
      return;
    }
    if (e.key === ' ') { if (!e.repeat) { spaceArmed = true; editor.spaceUsed = false; editor.setSpace(true); } e.preventDefault(); return; }
    const video = doc.kind === 'video' && !mod && !e.altKey;
    if (video) {
      // Player keys. Arrows seek when nothing is selected (otherwise they nudge).
      const none = !editor.selection.size;
      if (k === 'k') { clip.toggle(); return; }
      if (e.key === ',' || e.key === '.') { e.preventDefault(); clip.step(e.key === '.' ? 1 : -1); return; }
      if (none && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault();
        clip.seek(clip.time + (e.key === 'ArrowRight' ? 1 : -1) * (e.shiftKey ? 5 : 1));
        return;
      }
      if (e.key === 'Home') { clip.seek(0); return; }
      if (e.key === 'End') { clip.seek(clip.duration); return; }
    }
    if (mod) {
      const handled = true;
      if (k === 'z' && !e.shiftKey) editor.undo();
      else if ((k === 'z' && e.shiftKey) || k === 'y') editor.redo();
      else if (k === 'c' && e.shiftKey) void copyText();
      else if (k === 'c' && e.altKey) void copyImage(true);
      else if (k === 'c') void copyImage();
      else if (k === 's') void saveAs();
      else if (k === 'n' && e.shiftKey) void capture(true);
      else if (k === 'n') void capture(false);
      else if (k === 'd' && e.shiftKey) void startCompare();
      else if (k === 'j' || k === 'd') editor.duplicateSelected();
      else if (k === 'a') editor.selectAll();
      else if (k === 'h') showGallery(true);
      else if (k === 'f') { showGallery(true); }
      else if (k === '0') editor.fit();
      else if (k === '1') editor.setZoom(1);
      else if (k === '=' || k === '+') editor.setZoom(editor.view.zoom * 1.25);
      else if (k === '-') editor.setZoom(editor.view.zoom / 1.25);
      else if (fwd || e.key === 'ArrowUp') editor.reorder(e.shiftKey ? 'top' : 'up');
      else if (back || e.key === 'ArrowDown') editor.reorder(e.shiftKey ? 'bottom' : 'down');
      else if (k === 'v') return; // paste handled by paste event
      else return;
      if (handled) e.preventDefault();
      return;
    }
    if (fwd) { e.preventDefault(); editor.stepSize(1, e.shiftKey); return; }
    if (back) { e.preventDefault(); editor.stepSize(-1, e.shiftKey); return; }
    if (e.altKey) return;
    if (/^Digit[0-9]$/.test(e.code)) {
      const n = Number(e.code.slice(5));
      editor.setOpacity(n === 0 ? 1 : n / 10);
      toast(`Opacity ${n === 0 ? 100 : n * 10}%`);
      return;
    }
    switch (e.key) {
      case 'Escape':
        if (editor.tool === 'crop') editor.setTool('select');
        else if (editor.selection.size) editor.select([]);
        else editor.setTool('select');
        return;
      case 'Delete': case 'Backspace': editor.deleteSelected(); e.preventDefault(); return;
      case 'Enter':
        if (editor.tool === 'crop') { editor.setTool('select'); return; }
        { const s = editor.selected()[0]; if (s?.type === 'text') editor.startTextEdit(s); else if (s?.type === 'marker') openMarkerPopover(s, editor.toScreen(s)); }
        return;
      case 'Tab': e.preventDefault(); toggleFocusMode(); return;
      case 'ArrowLeft': editor.nudge(e.shiftKey ? -10 : -1, 0); e.preventDefault(); return;
      case 'ArrowRight': editor.nudge(e.shiftKey ? 10 : 1, 0); e.preventDefault(); return;
      case 'ArrowUp': editor.nudge(0, e.shiftKey ? -10 : -1); e.preventDefault(); return;
      case 'ArrowDown': editor.nudge(0, e.shiftKey ? 10 : 1); e.preventDefault(); return;
    }
    const tool = TOOLS.find(x => x.key.toLowerCase() === k);
    if (tool && !e.repeat) editor.setTool(tool.id);
    else if (k === 'u') editor.setTool('rect');
    else if (k === 'm') editor.setTool('rect');
    else if (k === 'o') editor.setTool('ellipse');
  });
  window.addEventListener('keyup', e => {
    if (e.key !== ' ') return;
    editor.setSpace(false);
    // A tap of Space (no panning) plays / pauses a video.
    if (spaceArmed && doc.kind === 'video' && !editor.spaceUsed && !editor.isEditingText) clip.toggle();
    spaceArmed = false;
  });
  window.addEventListener('contextmenu', e => { if (!(e.target as HTMLElement).closest('input,textarea')) e.preventDefault(); });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => editor.readColors());
  window.addEventListener('snapnote-theme', () => editor.readColors());

  // ------------------------------------------------------------------ boot
  refreshLists();
  refreshPanels();
  refreshChrome();
  refreshTools();
  setSync('saved');
  editor.onView();
  // Open the latest snap so the app never starts blank if there is history.
  if (entries[0]) await openNote(entries[0].id);
  if (!(await p.launchedHidden())) requestAnimationFrame(() => p.win.show());
  if (!p.native) (window as any).__snapnote = { editor, platform: p, capture, copyText, openNote, get doc() { return doc; } };
}

type Theme = 'system' | 'light' | 'dark';
const isWindows = /Windows/.test(navigator.userAgent);
function theme(): Theme { return load<Theme>('theme', 'system'); }
function setTheme(t: Theme) {
  store('theme', t);
  if (t === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = t;
  window.dispatchEvent(new Event('snapnote-theme'));
}

function hintFor(t: Tool): string {
  const m = `<kbd>${MOD}</kbd>`;
  const common = `<kbd>[</kbd> <kbd>]</kbd> size · <kbd>1</kbd>–<kbd>0</kbd> opacity · <kbd>Space</kbd> pan · <kbd>Tab</kbd> focus mode`;
  const map: Partial<Record<Tool, string>> = {
    select: `Drag to move · Right-drag or <kbd>Space</kbd>+drag to pan · <kbd>Shift</kbd> multi-select · <kbd>Alt</kbd>-drag duplicate · ${m}<kbd>J</kbd> duplicate · ${m}<kbd>↑</kbd>/<kbd>↓</kbd> or ${m}<kbd>]</kbd>/<kbd>[</kbd> layer order`,
    crop: 'Drag the edges or draw a new area · <kbd>Enter</kbd> apply · <kbd>Esc</kbd> done',
    arrow: `Drag to draw · Select to drag midpoints & add control points (double-click a point to remove) · <kbd>Shift</kbd> snaps angles · ${common}`,
    line: `Drag to draw · Select to drag midpoints & add control points (double-click a point to remove) · <kbd>Shift</kbd> snaps angles · ${common}`,
    rect: `Drag to draw · <kbd>Shift</kbd> square · <kbd>Alt</kbd> from centre · ${common}`,
    ellipse: `Drag to draw · <kbd>Shift</kbd> circle · <kbd>Alt</kbd> from centre · ${common}`,
    brush: `Draw freehand · <kbd>Shift</kbd> straight line · ${common}`,
    highlight: `Draw over text · <kbd>Shift</kbd> straight line · ${common}`,
    text: `Click to type · <kbd>${MOD}</kbd><kbd>Enter</kbd> finish · ${common}`,
    marker: `Click to drop the next number, then type the note · <kbd>Enter</kbd> done · ${common}`,
    blur: `Drag over sensitive info · <kbd>[</kbd> <kbd>]</kbd> strength`,
  };
  return map[t] ?? '';
}

function shortcutTable(): string {
  const rows: [string, string][] = [
    [`${MOD}+N`, 'New capture'], [`${MOD}+Shift+N`, 'Capture & append'],
    [`${MOD}+C`, 'Copy image'], [`${MOD}+Shift+C`, 'Copy annotation text'], [`${MOD}+Alt+C`, 'Copy original'],
    [`${MOD}+S`, 'Save as'], [`${MOD}+V`, 'Paste image'], [`${MOD}+Z / ${MOD}+Shift+Z`, 'Undo / redo'],
    ...TOOLS.map(t => [t.key, t.label] as [string, string]),
    ['[ / ]', 'Size − / + (Shift: bigger steps)'], ['1 … 9, 0', 'Opacity 10% … 100%'],
    [`${MOD}+J`, 'Duplicate layer'], [`${MOD}+↑ / ↓  or  ${MOD}+] / [`, 'Bring forward / send backward (Shift: front / back)'],
    ['Space + drag', 'Pan'], [`${MOD}+wheel`, 'Zoom'], [`${MOD}+0 / ${MOD}+1`, 'Fit / 100%'],
    ['Tab', 'Focus mode (hide chrome)'], [`${MOD}+H`, 'History'],
    [`${MOD}+Shift+D`, 'Compare two screenshots (A auto-align · H highlight changes · S swap)'],
    [`${MOD}+Shift+R`, 'ReferenceSnap mode (PureRef-style floating board)'],
    ['G / H / V / P / F / T / R', 'ReferenceSnap: grayscale · flip H/V · pack grid · fit · on top · reset'],
    [`${MOD}+Shift+G`, 'ReferenceSnap: toggle ghost (click-through) mode'],
    ['Space (tap) / K', 'Video: play / pause'], [', / .', 'Video: previous / next frame'],
    ['← / → (nothing selected)', 'Video: seek 1 s (Shift: 5 s)'], ['Home / End', 'Video: start / end'],
  ];
  return rows.map(([k, v]) => `<div><kbd>${esc(k)}</kbd><span>${esc(v)}</span></div>`).join('');
}

function shell(p: Platform): string {
  const tb = (id: string, ic: string, label: string, tip: string, cls = '') =>
    `<button class="tb ${cls}" id="${id}" title="${tip}">${icon(ic, 20)}<span>${label}</span></button>`;
  return `
  <div class="app">
    <header class="topbar" data-tauri-drag-region>
      <div class="brand" data-tauri-drag-region><span class="logo">${icon('marker', 18)}</span><b>SnapNote</b></div>
      <div class="group">
        <div class="split cap">
          ${tb('btn-capture', 'camera', 'Capture', `New capture (${MOD}+N)`, 'accent')}
          <button class="tb caret" id="btn-capture-menu" title="Capture mode & delay">${icon('chevronDown', 14)}</button>
        </div>
        ${tb('btn-video', 'video', 'Record', 'Record the screen')}
        ${tb('btn-append', 'append', 'Append', `Capture and append to this SnapNote (${MOD}+Shift+N)`)}
        ${tb('btn-compare', 'compare', 'Compare', `Compare two screenshots with a slider (${MOD}+Shift+D)`)}
        ${tb('btn-ref', 'reference', 'Reference', `ReferenceSnap mode – floating PureRef-style board (${MOD}+Shift+R)`)}
      </div>
      <div class="group compact">
        <button class="tb icon-only" id="btn-undo" title="Undo (${MOD}+Z)">${icon('undo', 18)}</button>
        <button class="tb icon-only" id="btn-redo" title="Redo (${MOD}+Shift+Z)">${icon('redo', 18)}</button>
      </div>
      <div class="title-wrap" data-tauri-drag-region><input id="doc-title" spellcheck="false" placeholder="" aria-label="Snap title"></div>
      <button class="update-pill" id="update-pill" hidden></button>
      <div class="group">
        <button class="tb sync" id="btn-cloud" title="Library & cloud sync">${icon('cloud', 20)}<span class="stack"><b id="cloud-name">Local</b><small id="cloud-state"></small></span></button>
        ${tb('btn-gallery', 'gallery', 'History', `All snaps (${MOD}+H)`)}
        <button class="tb icon-only" id="btn-layers" title="Pin layers panel">${icon('layers', 18)}</button>
      </div>
      <div class="split quick">
        <button class="primary" id="btn-copy" title="Copy image with annotations (${MOD}+C)">${icon('copy', 16)}<span>Quick Copy</span></button>
        <button class="primary caret" id="btn-copy-menu" title="More copy options">${icon('chevronDown', 14)}</button>
      </div>
      ${p.native ? `<div class="winctl">
        <button id="win-min" title="Minimize">${icon('min', 16)}</button>
        <button id="win-max" title="Maximize">${icon('max', 14)}</button>
        <button id="win-close" class="close" title="Close">${icon('close', 16)}</button>
      </div>` : '<div class="winctl"><button id="win-min" hidden></button><button id="win-max" hidden></button><button id="win-close" hidden></button></div>'}
    </header>

    <div class="body">
      <nav class="rail" aria-label="Tools">
        <div id="rail-tools">
          ${TOOL_GROUPS.map(g => `<div class="rail-group">${g.map(id => { const t = TOOLS.find(x => x.id === id)!; return `<button data-tool="${t.id}" title="${t.label} (${t.key})" aria-label="${t.label}">${icon(t.icon, 20)}<kbd>${t.key}</kbd></button>`; }).join('')}</div>`).join('')}
        </div>
        <div class="rail-spacer"></div>
        <button id="btn-settings" title="Settings">${icon('settings', 20)}</button>
      </nav>

      <main class="stage" id="stage">
        <div id="canvas-host"></div>
        <div class="ref-hud" id="ref-hud" role="toolbar" aria-label="ReferenceSnap controls">
          <div class="ref-drag" data-tauri-drag-region title="Drag window (or right-drag anywhere)">${icon('drag', 15)}</div>
          <button id="ref-aot" title="Always on top (T)">${icon('pin', 15)}</button>
          <button id="ref-gray" title="Grayscale (G)">${icon('grayscale', 15)}</button>
          <button id="ref-fliph" title="Flip horizontal (H)">${icon('flipH', 15)}</button>
          <button id="ref-flipv" title="Flip vertical (V)">${icon('flipV', 15)}</button>
          <button id="ref-pack" title="Auto-arrange grid (P)">${icon('pack', 15)}</button>
          <button id="ref-reset" title="Reset transform (R)">${icon('reset', 15)}</button>
          <button id="ref-fit" title="Fit all (F)">${icon('fit', 15)}</button>
          <button id="ref-cap" title="Capture & add to board (${MOD}+N)">${icon('camera', 15)}</button>
          <div class="ref-sep"></div>
          <label class="ref-op" title="Window opacity">
            <input id="ref-opacity" type="range" min="20" max="100" step="5" value="100">
            <span id="ref-opacity-val">100%</span>
          </label>
          ${p.native ? `<button id="ref-ghost" title="Ghost / click-through mode (${MOD}+Shift+G to exit)">${icon('ghost', 15)}</button>` : ''}
          <div class="ref-sep"></div>
          <button id="ref-exit" class="ref-exit" title="Exit ReferenceSnap (${MOD}+Shift+R)">${icon('close', 15)}<span>Exit</span></button>
        </div>
        <div class="ref-ghost-badge" id="ref-ghost-badge">Ghost mode · <kbd>${MOD}+Shift+G</kbd> to interact</div>
        <div class="timeline" id="timeline"></div>
        <div class="ctxbar" id="ctxbar"></div>
        <div class="empty-state">
          <div class="empty-card">
            <div class="empty-icon">${icon('camera', 30)}</div>
            <h1>Capture something</h1>
            <p>Snip an area, a window or the whole screen – then mark it up and copy it anywhere.</p>
            <button class="primary big" id="empty-capture">${icon('camera', 18)} New capture <kbd>${isWindows && p.native ? 'Win+Shift+S' : `${MOD}+N`}</kbd></button>
            <p class="muted small">${p.native ? 'Global shortcut works from anywhere. ' : ''}You can also paste (${MOD}+V) or drop an image here.</p>
          </div>
        </div>
        <div class="hint" id="hint"></div>
        <div class="zoom">
          <button id="zoom-out" title="Zoom out (${MOD}+−)">${icon('minus', 16)}</button>
          <button id="zoom-val" title="Fit (${MOD}+0)">100%</button>
          <button id="zoom-in" title="Zoom in (${MOD}++)">${icon('plus', 16)}</button>
          <button id="zoom-fit" title="Fit to window (${MOD}+0)">${icon('fit', 15)}</button>
        </div>
        <div class="marker-pop" id="marker-pop"><span class="lnum">1</span><textarea rows="1" placeholder="What should change here?"></textarea><kbd>Enter</kbd></div>
        <div class="edge-hint right"></div>
      </main>

      <aside class="side autohide" id="side">
        <section class="card layers-card">
          <header><h3>Layers</h3><button class="mini pin" data-pin="side" title="Pin panel">${icon('pin', 14)}</button></header>
          <ul class="layer-list" id="layers"></ul>
        </section>
        <section class="card ann-card">
          <header><h3>Annotations <span class="muted" id="ann-count"></span></h3></header>
          <ol class="ann-list" id="annotations"></ol>
          <button class="primary full" id="copy-text">${icon('copyText', 16)} Copy Text</button>
        </section>
      </aside>
    </div>

    <footer class="history autohide" id="history">
      <header>
        <h3>${icon('gallery', 15)} Snap History <span class="muted" id="history-count"></span></h3>
        <div class="search small">${icon('search', 14)}<input id="strip-search" type="search" placeholder="Search snaps…" aria-label="Search snap history"></div>
        <button class="mini pin" data-pin="history" title="Pin history">${icon('pin', 14)}</button>
      </header>
      <div class="strip-wrap">
        <button class="mini nav" id="strip-prev">${icon('chevronLeft', 16)}</button>
        <div class="strip" id="strip"><div class="strip-inner"></div></div>
        <button class="mini nav" id="strip-next">${icon('chevronRight', 16)}</button>
      </div>
    </footer>
    <div class="edge-hint bottom"></div>

    <div id="gallery-host"></div>
  </div>

  <div class="menu" id="capture-menu"></div>
  <div class="menu" id="copy-menu">
    <button class="menu-item" data-act="image">${icon('copy', 16)}<span>Copy image</span><kbd>${MOD}+C</kbd></button>
    <button class="menu-item" data-act="text">${icon('copyText', 16)}<span>Copy annotation text</span><kbd>${MOD}+⇧+C</kbd></button>
    <button class="menu-item" data-act="original">${icon('image', 16)}<span>Copy original</span><kbd>${MOD}+Alt+C</kbd></button>
    <div class="menu-sep"></div>
    <button class="menu-item" data-act="save">${icon('save', 16)}<span>Save as…</span><kbd>${MOD}+S</kbd></button>
    <button class="menu-item video-only" data-act="save-original">${icon('video', 16)}<span>Save original video…</span></button>
  </div>
  <div class="recbar" id="exportbar"><span class="spin"></span><span id="export-text">Exporting video…</span><button id="export-cancel">Cancel</button></div>
  <div class="recbar" id="recbar"><span class="dot"></span><span id="rec-time">00:00</span><button id="rec-stop">${icon('stop', 14)} Stop</button></div>
  <div class="overlay-modal" id="settings"></div>`;
}

export { h };
