// Video notes: the player behind the editor canvas, and export of the
// annotated video (annotations burned in, audio kept).

import { Doc } from './doc';
import { Assets, drawDoc } from './render';
import { webmDuration } from './webm';

type FrameCb = (cb: () => void) => void;

/** Calls `cb` on every new decoded frame (requestVideoFrameCallback, or rAF as a fallback). */
function onEveryFrame(v: HTMLVideoElement): FrameCb {
  const rvfc = (v as any).requestVideoFrameCallback?.bind(v) as ((cb: () => void) => number) | undefined;
  return rvfc ? cb => void rvfc(cb) : cb => void requestAnimationFrame(cb);
}

/**
 * Point a video element at a note file. Loads with CORS so frames can be read
 * back (copy, export, blur); if the server refuses, falls back to a blob URL.
 */
async function loadInto(v: HTMLVideoElement, url: string): Promise<void> {
  const attempt = (src: string) => new Promise<void>((res, rej) => {
    const ok = () => { off(); res(); };
    const bad = () => { off(); rej(v.error ?? new Error('video failed to load')); };
    const off = () => { v.removeEventListener('loadeddata', ok); v.removeEventListener('error', bad); };
    v.addEventListener('loadeddata', ok);
    v.addEventListener('error', bad);
    v.src = src;
    v.load();
  });
  v.crossOrigin = 'anonymous';
  try {
    await attempt(url);
  } catch {
    const blob = await (await fetch(url)).blob();
    await attempt(URL.createObjectURL(blob));
  }
}

/**
 * MediaRecorder WebM files carry no duration, so the element reports Infinity.
 * `known` is the length from a previous load; failing that the block
 * timestamps in the file give it. Only as a last resort is the browser asked:
 * seeking far past the end makes it read the entire file to learn the length,
 * which takes longer than we can wait on anything but a short clip.
 */
async function resolveDuration(v: HTMLVideoElement, known = 0): Promise<number> {
  if (isFinite(v.duration) && v.duration > 0) return v.duration;
  if (known > 0) return known;
  try {
    const d = webmDuration(new Uint8Array(await (await fetch(v.currentSrc)).arrayBuffer()));
    if (d) return d;
  } catch (e) {
    console.warn('could not read the video length from the file', e);
  }
  await new Promise<void>(res => {
    const done = () => {
      if (!isFinite(v.duration)) return;
      v.removeEventListener('durationchange', done);
      v.removeEventListener('timeupdate', done);
      res();
    };
    v.addEventListener('durationchange', done);
    v.addEventListener('timeupdate', done);
    v.currentTime = 1e101;
    setTimeout(res, 4000);
  });
  const d = isFinite(v.duration) ? v.duration : 0;
  await seekTo(v, 0);
  return d;
}

function seekTo(v: HTMLVideoElement, t: number): Promise<void> {
  return new Promise(res => {
    const done = () => { v.removeEventListener('seeked', done); res(); };
    v.addEventListener('seeked', done);
    v.currentTime = t;
    setTimeout(done, 1500);
  });
}

/** The editor's player. The element stays invisible: frames are drawn on the canvas. */
export class VideoClip {
  readonly el: HTMLVideoElement;
  duration = 0;
  ready = false;
  /** Playhead moved (playback, seek). */
  onTime: (t: number) => void = () => {};
  /** Play / pause / mute changed. */
  onState: () => void = () => {};
  private loadId = 0;
  private nextFrame: FrameCb;

  constructor(host: HTMLElement, private assets: Assets) {
    const v = document.createElement('video');
    v.className = 'video-src';
    v.playsInline = true;
    v.preload = 'auto';
    host.appendChild(v);
    this.el = v;
    this.nextFrame = onEveryFrame(v);
    v.addEventListener('play', () => { this.loop(); this.onState(); });
    v.addEventListener('pause', () => this.onState());
    v.addEventListener('volumechange', () => this.onState());
    v.addEventListener('seeked', () => this.tick());
    v.addEventListener('ended', () => { this.tick(); this.onState(); });
  }

  get playing() { return !this.el.paused && !this.el.ended; }
  get time() { return this.el.currentTime || 0; }
  get muted() { return this.el.muted; }

  /**
   * Load a video; resolves with its frame size and length (null if a newer load started).
   * `known` is the length found by an earlier load, used when the file doesn't state it.
   */
  async load(url: string, known = 0): Promise<{ w: number; h: number; duration: number } | null> {
    const id = ++this.loadId;
    this.ready = false;
    this.el.pause();
    await loadInto(this.el, url);
    if (id !== this.loadId) return null;
    const duration = await resolveDuration(this.el, known);
    if (id !== this.loadId) return null;
    this.duration = duration;
    this.assets.video = this.el;
    this.ready = true;
    this.tick();
    this.onState();
    return { w: this.el.videoWidth, h: this.el.videoHeight, duration };
  }

  unload() {
    this.loadId++;
    this.ready = false;
    this.el.pause();
    this.el.removeAttribute('src');
    this.el.load();
    if (this.assets.video === this.el) this.assets.video = null;
    this.duration = 0;
    this.onState();
  }

  toggle() { this.playing ? this.pause() : this.play(); }
  play() {
    if (!this.ready) return;
    if (this.el.ended || this.time >= this.duration - 0.05) this.el.currentTime = 0;
    void this.el.play().catch(() => {});
  }
  pause() { this.el.pause(); }
  toggleMute() { this.el.muted = !this.el.muted; }

  seek(t: number) {
    if (!this.ready) return;
    t = Math.max(0, Math.min(this.duration || 0, t));
    this.el.currentTime = t;
    this.onTime(t); // the frame follows on 'seeked'
  }

