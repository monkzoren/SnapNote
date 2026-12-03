// Video timeline: play / scrub, and one lane per annotation whose bar sets
// when it is on screen (drag the bar to move it, its ends to trim it).

import type { Editor } from '../editor/editor';
import { layerName, DEFAULT_SPAN } from '../editor/editor';
import { fmtTime, markerNumber, type Shape } from '../editor/doc';
import type { VideoClip } from '../editor/video';
import { icon } from './icons';
import { esc } from './dom';

type Drag =
  | { kind: 'scrub'; resume: boolean }
  | { kind: 'range'; id: string; mode: 'l' | 'r' | 'move'; x0: number; t0: number; t1: number; moved: boolean };

export class Timeline {
  private lanes: HTMLElement;
  private track: HTMLElement;
  private timeEl: HTMLElement;
  private drag: Drag | null = null;

  constructor(private el: HTMLElement, private ed: Editor, private clip: VideoClip) {
    el.innerHTML = `
      <div class="tl-row tl-bar">
        <div class="tl-ctl">
          <button class="mini" data-act="play" title="Play / pause (Space or K)"></button>
          <span class="tl-time"></span>
        </div>
        <div class="tl-track" title="Click or drag to scrub · , and . step a frame"><div class="tl-fill"></div><div class="tl-knob"></div></div>
        <button class="mini" data-act="mute" title="Mute"></button>
      </div>
      <div class="tl-lanes"></div>`;
    this.lanes = el.querySelector('.tl-lanes')!;
    this.track = el.querySelector('.tl-track')!;
    this.timeEl = el.querySelector('.tl-time')!;
    this.bind();
    this.renderState();
  }

  private get duration() { return this.clip.duration || this.ed.doc.duration || 0; }

  /** Rebuild the lanes (document or selection changed). */
  render() {
    if (this.drag?.kind === 'range') return; // the dragged bar is updated in place
    const doc = this.ed.doc;
    const d = this.duration;
    const shapes = [...doc.shapes].reverse().filter(s => s.type !== 'image');
    this.lanes.innerHTML = shapes.map(s => {
      const t0 = s.t0 ?? 0, t1 = s.t1 ?? d;
      const color = 'color' in s ? s.color : 'var(--text-3)';
      const sel = this.ed.selection.has(s.id);
      const badge = s.type === 'marker' ? `<span class="lnum" style="background:${s.color}">${markerNumber(doc, s)}</span>` : '';
      return `<div class="tl-row tl-lane${sel ? ' sel' : ''}${s.visible ? '' : ' hidden'}" data-id="${s.id}">
        <span class="tl-name" title="${esc(layerName(s, doc))}">${badge}${esc(layerName(s, doc))}</span>
        <div class="tl-host"><div class="tl-range" style="${rangeStyle(t0, t1, d)};--c:${color}" title="${fmtTime(t0, true)} – ${fmtTime(t1, true)}"><i data-h="l"></i><i data-h="r"></i></div></div>
        <span></span>
      </div>`;
    }).join('') || `<div class="tl-empty">Pause where something happens and draw: arrows, text and markers show for ${DEFAULT_SPAN} s from there; blur covers the whole clip. Drag a bar to retime it.</div>`;
    this.setTime(this.clip.time);
  }

  /** Playhead moved. */
  setTime(t: number) {
    const d = this.duration;
    const f = d ? Math.max(0, Math.min(1, t / d)) : 0;
    this.el.style.setProperty('--f', String(f));
    this.timeEl.textContent = `${fmtTime(t, true)} / ${fmtTime(d, true)}`;
  }

  /** Play / mute changed. */
  renderState() {
    (this.el.querySelector('[data-act=play]') as HTMLElement).innerHTML = icon(this.clip.playing ? 'pause' : 'play', 16);
    const m = this.el.querySelector('[data-act=mute]') as HTMLElement;
    m.innerHTML = icon(this.clip.muted ? 'volumeOff' : 'volume', 16);
    m.title = this.clip.muted ? 'Unmute' : 'Mute';
  }

