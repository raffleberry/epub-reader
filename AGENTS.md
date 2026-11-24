# AGENTS.md — EPUB Reader Chrome Extension

Guidance for AI coding agents maintaining this repository.

## Project overview

A Chrome-only (Manifest V3) extension that parses `.epub` files and renders the entire book in one continuous scroll. No backend; everything runs in the extension page. All dependencies are vendored under `lib/` so it works fully offline.

## Directory layout

```
epub-reader/
├── manifest.json              # MV3 manifest (name, version, icons, action, background, permissions)
├── background.js              # Service worker: opens reader/index.html in a new tab on icon click
├── icons/                     # 16/32/48/128 PNGs
├── lib/                       # Vendored, offline-only deps (do NOT replace with CDN links)
│   ├── jszip.min.js           # JSZip (global: JSZip)
│   ├── floating-ui.core.min.js # Floating UI core (global: FloatingUICore)  -- load first
│   └── floating-ui.dom.min.js  # Floating UI DOM (global: FloatingUIDOM)   -- load after core
└── reader/
    ├── index.html             # Reader page markup
    ├── styles.css             # All styles + dark-mode overrides
    └── reader.js              # All application logic (single IIFE)
```

## Architecture notes

- **Single IIFE**: `reader/reader.js` wraps everything in `(function(){ "use strict"; ... })();`. All state lives in the `state` object. DOM helpers are `$` / `$$`.
- **Storage**: `chrome.storage.local` via `storageGet`/`storageSet` (guarded for non-extension contexts, e.g. http-server testing). Keys used:
  - `zoom`, `dark` — global UI prefs
  - `voiceName`, `rate`, `pitch`, `volume` — speech prefs
  - `pos_<sha256>` — per-book scroll position (key = SHA-256 of the file bytes)
- **EPUB parsing**: `parseEpub(arrayBuffer)` uses JSZip. Flow: `META-INF/container.xml` → OPF → manifest + spine + (EPUB3 nav or EPUB2 ncx TOC). Each spine item becomes a `<section class="chapter">`. Linked/inline CSS is collected, deduped, and injected into `#epub-css`. Images (incl. SVG `<image xlink:href>`) and CSS `url()` assets are converted to object URLs.
- **Dark mode**: `html.dark` class toggles CSS variables AND a forced override (`html.dark .book, html.dark .book * { background:#000 !important; color:#fff !important; }`). Images are NOT inverted.
- **Zoom**: CSS `zoom` on `#book` (Chrome-only, acceptable since extension is Chrome-only).
- **Read-aloud**: Web Speech API. Sentences collected from the selection point to end of book via `Intl.Segmenter` (regex fallback), each with a DOM Range; current sentence highlighted via the CSS Custom Highlight API (`::highlight(read-aloud)`).
- **Floating copy popup**: uses Floating UI (`computePosition` with a virtual element from the selection rect).

## Conventions

- Keep all code in `reader/reader.js` as one IIFE; do not split into modules (no bundler).
- Do not introduce CDN dependencies — vendor into `lib/` and update `<script>` tags in order (core before dom).
- Scripts are loaded with classic `<script>` tags; globals are expected (`JSZip`, `FloatingUICore`, `FloatingUIDOM`, `chrome`).
- MV3: no inline scripts (CSP). Keep JS in external files.
- Prefer editing existing files over creating new ones; do not add test files to the repo.
- Keep changes consistent with existing naming (camelCase functions, `#id`-based DOM access, `state.*` for mutable state).

## Testing

There is no automated test suite. Manual testing:

1. Load unpacked extension in Chrome (`chrome://extensions` → Developer mode → Load unpacked → this folder).
2. Click the extension icon → reader tab opens.
3. Drop or pick an `.epub`; verify continuous scroll, TOC navigation, progress pill, zoom, dark mode, text-selection copy popup, read-aloud, and settings persistence.

Headless smoke test (parsing/rendering only, no chrome.* APIs):

```
cd /home/user/Code/epub-reader
python3 -m http.server 8768 &
google-chrome --headless=new --disable-gpu --dump-dom "http://127.0.0.1:8768/reader/index.html"
```

Note: `chrome.storage` is guarded so the page still loads over http.

## Common pitfalls

- `FloatingUIDOM` depends on the global `FloatingUICore`; load order in `index.html` matters.
- `updateProgress()` was renamed to `updateCurrentByScroll()`; do not reintroduce `updateProgress`.
- The sidebar auto-closes on outside clicks; the settings pane does too — keep that behavior when adding new panels.
- When adding new persisted prefs, add them to both `loadPrefs` and `saveSpeechPrefs`/`storageSet` calls, and to the manifest if new permissions are needed.
- Object URLs created for images/CSS are never revoked (intentional for the session); do not add revocation that would break images mid-read.
- Do not invert images in dark mode (user explicitly requested no image inversion).

## Versioning

Bump `version` in `manifest.json` for any user-facing change.