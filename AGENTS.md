# AGENTS.md — Guide for AI coding assistants (and humans)

> ## ⚠ READ THIS FIRST — DO NOT SKIP
>
> The actual functionality of SLR Translator does **NOT** live in `www/js/`.
> It lives in **`www/core/`**.
>
> `www/core/` holds the **mandatory built-in core modules** (translation engine,
> RPG Maker parsers, batch, OCR, local LLM runtime, …). Each one has `"builtin": true` in its
> `package.json`: shipped, always loaded, cannot be removed.
>
> `www/js/`, by contrast, contains the **base editor + base/stub classes with
> empty hook points**. When you see a stub or an empty-looking handler in
> `www/js/`, the real implementation almost always lives in a file under
> `www/core/`. Do **not** assume a feature is "missing" or "unimplemented" just
> because `www/js/` only shows a stub.
>
> `www/addons/` is a **separate, empty-by-default folder for user-supplied
> addons** — NOT where the core lives.

## TL;DR rules

- Looking for translation / parsing / engine / batch / OCR logic? **Start in `www/core/`, not `www/js/`.**
- `www/core/<name>/package.json` is the source of truth for each module (entry point, flags, dependencies).
- Two source folders are scanned at startup (see `AddonLoader.getSourceDirs` in `www/js/addon.js`):
  1. `www/core/`  — mandatory built-ins, loaded **first** (`localConfig.core`).
  2. `www/addons/` — optional user addons, loaded second (`localConfig.addons`); empty by default.
