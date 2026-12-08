SnapNote 0.1.11

## What's new in 0.1.11
- **Automatic capture context**: new captures automatically record the source application, window title, and machine name (customizable under Settings → Device name) and generate cleaner default titles — while keeping the flat cloud-sync-friendly library layout.
- **Gallery grouping & collapsible sections**: switch between **Date**, **App**, **Window**, **Machine**, and **Flat** views with collapsible section headers and 60 fps virtualized scrolling.
- **Collapsible facet sidebar**: combine filters across Smart Views (*Pinned*, *Annotated*, *Today*, *Last 7 days*, *Images*, *Videos*), captured **Apps**, **Machines** (shown automatically when syncing across multiple devices), and user **Tags**, plus inline pin and tag editing on cards.
- **Session burst stacks**: rapid captures from the same app collapse into layered stack cards that expand inline and offer one-click **Compare** for the latest two shots in a burst.
- **History strip polish**: subtle day dividers (*Today*, *Yesterday*, *Dec 5*), pinned badges, hover app pills, and richer tooltips.

## What's new in 0.1.10
- **ReferenceSnap mode** (`Ctrl+Shift+R` / `Cmd+Shift+R`, or the **Reference** button in the top bar): turns the current Snap workspace into a PureRef-inspired floating reference board — borderless always-on-top window, compact min size (remembers and restores window size/position on exit), infinite canvas with unlocked drag/scale/rotate, right-drag window movement, scroll zoom, and left-drag pan.
- **Reference board tools**: hover-only floating HUD at the top edge with Always on Top (`T`), Grayscale (`G`), Flip Horizontal/Vertical (`H`/`V`), Auto-arrange Pack Grid (`P`), Reset transform (`R`), Fit (`F`), multi-image drag-and-drop, and capture/paste directly onto the board.
- **Window opacity & Ghost (click-through) mode**: adjust translucency with the HUD opacity slider and toggle click-through overlay with `Ctrl+Shift+G` (global shortcut or tray click exits Ghost mode).
- **Lines & arrows**: 90° elbow, smooth curve, and draggable control points; normal text layers now appear in the Annotations panel in layer-stack order.

## What's new in 0.1.9
- Fixed: **videos showed a length of 0:00**, so the timeline couldn't be scrubbed and annotations couldn't be timed. Existing recordings show the right length the next time you open them.
- Fixed: **video export looked stuck at 0%**. The progress now counts up; export still takes about as long as the clip.
- Recordings, exported WebM files and *Save original video* now carry their length, so other players can seek in them.
- Export reports a problem instead of waiting forever if the encoder fails or playback stalls.

## What's new in 0.1.8
- **Compare two screenshots**: the new **Compare** button (Ctrl+Shift+D) puts a Before and an After on top of each other with a divider you drag between them. It compares the current snap with the one taken before it, or the last two screenshots of a snap you appended to; pick any other snap from the Before / After menus.
- **Auto-align**: the two images are lined up by their content, so it works when the snip areas differ, when part of the content changed, and when the display scaling differed (100 / 125 / 150 / 175 / 200 %). Press **A** to run it again; **Alt+drag** or **Alt+arrow keys** adjust by hand.
- **Changes** (H) tints every pixel that differs and shows how much changed. **Copy** puts the comparison on the clipboard.

## What's new in 0.1.7
- **Annotate videos**: recordings open in the editor, so arrows, shapes, text, numbered markers, brush and blur all work on video. Blur follows the moving picture.
- **Timeline** under the video: play, scrub, and one bar per annotation. Drag a bar to choose when it shows, or use *Start here / End here / Whole clip*. New annotations show for 3 s from where you paused; blur covers the whole clip.
- **Export video as MP4** (or WebM) with the annotations burned in, the crop applied and the sound kept. *Save original video* keeps the recording as it was.
- Quick Copy copies the current video frame with its annotations; Copy Text adds each note's timestamp.
- Video keys: tap **Space** or **K** to play/pause, **,** and **.** step a frame, **← / →** seek when nothing is selected, **Home / End**.
- Fixed: older recordings opened at thumbnail size.

## What's new in 0.1.6
- Fixed: **Google Drive wasn't detected** when Windows isn't in English (e.g. "Min disk", "Meine Ablage", "Mon Drive") or when Drive uses a letter other than G:. Settings now offers Google Drive, and the top bar shows "Synced folder".

## What's new in 0.1.5
- **Auto-updates**: SnapNote checks GitHub for new releases at startup and every 6 hours. An "Update" button appears in the top bar – one click downloads, verifies and installs it, then restarts. Settings → Updates has "Check for updates" and an on/off switch.
- **Drag to reorder layers** in the Layers panel (now works on Windows), and drag a number badge in Annotations to renumber notes
- Fixed: **Tab (focus mode)** hid the canvas – it now keeps the canvas and tucks the panels away (move to an edge to show them)
- Fixed: **bring forward / send backward** and **[ ] size** didn't work on keyboard layouts where [ ] need AltGr. New layout-independent shortcuts: **Ctrl+↑ / Ctrl+↓** (Shift: to front / back)
- Fixed: saving into **Google Drive / synced folders** could fail ("Save failed"); writes now retry and fall back, and the real error is shown if it still fails
- Install this version manually once; future versions update in-app.

## 0.1.4
- **Move and overlay appended screenshots**: appended shots are movable layers you can drag on top of other screenshots (the first one stays locked as the base)
- Snaps to the edges and centres of other screenshots while dragging (hold Ctrl to place freely)
- Overlaid screenshots get a soft shadow; layer order via the Layers panel or Ctrl+] / Ctrl+[
- The canvas follows the screenshots until you crop by hand – no empty space left behind

## 0.1.3
- **Text wraps automatically** at the right edge of the canvas – for text boxes and numbered-marker labels. Move it and it re-wraps live.
- **Set a text box's width** with its left/right handles (corners still scale the font)
- Fixed: the first keystroke in a new text box could be lost

## 0.1.2 – replaces Snipping Tool
- **Win+Shift+S and Print Screen open SnapNote** (Windows). Nothing on your system is changed: quit SnapNote or untick the setting and they open Snipping Tool again.
- **Starts with Windows**, quietly in the tray, so the shortcuts always work
- **Quick snips**: optionally just copy + keep in history without opening the editor, like Snipping Tool
- Removed the 0.1.1 "Use Print Screen" button (no longer needed)

## 0.1.1
- Theme setting: System / Light / Dark
- Clipboard stays up to date: every edit re-copies the annotated image (toggle in Settings)
- The image stays centred when the window or panels resize; new Fit button; right-drag pans
- Fixed overlapping hint text and the empty history strip



## Downloads
- **Windows:** `SnapNote-portable.exe` (just run it), or the `-setup.exe` / `.msi` installer. Needs the WebView2 runtime, which ships with Windows 10/11.
- **macOS:** `.dmg`
- **Linux:** `.deb` or `.AppImage`

Builds are not code-signed yet: on Windows choose **More info → Run anyway** at the SmartScreen prompt; on macOS right-click → Open.

## Highlights
- Rectangle / window / free-form / full-screen snips with delay, global shortcut (Alt+Shift+S) from the tray
- Layers: move, scale, rotate, reorder, hide, lock
- Arrow, line, rectangle, ellipse, brush, highlighter, text, numbered markers, blur/pixelate, crop
- Append captures into one SnapNote
- Quick Copy: image, annotation text as a numbered list, or the original screenshot; Save as PNG/JPEG
- Searchable snap history and gallery
- Library folder that can live in Google Drive / Dropbox / OneDrive / iCloud for sync
- Screen recording (WebM)