  private timeAt(clientX: number, host: HTMLElement) {
    const r = host.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - r.left) / Math.max(1, r.width))) * this.duration;
  }

  private bind() {
    this.el.addEventListener('click', e => {
      const a = ((e.target as HTMLElement).closest('[data-act]') as HTMLElement | null)?.dataset.act;
      if (a === 'play') this.clip.toggle();
      if (a === 'mute') this.clip.toggleMute();
    });

    this.el.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      const t = e.target as HTMLElement;
      if (t.closest('.tl-track')) {
        e.preventDefault();
        this.drag = { kind: 'scrub', resume: this.clip.playing };
        this.clip.pause();
        this.track.setPointerCapture(e.pointerId);
        this.clip.seek(this.timeAt(e.clientX, this.track));
        return;
      }
      const lane = t.closest('.tl-lane') as HTMLElement | null;
      if (!lane) return;
      const id = lane.dataset.id!;
      const s = this.ed.find(id);
      if (!s) return;
      const host = lane.querySelector('.tl-host') as HTMLElement;
      const range = t.closest('.tl-range');
      if (!range) {
        // Empty part of a lane: seek there and select.
        this.ed.select([id], e.shiftKey);
        if (t.closest('.tl-host')) { this.clip.pause(); this.clip.seek(this.timeAt(e.clientX, host)); }
        return;
      }
      e.preventDefault();
      this.clip.pause();
      if (!this.ed.selection.has(id)) this.ed.select([id], e.shiftKey);
      const h = (t.dataset.h as 'l' | 'r' | undefined) ?? 'move';
      this.drag = { kind: 'range', id, mode: h, x0: e.clientX, t0: s.t0 ?? 0, t1: s.t1 ?? this.duration, moved: false };
      (e.target as HTMLElement).setPointerCapture(e.pointerId);
    });

    this.el.addEventListener('pointermove', e => {
      const d = this.drag;
      if (!d) return;
      if (d.kind === 'scrub') { this.clip.seek(this.timeAt(e.clientX, this.track)); return; }
      const s = this.ed.find(d.id);
      const lane = this.lanes.querySelector(`[data-id="${d.id}"]`) as HTMLElement | null;
      if (!s || !lane) return;
      const host = lane.querySelector('.tl-host') as HTMLElement;
      const dur = this.duration;
      const dt = ((e.clientX - d.x0) / Math.max(1, host.getBoundingClientRect().width)) * dur;
      if (Math.abs(e.clientX - d.x0) > 2) d.moved = true;
      if (!d.moved) return;
      const min = Math.min(0.2, dur);
      let t0 = d.t0, t1 = d.t1;
      if (d.mode === 'move') {
        const len = t1 - t0;
        t0 = Math.max(0, Math.min(dur - len, t0 + dt));
        t1 = t0 + len;
      } else if (d.mode === 'l') t0 = Math.max(0, Math.min(t1 - min, t0 + dt));
      else t1 = Math.min(dur, Math.max(t0 + min, t1 + dt));
      setTiming(s, t0, t1, dur);
      const r = lane.querySelector('.tl-range') as HTMLElement;
      r.setAttribute('style', `${rangeStyle(t0, t1, dur)};--c:${'color' in s ? s.color : 'var(--text-3)'}`);
      // Show the frame at the edge being dragged, so it can be lined up with the action.
      this.clip.seek(d.mode === 'r' ? Math.max(t0, t1 - 0.04) : t0);
      this.ed.requestRender();
    });

    const end = () => {
      const d = this.drag;
      this.drag = null;
      if (!d) return;
      if (d.kind === 'scrub') { if (d.resume) this.clip.play(); return; }
      if (d.moved) this.ed.commit();
      else {
        // Plain click on a bar: jump to it if it's not on screen.
        const s = this.ed.find(d.id);
        if (s && !this.ed.isActive(s)) this.clip.seek(s.t0 ?? 0);
        this.render();
      }
    };
    this.el.addEventListener('pointerup', end);
    this.el.addEventListener('pointercancel', end);

    this.lanes.addEventListener('dblclick', e => {
      const r = (e.target as HTMLElement).closest('.tl-range');
      const id = ((e.target as HTMLElement).closest('.tl-lane') as HTMLElement | null)?.dataset.id;
      const s = id ? this.ed.find(id) : null;
      if (r && s) { setTiming(s, 0, this.duration, this.duration); this.ed.commit(); }
    });
  }
}

function rangeStyle(t0: number, t1: number, d: number) {
  if (!d) return 'left:0;width:100%';
  const l = Math.max(0, Math.min(1, t0 / d)), r = Math.max(0, Math.min(1, t1 / d));
  return `left:${(l * 100).toFixed(3)}%;width:${(Math.max(0, r - l) * 100).toFixed(3)}%`;
}

/** Store a time range; ends at the clip's start/end are stored as "open" so they track the whole clip. */
export function setTiming(s: Shape, t0: number, t1: number, d: number) {
  const r = (v: number) => Math.round(v * 100) / 100;
  s.t0 = t0 <= 0.02 ? undefined : r(t0);
  s.t1 = d && t1 >= d - 0.02 ? undefined : r(t1);
}
