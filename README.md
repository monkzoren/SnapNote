# SnapNote

Capture → annotate → share. A fast, minimal screenshot and feedback tool: everything Snipping Tool does, plus a snap history, layers, numbered feedback markers, blur, append, before/after compare, and one-click copy of the image *or* the feedback as a numbered list.

**[Download the latest release](https://github.com/monkzoren/SnapNote/releases/latest)** for Windows, macOS and Linux.

![The SnapNote editor: a screenshot with a blurred e-mail address, a highlighted box, an arrow and three numbered notes, next to the layers and annotations panels](docs/screenshots/editor.png)

## Compare two screenshots

Take a screenshot, change something, take another, then press **Compare** (<kbd>Ctrl+Shift+D</kbd>). SnapNote lines the two up by their content, even when you snipped a slightly different area, and you drag the divider to see what changed.

![Compare mode: the Before screenshot on the left and the After screenshot on the right of a draggable divider](docs/screenshots/compare.png)

Press <kbd>H</kbd> to tint every pixel that differs:

![Compare mode with the changed pixels highlighted in pink](docs/screenshots/compare-changes.png)

Built with [Tauri 2](https://tauri.app) (Rust backend, system webview) and a dependency-free TypeScript + Canvas 2D editor. The Windows build is a single ~10 MB `.exe` that uses the WebView2 runtime already on Windows 10/11. The same code builds for macOS and Linux.

## Features

| | |
|---|---|
| **Capture** | Rectangle, window, free-form and full-screen snips on every monitor, with an optional 3/5/10 s delay. Replaces Snipping Tool on Windows: <kbd>Win+Shift+S</kbd> and <kbd>Print Screen</kbd> open SnapNote, plus a configurable shortcut (default <kbd>Alt+Shift+S</kbd>). Starts with Windows in the tray. Optional quick mode: copy + save without opening the editor. New captures are copied to the clipboard automatically, like Snipping Tool. |
| **Record** | Screen recording to WebM through the system screen-share picker. |
| **Annotate video** | Recordings open in the same editor: arrows, shapes, text, markers, brush and blur all work on video. Each annotation shows for 3 s from where you paused (blur covers the whole clip); retime it in the timeline under the video by dragging its bar or its ends, or with *Start here / End here / Whole clip*. Blur follows the moving picture. **Export video** burns the annotations into a new MP4 (H.264) or WebM, with the audio kept and the crop applied. MP4 is offered where the system's WebView can encode it (WebView2 on Windows, macOS); otherwise WebM; Quick Copy copies the current frame; Copy Text adds each marker's timestamp. |
| **Append** | Take another snip and stack it under the current SnapNote, so one note can hold a whole flow. |
| **Compare** | Put two screenshots on top of each other and drag a divider between Before and After. SnapNote lines them up by their content automatically (different snip areas, changed content, even a different display scaling), can highlight the changed pixels, and copies the comparison as an image. Pick any two snaps from history, or two screenshots appended into one note. |
| **ReferenceSnap** | Press **Reference** (<kbd>Ctrl+Shift+R</kbd>) to turn the current Snap workspace into a PureRef-inspired floating reference board: borderless always-on-top window, infinite canvas with unlocked drag/scale/rotate/flip/pack-grid, grayscale view, window opacity, click-through ghost mode (<kbd>Ctrl+Shift+G</kbd>), right-drag window movement, scroll zoom, and multi-image drag-and-drop. |
| **Layers** | Every annotation is a layer: select, move, scale, rotate, reorder (drag in the panel), rename, hide, lock. Screenshots are locked layers, so clicking around never moves them by accident. |
| **Tools** | Select, crop (non-destructive), arrow, line, rectangle, ellipse, brush, highlighter, text, numbered marker, blur/pixelate. |
| **Numbered markers** | Click to drop ①, ②, ③… then type the note. Numbers stay sequential when you delete or reorder (drag in the Annotations list). |
| **Quick Copy** | Image with annotations · annotation text as a numbered list (rich HTML `<ol>` + plain-text fallback, so pasting into Word, Docs, Slack, Teams or Jira keeps the list) · original screenshot without annotations · Save as PNG/JPEG. |
| **History** | Snap History strip and a full gallery with search (titles, note text, dates) and filters. Both are virtualized, so thousands of snaps stay smooth. |
| **Cloud** | The library is a plain folder. Point it at Google Drive, Dropbox, OneDrive or iCloud Drive (auto-detected in Settings) and it syncs across machines. |
| **Clean by default** | The layers and history panels hide until you move the mouse to the right or bottom edge (pin them if you prefer). Tool options appear in a small bar only while a tool or selection needs them. <kbd>Tab</kbd> toggles focus mode. |

### Keyboard shortcuts (Photoshop-style)

| Key | Action | Key | Action |
|---|---|---|---|
| V | Select / move | C | Crop |
| A | Arrow | L | Line |
| R (U, M) | Rectangle | E (O) | Ellipse |
| B | Brush | H | Highlighter |
| T | Text | N | Numbered marker |
| X | Blur / pixelate | Tab | Focus mode |
| [ / ] | Size − / + (Shift = bigger steps) | 1 … 9, 0 | Opacity 10 % … 100 % (selection, or the tool) |
| Ctrl+N | New capture | Ctrl+Shift+N | Capture & append |
| Ctrl+C | Copy image | Ctrl+Shift+C | Copy annotation text |
| Ctrl+Alt+C | Copy original | Ctrl+S | Save as |
| Ctrl+Z / Ctrl+Shift+Z | Undo / redo | Ctrl+J | Duplicate layer |
| Ctrl+] / Ctrl+[ | Bring forward / send backward (Shift: to front/back) | Alt+drag | Duplicate while moving |
| Space+drag | Pan | Ctrl+wheel | Zoom |
| Ctrl+Shift+D | Compare two screenshots | A / H / S / R (in compare) | Auto-align / highlight changes / swap / reset |
| Ctrl+Shift+R | ReferenceSnap (PureRef-style board) | G / H / V / P / F / T / R (in ref) | Grayscale / flip H/V / pack grid / fit / on top / reset |
| Ctrl+Shift+G (in ref) | Ghost (click-through) mode | Right-drag / Scroll (in ref) | Move window / zoom |
| Alt+drag, Alt+arrows (in compare) | Move the After image by hand | ← / → (in compare) | Move the divider |
| Ctrl+0 / Ctrl+1 | Fit / 100 % | Ctrl+H | History |
| Shift while drawing | Square / circle / 15° angles / straight brush line | Alt while drawing | From centre |
| Space (tap) or K | Play / pause a video | , / . | Previous / next frame |
| ← / → (nothing selected) | Seek 1 s (Shift: 5 s) | Home / End | Start / end of the video |

## Download

Every push builds Windows, macOS and Linux packages in GitHub Actions (**Actions → Build → Artifacts**):

- `SnapNote-windows`: `SnapNote-portable.exe` (just run it), plus an NSIS installer and an MSI.
- `SnapNote-macos`: `.dmg`
- `SnapNote-linux`: `.deb` and `.AppImage`

Pushing a `v*` tag publishes them as a GitHub Release.

> The builds are not code-signed yet, so Windows SmartScreen will warn on first run (**More info → Run anyway**).

## Develop

Requirements: Node 20+, Rust (stable), and the [Tauri prerequisites](https://tauri.app/start/prerequisites/) for your OS.

```bash
npm install
npm run tauri dev      # run the app with hot reload
npm run tauri build    # release build + installers in src-tauri/target/release/bundle
```

`npm run dev` alone serves the UI in a normal browser with a fallback backend (IndexedDB storage, `getDisplayMedia` capture), which is handy for UI work.

## How it's built (and why it's fast)

- **Capture never PNG-encodes on the hot path.** Rust grabs all monitors in parallel ([xcap](https://github.com/nashaofu/xcap)), keeps the frames in memory and sends raw RGBA to the overlay and editor over Tauri's binary IPC. The PNG of the original is written on a background thread.
- **Overlay windows are reused**, so after the first snip the selection overlay appears instantly.
- **The editor is a single Canvas 2D surface** that redraws only on demand (`requestAnimationFrame`), with coalesced pointer events for smooth brushes. Blur is computed from a cached composite of the screenshot layers, so dragging a blur box stays at 60 fps.
- **Documents are small JSON** (screenshots are referenced by file name), so undo is cheap snapshots and autosave is instant.
- **No UI framework**: the front end is about 30 kB gzipped.

```
src/                    front end (TypeScript)
  editor/doc.ts         document model (shapes, layers, crop)
  editor/render.ts      drawing, blur cache, export
  editor/editor.ts      interaction: tools, selection/transform, undo
  compare/align.ts      content-based alignment of two screenshots (phase correlation + refinement)
  editor/video.ts       video player behind the canvas, annotated-video export
  ui/timeline.ts        video timeline: playback, scrubbing, annotation timing
  ui/                   panels, history strip + gallery, compare view, icons
  overlay.ts            the full-screen selection overlay
  platform.ts           backend bridge (Tauri / browser fallback)
src-tauri/src/          backend (Rust)
  capture.rs            monitor capture, overlays, crop, free-form mask
  library.rs            notes on disk, index, cloud-folder detection, export
  clip.rs               clipboard (raw RGBA image, HTML + text)
  lib.rs                tray, global shortcut, settings, wiring
```

### Library layout

```
<library>/index.json            list used by history + gallery (rebuilt from notes if missing)
<library>/notes/<id>/note.json  layers, crop, title
<library>/notes/<id>/img-*.png  original screenshots, never modified
<library>/notes/<id>/thumb.jpg  thumbnail
```

## Known limitations

- Win+Shift+S / Print Screen are taken over with a low-level keyboard hook while SnapNote runs. Windows doesn't deliver keys to the hook while an app running as administrator is focused, so Snipping Tool opens in that case.
- Recordings can be played back, saved and kept in history; they can't be annotated yet.
- On Linux under Wayland, screen capture depends on the compositor's portal support.
