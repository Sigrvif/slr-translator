# Updating the bundled runtime

SLR Translator ships a llama.cpp build under `runtime/<tag>/` (the CPU and Vulkan backends) and
offers CUDA and ROCm as optional drop-in packs. `dev/update-llama-runtime.js` performs the
refresh. This page explains what it does, what the machine needs, how to read its output, and
which decisions stay with a person. It is written to be followable by hand: every command an
operator (human or agent) needs is in here, so a user who wants the newest build before a
release ships it can run the update themselves from an unpacked app copy.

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
   - for both payloads, which flags of the app's argument surface the build knows. The flag
     list is `KNOWN_FLAGS` in `www/core/llmRuntime/lib/Capabilities.js` (every flag `ModelArgs`
     can emit; the updater imports it, so the two cannot drift). The payload that runs on the
     host is asked through its `--help`; the other one is read as strings in the libraries that
     hold its option names (`llama-common.dll`/`libllama-common.so`, and — since the b13559-era
     server restructure moved the names there — `llama-server-impl.dll`/`libllama-server-impl.so`;
     both are scanned and a flag counts when either holds it), each name
     boundary-checked so short flags (`-m`, `-c`) cannot match inside unrelated words. The
     measured set is written into the payload as `runtime/<tag>/capabilities.json`; the app
     reads that file first when it resolves what the active build supports (see
     [Switching between the llama.cpp lines](#switching-between-the-llamacpp-lines)).

     A flag the build lacks is no longer fatal by itself: the app keeps the stored setting and
     drops the argument, so a start survives. Two cases still stand out:
     - the shipped `unsloth` mix line is expected to know every flag — a miss there is a silent
       fork regression and FAILS the update. Decide by hand: fix forward, cut with
       `--remote ggml` instead, or update `lib/Capabilities.js` if `ModelArgs` changed;
     - `--remote ggml` never fails on flags. The missing ones are logged per platform as
       "disabled on this build", and a flag the PREVIOUS installed build also lacked is logged
       as "RETIRED IN BOTH builds" — that is the removal trigger described below.
6. **Removes the previous `runtime/<tag>` directories**, unless `--keep-old`. The app loads the
   pinned version by default, and the user can point it at any other installed tag with the
   "Local runtime build" option (see below), so a second line can be kept side by side by
   passing `--keep-old`.

Modes: `--verify-only` re-checks the installed base payloads against the release without
downloading anything (and reports when the release has moved on from the installed build — see
below); it does not inspect the archives in `Optional Runtime Packs` — use the checksums for
those. `--packs-only` cuts packs for the installed payload (`runtime/<tag>/manifest.json` must
already exist) and rewrites nothing in the app copies; `--no-packs` refreshes the base only.
`--tag` pins a release; without it the newest one is resolved as above.

## Running an update

`update-llama-runtime.js` always cuts the base payloads of both app copies and the **18 normal
packs**. The five Windows 10 ROCm 6 packs are a separate Windows-only build (see
[ROCm 6 packs for Windows 10](#rocm-6-packs-for-windows-10)); no host builds them inside the
updater.

The Unsloth pack set and the labels `--packs` matches (see [Rebuilding one pack](#rebuilding-one-pack)):

| Archives | Count | Label / file |
|---|---:|---|
| Windows CUDA regular + legacy | 2 | `win-x64/cuda`, `win-x64/cuda legacy` |
| Linux CUDA regular + legacy | 2 | `linux-x64/cuda`, `linux-x64/cuda legacy` |
| Windows ROCm 7 (7 families) | 7 | `win-x64/rocm gfx<family>` |
| Linux ROCm 7 (7 families) | 7 | `linux-x64/rocm gfx<family>` |
| Windows 10 ROCm 6 (5 families) | 5 | built by `build-rocm6-pack.ps1` |

The ROCm 7 families are gfx103X, gfx110X, gfx1150, gfx1151, gfx120X, gfx908 and gfx90a; the
ROCm 6 set is the first five only.

### Complete update on Windows (all 23 packs)

1. **Prepare.** Both app copies — `SLR Translator` and `SLR Translator Linux` — sit under one
   workspace root, with their existing runtime payloads (the Windows cut reuses the old
   Windows payload's MSVC runtime DLLs). Satisfy [What it needs](#what-it-needs): Node, Python
   (`python`), CUDA 12.8 `ptxas.exe` and `cuobjdump.exe`, and for the ROCm 6 step Windows
   PowerShell, Visual Studio 2022 with the C++ workload (`clang`/`link`, cmake, ninja) and a
   HIP SDK 6.4.2 tree. **Enable Windows Developer Mode or use an elevated console** before
   extracting any supplied app/workspace archives and before cutting, so Linux symlinks are
   preserved through both — see [Symlink privilege on Windows](#symlink-privilege-on-windows)
   and [Preserving symlinks when extracting or repacking](#preserving-symlinks-when-extracting-or-repacking).
2. **Cut the base payloads and the 18 normal packs** from the Windows app copy:
   `node dev\update-llama-runtime.js` (newest Unsloth mix) or
   `node dev\update-llama-runtime.js --tag bNNNNN-mix-<sha>` (pinned). Wait for
   `[update] done: <tag>` and read the log ([Checking the output](#checking-the-output)).
3. **Build the five Windows 10 ROCm 6 packs** from the same app copy, now that
   `runtime\<tag>\manifest.json` exists:

       powershell -ExecutionPolicy Bypass -File dev\build-rocm6-pack.ps1 -Tag <tag> -HipPath "<HIP SDK 6.4.2 root>"

   The default output folder is `<workspace>\Optional Runtime Packs`; `-Gfx 1151` (or
   `gfx1151`) builds one family, `-OutDir <dir>` changes the folder, and `-Ninja <path>` names
   a working `ninja.exe` if Visual Studio's is not found. Requirements and the user-supplied
   SDK are under [ROCm 6 packs for Windows 10](#rocm-6-packs-for-windows-10).
4. **Checksums and verification.** Write the checksum file after both pack steps
   ([Checksums](#checksums)), run `node dev\update-llama-runtime.js --verify-only --tag <tag>`,
   and confirm the 23 archives and log lines under [Checking the output](#checking-the-output).
5. **Smoke-test a small model** ([Small-model smoke test](#small-model-smoke-test)), then
   review options, pins and hardware notes ([Every bump: what to review by hand](#every-bump-what-to-review-by-hand)).
6. **If you archive or move the workspace afterwards**, keep the symlinks: use `tar` on
   Linux/WSL or 7-Zip with `-snl`, extract with symlink privilege, and verify the links
   survived. A plain Windows 7-Zip round-trip turns loose symlinks into copies/stubs — see
   [Preserving symlinks when extracting or repacking](#preserving-symlinks-when-extracting-or-repacking).

The Windows run also cuts the Linux payload into the `SLR Translator Linux` app copy, but
Windows cannot store the executable bit, so that payload's `llama-server` is not executable
(`--verify-only` prints a warning). If that copy is going to be packed for the Linux release
archive, restore it on Linux first: re-run the updater on Linux for the same `--tag` (or
extract the Linux tarball over `runtime/<tag>/linux-x64` with `tar`), and if any `[fetch]
WARNING` reported symlinks stored as copies, re-cut the Linux packs on Linux
(`--packs-only --tag <tag> --packs "linux-x64/"`). Packs have no executable bits, but broken
symlinks make them about 1.4× larger.

### Update on Linux (the 18 normal packs; no ROCm 6)

The updater runs on Linux as on Windows: it cuts the base payloads of both app copies and all
18 normal packs (CUDA and ROCm 7 for both platforms), bumps the pins, verifies and prunes the
old payloads. Both app copies must be present for the Windows cut's MSVC DLLs; no separate
`node_modules` is needed. It **cannot** build the five Windows 10 ROCm 6 packs — that step
needs Windows PowerShell, Visual Studio 2022 and HIP SDK 6.4.2 — so a Linux-hosted update ends
after the 18 normal packs, and the updater's closing note about ROCm 6 is expected:

- Everything normal: `node dev/update-llama-runtime.js [--tag <tag>]`.
- Base payloads only: `node dev/update-llama-runtime.js --no-packs [--tag <tag>]`.
- Packs only against the installed payload: `node dev/update-llama-runtime.js --packs-only --tag <tag>`.
- A subset of packs: `--backends cuda,rocm` and/or `--packs <label part>` (see
  [Rebuilding one pack](#rebuilding-one-pack)).
- Check without changing anything: `node dev/update-llama-runtime.js --verify-only --tag <tag>`.

Generate the checksums for the 18 archives after a Linux-hosted update. If the tag is meant to
ship all 23, finish the five ROCm 6 packs on a Windows machine that has the updated Windows app
copy (its `runtime/<tag>/manifest.json` names the source commit) plus Visual Studio 2022 and
HIP SDK 6.4.2, then add those five archives to the same `Optional Runtime Packs` folder and
write the checksum file after that step. Without them, Windows 10 users with an AMD card fall
back to the bundled Vulkan backend.

When transferring the workspace or its app copies, use `tar` (Linux/WSL) or 7-Zip with `-snl`
plus symlink privilege on the receiving side, not a plain 7-Zip folder archive; verify with
`find runtime/<tag>/linux-x64 -type l` at the destination. See
[Preserving symlinks when extracting or repacking](#preserving-symlinks-when-extracting-or-repacking).

## What it needs

- **Linux or Windows.** The verification runs the binaries of the host's own operating system
  and reads the other payload's as strings. Two things differ on Windows: Python is invoked as
  `python` (`SLR_PYTHON` overrides), and the Linux payload is cut **without executable bits**,
  because a Windows filesystem cannot store them — the verification prints a warning when it
  finds `llama-server` without one. Restore them on Linux before packing the Linux release
  archive: re-run the updater there, or extract the release's Linux tarball over
  `runtime/<tag>/linux-x64` with `tar`. The host-dependent choices are covered by
  `dev/tests/hostPlatform.test.js`; the complete Windows-hosted path — 18 normal packs plus
  the 5 ROCm 6 packs — was exercised end to end on `b13171-mix-b01aa90` (18 December 2026).

### Symlink privilege on Windows

Creating symbolic links needs the `SeCreateSymbolicLinkPrivilege` right, which a normal Windows
process does not hold. Without it the extractors cannot create the payload's `lib*.so →
lib*.so.<version>` links: they leave zero-byte stubs, which the fetch script then resolves to a
byte-identical copy of each link's target. Everything still verifies and runs, but every
symlinked library is archived several times over, and the Linux packs grow about 1.4× (measured
on b13029: the nine Linux packs 1.80 GB → 2.49 GB; a ROCm pack 60 MB → 161 MB).

The right can be granted three ways, best first:

1. **Developer Mode** — Settings → Update & Security → For developers → Developer Mode on.
   Since Windows 10 1703 this lets any process create symlinks without elevation. One toggle,
   and it is a machine-wide (mild) security relaxation: unprivileged processes can plant
   symlinks, which is a classic DLL-redirect vector. On a build machine that is fine; on a
   daily machine, toggle it for the update session and back off afterwards.
2. **An elevated console** — start the console that runs the updater with "Run as
   administrator". Administrators hold the right in their elevated token; no toggle needed.
3. **Local Security Policy** (Pro editions) — `secpol.msc` → Local Policies → User Rights
   Assignment → *Create symbolic links*, add the account, sign out and in. Windows Home has no
   `secpol.msc`.

Inside WSL none of this applies: symlinks and permission bits work natively there, which is why
WSL produces the cleanest Windows-hosted cuts.

What privilege **cannot** fix: 7-Zip on Windows cannot store POSIX permission bits, because
Windows files have none — archives cut there record no mode bits and extract as 644 on Linux.
That matters less than it sounds. The optional packs contain no executables at all (only
backend libraries, the pack descriptor and `INSTALL.txt`), and shared libraries load without
the bit; the base payload's executables ship inside the release archives, which
`dev/pack-release.sh` builds on Linux, and the app's launcher self-repair re-executes every ELF
in the tree at the first app or SLR Runtime launch anyway.

**Agents running this update must make the choice visible to the user.** Turning Developer Mode
on, or running an elevated console, is the user's decision and a user action — the updater
cannot do it for them. Before cutting the Linux payload or packs on Windows, check whether
symlinks work and tell the user: say that symlink creation failed or will fail, that enabling
Developer Mode or running the console elevated makes the Linux payload and packs clean and
smaller, and that the update still completes without it but produces bloated Linux packs that
are not a clean cut. The same applies to the HIP SDK step of the ROCm 6 build below: it needs a
user-downloaded installer and a user-chosen directory.

**What the run reports.** Whenever a symbolic link has to be stored as a copy of its target,
`dev/fetch-llama-runtime.js` prints to stderr:

    [fetch] WARNING: could not create symlink <name> -> <target> (<error>); stored a copy of its target instead. ...

A clean cut has no such line. If one appears on Windows, the Linux payload and packs are
bloated (see the sizes above) and are not a clean cut: enable one of the ways above and
re-cut, or re-cut the Linux payload and packs on Linux. On Linux, the preserved links can be
listed with `find runtime/<tag>/linux-x64 -type l`; the installed payload keeps
`lib*.so → lib*.so.0 → lib*.so.0.x.y` as real symlinks. See [Checking the output](#checking-the-output).
- **Both app copies** under one workspace root — `SLR Translator` and `SLR Translator Linux` —
  and the existing runtime payloads in them (the Windows cut reuses the old payload's MSVC
  runtime DLLs; old `runtime/<tag>` directories are pruned unless `--keep-old`). The root is
  the parent of the tree the updater runs from; `--root` overrides it. **No separate
  `node_modules` or system `7za` is needed**: the copies carry the bundled 7-Zip 25.01
  (`3rdParty/7zip/win-x64/7za.exe`, `linux-x64/7zzs`), which the updater uses first;
  `node_modules/7zip-bin` is only a fallback in trees that still contain it.
- **Node.** Any current system Node; the updater does not run on the app's own engine.
- **Python 3** for `dev/cuda-precompile.py` (3.14 or later for its `zstd` module, or a `zstd`
  program on the PATH — or `pip install zstd` — to unpack the PTX). `SLR_PYTHON` names another
  interpreter. Windows invokes it as `python`, not `python3`.
- **NVIDIA's `ptxas` and `cuobjdump`**, from a CUDA toolkit that still compiles for sm_50 and
  sm_61 — the 12.x line; 12.8 is the last one that does. They are looked up in this order:
  the `--ptxas` / `--cuobjdump` arguments, the environment (`SLR_PTXAS`, `SLR_CUOBJDUMP`),
  `bin/cuda-tools/bin/` in the workspace root, then the `PATH`. An explicit path that does not
  exist is an error, not a fall-through to the next candidate.
- **On Windows** the tools are `ptxas.exe` and `cuobjdump.exe` and the kept location is
  `<root>\bin\cuda-tools\bin\`. Install/locate CUDA 12.8's `bin` (for example under
  `C:\Program Files\NVIDIA GPU Computing Toolkit\CUDA\v12.8\bin`), then either copy those two
  files into `<root>\bin\cuda-tools\bin\`, put that folder on `PATH`, or pass
  `--ptxas <path>` / `--cuobjdump <path>` (or set `SLR_PTXAS` / `SLR_CUOBJDUMP`). Do not use a
  CUDA 12.9/13 toolkit: 12.8 is the last line that compiles for sm_50 and sm_61.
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

(measured on Windows, b13171: that recipe is NOT enough there. On win-64 `ptxas` is not in
`cuda-nvcc-tools` — add `-c nvidia cuda-nvcc-impl cuda-nvcc_win-64` to the command — and the
binaries land in `bin/cuda-tools/Library/bin/`, not `bin/cuda-tools/bin/`, so the workspace
lookup above misses them. Point `SLR_PTXAS` / `SLR_CUOBJDUMP` at `bin\cuda-tools\Library\bin`
or pass `--ptxas` / `--cuobjdump`. Also: `tar` on Windows cannot unpack micromamba's
`.tar.bz2` download (no bzip2 filter); use 7-Zip on it, twice.)

(micromamba itself is a single binary, `https://micro.mamba.pm/api/micromamba/linux-64/latest`).
12.8 is the line to use: the last compilers that still know Maxwell and Pascal, and new enough
for the PTX the releases contain.

### Preserving symlinks when extracting or repacking

The Linux runtime payload and the Linux ROCm packs contain symbolic links
(`lib*.so → lib*.so.0 → lib*.so.0.x.y`). An archive tool that does not store or recreate links
silently turns them into ordinary copies (or zero-byte stubs). That passes hash checks —
`--verify-only` hashes the target file's bytes and resolved symlinks still agree — but it
bloats the Linux packs and leaves a tree that is not a clean release cut. Two moments need
care:

1. **First extraction** (unpacking a supplied app or workspace archive). Extract on Linux/WSL
   with `tar`/7-Zip, or on Windows with 7-Zip only after enabling Developer Mode (or from an
   elevated console), so symlink entries are created as links. Do not use a normal-account
   Windows "Extract All"/7-Zip; without the privilege 7-Zip leaves zero-byte stubs or copies.
   Verify immediately after extraction:
   - Linux/WSL: `find "SLR Translator Linux/runtime" -type l` must list links (non-zero count).
   - Windows PowerShell:

         Get-ChildItem -Recurse -Force "SLR Translator Linux\runtime" | Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint }

     lists the created links; if it prints nothing, re-extract with Developer Mode/elevation or
     under WSL before updating. If links were already lost, re-extract the archive (or re-cut
     the Linux payload and packs on Linux) instead of continuing from flattened copies.
2. **Final repack** (archiving or moving the finished workspace, returning results). On
   Linux/WSL prefer `tar`:
   `tar -cf workspace.tar "SLR Translator" "SLR Translator Linux" Optional\ Runtime\ Packs`
   and extract with `tar -xf workspace.tar` — tar preserves symlinks and executable bits.
   Anywhere you use 7-Zip, create the archive with `-snl` (`7za a -t7z -snl archive.7z <paths>`;
   this is why `dev/pack-release.sh` passes it), extract it again with symlink privilege, and
   re-run the verification above. Never continue from or ship a tree whose loose symlinks were
   flattened by a plain 7-Zip round-trip.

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

## CUDA runtime: no longer bundled by the CUDA archives (b13656+)

From Unsloth mix release `b13656-mix-d67e382` onwards, the CUDA archives ship **no CUDA
runtime**: `cudart`, `cublas` and `cublasLt` must sit beside the backend or llama.cpp finds no
CUDA device and runs on CPU. The updater handles this for the Windows CUDA packs: after the
cut, `cudart64_12.dll` (as before) and now also `cublas64_12.dll` / `cublasLt64_12.dll` are
replaced from NVIDIA's own 12.8 redistribution, **pinned by hash** (see
`NVIDIA_CUBLAS_REDIST` in `dev/update-llama-runtime.js`). The redistribution files live under
`<workspace root>\bin\cu12-redist\` (pip wheels `nvidia-cuda-runtime-cu12==12.8.90` and
`nvidia-cublas-cu12==12.8.4.1`, extracted; the wheels are ZIPs - unpack with 7-Zip, not
`Expand-Archive`); `SLR_CUBLAS_REDIST` moves the folder. A missing or mismatched DLL FAILS the
pack build - do not ship a pack whose DLLs are unverified. The Linux CUDA packs are
self-contained: the Linux companion of the same release ships same-build
`libcudart/libcublas/libcublasLt` and needs none of this.

## Switching between the llama.cpp lines

SLR Translator runs its local runtime on either llama.cpp line:

- **Unsloth mix** (`bNNNNN-mix-<sha>`, the shipped default): the upstream engine plus that
  fork's pinned extras — the Inkling DSpark drafter, the ultra quants, `--fit-ubatch`,
  `--kv-resident`, the n-gram spec families and friends. Pack set: 23 (CUDA regular + legacy,
  ROCm per graphics family, the five Windows 10 ROCm 6 packs are cut separately).
- **ggml-org upstream** (`bNNNNN`, cut with `--remote ggml`): often ahead on brand-new model
  support, without the fork's extras. Pack set: the 4 generic ones (CUDA + ROCm per OS); the
  legacy-CUDA and per-family ROCm archives do not exist upstream.

### How a user switches

1. Install the other line's payload and packs: run the updater with `--remote ggml` (or
   `unsloth`) and `--keep-old`, then let the user install the new packs over the old release,
   or hand them the archives. The payloads live side by side under `runtime/<tag>/`; packs are
   tag-keyed and do not collide.
2. The user picks the build in the engine options card, "Local runtime build": the list shows
   every installed tag with its line (Unsloth mix build / ggml-org upstream build). Empty means
   the shipped pin. The choice takes effect on the next Start / Use Local Runtime, is recorded
   with the start settings (so an auto-start replay uses the same build), and survives restarts.
   One active build per app install.
3. Nothing else changes. Stored settings, model profiles, drafts.json pairings and templates all
   carry over untouched.

### What happens to options the build does not know

`www/core/llmRuntime/lib/Capabilities.js` resolves the active build's flag set from, in order:
`capabilities.json` (written by the updater, trusted only for a matching tag), a
`llama-server --help` probe (host platform), or a boundary-checked string scan of the build's libraries (common and, since b13559, server-impl). `ModelArgs.buildModelArgs` filters the child's argv through that set: a flag
the build lacks is DROPPED from the arguments, while the stored value stays. Switching lines
therefore never loses settings, and switching back restores them with no re-entry.

- The options card says so: every general option whose flag is missing from the active build
  gains a "Not supported by the active runtime build" note in its description, and the two
  per-model panel fields (`kvResident`, `specDraftAdaptive`) gain the same note. No note before
  the first start of a session (nothing is known yet), a fresh note on each rebuild.
- An option is REMOVED from the UI, the profiles and the docs only when it is gone from BOTH
  lines' latest builds. The updater's verify step reports the candidates: every flag missing
  from the new build that the previous installed build also lacked is logged as
  "RETIRED IN BOTH builds". Removing one means deleting it from `ModelArgs`/`ModelProfiles`/
  `DSLREngine`/`StartConfig`, from `KNOWN_FLAGS`, and from the docs pages, in both app copies,
  in the release that ships the retirement — never silently.
- A capability set that cannot be read at all (no file, no runnable binary, no common library)
  resolves to "filter nothing": the full argv is emitted, the pre-v3.097 behaviour. Correct for
  a build that knows everything; keep the payload complete rather than relying on this.

## Packs

An Unsloth update produces 18 normal archives from the updater plus — built on Windows — the 5
ROCm 6 archives. Archive names:

- CUDA: `SLR-Translator-CUDA-pack-<tag>-<win|linux>-x64.7z`; legacy:
  `SLR-Translator-CUDA-legacy-pack-<tag>-<win|linux>-x64.7z`
- ROCm 7: `SLR-Translator-ROCm-<family>-pack-<tag>-<win|linux>-x64.7z`
- ROCm 6: `SLR-Translator-ROCm6-<family>-pack-<tag>-win-x64.7z`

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
that changes, change them there and in the sentence in `www/docs/pages/local-runtime.html`. Note
these driver floors apply to *PTX translation only* — a pack whose kernels are all compiled (the
legacy pack after the precompile above) runs on any driver of the same CUDA major generation.

The Windows packs also swap the CUDA runtime itself. The ggml-org companion for Windows is the
CUDA **12.4** runtime (`cudart-llama-bin-win-cuda-12.4-x64.zip` — no 12.8 companion exists), but
the CUDA 12.8-built backend imports an entry that the 12.4 `cudart64_12.dll` does not export
(`cudaMemcpyBatchAsync`): the DLL fails to load with `ERROR_PROC_NOT_FOUND`, the backend silently
drops, and `--list-devices` reports only Vulkan — measured on a Pascal box with driver 560.94,
where the identical 12.4 companion of the previous build had worked. For the Windows CUDA packs
the updater therefore replaces the companion's `cudart64_12.dll` with NVIDIA's own 12.8
redistribution (`PackPlan.NVIDIA_CUDART_REDIST`: URL, archive hash and DLL hash are pinned, and a
mismatch aborts the cut). `cublas64_12.dll` / `cublasLt64_12.dll` stay from the companion and
resolve. The Linux companion comes from the same unsloth build as the backend and needs none of
this. When a future build moves to CUDA 13, the pin moves to the matching NVIDIA redist — and the
minimum driver moves with it (13.x needs driver 580+, past what Pascal boxes can run; the legacy
pack is exactly what keeps those working).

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

The updater never builds these five packs on any host. From the Windows app copy, after the
base payload is installed (`runtime\<tag>\manifest.json` exists — it names the source commit
the packs must match), run:

    powershell -ExecutionPolicy Bypass -File dev\build-rocm6-pack.ps1 -Tag <tag> -HipPath "<HIP SDK 6.4.2 root>"

The default `-OutDir` is `<workspace>\Optional Runtime Packs`. `-Gfx 1151` (or `gfx1151`)
builds one family; `-Ninja <path>` names a working `ninja.exe` if Visual Studio's bundled one
is not found. Run it from the same app copy the updater updated so the script reads the
manifest commit; a Linux-hosted update cannot run this step (copy the updated Windows app copy
to a Windows machine). The script also refuses to build if `dev/pack-notices/rocm6-win-x64` is
missing, because those notices must travel inside each archive.

Where the HIP SDK actually comes from — this is the part that is not obvious, and the reason an
update run on Windows stalls until a human helps:

- AMD publishes no standalone SDK download for HIP 6.4.2 on Windows. The only source is the
  driver-size bundle `AMD-Software-PRO-Edition-25.Q3-Win10-Win11-For-HIP.exe` (about 1.6 GB) on
  AMD's ROCm/HIP SDK pages. Downloading it is a user step (account, license click-through).
- A complete, relocatable SDK tree can be carved out of that bundle without installing the
  driver: let the installer unpack its payload (or extract it), then run an administrative
  image extraction of the payload MSI, `msiexec /a <payload.msi> TARGETDIR=<dir>` — the
  result is a full `6.4` tree with the whole toolchain, every DLL, the
  `rocblas\library` kernel packages (851 files) and `hipblaslt\library` (1176 files),
  and the CMake configs. Point `-HipPath` at it.
  (measured on the 25.Q3 bundle, b13171: the SDK is not one MSI — it is split across several
  in the extracted `Packages\Apps\ROCmSDKPackages\` tree, and the carve needs at least
  `SDKCore\ROCm_SDK_Core.msi` (toolchain, headers, `bin\clang.exe`), `LibrariesDevelopment\ROCm_Libs_Dev.msi`,
  `LibrariesRuntime\ROCm_Libs_RT.msi` (`rocblas.dll`, `hipblaslt.dll` and their `library\`
  kernel data) and `RTCRuntime\ROCm_RTC_RT.msi` (`amd_comgr_2.dll`, which the builder refuses
  to start without). Run `msiexec /a` on each into the SAME `TARGETDIR`; the trees merge into
  `Program Files 64\AMD\ROCm\6.4`. The bundle EXE itself extracts fine with 7-Zip, no
  installer run needed. Note that `msiexec /a` fails with exit 1619 if the path is wrong —
  the MSIs live in those subfolders, not at the top of `ROCmSDKPackages`.)
  Watch the machine-wide `HIP_PATH` environment variable too: a machine that once installed
  the slim "SDK Core" keeps `HIP_PATH` pointing at that incomplete tree, and anything that
  consults the variable instead of `-HipPath` gets the BLAS-less tree.
- Two things have been measured to go wrong with shortcuts. The slim "SDK Core" option of the
  normal installer **lacks the BLAS libraries** the build needs (it has the toolchain and
  headers, but no `rocblas`/`hipblaslt` kernel packages), so a build against it fails late;
  and a SDK tree left under the installer's default location can carry restrictive ACLs —
  copy the carved tree somewhere writable before building.
- The build also needs Visual Studio's C++ workload (MSVC, `cmake`, `ninja` come with it) and,
  for unpacking the source archive, Python 3 with `pip install zstd` when the interpreter is
  older than 3.14.
  Watch out for a **broken pip-installed `ninja.exe` on the PATH** (measured on b13171: a
  `C:\Program Files\Python311\Scripts\ninja.exe` whose `--version` exits 1 silently). CMake's
  Ninja generator finds it via `find_program` and its `-DCMAKE_MAKE_PROGRAM` command-line
  override loses on a reconfigure of an existing `build-<family>` tree, so the configure dies
  with `Running '<python>\Scripts\ninja.exe' '--version' failed` at `CMakeLists.txt:2`. Once a
  `build-<family>` directory has captured the bad path in its `CMakeCache.txt`, every later
  run fails on it — **delete that `build-<family>` directory** (keep the finished ones) and
  run the script again with `-Ninja <Visual Studio's ninja.exe>`. The script's own `-Ninja`
  argument and its auto-detect candidates are fine; it is CMake's PATH lookup inside an
  already-configured tree that keeps the poison.
  Also on b13171: the script's multi-arch device-code check used to match any `gfx\d{3,4}`
  substring in the built `ggml-hip.dll` and false-positived on kernel symbol names that embed
  an arch they were tuned on (`mmvf_hc_up_gfx1201`, from the b13171 pins) — the check now
  matches only real code-object targets (`amdgcn-amd-amdhsa--gfx...`). Fixed in the script on
  18 December 2026, both copies.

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

Pack labels read `<platform>/<backend>[ <sub>]`, where `<platform>` is `win-x64` or
`linux-x64`, `<backend>` is `cuda` or `rocm`, and `<sub>` is `legacy` for the legacy CUDA pack
or `gfx<family>` for a ROCm pack (`win-x64/cuda legacy`, `linux-x64/rocm gfx110X`, ...). The
regular CUDA pack has no sub (`win-x64/cuda`). `--packs` matches a part of a label, and a
trailing `=` makes it exact — which is how the legacy pack beside the regular one is rebuilt
without touching it. Examples:

    node dev/update-llama-runtime.js --packs-only --tag <tag> --packs "win-x64/cuda legacy="
    node dev/update-llama-runtime.js --packs-only --tag <tag> --packs "linux-x64/rocm gfx110X="
    node dev/update-llama-runtime.js --packs-only --tag <tag> --packs "linux-x64/"
    node dev/update-llama-runtime.js --packs-only --tag <tag> --backends cuda

`--packs-only` requires the base payload for `<tag>` to be installed in the app copies
(`runtime/<tag>/manifest.json`), cuts packs into `Optional Runtime Packs`, and rewrites
nothing in the app copies (pins and old runtime directories stay as they are). The ROCm 6
packs are rebuilt on Windows with `build-rocm6-pack.ps1 -Tag <tag> -HipPath <sdk> [-Gfx <family>]`.

### Checksums

After all packs for the tag are cut (on Windows: after the ROCm 6 step; on Linux: the 18 normal
packs, with any ROCm 6 archives already present), write the packs' checksum file next to the
archives; `<build>` is the build number at the start of the tag (`b12855` for
`b12855-mix-86f7dbf`). The glob covers all of that tag's archives, the 5 ROCm 6 ones included
when present:

    cd "Optional Runtime Packs" && sha256sum SLR-Translator-*-pack-<tag>-*.7z > SLR-Translator-Runtime-Packs-<build>.sha256

On Windows (Windows PowerShell 5.1 too) the same file with LF endings:

    $lines = Get-ChildItem "SLR-Translator-*-pack-<tag>-*.7z" | Sort-Object Name | ForEach-Object { "$((Get-FileHash $_.FullName -Algorithm SHA256).Hash.ToLower())  $($_.Name)" }
    [IO.File]::WriteAllText("$PWD\SLR-Translator-Runtime-Packs-<build>.sha256", ($lines -join "`n") + "`n")

Verify from a shell that has the file: `sha256sum -c SLR-Translator-Runtime-Packs-<build>.sha256`
(Git Bash/WSL/Linux); in PowerShell:

    Get-Content "SLR-Translator-Runtime-Packs-<build>.sha256" | ForEach-Object { $h, $n = ($_ -split "  ", 2); if ((Get-FileHash $n -Algorithm SHA256).Hash.ToLower() -eq $h) { "OK $n" } else { "FAILED $n" } }

## Checking the output

Before calling an update done:

- **Pack count and names.** A complete Windows run has 23 archives for `<tag>` in
  `Optional Runtime Packs` (the 18 normal packs + 5 `ROCm6` packs); a Linux-hosted run has the
  18 normal packs. The updater leaves previous tags' archives in place; the checksum file
  covers only `<tag>`'s archives.
- **No symlink warnings.** Every `[fetch] WARNING: could not create symlink ...` means a
  symbolic link was stored as a copy; the Linux payload/packs are bloated and not a clean cut.
  A clean run has none. On Linux, `find runtime/<tag>/linux-x64 -type l` lists the preserved
  links.
- **Links survived any transfer.** After extracting or moving a workspace/archive, confirm
  the links are still links (`find runtime/<tag>/linux-x64 -type l`; on Windows the PowerShell
  ReparsePoint listing). `--verify-only` hashes resolved contents, so it does not catch copies
  or stubs created by a transfer. See
  [Preserving symlinks when extracting or repacking](#preserving-symlinks-when-extracting-or-repacking).
- **CUDA runtime swap.** Each Windows CUDA pack build logs
  `cudart64_12.dll replaced with NVIDIA's CUDA 12.8.90 redistribution (...)`: once for the
  regular `win-x64/cuda` pack and once for `win-x64/cuda legacy`. A pinned-hash mismatch
  aborts the cut instead of shipping the wrong DLL.
- **Legacy CUDA precompile.** Both legacy CUDA packs log
  `compiling the Maxwell and Pascal kernels ahead of time with ptxas ...` and
  `compiled kernels for sm_50 and sm_61, no PTX left (...)`. Without `ptxas` the updater
  refuses to cut them (do not pass `--allow-uncompiled-legacy` around a missing toolkit).
- **Executable bits on the Linux payload** after a Windows-hosted cut: `--verify-only` prints
  `WARNING: llama-server carries no executable bit` — restore/re-cut on Linux before packing
  the Linux release archive.
- **Checksums** verify for every archive ([Checksums](#checksums)). `--verify-only` checks the
  installed base payloads (hashes, ModelArgs flags, `--version` and `--list-devices` on the
  host's own platform); it does not inspect the pack archives in `Optional Runtime Packs`.

## Every bump: what to review by hand

The updater does the mechanics and refuses what it can check; first run through
[Running an update](#running-an-update) and [Checking the output](#checking-the-output). Three
things are judgement and stay with a person:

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

### Small-model smoke test

For a quick end-to-end check that an updated payload and an installed pack actually load and
generate (and to compare two builds), use Qwen3-0.6B Q8_0 instead of the 14 GB combination:

1. Put `Qwen3-0.6B-Q8_0.gguf` (639,446,688 bytes) from
   https://huggingface.co/Qwen/Qwen3-0.6B-GGUF/resolve/main/Qwen3-0.6B-Q8_0.gguf into
   `data/llama/models/` of the app copy. To exercise a GPU pack, extract its archive into the
   same app copy first (a pack is installed by extracting it into the app folder).
2. Write `data/llama/laststart.json`:

       {"autoStart": false, "settings": {"modelId": "Qwen3-0.6B-Q8_0.gguf", "port": 8412, "contextLength": 8192, "gpuLayers": "auto"}}

3. Start the console runtime: `SLR Runtime.cmd` on Windows or `./SLR Runtime.sh` on Linux.
   Confirm the console names the expected backend (a pack or the bundled Vulkan backend), the
   model loads, and a short completion answers on the OpenAI-compatible port —
   `POST http://127.0.0.1:8412/v1/chat/completions` (also `GET /v1/models` and `GET /memory`
   show the loaded model). A kernel-image failure names the missing architecture or driver;
   [the user documentation](../../www/docs/pages/local-runtime.html) covers pack choice and
   driver floors.
4. Stop it (`SLR Runtime --stop`, or close the console window) and remove the model file and
   `laststart.json` afterwards — both are excluded from release archives, but keep the tree
   clean.
