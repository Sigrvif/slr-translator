# `dev/` — tooling and developer documentation

Nothing in this folder is loaded by the app. It holds the scripts that work on the app trees
themselves — building and verifying the bundled runtime, cutting release archives — their tests,
and the developer documentation. `AGENTS.md` at the root of an app tree is the short guide; the
detail is here.

Run the scripts from an app tree (`SLR Translator Linux` or `SLR Translator`). Where a script
speaks of the **workspace root**, it means the folder that holds both app copies — the parent of
the tree by default.

## Documentation

- [Updating the runtime](docs/runtime-update.md) — what `update-llama-runtime.js` does, what the
  machine needs, how the GPU packs come about (CUDA, ROCm, ROCm 6 for Windows 10), and what is
  reviewed by hand at every bump.
- [Making a release](docs/releases.md) — from a finished change to a published, verified GitHub
  release.
- [The local runtime module](docs/local-runtime.md) — how `www/core/llmRuntime/` controls
  thinking, classifies drafts, reads model files and verifies packs.
- [SEP and RPG Maker image encryption](docs/sep-encryption.md) — how pictures are collected,
  decrypted, rendered and re-encrypted.
- [`pack-notices/README.md`](pack-notices/README.md) — the license notice sets that ship inside
  the ROCm packs, and the open items.

The **user** documentation is a different thing: `www/docs/`, opened from the app's Help menu,
and part of the product.

## Scripts

| Script | Purpose |
|---|---|
| `update-llama-runtime.js` | The whole llama.cpp refresh: base payloads into both app copies, optional GPU packs, version pins, verification. → [Updating the runtime](docs/runtime-update.md) |
| `fetch-llama-runtime.js` | Downloads one release's prebuilt assets into an app copy and writes its manifest. Called by the updater; can be run by hand for one platform or one backend. |
| `cuda-precompile.py` | Compiles a CUDA backend's PTX ahead of time, for the cards the publisher ships as PTX only. Called by the updater. |
| `cuda-archs.py` | Lists the architectures and the PTX version a CUDA backend binary holds. |
| `build-rocm6-pack.ps1` | Builds the Windows 10 ROCm 6 packs, on a Windows machine with HIP SDK 6.4.2. |
| `pack-release.sh` | Builds the two release archives and their checksum file. → [Making a release](docs/releases.md) |
| `generate-third-party-notices.js` | Regenerates `THIRD-PARTY-NOTICES.html` from the packages on disk. |
| `make-template-probe.js` | Builds a tiny stand-in model carrying a real model's tokenizer and chat template. → [Probing a chat template](docs/local-runtime.md#probing-a-chat-template-without-loading-the-model) |
| `slr-runtime.js` | The standalone console launcher of the bundled runtime (`SLR Runtime.sh`, `SLR Runtime.cmd`). Runs on the app's own engine. |
| `check-node15-syntax.js` | Flags references to runtime APIs the app's Node 15.12 engine lacks. The name is historical — it does not check syntax. |
| `node-linux` · `node-win.cmd` (+ `node-win-run.ps1`) | Run a script on the app's bundled NW.js binary in Node context, headless. Each app copy ships its own platform's. |
| `pack-notices/` | License notice sets copied into ROCm packs. |
| `tests/` | Tests of this tooling (`node --test dev/tests/*.test.js`). |
| `rmjson-tests/` | Tests of the RPG Maker JSON command-line tool in `www/php/plugins/rmvxace/bin`, with golden files. |
| `rawview-tests/` | Tests of the RPG Maker parsers' Raw-tab logic; need fixtures extracted from your own test games. |

## Testing

| Command | Covers |
|---|---|
| `npm test` | The unit tests (`node --test`): translation engine, review, batch, `www/js`, local runtime, Ask DSLR, SEP. |
| `node --test dev/tests/*.test.js` | The tooling: the Node 15 syntax guard, the runtime launcher, the CUDA tool lookup. |
| `node dev/check-node15-syntax.js <files…>` | App code that changed. The shipped engine is Node 15.12: newer runtime APIs (`Object.hasOwn`, `structuredClone`, `Array.prototype.at`, `findLast`, …) parse there and throw when called, and this guard flags them. Syntax compatibility is not its job; that is proven only by running on the real engine. |
| `ruby/bin/ruby dev/rmjson-tests/run_tests.rb` | The RPG Maker JSON tool, through the bundled Ruby. |
| `bash dev/rawview-tests/setup-fixtures.sh` | Extracts the rawview fixtures from copies of test games you own (`SLRTEST_SLRPROJ`, `SLRTEST_MVDIR`); the tests skip while the fixtures are absent. |

- All of it runs on the **system** Node, not on the app's engine.
- One assertion in `www/core/llmRuntime/tests/FrontDoor.test.js` — SSE chunks arriving as separate
  `data` events — fails on Node 25 and later, which coalesce trailing chunked writes, and passes
  on Node 24 and earlier. The shipped app is unaffected.
- The real-server contract tests are opt-in: set `LLMRUNTIME_REAL_SERVER` to run them. They start
  the bundled server on whatever is in `data/llama/models`, so they cost that model's memory.

## Running the app

- **Linux**: `./SLR Translator.sh` sets `LD_LIBRARY_PATH`/`PHPRC` and runs from the app
  directory, so relative paths resolve.
- **Without a display**: `xvfb-run -a ./SLR\ Translator.sh` boots the whole app;
  `data/logs/trans.log` shows the startup, its last line `Running addonLoader.onReady` meaning
  all core modules are loaded.
- **The runtime alone**: `SLR Runtime.sh` (Linux) or `SLR Runtime.cmd` (Windows) serves the model
  and settings the editor last used, without opening the editor.
- **A Linux copy that lost its executable bits** (unpacked or packed on Windows, for one): start
  it once with `bash "SLR\ Translator.sh"`. Both Linux launchers repair the copy before starting
  anything — every ELF binary and shebang script is made executable again by content, a healthy
  copy is not touched (`slr-launch-support.sh`; tests in `dev/tests/launcherRepair.test.js`).
