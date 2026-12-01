# AGENTS.md — Guide for AI coding assistants (and humans)

> ## ⚠ READ THIS FIRST — DO NOT SKIP
>
> The actual functionality of SLR Translator does **NOT** live in `www/js/`.
> It lives in **`www/core/`**.
>
> `www/core/` holds the **mandatory built-in core modules** (translation engine,
> RPG Maker parsers, batch, OCR, …). Each one has `"builtin": true` in its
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

## Repository layout

```
SLR Translator/
├─ AGENTS.md                ← you are here (AI guidance)
├─ package.json             ← app manifest; localConfig.core = "www/core", localConfig.addons = "www/addons"
├─ main.js                  ← nw.js (NW.js) bootstrap / window host; installAddon() extracts zips into www/addons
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
`"docs"` field (`"docs.html"` or an array of `{file, title?, keywords?}`). Both
docs consumers read the same collector, `www/js/addonDocs.js`
(`collectAddonDocSections(addonsDir)`):

- The docs viewer (`www/docs/index.html`) loads it as a classic script and
  appends the collected "Addons" section to `window.DOCS_MANIFEST` before
  `docs.js` builds the sidebar. It locates `www/addons` through the main app's
  `www/...` module alias (mixed context) or `nw.App.startPath` — the docs window
  runs on a `chrome-extension://` origin, NOT `file://`, so URL-to-path
  conversion does not work there.
- "Ask DSLR" (`www/core/docsChat/lib/DocIndex.js`, `addonsRoot` option) appends
  the same pages to the chat index; a missing addon page degrades to an
  unreadable entry instead of rejecting the index.
- Page ids are `addon-<folder>` (+ `-2`, `-3`, …); file paths are returned
  docs-relative (`../addons/<folder>/<file>`). Unit tests:
  `www/js/tests/addonDocs.test.js`, DocIndex tests in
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

## Development environment notes (dev pod / headless)