- `"builtin": true`  → core module, mandatory, not removable (enforced in `www/js/addon.js` → `Addon.prototype.isBuiltin` / `loadPackage` sets `isMandatory`).
- `"autoload": true` → its files are auto-loaded from the folder; `false` → only files listed in the `"load"` array are loaded.
- A handler in `www/js/` that looks empty (`onLoadTrans`, `exportHandler`, …) is a **hook** that a core module implements. Find the implementation in `www/core/`.
- **A detailed built-in user documentation exists in `www/docs/`.** Any user-visible change (feature, UI, setting, engine, error code, …) **must also update the docs** — in **both** the Windows and Linux copies. See ["Built-in documentation"](#built-in-documentation-wwwdocs--always-update-it) below.
- **Options: expose all of them, and make sure they save.** Every option that is even slightly relevant gets exposed, with a description that says what it does — and an option is not done until its value survives a restart. The options menu has had quite a few issues in the past, so saving is checked, not assumed.
- **Nothing is committed or pushed unless the user asks for it.** Work stays in the working tree, in both copies, for the user to review.
- **The user reviews before anything is released.** A release goes out only on their go-ahead.
- Procedures that are longer than a few steps are written down in [`dev/`](#developer-documentation-dev) — read the page for the task instead of reconstructing it from the code.

## Repository layout

```
SLR Translator/
├─ AGENTS.md                ← you are here (AI guidance)
├─ package.json             ← app manifest; localConfig.core = "www/core", localConfig.addons = "www/addons"
├─ main.js                  ← nw.js (NW.js) bootstrap / window host; installAddon() extracts zips into www/addons
├─ runtime/                 ← the bundled llama.cpp build (CPU + Vulkan), one folder per build
├─ dev/                     ← build / release / verification tooling + developer documentation (not loaded by the app)
└─ www/
   ├─ js/                   ← LAYER 1: base editor + base/stub classes + shared infra
   │  ├─ addon.js           ←   Addon / AddonLoader (scans www/core THEN www/addons; see getSourceDirs)
   │  ├─ Engines.js         ←   base Engine class + EMPTY handler hooks (filled by core modules)
   │  ├─ trans.js           ←   bootstrap that loads/evals trans-full.js (real Trans logic)
   │  ├─ trans-full.js      ←   Trans table core (translation grid/session logic)
   │  ├─ TranslatorEngine.js←   translation engine base
   │  ├─ common.js, sys.js, ui.js, …  ← base editor infrastructure (real, shared)
   │  └─ README.md          ← READ IT — explains the stub/base nature of this folder
   │
   ├─ core/                 ← LAYER 2: THE REAL APP — mandatory built-in modules (all builtin: true)
   │  ├─ README.md          ← READ IT — what each core module is
   │  ├─ SLRtrans/          ←   translation engine wrapper
   │  ├─ SLRbatch/          ←   batch translator + glossary extractor
   │  ├─ rmmv/              ←   RPG Maker MV & MZ parser
   │  ├─ rmmz/              ←   RPG Maker MZ support
   │  ├─ rmrgss/            ←   RGSS engines (RM XP / VX / VX Ace)
   │  ├─ ESParser/          ←   ECMAScript parser
   │  ├─ customParser/      ←   regex/JS custom text parser
   │  ├─ SEP/               ←   OCR-based image text extraction (PNG/JPG)
   │  ├─ llmRuntime/        ←   the bundled local LLM runtime and its options
   │  ├─ spellchecker/      ←   offline spell checking
   │  ├─ nightMode/         ←   dark UI
   │  └─ transRikaikun/     ←   Japanese dictionary popup on hover
   │
   ├─ addons/               ← LAYER 3: optional USER addons (EMPTY by default)
   │  └─ README.md          ← how to drop in your own addon
   │
   ├─ docs/                 ← BUILT-IN USER DOCUMENTATION (opened via the Help menu)
   │  ├─ manifest.js        ←   sections, page order, sidebar, search keywords
   │  ├─ pages/*.html       ←   one page per topic (engines, editor, batch, OCR, …)
   │  ├─ index.html, docs.js, docs.css  ← offline docs viewer
   │  └─ img/               ←   screenshots used by the pages
   │
   ├─ modules/, lib/, helper/, engine/   ← shared utilities
   ├─ php/, rb/             ← server-side helpers (PHP / Ruby)
   └─ *.html                ← UI windows (index.html is the main window)
```

## Core modules in `www/core/` (all `builtin: true`)

| Folder        | package.json `name`     | What it really is                                              |
|---------------|-------------------------|----------------------------------------------------------------|
| `SLRtrans/`   | `SLR Engine Wrapper`    | The translation engine (`lib/Main.js`).                        |
| `SLRbatch/`   | `SLR Batch and Tag`     | Batch translator + glossary extractor.                         |
| `rmmv/`       | `rmmv`                  | RPG Maker MV **and** MZ parser.                                |
| `rmmz/`       | `rmmz`                  | RPG Maker MZ support.                                          |
| `rmrgss/`     | `rmrgss`                | RGSS-based engines (RM XP, VX, VX Ace).                        |
| `ESParser/`   | `esparser`              | ECMAScript parser used to inspect game JS.                     |
| `customParser/`| `custom-parser`        | User-defined regex/JS text parsers.                            |
| `SEP/`        | `SEP`                   | OCR image text extraction (PP-OCRv6 / ONNX) + redraw on export.|
| `llmRuntime/` | `llmRuntime`            | Bundled llama.cpp server for GGUF models: start options, GPU backends and packs. |
| `spellchecker/`| `spellchecker`        | Offline English (en-US) spell checking.                        |
| `nightMode/`  | `nightmode`             | Dark appearance.                                               |
| `transRikaikun/`| `transRikaikun`       | Rikaikun-style Japanese dictionary popup.                      |
| `docsChat/`   | `docsChat`             | "Ask DSLR" chat — talks to the DSLR endpoint with tool access to `www/docs`. |

## How modules are loaded

- `www/js/addon.js` defines `Addon` and `AddonLoader`. On startup (`$(document).ready`), `addonLoader.loadAll()` scans every subfolder of **both** `www/core/` and `www/addons/` (core first) and loads each one that has a `package.json`.
- Each `Addon` remembers the base directory it came from (`this.basePath`), so core modules resolve paths under `www/core/` and user addons under `www/addons/`.
- For each module, `package.json` controls behavior:
  - `main` — logical entry file.
  - `load` — explicit array of files to load (when `autoload` is false).
  - `autoload: true` — auto-load every file in the folder.
  - `builtin: true` — marks a CORE module: `loadPackage()` sets `config.isMandatory = true`, so it cannot be removed (see `Addon.prototype.isBuiltin`). **Only set this for shipped core modules.**
- Scripts run inside an `Addon` instance (`this` = the module), so they extend/override the base classes defined in `www/js/` (e.g. registering an `Engine` and filling its `exportHandler` hook).
- Collisions: if a user addon folder name matches a core module name, the core one wins (loaded first).

## Game-engine addons (JS-only engines)

A user addon can add a complete new game engine in pure JavaScript — no PHP,
no core changes. The dispatch lives in the base editor:

- `Engines.registerDetector(fn)` (`www/js/Engines.js`) — detection for the New Project dialog.
- `Trans.prototype.createProject` (`www/js/trans-full.js`) — if the detected engine has a `createProject` handler, `Trans.prototype.createProjectFromEngine` builds the project from the handler's returned project object (applied via `openFromTransObj`); otherwise the legacy PHP backend runs (the “RPG Maker XP, VX, VXAce, MV or MZ” legacy-parser slide; the current SLR parser slide and custom parser are pure JS, +Ruby for RGSS binaries).
- `engines.addHandler(<name>, "exportHandler", fn)` — the engine writes translations back itself and returns `true` to halt the PHP default export.
- `common.initStaging()` (`www/js/common.js`) — creates the staging cache (`{cacheID, cachePath}` with a `data/` subfolder and `gameInfo.json` marker).
- Reference implementation + user-facing contract: `www/core/customParser/` and `www/docs/pages/addons.html` (#adding-a-game-engine).
- `ui.startProject` (`www/js/ui.js`) resolves the engine first and bypasses the PHP existence check for JS-handled engines.

## Addon documentation pages

A user addon can ship pages in the offline docs via the optional `package.json`
`"docs"` field (`"docs.html"` or an array of `{file, title?, keywords?}`). **Two
consumers read the same collector**, `collectAddonDocSections(addonsDir)` in
`www/js/addonDocs.js`: the docs viewer (`www/docs/index.html`) and "Ask DSLR"
(`www/core/docsChat/lib/DocIndex.js`, `addonsRoot` option) — a change to the
`docs` field has to reach both. Easily missed: the docs window runs on a
`chrome-extension://` origin, NOT `file://`, so URL-to-path conversion does not
work there. Tests: `www/js/tests/addonDocs.test.js`, `DocIndex` tests in
`www/core/docsChat/tests/DocIndex.test.js`.

## Built-in documentation (`www/docs/`) — ALWAYS update it

SLR Translator ships a **detailed built-in user documentation**. It is hand-written
(not auto-generated), opened from inside the app (Help menu → `docsHelp.open()` in
`www/js/docsHelp.js`, incl. deep links like `#batch`), and rendered by the offline
viewer `www/docs/index.html` + `docs.js`. This is the documentation users actually
read — treat it as part of the product, not an afterthought.

Structure:

- `www/docs/manifest.js` — single source of truth for sections, page order, sidebar
  navigation and search keywords. **Adding/removing/renaming a page requires an
  entry here** (placed in the correct section).
- `www/docs/pages/*.html` — one page per topic (engines, editor features, batch
  translation, OCR, addons, settings, error codes, FAQ, …).
- `www/docs/img/` — screenshots/diagrams referenced by the pages.

**Mandatory rule:** whenever you add, change, or remove user-visible behavior —
UI, settings, engines, parsers, batch/OCR/glossary features, shortcuts, error
codes, file formats — you **must update the matching docs page(s) in the same
change**, not "later". If no matching page exists, create one and register it in
`manifest.js`.

Like all shared source, documentation edits must be applied to **both** on-disk
copies: `SLR Translator` (Windows) **and** `SLR Translator Linux` (Linux).

## Developer documentation (`dev/`)

This file holds what is easily missed and what is looked up constantly. Anything
longer is written down once, in detail, under `dev/`:

- **[`dev/README.md`](dev/README.md)** — the scripts in `dev/`, how to run the tests, how to start the app.
- **[`dev/docs/runtime-update.md`](dev/docs/runtime-update.md)** — updating the bundled llama.cpp runtime and cutting the GPU packs: what the updater checks, what it needs, what is reviewed by hand.
- **[`dev/docs/releases.md`](dev/docs/releases.md)** — making a release: packing, checksums, uploading, the release page.
- **[`dev/docs/local-runtime.md`](dev/docs/local-runtime.md)** — how the local runtime module works: thinking control, draft classification, GGUF files, packs.
- **[`dev/docs/sep-encryption.md`](dev/docs/sep-encryption.md)** — SEP's collection, decryption and re-encryption of RPG Maker MV/MZ pictures.

## Environment facts

- The app **never uses system interpreters**: PHP is `php/bin/php`, Ruby is `ruby/bin/ruby`, the local-LLM engine is `runtime/` (llama.cpp). On Linux, launch via `SLR Translator.sh` — it sets `LD_LIBRARY_PATH`/`PHPRC` and runs from the app directory so relative paths resolve, and it restores lost executable bits first (`slr-launch-support.sh`, sourced by both Linux launchers).
- **7z is bundled**: the app runs the current standalone 7-Zip vendored in `3rdParty/7zip` (25.01 — `7zzs` on Linux, `7za.exe` on Windows; resolved by `common.get7zipBin()`, license texts beside it). The npm `7zip-min`/`7zip-bin` packages are gone — removed from the dependencies and from `node_modules` — so their old 16.02/21.07 binaries are not in the trees anymore; the `node_modules` path in `get7zipBin` remains only as a guard for a tree that still carries them. A missing system `p7zip` is expected — do not install one or treat it as a gap. (Linux `.tar.gz` payloads in the runtime updater are extracted with system `tar`: 7-Zip 16.02-era builds turn tar symlinks into stub files.)
- **Tests** run with `npm test` (`node --test`) on the *system* Node — which is NOT the app's bundled NW.js runtime (Node 15.12, whose missing runtime APIs `dev/check-node15-syntax.js` flags in app code). One assertion in `www/core/llmRuntime/tests/FrontDoor.test.js` (SSE chunks arriving as separate `data` events) fails on Node ≥ 25 — and, measured on 18 December 2026 during the b13171 runtime update, also on Node v24.22.1, so the old "passes on Node ≤ 24" boundary no longer holds; treat a failure of that single assertion as known, not a regression. The real-server contract tests are opt-in (`LLMRUNTIME_REAL_SERVER`) because they load whatever is in `data/llama/models`. The rest: [`dev/README.md`](dev/README.md#testing).
- **Machine-specific notes**: if `AGENTS.local.md` exists beside this file, read it before doing anything that needs tools, test assets or memory — it holds what is true only of the machine you are on. It is not part of the repository.

## Before you conclude something is "missing" or "just a stub"

1. Did you check `www/core/`? (Most behavior lives there.)
2. Did you grep across **both** `www/js/` and `www/core/`?
3. If a method/handler looks empty in `www/js/`, search for its name in `www/core/` — it is almost certainly implemented by a core module.
4. Remember there are two synced copies of this project on disk:
   - `SLR Translator` (Windows)
   - `SLR Translator Linux` (Linux)
   Keep them in sync when changing shared source.

## Common task → entry points

- "How does translation work?" → `www/core/SLRtrans/lib/Main.js` (+ base in `www/js/TranslatorEngine.js`, `www/js/trans-full.js`).
- "How are RPG Maker games parsed/injected?" → `www/core/rmmv/`, `www/core/rmmz/`, `www/core/rmrgss/` (+ base `Engine`/hooks in `www/js/Engines.js`).
- "How are modules discovered/loaded?" → `www/js/addon.js`.
- "How do I write a user addon?" → `www/addons/README.md`; "how do I add a new game engine?" → "Game-engine addons" above + `www/docs/pages/addons.html`.
- "Where is feature X documented?" → `www/docs/pages/*.html` (+ `www/docs/manifest.js`); user-visible changes must keep these up to date.
- "How does the UI/editor work?" → `www/js/ui.js`, `www/index.html`, and the other `www/*.html` windows.
- "How does the local LLM runtime work — its options, thinking control, GPU backends?" → `www/core/llmRuntime/` + `dev/docs/local-runtime.md`.
- "How do I update the bundled llama.cpp or build a GPU pack?" → `dev/docs/runtime-update.md`.
- "How do I make a release?" → `dev/docs/releases.md`.
- "How do I run the tests, or the app?" → `dev/README.md`.
