import type { Editor, ToolStyle } from '../editor/editor';
import { styleOf, layerName, DEFAULT_SPAN } from '../editor/editor';
import { annotationsInOrder, markerNumber, fmtTime, type Shape, type Tool } from '../editor/doc';
import { setTiming } from './timeline';
import { icon } from './icons';
import { esc } from './dom';

export const SWATCHES = ['#ef4444', '#f97316', '#facc15', '#22c55e', '#3b82f6', '#7c5cff', '#ec4899', '#ffffff', '#1c1d24'];

const TYPE_ICON: Record<Shape['type'], string> = {
  image: 'image', rect: 'rect', ellipse: 'ellipse', blur: 'blur', brush: 'brush',
  highlight: 'highlight', text: 'text', marker: 'marker', line: 'line', arrow: 'arrow',
};

// ---------------------------------------------------------------- Layers
export function renderLayers(list: HTMLElement, ed: Editor) {
  const shapes = [...ed.doc.shapes].reverse(); // top first
  list.innerHTML = shapes.map(s => {
    const sel = ed.selection.has(s.id);
    const swatch = s.type === 'marker'
      ? `<span class="lnum" style="background:${s.color}">${markerNumber(ed.doc, s)}</span>`
      : `<span class="licon"${'color' in s ? ` style="color:${s.color}"` : ''}>${icon(TYPE_ICON[s.type], 16)}</span>`;
    return `<li class="layer${sel ? ' sel' : ''}${s.visible ? '' : ' hidden'}" data-id="${s.id}">
      ${swatch}<span class="lname" title="Double-click to rename">${esc(layerName(s, ed.doc))}</span>
      <button class="mini${s.visible ? '' : ' off'}" data-act="vis" title="${s.visible ? 'Hide' : 'Show'}">${icon(s.visible ? 'eye' : 'eyeOff', 15)}</button>
      <button class="mini${s.locked ? ' on' : ' off'}" data-act="lock" title="${s.locked ? 'Unlock' : 'Lock'}">${icon(s.locked ? 'lock' : 'unlock', 15)}</button>
    </li>`;
  }).join('') || '<li class="empty">No layers yet</li>';
}

export function bindLayers(list: HTMLElement, ed: Editor) {
  list.addEventListener('click', e => {
    const t = e.target as HTMLElement;
    const li = t.closest('.layer') as HTMLElement | null;
    if (!li) return;
    const id = li.dataset.id!;
    const s = ed.find(id);
    if (!s) return;
    const act = (t.closest('[data-act]') as HTMLElement | null)?.dataset.act;
    if (act === 'vis') { ed.patchShape(id, { visible: !s.visible }); return; }
    if (act === 'lock') { ed.patchShape(id, { locked: !s.locked }); if (!s.locked) ed.selection.delete(id); return; }
    if (e.shiftKey || e.ctrlKey || e.metaKey) {
      ed.selection.has(id) ? ed.selection.delete(id) : ed.selection.add(id);
      ed.select([], true);
    } else ed.select([id]);
  });
  list.addEventListener('dblclick', e => {
    const name = (e.target as HTMLElement).closest('.lname') as HTMLElement | null;
    const li = name?.closest('.layer') as HTMLElement | null;
    if (!name || !li) return;
    const s = ed.find(li.dataset.id!);
    if (!s) return;
    const input = document.createElement('input');
    input.className = 'rename';
    input.value = layerName(s, ed.doc);
    name.replaceWith(input);
    input.focus(); input.select();
    const done = (save: boolean) => {
      if (save) ed.patchShape(s.id, { name: input.value.trim() });
      else ed.onChange();
    };
    input.addEventListener('keydown', ev => {
      ev.stopPropagation();
      if (ev.key === 'Enter') done(true);
      if (ev.key === 'Escape') done(false);
    });
    input.addEventListener('blur', () => done(true), { once: true });
  });
  // drag to reorder (pointer-based: works in every webview, unlike HTML5 DnD)
  enableReorder(list, '.layer', null, (dragId, targetId, above) => {
    const targetIdx = ed.doc.shapes.findIndex(s => s.id === targetId);
    // list is reversed: "above" in the list = higher z-index
    ed.moveLayer(dragId, above ? targetIdx + 1 : targetIdx);
  });
}

