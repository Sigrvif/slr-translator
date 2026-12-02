# Updating the bundled runtime

SLR Translator ships a llama.cpp build under `runtime/<tag>/` (the CPU and Vulkan backends) and
offers CUDA and ROCm as optional drop-in packs. `dev/update-llama-runtime.js` performs the
refresh. This page explains what it does, what the machine needs, how to read its output, and
which decisions stay with a person.

## What the updater does

    node dev/update-llama-runtime.js [--tag <tag>] [--remote ggml|unsloth] [--no-packs]
        [--keep-old] [--packs-only] [--backends cuda,rocm] [--packs <part of a label | label=>]
        [--verify-only] [--allow-commit-mismatch] [--allow-uncompiled-legacy]
        [--ptxas <path>] [--cuobjdump <path>] [--root <workspace root>]

1. **Resolves the release.** The default remote is Unsloth's `mix` line of llama.cpp releases
   (`bNNNNN-mix-<sha>`): the upstream engine plus a list of pinned changes that the release
   publishes (the Inkling DSpark drafter, quantization formats below IQ1_S, CUDA performance
   work), and per-graphics-family ROCm archives that need no HIP SDK on the user's machine.
   `--remote ggml` cuts the plain upstream releases instead. Without `--tag`, unsloth resolves to
   the newest `bNNNNN-mix-*` release (there are no stable markers there; the verification below is
   the gate) and ggml to the newest graduated `vX.Y.Z`. `--tag` pins any release, from either remote.
2. **Cuts the base payload** for each app copy with `dev/fetch-llama-runtime.js`: the server and
   the CPU and Vulkan backend libraries, hashed into `runtime/<tag>/manifest.json`. The Windows cut
   reuses the MSVC runtime DLLs of the payload it replaces.
