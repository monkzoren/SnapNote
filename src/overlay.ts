// Full-screen selection overlay shown on each monitor during a capture.
// Shows the frozen screenshot, dims it, and lets the user pick a region,
// a window, a free-form shape or the whole screen.

import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { icon } from './ui/icons';

type Mode = 'rect' | 'window' | 'free' | 'full';
interface WinRect { x: number; y: number; w: number; h: number; title: string }
interface Info { width: number; height: number; scale: number; mode: Mode; generation: number; windows: WinRect[] }

export function startOverlay(index: number) {
  document.body.classList.add('overlay-mode');
  document.body.innerHTML = `
    <canvas id="ov"></canvas>
    <div class="ov-bar" id="bar">
      <button data-mode="rect" title="Rectangle (1)">${icon('rect')}</button>
      <button data-mode="window" title="Window (2)">${icon('window')}</button>
      <button data-mode="free" title="Free-form (3)">${icon('freeform')}</button>
      <button data-mode="full" title="Full screen (4)">${icon('fullscreen')}</button>
      <span class="sep"></span>
      <button data-act="cancel" title="Cancel (Esc)">${icon('close')}</button>
    </div>
    <div class="ov-hint" id="hint"></div>`;
  const cv = document.getElementById('ov') as HTMLCanvasElement;
  const ctx = cv.getContext('2d', { alpha: false })!;
  const bar = document.getElementById('bar')!;
  const hint = document.getElementById('hint')!;
  let info: Info | null = null;
  let frame: ImageBitmap | HTMLCanvasElement | null = null;
  let mode: Mode = 'rect';
  let drag: { x: number; y: number } | null = null;
  let cur = { x: -1, y: -1 };
  let sel: { x: number; y: number; w: number; h: number } | null = null;
  let path: [number, number][] = [];
  let hoverWin: WinRect | null = null;
  let raf = 0;
  let done = false;

  const scale = () => (info ? info.width / window.innerWidth : 1); // physical px per CSS px

  const setMode = (m: Mode) => {
    mode = m;
    bar.querySelectorAll('button[data-mode]').forEach(b => b.classList.toggle('on', (b as HTMLElement).dataset.mode === m));
    hint.textContent = {
      rect: 'Drag to select an area',
      window: 'Click a window',
      free: 'Draw around what you want to keep',
      full: 'Click to capture this screen',
    }[m];
    sel = null; path = [];
    request();
  };

  async function arm() {
    done = false;
    sel = null; path = []; drag = null; hoverWin = null;
    try {
      info = await invoke<Info>('overlay_info', { index });
    } catch {
      return; // pre-warmed at startup: nothing captured yet, stay hidden
    }
    const buf = await invoke<ArrayBuffer>('overlay_frame', { index });
    const dv = new DataView(buf);
    const w = dv.getUint32(0, true), h = dv.getUint32(4, true);
    const data = new ImageData(new Uint8ClampedArray(buf, 8, w * h * 4), w, h);
    frame = await createImageBitmap(data);
    cv.width = w; cv.height = h;
    setMode(info.mode === 'full' ? 'rect' : info.mode);
    draw();
    await invoke('overlay_ready', { index, generation: info.generation });
    window.focus();
  }

  function request() {
    if (!raf) raf = requestAnimationFrame(() => { raf = 0; draw(); });
  }

  function draw() {
    if (!frame || !info) return;
    const k = scale();
    ctx.drawImage(frame, 0, 0);
    ctx.fillStyle = 'rgba(8,8,12,0.45)';
    ctx.fillRect(0, 0, cv.width, cv.height);
    const reveal = (fn: () => void) => {
      ctx.save(); ctx.beginPath(); fn(); ctx.clip(); ctx.drawImage(frame!, 0, 0); ctx.restore();
    };
    ctx.lineWidth = 2 * k;
    ctx.strokeStyle = '#8b6cff';
    let r: typeof sel = null;
    if (mode === 'rect' && sel) r = sel;
    if (mode === 'window' && hoverWin) r = hoverWin;
    if (mode === 'full') r = { x: 0, y: 0, w: cv.width, h: cv.height };
    if (r) {
      reveal(() => ctx.rect(r!.x, r!.y, r!.w, r!.h));
      ctx.strokeRect(r.x, r.y, r.w, r.h);
      sizeTag(`${Math.round(r.w)} × ${Math.round(r.h)}`, r.x, r.y + r.h + 8 * k, k);
    }
    if (mode === 'free' && path.length > 1) {
      const pathFn = () => { ctx.moveTo(path[0][0], path[0][1]); for (const p of path) ctx.lineTo(p[0], p[1]); ctx.closePath(); };
      reveal(pathFn);
      ctx.beginPath(); pathFn(); ctx.stroke();
    }
    // crosshair
    if ((mode === 'rect' || mode === 'free') && !drag && cur.x >= 0) {
      ctx.strokeStyle = 'rgba(255,255,255,0.55)';
      ctx.lineWidth = 1 * k;
      ctx.setLineDash([4 * k, 4 * k]);
      ctx.beginPath();
      ctx.moveTo(cur.x, 0); ctx.lineTo(cur.x, cv.height);
      ctx.moveTo(0, cur.y); ctx.lineTo(cv.width, cur.y);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  function sizeTag(t: string, x: number, y: number, k: number) {
    ctx.font = `600 ${12 * k}px 'Segoe UI', system-ui, sans-serif`;
    const w = ctx.measureText(t).width + 14 * k;
    y = Math.min(y, cv.height - 30 * k);
    ctx.fillStyle = '#7c5cff';
    ctx.beginPath(); ctx.roundRect(x, y, w, 22 * k, 6 * k); ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.textBaseline = 'middle';
    ctx.fillText(t, x + 7 * k, y + 11.5 * k);
  }

  const pt = (e: MouseEvent) => ({ x: e.clientX * scale(), y: e.clientY * scale() });

  async function finish(region: { x: number; y: number; w: number; h: number }, poly?: [number, number][]) {
    if (done) return;
    if (region.w < 3 || region.h < 3) { sel = null; path = []; request(); return; }
    done = true;
    await invoke('finish_capture', { index, region, path: poly ?? null });
  }

  cv.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    cv.setPointerCapture(e.pointerId);
    const p = pt(e);
    if (mode === 'window') { if (hoverWin) void finish(clip(hoverWin)); return; }
    if (mode === 'full') { void finish({ x: 0, y: 0, w: cv.width, h: cv.height }); return; }
    drag = p;
    if (mode === 'free') path = [[p.x, p.y]];
    sel = { x: p.x, y: p.y, w: 0, h: 0 };
    request();
  });
  cv.addEventListener('pointermove', e => {
    cur = pt(e);
    if (mode === 'window' && info) {
      hoverWin = info.windows.find(w => cur.x >= w.x && cur.y >= w.y && cur.x < w.x + w.w && cur.y < w.y + w.h) ?? null;
    }
    if (drag) {
      if (mode === 'free') path.push([cur.x, cur.y]);
      else {
        let w = cur.x - drag.x, h = cur.y - drag.y;
        if (e.shiftKey) { const m = Math.max(Math.abs(w), Math.abs(h)); w = Math.sign(w || 1) * m; h = Math.sign(h || 1) * m; }
        sel = { x: Math.min(drag.x, drag.x + w), y: Math.min(drag.y, drag.y + h), w: Math.abs(w), h: Math.abs(h) };
      }
    }
    request();
  });
  cv.addEventListener('pointerup', () => {
    if (!drag) return;
    drag = null;
    if (mode === 'free' && path.length > 2) {
      const xs = path.map(p => p[0]), ys = path.map(p => p[1]);
      const x = Math.min(...xs), y = Math.min(...ys);
      void finish({ x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y }, path);
    } else if (sel) void finish(sel);
  });

  function clip(r: WinRect) {
    const x = Math.max(0, r.x), y = Math.max(0, r.y);
    return { x, y, w: Math.min(cv.width, r.x + r.w) - x, h: Math.min(cv.height, r.y + r.h) - y };
  }

  bar.addEventListener('click', e => {
    const b = (e.target as HTMLElement).closest('button');
    if (!b) return;
    if (b.dataset.act === 'cancel') void invoke('cancel_capture');
    else if (b.dataset.mode) void invoke('set_capture_mode', { mode: b.dataset.mode });
  });
  window.addEventListener('keydown', e => {
    if (e.key === 'Escape') void invoke('cancel_capture');
    const m = ({ '1': 'rect', '2': 'window', '3': 'free', '4': 'full' } as Record<string, Mode>)[e.key];
    if (m) void invoke('set_capture_mode', { mode: m });
    if (e.key === 'Enter' && mode === 'full') void finish({ x: 0, y: 0, w: cv.width, h: cv.height });
  });
  window.addEventListener('contextmenu', e => e.preventDefault());

  // Only events addressed to this overlay window (one per monitor).
  void getCurrentWebviewWindow().listen('overlay-arm', () => void arm());
  void listen<Mode>('overlay-mode', async e => {
    if (e.payload === 'window' && info && !info.windows.length) info = await invoke<Info>('overlay_info', { index });
    setMode(e.payload);
  });
  void arm();
}
