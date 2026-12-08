// Document model. Everything is plain JSON so undo snapshots and saving are trivial.

export type Tool =
  | 'select' | 'crop' | 'arrow' | 'line' | 'rect' | 'ellipse'
  | 'brush' | 'highlight' | 'text' | 'marker' | 'blur';

export interface Pt { x: number; y: number }

interface Base {
  id: string;
  name: string;
  visible: boolean;
  locked: boolean;
  opacity: number; // 0..1
  /** Video notes only: shown from t0 to t1 (seconds). Missing = from the start / to the end. */
  t0?: number;
  t1?: number;
}

/** Shapes positioned by a frame: x,y = top-left, w,h size, rot = radians around centre. */
interface Framed extends Base { x: number; y: number; w: number; h: number; rot: number }

export interface ImageShape extends Framed { type: 'image'; src: string; nw: number; nh: number; flipX?: boolean; flipY?: boolean }
export interface RectShape extends Framed { type: 'rect'; color: string; width: number; fill: boolean; radius: number }
export interface EllipseShape extends Framed { type: 'ellipse'; color: string; width: number; fill: boolean }
export interface BlurShape extends Framed { type: 'blur'; mode: 'pixelate' | 'blur'; strength: number }
/** Points are stored relative to the frame at size bw×bh and scaled to w×h. */
interface StrokeBase extends Framed { color: string; width: number; pts: number[]; bw: number; bh: number }
export interface BrushShape extends StrokeBase { type: 'brush' }
export interface HighlightShape extends StrokeBase { type: 'highlight' }
export type StrokeShape = BrushShape | HighlightShape;
export interface TextShape extends Framed {
  type: 'text'; text: string; color: string; size: number; bg: boolean;
  /** Width set by the user with the side handles (doc units), 0 = auto. */
  wrap?: number;
  /** Effective wrap width (user width and/or the canvas edge), maintained by the editor. */
  maxW?: number;
}
/** Numbered marker; (x,y) is the circle centre. `seq` orders markers; number = rank. */
export interface MarkerShape extends Base {
  type: 'marker'; x: number; y: number; size: number; color: string; text: string; seq: number;
  /** Max label text width so the pill stays inside the canvas, maintained by the editor. */
  maxW?: number;
}
export type LineStyle = 'straight' | 'elbow' | 'curved';
interface LineBase extends Base {
  x1: number; y1: number; x2: number; y2: number; color: string; width: number;
  /** Routing style: straight segments, 90° elbow, or smooth curve. Missing = 'straight'. */
  style?: LineStyle;
  /** Intermediate control points between (x1,y1) and (x2,y2). */
  pts?: Pt[];
}
export interface StraightLineShape extends LineBase { type: 'line' }
export interface ArrowShape extends LineBase { type: 'arrow' }
export type LineShape = StraightLineShape | ArrowShape;

export type Shape =
  | ImageShape | RectShape | EllipseShape | BlurShape | StrokeShape
  | TextShape | MarkerShape | LineShape;

export type FramedShape = ImageShape | RectShape | EllipseShape | BlurShape | StrokeShape | TextShape;

export interface Rect { x: number; y: number; w: number; h: number }

export interface Doc {
  version: 1;
  id: string;
  title: string;
  created: number;
  kind: 'image' | 'video';
  video?: string;
  /** Video notes: frame size and length (filled in once the video has loaded). */
  vw?: number;
  vh?: number;
  duration?: number;
  shapes: Shape[]; // bottom → top
  crop: Rect;
  /** Canvas follows the screenshot layers until the user crops by hand. */
  autoCrop?: boolean;
  /** Source application name captured from the active window. */
  app?: string;
  /** Source window title captured from the active window. */
  windowTitle?: string;
  /** Source machine / device name. */
  device?: string;
  /** Starred / pinned in the gallery. */
  pinned?: boolean;
  /** User-assigned tags / collections. */
  tags?: string[];
}

export function isFramed(s: Shape): s is FramedShape {
  return 'w' in s;
}

let counter = 0;
export function uid(prefix = 's'): string {
  counter = (counter + 1) % 1e6;
  return `${prefix}${Date.now().toString(36)}${counter.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export function newNoteId(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${Math.random().toString(36).slice(2, 6)}`;
}

export function newDoc(id = newNoteId()): Doc {
  const d = new Date();
  return {
    version: 1,
    id,
    title: `Snap ${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}, ${d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`,
    created: d.getTime(),
    kind: 'image',
    shapes: [],
    crop: { x: 0, y: 0, w: 0, h: 0 },
    autoCrop: true,
  };
}

export type AnnotationShape = MarkerShape | TextShape;

/** Markers and text annotations in layer-stack order (bottom layer first). */
export function annotationsInOrder(doc: Doc): AnnotationShape[] {
  return doc.shapes.filter((s): s is AnnotationShape => s.type === 'marker' || s.type === 'text');
}

export function markersInOrder(doc: Doc): MarkerShape[] {
  return (doc.shapes.filter(s => s.type === 'marker') as MarkerShape[]).sort((a, b) => a.seq - b.seq);
}

export function markerNumber(doc: Doc, m: MarkerShape): number {
  let n = 1;
  for (const s of doc.shapes) if (s.type === 'marker' && s.seq < m.seq) n++;
  return n;
}

/** Bounding box of all image layers (the "original" capture area); the frame for videos. */
export function imageBounds(doc: Doc): Rect | null {
  if (doc.kind === 'video') return doc.vw && doc.vh ? { x: 0, y: 0, w: doc.vw, h: doc.vh } : null;
  let r: Rect | null = null;
  for (const s of doc.shapes) {
    if (s.type !== 'image') continue;
    r = r ? union(r, s) : { x: s.x, y: s.y, w: s.w, h: s.h };
  }
  return r;
}

/** Is the shape on screen at time t (seconds)? Image notes pass no time: always. */
export function activeAt(s: Shape, t: number | undefined): boolean {
  if (t === undefined) return true;
  return (s.t0 === undefined || t >= s.t0 - 1e-3) && (s.t1 === undefined || t < s.t1);
}

export function hasTiming(s: Shape) {
  return s.t0 !== undefined || s.t1 !== undefined;
}

export function fmtTime(t: number, tenths = false): string {
  if (!isFinite(t)) t = 0;
  const m = Math.floor(t / 60), sec = t - m * 60;
  return tenths ? `${m}:${sec.toFixed(1).padStart(4, '0')}` : `${m}:${String(Math.floor(sec)).padStart(2, '0')}`;
}

export function union(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}

export const TYPE_LABEL: Record<Shape['type'], string> = {
  image: 'Screenshot', rect: 'Rectangle', ellipse: 'Ellipse', blur: 'Blur',
  brush: 'Brush', highlight: 'Highlight', text: 'Text', marker: 'Marker',
  line: 'Line', arrow: 'Arrow',
};