3. **Cuts the optional packs** into `Optional Runtime Packs/` in the workspace root
   (see [Packs](#packs)).
4. **Bumps the pins**: `RUNTIME_VERSION` in `www/core/llmRuntime/llmRuntime.js` and in
   `dev/slr-runtime.js`, in both app copies.
5. **Verifies** the result:
   - every file's hash against the manifests;
   - on the host's own payload, that `llama-server --version` reports the build number and that
     `--list-devices` still matches the parser in `www/core/llmRuntime/lib/Backend.js`;
   - for both payloads, that every flag `ModelArgs` can emit still exists in the new build
     (`MODEL_ARGS_FLAGS` at the top of the updater — keep it in sync when `ModelArgs` grows a
     flag). A renamed or removed flag would make every start die while parsing its arguments,
     which no amount of hashing catches. The payload that runs on the host is asked through its
     `--help`; the other one is read as strings, in the library that holds its option names
     (`llama-common.dll`, `libllama-common.so`).
6. **Removes the previous `runtime/<tag>` directories**, unless `--keep-old`. The app only ever
   loads the pinned version; the old pack archives stay where they are.

Modes: `--verify-only` re-checks the installed payload against its release without downloading
anything (and reports when the release has moved on from the installed build — see below);
`--packs-only` cuts packs for the installed payload and rewrites nothing in the app copies;
`--no-packs` refreshes the base only.

## What it needs

- **Linux or Windows.** The verification runs the binaries of the host's own operating system
  and reads the other payload's as strings. Two things differ on Windows: Python is invoked as
  `python` (`SLR_PYTHON` overrides), and the Linux payload is cut **without executable bits**,
  because a Windows filesystem cannot store them — the verification prints a warning when it
  finds `llama-server` without one. Restore them on Linux before packing the Linux release
  archive: re-run the updater there, or extract the release's Linux tarball over
  `runtime/<tag>/linux-x64` with `tar`. The host-dependent choices are covered by
  `dev/tests/hostPlatform.test.js`; a complete run on Windows has not been done yet.
- **Both app copies** under one workspace root — `SLR Translator` and `SLR Translator Linux` —
  each with its `node_modules` (the `7za` that extracts and packs comes from `7zip-bin`). The
  root is the parent of the tree the updater runs from; `--root` overrides it.
- **Node.** Any current system Node; the updater does not run on the app's own engine.
- **Python 3** for `dev/cuda-precompile.py` (3.14 or later for its `zstd` module, or a `zstd`
  program on the PATH, to unpack the PTX). `SLR_PYTHON` names another interpreter.
- **NVIDIA's `ptxas` and `cuobjdump`**, from a CUDA toolkit that still compiles for sm_50 and
  sm_61 — the 12.x line; 12.8 is the last one that does. They are looked up in this order: the
  `--ptxas` / `--cuobjdump` arguments, the environment (`SLR_PTXAS`, `SLR_CUOBJDUMP`),
  `bin/cuda-tools/bin/` in the workspace root, then the `PATH`. An explicit path that does not
  exist is an error, not a fall-through to the next candidate.
- **Room and memory.** The release's assets are downloaded in full and the packs are compressed
  with all threads: several GB of disk, and several GB of RAM while a large CUDA pack is being
  archived.

### Keeping the tools in the workspace

`bin/cuda-tools/` in the workspace root is a convention the updater honours: the tools in `bin/`,
the kernels it compiles ahead of time in `cache/`. The cache is keyed by the hash of each
kernel's PTX and by the compiler, so a later run — a rebuild of one pack included — skips the
compiling. If the folder cannot be created, the run compiles without a cache.

One way to get exactly the right tools without installing a whole toolkit is a micromamba
environment:

    micromamba create -p bin/cuda-tools -c nvidia/label/cuda-12.8.1 -c conda-forge cuda-nvcc-tools cuda-cuobjdump

(micromamba itself is a single binary, `https://micro.mamba.pm/api/micromamba/linux-64/latest`).
12.8 is the line to use: the last compilers that still know Maxwell and Pascal, and new enough
for the PTX the releases contain.

## A tag does not identify a build

Unsloth re-uploads a release's binaries under the same tag: `b12631-mix-acc0843` served different
binaries four hours after publication. A build is therefore identified by the `source_commit` in
the release's `llama-prebuilt-manifest.json`, and the updater records it in every manifest and
pack descriptor it writes. It refuses to cut a pack whose commit differs from the installed base's,
and `--verify-only` reports when the release has moved on from the installed build.

One release can legitimately be built from two commits: `b12631-mix-acc0843` served its base from
`8ce00e057` and its CUDA backends from `59f66204` — trees that differ only in the `BUILD_COMMIT`
line of `cmake/build-info.cmake`. That is what `--allow-commit-mismatch` is for, and only after
diffing the release's `llama.cpp-source-commit-*` archives for the two commits and finding exactly
that. Never use it to get past an unexplained difference.

For the same reason the base and every pack must come from the **same build**: the `mix` pins
sometimes touch ggml's CUDA and Vulkan kernels, so ggml-org's GPU packs must never be put on an
Unsloth base.

## Packs

### CUDA: two packs per operating system

- `SLR-Translator-CUDA-pack-<tag>-<platform>.7z` — compiled kernels for sm_70 and newer
  (GTX 16xx, RTX 20xx and up). Self-contained: the CUDA runtime libraries are inside.
- `SLR-Translator-CUDA-legacy-pack-<tag>-<platform>.7z` — Maxwell and Pascal (sm_50 and sm_61:
  GTX 750, 860, 9xx, 10xx, Titan X, Titan Xp).

The regular pack cannot run on the older cards at all (`no kernel image is available for
execution on the device`), because the publisher compiles nothing below sm_70 ahead of time: for
those cards every one of its CUDA profiles ships PTX only. PTX is translated by the user's
driver, which has to be at least as new as the compiler that wrote it. The PTX in `b12631` and
`b12855` is `.version 8.7` (CUDA 12.7); driver 560.94, of the CUDA 12.6 generation, refuses it
with `the provided PTX was compiled with an unsupported toolchain` — on the same machine on which
older ggml-org packs with CUDA 12.4 PTX had worked.

So the updater compiles the legacy pack's kernels ahead of time before archiving it:
`dev/cuda-precompile.py` takes the backend's own PTX out of the binary, runs `ptxas` for sm_50
and sm_61, and puts the compiled kernels in the PTX's place. Nothing then depends on the driver's
translator. The updater refuses to cut the pack without the tools; `--allow-uncompiled-legacy` cuts
it exactly as it ships, which hands those users a backend their driver may refuse. **A PTX-only
architecture is not coverage.**

The app knows both failure lines (`www/core/llmRuntime/lib/KernelImageFailure.js`) and names the
driver version needed instead of the raw CUDA message; on `auto` it starts on the next backend.
The driver versions in the packs' `INSTALL.txt` (`installText()` in the updater: 570.65 on
Windows, 570.26 on Linux for the CUDA 12.8 generation) follow from the release's PTX version. When
that changes, change them there and in the sentence in `www/docs/pages/local-runtime.html`.

### Reading what a release really covers

`dev/cuda-archs.py <backend binary>` lists the architectures and the PTX version in the kernel
containers of a shipped backend. Two rules for reading it:

- Do not infer coverage from an asset's name, nor from the profiles already known. A release can
  offer more profiles than the ones being cut — list all of its assets first. The pack list was
  wrong once by trusting the word "portable".
- The tool's "agrees with the content of N entries" must be close to the total number of
  entries. A packed entry's `size` is padded past its zstd frame; a read that agreed with only 29
  of 316 entries once missed the PTX version that mattered.

### ROCm: one pack per graphics family

`SLR-Translator-ROCm-<family>-pack-<tag>-<platform>.7z` for gfx103X (RX 6000), gfx110X, gfx1150,
gfx1151 (RX 7000 and RDNA3 iGPUs), gfx120X (RX 9000), gfx908 and gfx90a
(`PackPlan.UNSLOTH_ROCM_GFX` decides the families). Self-contained: no HIP SDK on the user's
machine. All of them install the same backend library, so two installed at once contest the same
files: `Payload.readPacks` settles each contested file by the bytes on disk and reports it, and
`RuntimeManager` logs a warning naming the descriptors.

### ROCm 6 packs for Windows 10

HIP SDK 7.x runs on Windows 11 only, and nobody publishes HIP-6 Windows assets.
`dev/build-rocm6-pack.ps1` builds a self-contained pack per family against HIP SDK 6.4.2. It runs
on any Windows machine with that SDK (`-HipPath`; installed or carved out of its MSI, the SDK is
relocatable) and Visual Studio's C++ toolchain; no AMD GPU is needed to build — which also means
the build cannot prove that the kernels run.

- Five of the seven families — gfx103X, gfx110X, gfx1150, gfx1151, gfx120X — because the 6.4 SDK
  ships BLAS kernels for only those. An arch without kernels is left out on purpose: the backend
  would load and fail in the middle of inference, which is worse than not loading and falling
  back to Vulkan.
- It must build from the release's `llama.cpp-source-commit-<commit>.tar.gz` for the commit the
  installed runtime's manifest names, **never from the git tag**. An Unsloth tag is a separate,
  older snapshot whose ggml numbers the operations differently: a backend built from it loads
  fine and then runs the wrong kernel for nearly every operation, and nothing that only hashes
  files can see it. The script fetches the archive by commit, proves that the unpacked tree's
  `cmake/build-info.cmake` names that commit, and checks the operation numbering against the
  shipped `ggml-base.dll`.
- Each archive is named `SLR-Translator-ROCm6-<family>-pack-<tag>-win-x64.7z`; its descriptor keeps
  the file name of the regular family pack on purpose, so that a ROCm 6 pack extracted over a
  ROCm 7 pack of the same family replaces it instead of leaving two descriptors fighting over the
  same files.
- Without these packs, Windows 10 users with an AMD card fall back to the bundled Vulkan backend.

What the script proves and what it cannot is written at its top.

### License notices

A pack redistributes other parties' binaries, and each of those licenses needs its notice text
shipped with copies. `dev/pack-notices/README.md` says which pack kinds have a set, which have not
and why, and which exception was decided. Read it before shipping.

### Rebuilding one pack

    node dev/update-llama-runtime.js --packs-only --tag <tag> --packs "<platform>/<backend>="

Pack labels read `<platform>/<backend>[ <sub>]`; `--packs` matches a part of a label, and a
trailing `=` makes it exact — which is how the legacy pack beside the regular one is rebuilt
without touching it. This mode rewrites nothing in the app copies.

### Checksums

After the last pack is cut, write the packs' checksum file next to the archives; `<build>` is the
build number at the start of the tag (`b12855` for `b12855-mix-86f7dbf`):

    cd "Optional Runtime Packs" && sha256sum SLR-Translator-*-pack-<tag>-*.7z > SLR-Translator-Runtime-Packs-<build>.sha256

## Every bump: what to review by hand

The updater does the mechanics and refuses what it can check. Three things are judgement and stay
with a person:

1. **Engine options.** The updater only proves that the flags the app already emits still exist.
   Before it runs — it removes the old payload when it is done — save the old `llama-server
   --help` for both platforms; afterwards diff it against the new one, and decide for every new or
   changed option whether the app should expose it. The project's rule is to expose every option
   that is even slightly relevant to running a model, with a clear description, and to make sure
   it saves. Example: from `b12631` to `b12855`, `--cache-ram N` became `--cache-ram N|auto`
   (exposed as the checkbox "Local runtime prompt cache RAM: size it automatically", travelling
   through the existing `cacheRam` setting as the word `auto` — an engine option that takes a
   word has to stay its own checkbox, because the option form coerces by field type), and
   `--ui-agent` was added (web UI only; the app runs `--no-webui`, so it was left alone).
2. **Pins.** The release's `merged_prs` list is recorded as `pins` in `runtime/<tag>/manifest.json`.
   Diff it against the previous release's list. Anything beyond model-support pins deserves a
   read, because those pins can change behaviour the app relies on.
3. **Hardware.** The real-server contract tests are opt-in (see [dev/README.md](../README.md#testing)),
   and nothing in the updater runs a model. State in the release notes which backends were run on
   real hardware and which were only verified to load.

Then: `www/docs/` if anything user-visible moved (the user docs do not name build numbers, but
the driver-version sentence and the pack list can), the test suites, and
[Making a release](releases.md).

## Reference test combination

One fixed combination makes runs comparable: Mudlers's `Inkling-2-Mini-Uncensored-APEX-I-Compact.gguf`
with Maternion's `Inkling-2-Mini-DFlash2-Draft-Q4_K_M.gguf` (architecture `dflash`, no Markov
tensor, so the app classifies it `draft-dflash`) and IsValorum's `mmproj-Inkling-2-Mini-Q8_0.gguf`.
On a GTX 1080 with the CUDA-legacy pack and reasoning off it ran at 13 tok/s on `b12855`,
against 5.5 tok/s on the previous build with thinking on.