// ---------------------------------------------------------------- Annotations list
export function renderAnnotations(list: HTMLElement, ed: Editor) {
  const items = annotationsInOrder(ed.doc);
  list.innerHTML = items.map(s => {
    const badge = s.type === 'marker'
      ? `<span class="lnum" style="background:${s.color}">${markerNumber(ed.doc, s)}</span>`
      : `<span class="licon" style="color:${s.color}">${icon('text', 16)}</span>`;
    const placeholder = s.type === 'marker' ? 'Describe feedback point…' : 'Text annotation…';
    return `
    <li data-id="${s.id}" class="${ed.selection.has(s.id) ? 'sel' : ''}">
      ${badge}
      <textarea rows="1" placeholder="${placeholder}" spellcheck="true">${esc(s.text)}</textarea>
    </li>`;
  }).join('') || `<li class="empty">Use text <kbd>T</kbd> or numbered markers <kbd>N</kbd> to add annotation notes.</li>`;
  list.querySelectorAll('textarea').forEach(autoGrow);
}

function autoGrow(t: HTMLTextAreaElement) {
  t.style.height = 'auto';
  t.style.height = `${t.scrollHeight}px`;
}

export function bindAnnotations(list: HTMLElement, ed: Editor) {
  list.addEventListener('input', e => {
    const t = e.target as HTMLTextAreaElement;
    const id = (t.closest('li') as HTMLElement).dataset.id!;
    autoGrow(t);
    ed.patchShape(id, { text: t.value }, false);
  });
  list.addEventListener('change', () => ed.commit());
  list.addEventListener('focusin', e => {
    const li = (e.target as HTMLElement).closest('li') as HTMLElement | null;
    if (li?.dataset.id) {
      list.querySelectorAll('li.sel').forEach(x => x.classList.remove('sel'));
      li.classList.add('sel');
      ed.selection.clear();
      ed.selection.add(li.dataset.id);
      ed.requestRender();
    }
  });
  list.addEventListener('keydown', e => {
    e.stopPropagation();
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); (e.target as HTMLElement).blur(); }
  });
  // drag the badge or text icon to reorder in the layer stack
  enableReorder(list, 'li', '.lnum, .licon', (dragId, targetId, above) => {
    const targetIdx = ed.doc.shapes.findIndex(s => s.id === targetId);
    if (targetIdx < 0) return;
    // list is bottom → top: "above" in the list = lower layer index
    ed.moveAnnotation(dragId, above ? targetIdx : targetIdx + 1);
  });
}

/**
 * Press-and-drag reordering for a vertical list. The item follows the
 * pointer, a line shows where it will land, and the list auto-scrolls.
 */
function enableReorder(
  list: HTMLElement, itemSel: string, handleSel: string | null,
  onMove: (dragId: string, targetId: string, above: boolean) => void,
) {
  let st: { id: string; el: HTMLElement; y0: number; scroll0: number; started: boolean; pid: number } | null = null;
  let target: { id: string; above: boolean } | null = null;
  let scrollTimer = 0;
  let lastY = 0;

  const clearMarks = () => list.querySelectorAll('.drop-above,.drop-below').forEach(x => x.classList.remove('drop-above', 'drop-below'));
  const end = () => {
    clearInterval(scrollTimer);
    if (st) { st.el.classList.remove('dragging'); st.el.style.transform = ''; }
    list.classList.remove('reordering');
    clearMarks();
    st = null;
    target = null;
  };
  const update = (y: number) => {
    if (!st) return;
    lastY = y;
    st.el.style.transform = `translateY(${y - st.y0 + list.scrollTop - st.scroll0}px)`;
    clearMarks();
    target = null;
    for (const li of list.querySelectorAll<HTMLElement>(itemSel)) {
      if (li === st.el || !li.dataset.id) continue;
      const r = li.getBoundingClientRect();
      if (y >= r.top && y < r.bottom) {
        const above = y < r.top + r.height / 2;
        li.classList.add(above ? 'drop-above' : 'drop-below');
        target = { id: li.dataset.id, above };
        break;
      }
    }
  };

  list.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    const t = e.target as HTMLElement;
    if (handleSel ? !t.closest(handleSel) : t.closest('button,input,textarea')) return;
    const el = t.closest(itemSel) as HTMLElement | null;
    if (!el?.dataset.id) return;
    st = { id: el.dataset.id, el, y0: e.clientY, scroll0: list.scrollTop, started: false, pid: e.pointerId };
  });
  window.addEventListener('pointermove', e => {
    if (!st || e.pointerId !== st.pid) return;
    if (!st.started) {
      if (Math.abs(e.clientY - st.y0) < 4) return;
      st.started = true;
      st.el.classList.add('dragging');
      list.classList.add('reordering');
      try { list.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      clearInterval(scrollTimer);
      scrollTimer = window.setInterval(() => {
        const r = list.getBoundingClientRect();
        const d = lastY < r.top + 28 ? -10 : lastY > r.bottom - 28 ? 10 : 0;
        if (d) { list.scrollTop += d; update(lastY); }
      }, 30);
    }
    e.preventDefault();
    update(e.clientY);
  });
  window.addEventListener('pointerup', e => {
    if (!st || e.pointerId !== st.pid) return;
    const s = st, tgt = target;
    end();
    if (s.started && tgt && tgt.id !== s.id) onMove(s.id, tgt.id, tgt.above);
  });
  window.addEventListener('pointercancel', end);
}