  /** Step about one frame (30 fps). */
  step(dir: 1 | -1) { this.pause(); this.seek(this.time + dir / 30); }

  private tick() {
    this.assets.frame++;
    this.onTime(this.time);
  }

  private loop() {
    if (!this.playing) return;
    this.nextFrame(() => { this.tick(); this.loop(); });
  }
}

export type VideoFormat = 'webm' | 'mp4';

const MIMES: Record<VideoFormat, string[]> = {
  // H.264 + AAC plays everywhere (QuickTime, Windows, Slack, Teams). Builds
  // without an AAC encoder (open-source Chromium) fall back to H.264 + Opus.
  mp4: [
    'video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a.40.2',
    'video/mp4;codecs=avc1,opus', 'video/mp4',
  ],
  webm: ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'],
};

/** The MediaRecorder type used for a format, or null if this WebView can't encode it. */
export function exportMime(format: VideoFormat): string | null {
  if (typeof MediaRecorder === 'undefined') return null;
  return MIMES[format].find(m => MediaRecorder.isTypeSupported(m)) ?? null;
}

export interface ExportOptions {
  format: VideoFormat;
  /** Leave out annotations and crop: just re-encode the recording. */
  original?: boolean;
}

export interface ExportJob {
  promise: Promise<Blob | null>;
  cancel(): void;
}

/**
 * Re-encode the video with annotations burned in. Plays the clip once in real
 * time through a canvas and MediaRecorder; audio is routed through Web Audio
 * so it is recorded without being heard.
 */
export function exportVideo(doc: Doc, resolve: (src: string) => string | Promise<string>, onProgress: (f: number) => void, opts: ExportOptions = { format: 'webm' }): ExportJob {
  let cancelled = false;
  let stop = () => {};
  const promise = (async () => {
    const assets = new Assets(resolve);
    const v = document.createElement('video');
    v.playsInline = true;
    v.preload = 'auto';
    await loadInto(v, await resolve(doc.video!));
    const duration = await resolveDuration(v, doc.duration);
    await assets.whenLoaded(doc);
    await seekTo(v, 0);
    assets.video = v;

    const mime = exportMime(opts.format);
    if (!mime) throw new Error(`${opts.format.toUpperCase()} export isn't supported on this system`);
    const area = opts.original ? { x: 0, y: 0, w: v.videoWidth, h: v.videoHeight } : doc.crop;
    const c = document.createElement('canvas');
    // Even sizes keep every encoder happy.
    c.width = Math.max(2, Math.round(area.w / 2) * 2);
    c.height = Math.max(2, Math.round(area.h / 2) * 2);
    const ctx = c.getContext('2d')!;
    const sx = c.width / area.w, sy = c.height / area.h;
    const draw = () => {
      assets.frame++;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.setTransform(sx, 0, 0, sy, -area.x * sx, -area.y * sy);
      ctx.imageSmoothingQuality = 'high';
      drawDoc(ctx, doc, assets, { time: Math.min(v.currentTime, Math.max(0, duration - 1e-3)), annotations: !opts.original });
    };
    draw();

    const stream = c.captureStream(0);
    const track = stream.getVideoTracks()[0] as MediaStreamTrack & { requestFrame?: () => void };
    let fallback: MediaStream | null = null;
    if (!track.requestFrame) fallback = c.captureStream(30);
    const out = fallback ?? stream;

    let audio: AudioContext | null = null;
    try {
      audio = new AudioContext();
      const src = audio.createMediaElementSource(v);
      const dest = audio.createMediaStreamDestination();
      src.connect(dest);
      dest.stream.getAudioTracks().forEach(t => out.addTrack(t));
      // Without a recent click the context may stay suspended and never answer.
      await Promise.race([audio.resume(), new Promise(res => setTimeout(res, 1500))]);
    } catch (e) {
      console.warn('export without audio', e);
    }

    const rec = new MediaRecorder(out, { mimeType: mime, videoBitsPerSecond: 8_000_000 });
    const chunks: Blob[] = [];
    rec.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
    let failure: Error | null = null;
    const stopped = new Promise<void>(res => { rec.onstop = () => res(); });
    rec.onerror = e => {
      failure = new Error(`the encoder failed (${(e as any).error?.message || (e as any).error?.name || 'unknown error'})`);
      stop();
    };

    const nextFrame = onEveryFrame(v);
    const pump = () => {
      if (rec.state !== 'recording') return;
      draw();
      track.requestFrame?.();
      onProgress(duration ? Math.min(1, v.currentTime / duration) : 0);
      if (!v.ended) nextFrame(pump);
    };
    const finish = () => { if (rec.state === 'recording') rec.stop(); };
    stop = () => { v.pause(); finish(); };
    // Playback that stops advancing would otherwise leave the export waiting forever.
    let seen = -1, since = performance.now();
    const watchdog = setInterval(() => {
      if (v.currentTime !== seen) { seen = v.currentTime; since = performance.now(); return; }
      if (performance.now() - since < 15000) return;
      failure = new Error('the video stopped playing');
      stop();
    }, 1000);
    v.addEventListener('ended', () => { draw(); track.requestFrame?.(); setTimeout(finish, 150); });

    rec.start(1000);
    track.requestFrame?.();
    await v.play();
    nextFrame(pump);
    await stopped;

    clearInterval(watchdog);
    v.pause();
    v.removeAttribute('src');
    v.load();
    out.getTracks().forEach(t => t.stop());
    stream.getTracks().forEach(t => t.stop());
    void audio?.close();
    if (cancelled) return null;
    if (failure) throw failure;
    onProgress(1);
    return new Blob(chunks, { type: rec.mimeType || mime });
  })();
  return { promise, cancel: () => { cancelled = true; stop(); } };
}