- The app **never uses system interpreters**: PHP is `php/bin/php`, Ruby is `ruby/bin/ruby`, the local-LLM engine is `runtime/` (llama.cpp). On Linux, launch via `SLR Translator.sh` — it sets `LD_LIBRARY_PATH`/`PHPRC` and runs from the app directory so relative paths resolve.
- **7z is bundled**: archive / addon / backend-pack extraction uses `7zip-min` (→ `7zip-bin`'s `7za` inside `node_modules`). A missing system `p7zip` is expected — do not install one or treat it as a gap. (Linux `.tar.gz` payloads are extracted with system `tar` instead: 7za 16.02 turns tar symlinks into stub files.)
- **Runtime updates**: `node dev/update-llama-runtime.js` performs the whole llama.cpp refresh — resolves the newest release, cuts the base payloads into BOTH app copies, builds the optional CUDA/ROCm pack archives into `../Optional Runtime Packs`, bumps the `RUNTIME_VERSION` pins, verifies the result (manifest hashes, `ModelArgs` flag drift against the new binaries, `--list-devices` format) and prunes the previous payload. `--tag <tag>` pins a specific release, `--remote ggml` restores plain upstream, `--verify-only` re-checks the current payload without downloading. **The engine remote is Unsloth's `mix` releases** (default): upstream builds plus that release's published pins — the Inkling DSpark drafter, the sub-IQ1_S ultra quants, CUDA perf work — with per-GFX ROCm archives that need no HIP SDK and a machine-readable `merged_prs` pin list recorded into `runtime/<tag>/manifest.json` (`pins`). Because their pins sometimes touch ggml CUDA/Vulkan kernels, the base and every pack must come from the SAME build — never mix ggml-org GPU packs onto an unsloth base. **A tag does not pin a build**: Unsloth re-uploads a release's binaries under the same tag (measured on `b12631-mix-acc0843`, four hours after publication, with a different source commit), so a build is identified by the `source_commit` in that release's `llama-prebuilt-manifest.json`. The updater records it in every manifest and descriptor and refuses to cut a pack whose commit differs from the installed runtime's (`--allow-commit-mismatch` only after diffing the release's `llama.cpp-source-commit-*` archives), and `--verify-only` reports when the release has moved on from the installed build. **CUDA is two packs per OS**: the regular one holds compiled kernels for sm 70 and newer (GTX 16xx / RTX 20xx up), `CUDA-legacy` is for Maxwell/Pascal (sm 50/61 — GTX 9xx/10xx), which the regular one cannot run at all (`no kernel image is available for execution on the device`). Unsloth ships kernels for those older cards ONLY as PTX — none of their six Windows CUDA profiles (`cuda12/13` × `portable/older/newer`, plus `legacy`) compiles anything below sm_70 — and PTX is translated by the USER'S DRIVER, which has to be at least as new as the compiler that wrote it: their PTX (measured on `b12631` and `b12855`) is `.version 8.7` (CUDA 12.7), and driver 560.94 (the CUDA 12.6 generation) stops with `the provided PTX was compiled with an unsupported toolchain`, where ggml-org's older packs with CUDA 12.4 PTX had worked. So the updater compiles the legacy pack's kernels ahead of time before archiving (`dev/cuda-precompile.py`: takes the backend's own PTX out of the binary, runs NVIDIA's `ptxas` for sm 50 and 61, puts the compiled kernels in the PTX's place; the tools are in `<devpod root>/bin/cuda-tools` — see "CUDA compiler tools") and refuses to cut that pack without them (`--allow-uncompiled-legacy` only as a conscious decision). A PTX-only architecture is therefore not coverage. The app recognises both lines (`KernelImageFailure.js`) and, on auto, starts on the next backend. Do not infer GPU coverage from an asset's name, nor from the assets you already know: a release can offer more profiles than the ones you have been cutting — list them all, then read the architectures AND the PTX version out of the kernel containers in the shipped binary with `dev/cuda-archs.py`. Its "agrees with the content of N entries" must be near the total number of entries: it once read 29 of 316, because a packed entry's `size` is padded past its zstd frame, and so missed the PTX version that caused this. The updater's pack list was wrong once before that by trusting the word "portable". The release's assets are also built from more than one commit: `b12631-mix-acc0843` serves its base from `8ce00e057` and its CUDA backends from `59f66204` — identical trees except the `BUILD_COMMIT` line of `cmake/build-info.cmake`, compared — which is why cutting those packs needs `--allow-commit-mismatch`. Each bump therefore includes a pin review: diff the new release's `llama-prebuilt-manifest.json` `merged_prs` against the previous one (anything beyond model-support pins deserves a read). Reviewing the release notes between builds stays manual on purpose, and so are the **ROCm 6 packs** (Windows 10 / HIP SDK 6.4.2): nobody publishes HIP-6 Windows assets, so `dev/build-rocm6-pack.ps1` builds a self-contained pack per graphics family on the Windows build box — five of the seven families, because the 6.4 SDK ships BLAS kernels for only those. **It must build from the release's `llama.cpp-source-commit-<commit>.tar.gz` for the commit the installed runtime's manifest names, never from the git tag**: an Unsloth tag is a separate, older snapshot whose ggml numbers the operations differently, and a backend built from it loads fine and then runs the wrong kernel for nearly every operation (the first `b12631` packs were built that way and had to be scrapped; nothing that only hashes files can see it). The script now fetches the archive by commit and proves the unpacked tree's `cmake/build-info.cmake` names that commit. Without them, Windows 10 AMD users fall back to the bundled Vulkan backend. **License notices:** a pack redistributes other parties' binaries and each of those licenses needs its notice text shipped with copies, so a ROCm pack archive carries a `licenses/` folder copied verbatim from `dev/pack-notices/<pack kind>/` (upstream license texts plus a hand-written index naming every binary in that kind of pack). `dev/pack-notices/README.md` lists the pack kinds that have no set yet and why — read it before shipping. The exception is decided: the Linux ROCm family packs ship without one, because Unsloth's own ROCm archives carry none either (measured; owner's decision of 30 November 2026). ROCm packs come one per graphics family and all write `ggml-hip`, so two installed at once contest the same files: `Payload.readPacks` settles each contested file by the bytes on disk and reports it, and `RuntimeManager` logs a warning naming the descriptors.
- **CUDA compiler tools** (`ptxas`, `cuobjdump`) are kept in `<devpod root>/bin/cuda-tools/`, beside `gh`, as a micromamba environment: `micromamba create -p bin/cuda-tools -c nvidia/label/cuda-12.8.1 -c conda-forge cuda-nvcc-tools cuda-cuobjdump` (micromamba itself is a single binary from `https://micro.mamba.pm/api/micromamba/linux-64/latest`). 12.8 is the line to use: the last compilers that still know Maxwell and Pascal (`-arch=sm_50`, `sm_61`), and new enough for the PTX Unsloth writes. `bin/cuda-tools/cache/` holds the compiled kernels keyed by the hash of their PTX, so a later run skips the compiling. The updater finds the tools there and takes `--ptxas <path>` / `--cuobjdump <path>` otherwise. They live outside `/tmp` on purpose: the devpod's temporary folder is cleaned between tasks.
- **Options review per runtime bump**: before `dev/update-llama-runtime.js` runs — it prunes the old payload when it is done — save the old `llama-server --help`, then diff it against the new one and expose what matters. The updater's flag check only proves that the flags the app already emits still exist. `b12631` → `b12855` changed two options: `--cache-ram N|auto` (exposed as the checkbox "Local runtime prompt cache RAM: size it automatically", which travels through the existing `cacheRam` setting as the word `auto`; an engine-level option that has to take a word must stay its own checkbox, because the option form coerces by field type and `runtimeCacheRam` is a number field) and `--ui-agent` (web UI only; the app runs `--no-webui`).
- **Draft flavour is the engine's call**: a DFlash draft is a DSpark draft when it holds the tensor `markov_w1.weight` — in either drafter layout (`src/models/dflash.cpp` in the engine's source decides exactly that; read it again when a release adds a layout or a DFlash variant). `ModelInfo` mirrors it through `GgufMeta.readTensorNames`; the metadata keys are only the fallback for a file whose tensor directory cannot be read. It matters in both directions: the server refuses `--spec-type draft-dspark` for a draft without that tensor, while `draft-dflash` runs every DFlash-family draft.
- **RPG Maker MV/MZ image encryption is format-agnostic; SEP must be too**: the scheme is a 16-byte fake header plus the first 16 payload bytes XORed with the System.json key, and the runtimes feed the decrypted bytes to the browser as a MIME-less blob (`new Blob([ab])` in `rmmz_core.js`, same in MV) that sniffs the format itself. Games therefore ship JPEG and WebP payloads inside `.rpgmvp`/`.png_` (Lust Crest Abyss: 7180 of 8002 images are WebP; Tower of Ardia and Imperial Knights encrypt JPEGs; MZ also appends `_` to every image extension, so `.jpg_`/`.webp_` exist). SEP's old PNG-only `decrypt()` skipped all of those with "wrong key or non-PNG payload"; now `crypt.sniffImage` accepts PNG/JPEG/WebP, `decrypt()` returns `{data, format}`, collect stages the payload under its own extension and records `origFormat` in the manifest, and export re-encodes into it before re-encrypting (render.js already encodes JPEG/WebP through Chromium canvas). **Deriving a key from an encrypted image must be validated against the right invariant**: a candidate key is `payload ^ PNG-header`, so decrypting any OTHER image with it yields `payload_j ^ payload_d ^ PNG-header` — against a PNG-payload file that is another valid image head for EVERY candidate (validating a WebP-derived garbage key once passed exactly that way and was caught by a test). Only the true key turns a PNG payload into the exact 16-byte PNG header, and a WebP payload's RIFF size field must equal its own length (`game.js candidateStrength`, strength 2 beats strength 1). Some games ship a stale System.json key (Yorna: files use `30507296…10bf`, System.json says `30307256…20bf`); resolveKey logs and derives from the images instead. The test games live in `/workspaces/devpod/Test Game/SEP decrypt fails/`.
- **Thinking switches are the template's business**: `--reasoning off` and `chat_template_kwargs.enable_thinking` reach only a template that reads `enable_thinking`. Inkling 2's template reads `reasoning_effort` alone, defaults it to 0.9 and has `none` for "do not think", and the engine never turns one into the other (measured on b12855: `enable_thinking: false` renders the same "Thinking effort level: 0.9" as saying nothing, `reasoning_effort: "none"` renders "0"). `/props` → `chat_template_caps.reasoning_effort_levels` / `reasoning_effort_rejected` is the authoritative list (levels that render alike are folded: Inkling lists `max` where its template also takes `xhigh`); the front door (`ReasoningCaps.normalizeReasoning`) sends `reasoning_effort: "none"` with a refusal and with a silent request under the "off" default, and turns a thinking-token budget into its tier plus `reasoning_budget_tokens`. The template's own rejection reads "Unknown reasoning_effort: …" with an underscore - the retry pattern must accept both spellings. A level is only a request: the user's Inkling build kept thinking at "level 0" and llama.cpp's own `--reasoning-budget 0` only slammed each block shut (3 tokens per attempt, empty `reasoning_content`, hundreds of tokens before the answer), so the front door also bans the model's thinking-start token when thinking is off: `logit_bias: {"<token id>": false}`, **by id** (a key holding the token's text is tokenized as plain text and bans the wrong tokens - measured). The token comes from `ThinkingMarker`: two `/apply-template` renderings (without / with the assistant's `reasoning_content`), anchored on the reasoning text because the renderings share a marker prefix (`<|content_t`), kept only when it is a single token and absent from the plain rendering.
- **Probing a chat template without loading the model**: `dev/make-template-probe.js` copies a model's tokenizer and chat template into a 25 MB synthetic model whose output is a scripted token sequence (`--script`, `--always-token`); llama-server runs it on CPU in a second, so `/props`, `/apply-template` and the chat path can be measured on this pod for any template. For Inkling 2 the prompt ends with the user turn's `<|end_message|>` (the model emits `<|message_model|>` itself), and its thinking section is parsed into `reasoning_content` even under `--reasoning off`.
- **GGUF layout, for anything that reads past the metadata**: the tensor directory begins right behind the last metadata value — no field and no padding in between (`general.alignment` pads the tensor data) — with name, `n_dims`, `n_dims` × u64 dimensions, type u32 and offset u64 per tensor. A string array is walked as one u64 length plus that many bytes per element; the lengths do not sit back to back. About 12 MiB of tokenizer arrays stand in front of the directory of a 200k-token model, which is why only draft files pay for reading it.
- **Releases**: `dev/pack-release.sh` builds both release archives under their published names (`SLR.Translator.v<version>.7z`, `SLR.Translator.Linux.v<version>.7z`) and writes `SLR.Translator.v<version>.sha256` beside them — it verifies the two trees agree on the version and that `www/` is in sync, then packs both with `.git` and `vendor-source/` excluded. The release attaches only the two archives and their checksum file, plus the packs' own checksum file; the optional runtime pack archives (~3.2 GB) are attached only to a release whose bundled llama.cpp build changed — an app-only release's notes point at the last release that carries them instead (v3.085 links v3.084's packs), because GitHub has no server-side asset copy and re-uploading the packs per small change is not acceptable on this link. The page shape is v3.083's (read it with `gh release view v3.083`): title "SLR Translator <version> — <one line>", a Downloads list, the packs, their licence sentence, then "Changes relative to <previous>". The packs get their own checksum file, `SLR-Translator-Runtime-Packs-<build>.sha256`. One pack alone is rebuilt with `--packs-only --tag <tag> --packs "<platform>/<backend>="` (the `=` makes the label exact, so the legacy pack beside a regular one is left alone); that mode rewrites nothing in the trees. 7za at `-mx=9` peaks near 8 GB of RSS for an app tree: cap it at 14 GB, never run two at once, and pack in the foreground-free way (background job, polled) - an interrupted session leaves no archive behind. Since v3.084 the archives also leave out `data/llama/laststart.json` (the local runtime's remembered start settings) and `www/php/cache/*` (staging caches made by running the app in a tree), and the sync check ignores `cache` directories - a staging cache left in one tree failed that check once. Before packing: make sure `THIRD-PARTY-NOTICES.html` is what `dev/generate-third-party-notices.js` prints today (regenerate and compare), and that neither tree carries a model in `data/llama/models`.
- **Reference test set** (measured on 1 December 2026 on the Windows 10 box, GTX 1080, CUDA-legacy pack, reasoning off): Mudlers's `Inkling-2-Mini-Uncensored-APEX-I-Compact.gguf` + Maternion's `Inkling-2-Mini-DFlash2-Draft-Q4_K_M.gguf` (architecture `dflash`, no Markov tensor, so the app classifies it `draft-dflash`) + IsValorum's `mmproj-Inkling-2-Mini-Q8_0.gguf`, all in `/workspaces/devpod/Test Models/Inkling-2-Mini/`: 13 tok/s, against 5.5 tok/s on the previous release's build with thinking on. The user's standard combination for runtime tests from here on.
- **Tests** run with `npm test` (`node --test`) on the *system* Node — which is NOT the app's bundled NW.js runtime. One assertion in `www/core/llmRuntime/tests/FrontDoor.test.js` (SSE chunks arriving as separate `data` events) depends on the runner's Node major: Node ≥ 25 coalesces trailing chunked writes, so it fails on modern Node while passing on Node ≤ 24. The shipped app is unaffected (its NW.js runtime is frozen).
- **Headless GUI**: `xvfb-run -a ./SLR\ Translator.sh` boots the full app inside the dev pod; `data/logs/trans.log` shows startup progress (last line `Running addonLoader.onReady` = all core modules loaded).
- **Memory is the pod's one hard limit: 31 GB, no swap, no cgroup cap.** One overshoot takes the whole pod down - on 2026-11-30 one did, and the user had to restart it. Rules, learned there: run `free -g` before anything that needs more than a couple of GB, and never run two such things at once; **do not load a real model here to "see whether it works"** (a 13 GB model with `--load-mode none` holds its whole weight set in RAM - 11.4 GB measured for Inkling-2-Mini - plus host-visible GPU memory; three such loads on top of a running pack build made that build three times slower and ended the pod); `7za a -mmt=on` alone wants several GB for the big CUDA packs; start a long or heavy job under a cap such as `ulimit -v 12000000` so that a runaway one fails instead of the pod; and never block waiting on a background job - poll it, and watch memory while it runs. A watcher loop started with `cmd && ( while ...; done ) & W=$!` backgrounds the whole list: `$!` is the outer subshell, and killing it leaves the loop running orphaned (three such loops were found still alive on 30 November 2026, one for five hours). Start the loop as a statement of its own, stop it with `kill -9`, and confirm with `ps`. The real-server contract tests are opt-in (`LLMRUNTIME_REAL_SERVER`) for the same reason: they load whatever is in `data/llama/models`.
- **GPU**: local-model inference uses llama.cpp's **Vulkan** backend. The dev container ships `vulkan-radeon` (RADV) for the AMD GPU; without it, llama.cpp silently falls back to CPU.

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