// ---------------------------------------------------------------- Context bar (properties)
const TOOL_PROPS: Record<Tool, ('color' | 'lineStyle' | 'width' | 'fill' | 'size' | 'bg' | 'blur' | 'opacity')[]> = {
  select: [], crop: [],
  arrow: ['color', 'lineStyle', 'width', 'opacity'], line: ['color', 'lineStyle', 'width', 'opacity'],
  rect: ['color', 'width', 'fill', 'opacity'], ellipse: ['color', 'width', 'fill', 'opacity'],
  brush: ['color', 'width', 'opacity'], highlight: ['color', 'width', 'opacity'],
  text: ['color', 'size', 'bg', 'opacity'], marker: ['color', 'size', 'opacity'],
  blur: ['blur', 'opacity'],
};

export function renderContextBar(bar: HTMLElement, ed: Editor) {
  const sel = ed.selected();
  let props: (typeof TOOL_PROPS)[Tool];
  let st: ToolStyle;
  let title: string;
  if (sel.length) {
    const t = sel[0].type === 'image' ? 'select' : (sel[0].type as Tool);
    props = sel[0].type === 'image' ? ['opacity'] : TOOL_PROPS[t];
    st = styleOf(sel[0], ed.styles[t]);
    title = sel.length > 1 ? `${sel.length} selected` : layerName(sel[0], ed.doc);
  } else {
    props = TOOL_PROPS[ed.tool];
    st = ed.styles[ed.tool];
    title = '';
  }
  if (ed.tool === 'crop') {
    const c = ed.doc.crop;
    bar.innerHTML = `<span class="ctx-title">Crop · ${c.w} × ${c.h}</span>
      <button class="pill-btn" data-act="crop-reset">Reset</button>
      <button class="pill-btn primary" data-act="crop-done">${icon('check', 16)} Done</button>`;
    bar.classList.add('show');
    return;
  }
  if (!props.length) { bar.classList.remove('show'); return; }
  const sizeLabel = (ed.tool === 'text' || sel[0]?.type === 'text') ? 'Font' : 'Size';
  const parts: string[] = [];
  if (title) parts.push(`<span class="ctx-title">${esc(title)}</span>`);
  if (props.includes('color')) {
    parts.push(`<div class="swatches">${SWATCHES.map(c => `<button class="sw${c.toLowerCase() === st.color.toLowerCase() ? ' on' : ''}" data-color="${c}" style="--c:${c}" title="${c}"></button>`).join('')}
      <label class="sw custom" title="Custom colour"><input type="color" value="${st.color}" data-act="color"></label></div>`);
  }
  if (props.includes('lineStyle')) {
    const ls = st.lineStyle ?? 'straight';
    parts.push(`<div class="seg" title="Line shape">
      <button class="${ls === 'straight' ? 'on' : ''}" data-line="straight" title="Straight">Straight</button>
      <button class="${ls === 'elbow' ? 'on' : ''}" data-line="elbow" title="90° angles">90°</button>
      <button class="${ls === 'curved' ? 'on' : ''}" data-line="curved" title="Smooth curve">Curved</button>
    </div>`);
    if (sel.some(s => (s.type === 'line' || s.type === 'arrow') && s.pts?.length)) {
      parts.push(`<button class="pill-btn" data-act="line-reset" title="Remove all control points">Reset points</button>`);
    }
  }
  if (props.includes('width')) parts.push(slider('width', 'Size', st.width, 1, 60, 'px', '[ ]'));
  if (props.includes('size')) parts.push(slider('size', sizeLabel, st.size, 8, 120, 'px', '[ ]'));
  if (props.includes('fill')) parts.push(`<button class="pill-btn${st.fill ? ' on' : ''}" data-act="fill">Fill</button>`);
  if (props.includes('bg')) parts.push(`<button class="pill-btn${st.bg ? ' on' : ''}" data-act="bg">Background</button>`);
  if (props.includes('blur')) {
    parts.push(`<div class="seg"><button class="${st.blurMode === 'pixelate' ? 'on' : ''}" data-blur="pixelate">Pixelate</button><button class="${st.blurMode === 'blur' ? 'on' : ''}" data-blur="blur">Blur</button></div>`);
    parts.push(slider('strength', 'Strength', st.strength, 2, 60, '', '[ ]'));
  }
  if (props.includes('opacity')) parts.push(slider('opacity', 'Opacity', Math.round(st.opacity * 100), 5, 100, '%', '1–0'));
  if (ed.doc.kind === 'video' && sel.length && sel.every(s => s.type !== 'image')) {
    const d = ed.doc.duration || 0;
    const s = sel[0];
    const whole = sel.every(x => x.t0 === undefined && x.t1 === undefined);
    parts.push(`<span class="ctx-time" title="On screen">${sel.length > 1 ? 'Timing' : `${fmtTime(s.t0 ?? 0, true)}–${fmtTime(s.t1 ?? d, true)}`}</span>
      <button class="pill-btn" data-act="t-start" title="Appear at the playhead">Start here</button>
      <button class="pill-btn" data-act="t-end" title="Disappear at the playhead">End here</button>
      <button class="pill-btn${whole ? ' on' : ''}" data-act="t-all" title="Show for the whole video">Whole clip</button>`);
  }
  bar.innerHTML = parts.join('<span class="vsep"></span>');
  bar.classList.add('show');
}

