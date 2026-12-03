// Screen recording via the platform's screen-share picker + MediaRecorder.
// Works in WebView2 (Windows) and WKWebView (macOS 13+); output is WebM/VP9.

export class Recorder {
  private rec: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private stream: MediaStream | null = null;
  started = 0;

  get active() { return !!this.rec; }

  async start(onStop: (blob: Blob) => void) {
    this.stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 30, max: 60 } },
      audio: true,
    } as DisplayMediaStreamOptions);
    const mime = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4']
      .find(m => MediaRecorder.isTypeSupported(m)) ?? '';
    this.rec = new MediaRecorder(this.stream, { mimeType: mime, videoBitsPerSecond: 6_000_000 });
    this.chunks = [];
    this.rec.ondataavailable = e => { if (e.data.size) this.chunks.push(e.data); };
    this.rec.onstop = () => {
      const blob = new Blob(this.chunks, { type: this.rec?.mimeType || 'video/webm' });
      this.stream?.getTracks().forEach(t => t.stop());
      this.rec = null;
      this.stream = null;
      onStop(blob);
    };
    // user pressed the browser's "Stop sharing"
    this.stream.getVideoTracks()[0].addEventListener('ended', () => this.stop());
    this.rec.start(1000);
    this.started = Date.now();
  }

  stop() {
    if (this.rec && this.rec.state !== 'inactive') this.rec.stop();
  }
}

/** Grab a poster frame from a video blob for the gallery thumbnail, plus the video's real frame size. */
export async function posterFrame(blob: Blob, maxW = 480): Promise<{ canvas: HTMLCanvasElement; vw: number; vh: number } | null> {
  const v = document.createElement('video');
  v.muted = true;
  v.preload = 'auto';
  v.src = URL.createObjectURL(blob);
  try {
    await new Promise<void>((res, rej) => { v.onloadeddata = () => res(); v.onerror = () => rej(); setTimeout(res, 3000); });
    const k = Math.min(1, maxW / (v.videoWidth || maxW));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round((v.videoWidth || 16) * k));
    c.height = Math.max(1, Math.round((v.videoHeight || 9) * k));
    c.getContext('2d')!.drawImage(v, 0, 0, c.width, c.height);
    return { canvas: c, vw: v.videoWidth || c.width, vh: v.videoHeight || c.height };
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(v.src);
  }
}
