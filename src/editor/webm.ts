// Just enough WebM (Matroska / EBML) to deal with MediaRecorder output: those
// files are written as a live stream, so they carry no length. Asking the
// browser for it means making it scan the whole file, which is slow enough on
// real recordings to fail; reading the block timestamps ourselves is instant.

const SEGMENT = 0x18538067, INFO = 0x1549a966, CLUSTER = 0x1f43b675, BLOCK_GROUP = 0xa0;
const SEEK_HEAD = 0x114d9b74, CUES = 0x1c53bb6b;
const TIMECODE_SCALE = 0x2ad7b1, DURATION = 0x4489;
const CLUSTER_TIME = 0xe7, SIMPLE_BLOCK = 0xa3, BLOCK = 0xa1;

interface El { id: number; start: number; sizeAt: number; data: number; size: number /* -1 = unknown */ }

function readEl(b: Uint8Array, p: number): El | null {
  if (p >= b.length) return null;
  let n = 1;
  for (let m = 0x80; n <= 4 && !(b[p] & m); m >>= 1) n++;
  if (n > 4 || p + n >= b.length) return null;
  let id = 0;
  for (let i = 0; i < n; i++) id = id * 256 + b[p + i];
  const sizeAt = p + n;
  let len = 1;
  for (let m = 0x80; len <= 8 && !(b[sizeAt] & m); m >>= 1) len++;
  if (len > 8 || sizeAt + len > b.length) return null;
  let size = b[sizeAt] & (0xff >> len), unknown = size === (0xff >> len);
  for (let i = 1; i < len; i++) {
    size = size * 256 + b[sizeAt + i];
    if (b[sizeAt + i] !== 0xff) unknown = false;
  }
  return { id, start: p, sizeAt, data: sizeAt + len, size: unknown ? -1 : size };
}

function uint(b: Uint8Array, p: number, n: number) {
  let v = 0;
  for (let i = 0; i < n; i++) v = v * 256 + b[p + i];
  return v;
}

interface Scan {
  /** Length in seconds worked out from the blocks (0 if there are none). */
  seconds: number;
  /** Length the file itself declares, if any. */
  declared: number | null;
  scale: number;
  segment: El;
  info: El;
  /** Has an index pointing at byte offsets: inserting bytes would break it. */
  indexed: boolean;
}

function scan(b: Uint8Array): Scan | null {
  let segment: El | null = null, info: El | null = null;
  let scale = 1e6, declaredTicks: number | null = null, indexed = false;
  let cluster = 0;
  // Per track: the last two block times, to guess how long the final frame lasts.
  const last = new Map<number, [number, number]>();
  let p = 0;
  for (;;) {
    const e = readEl(b, p);
    if (!e) break;
    if (e.id === SEGMENT) segment = e;
    if (e.id === SEGMENT || e.id === CLUSTER || e.id === BLOCK_GROUP) { p = e.data; continue; }
    if (e.size < 0) break;
    const end = e.data + e.size;
    if (e.id === INFO && end <= b.length) {
      info = e;
      for (let q = e.data; q < end;) {
        const c = readEl(b, q);
        if (!c || c.size < 0) break;
        if (c.id === TIMECODE_SCALE) scale = uint(b, c.data, c.size) || 1e6;
        if (c.id === DURATION && c.data + c.size <= b.length) {
          const dv = new DataView(b.buffer, b.byteOffset + c.data, c.size);
          declaredTicks = c.size === 4 ? dv.getFloat32(0) : c.size === 8 ? dv.getFloat64(0) : null;
        }
        q = c.data + c.size;
      }
    } else if (e.id === SEEK_HEAD || e.id === CUES) {
      indexed = true;
    } else if (e.id === CLUSTER_TIME && end <= b.length) {
      cluster = uint(b, e.data, e.size);
    } else if ((e.id === SIMPLE_BLOCK || e.id === BLOCK) && e.data + 4 <= b.length) {
      // track number (a 1-byte vint for any sane file), then a signed 16-bit time relative to the cluster
      const track = b[e.data] & 0x7f;
      const rel = (b[e.data + 1] << 8 | b[e.data + 2]) << 16 >> 16;
      const t = cluster + rel;
      const l = last.get(track);
      if (!l) last.set(track, [t, t]);
      else if (t > l[1]) { l[0] = l[1]; l[1] = t; }
    }
    p = end;
  }
  if (!segment || !info) return null;
  let ticks = 0;
  for (const [prev, end] of last.values()) {
    // The final frame lasts about as long as the one before it.
    ticks = Math.max(ticks, end + Math.min(end - prev, 0.1 * 1e9 / scale));
  }
  const k = scale / 1e9;
  return { seconds: ticks * k, declared: declaredTicks && declaredTicks > 0 ? declaredTicks * k : null, scale, segment, info, indexed };
}

/** Length of a WebM file in seconds, or null if it isn't one (or holds no frames). */
export function webmDuration(bytes: Uint8Array): number | null {
  const s = scan(bytes);
  if (!s) return null;
  return s.declared ?? (s.seconds > 0 ? s.seconds : null);
}

function vint(value: number, len: number): Uint8Array | null {
  if (value >= 2 ** (7 * len) - 1) return null;
  const out = new Uint8Array(len);
  for (let i = len - 1; i >= 0; i--) { out[i] = value % 256; value = Math.floor(value / 256); }
  out[0] |= 0x80 >> (len - 1);
  return out;
}

/**
 * Write the real length into a MediaRecorder WebM so players (ours included)
 * know it up front. Returns the input untouched when there is nothing to fix
 * or the file isn't shaped like a recording.
 */
export function withWebmDuration(bytes: Uint8Array): { bytes: Uint8Array; duration: number | null } {
  const s = scan(bytes);
  if (!s) return { bytes, duration: null };
  if (s.declared) return { bytes, duration: s.declared };
  if (s.seconds <= 0) return { bytes, duration: null };
  const duration = s.seconds;
  const el = new Uint8Array(11); // ID 0x4489, size 8, float64
  el.set([0x44, 0x89, 0x88]);
  new DataView(el.buffer).setFloat64(3, duration * 1e9 / s.scale);

  const infoLen = s.info.data - s.info.sizeAt;
  const infoSize = vint(s.info.size + el.length, infoLen);
  const segLen = s.segment.data - s.segment.sizeAt;
  const segSize = s.segment.size < 0 ? null : vint(s.segment.size + el.length, segLen);
  if (s.indexed || !infoSize || (s.segment.size >= 0 && !segSize)) return { bytes, duration };

  const at = s.info.data + s.info.size;
  const out = new Uint8Array(bytes.length + el.length);
  out.set(bytes.subarray(0, at));
  out.set(el, at);
  out.set(bytes.subarray(at), at + el.length);
  out.set(infoSize, s.info.sizeAt);
  if (segSize) out.set(segSize, s.segment.sizeAt);
  return { bytes: out, duration };
}