function slider(key: string, label: string, v: number, min: number, max: number, unit: string, keys: string) {
  return `<label class="slider" title="${label} (${keys})"><span>${label}</span><input type="range" min="${min}" max="${max}" step="1" value="${Math.round(v)}" data-key="${key}"><output>${Math.round(v)}${unit}</output></label>`;
}

export function bindContextBar(bar: HTMLElement, ed: Editor) {
  bar.addEventListener('click', e => {
    const t = e.target as HTMLElement;
    const b = t.closest('button') as HTMLElement | null;
    if (!b) return;
    if (b.dataset.color) ed.applyStyle({ color: b.dataset.color });
    else if (b.dataset.line) ed.applyStyle({ lineStyle: b.dataset.line as ToolStyle['lineStyle'] });
    else if (b.dataset.blur) ed.applyStyle({ blurMode: b.dataset.blur as ToolStyle['blurMode'] });
    else if (b.dataset.act === 'fill') ed.applyStyle({ fill: !b.classList.contains('on') });
    else if (b.dataset.act === 'bg') ed.applyStyle({ bg: !b.classList.contains('on') });
    else if (b.dataset.act === 'line-reset') {
      for (const s of ed.selected()) if ((s.type === 'line' || s.type === 'arrow') && !s.locked) delete s.pts;
      ed.commit();
    }
    else if (b.dataset.act === 'crop-done') ed.setTool('select');
    else if (b.dataset.act === 'crop-reset') ed.resetCrop();
    else if (b.dataset.act?.startsWith('t-')) retime(ed, b.dataset.act);
  });
  bar.addEventListener('input', e => {
    const t = e.target as HTMLInputElement;
    if (t.dataset.act === 'color') { ed.applyStyle({ color: t.value }, false); return; }
    const k = t.dataset.key;
    if (!k) return;
    const v = Number(t.value);
    const out = t.nextElementSibling as HTMLOutputElement;
    out.textContent = `${v}${k === 'opacity' ? '%' : k === 'strength' ? '' : 'px'}`;
    ed.applyStyle(k === 'opacity' ? { opacity: v / 100 } : { [k]: v } as Partial<ToolStyle>, false);
  });
  bar.addEventListener('change', e => {
    const t = e.target as HTMLInputElement;
    if (t.type === 'range' || t.type === 'color') { if (ed.selection.size) ed.commit(); }
  });
}

/** Timing buttons of the context bar (video notes). */
function retime(ed: Editor, act: string) {
  const d = ed.doc.duration || 0;
  const now = ed.time ?? 0;
  for (const s of ed.selected()) {
    if (s.locked || s.type === 'image') continue;
    let t0 = s.t0 ?? 0, t1 = s.t1 ?? d;
    if (act === 't-all') { t0 = 0; t1 = d; }
    if (act === 't-start') { t0 = now; if (t1 < t0 + 0.2) t1 = Math.min(d || Infinity, t0 + DEFAULT_SPAN); }
    if (act === 't-end') { t1 = now; if (t1 < t0 + 0.2) t0 = Math.max(0, t1 - DEFAULT_SPAN); }
    setTiming(s, t0, t1, d);
  }
  ed.commit();
}
