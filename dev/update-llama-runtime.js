"use strict";
// One-shot runtime update: cuts the base payloads into the app copies, builds the optional
// backend packs into the packs folder, bumps the version pins and verifies the result.
//
// Usage: node dev/update-llama-runtime.js [--tag <tag>] [--remote ggml|unsloth] [--no-packs]
//          [--keep-old] [--packs-only] [--backends cuda,rocm] [--packs <part of a label | label=>]
//          [--verify-only] [--allow-commit-mismatch] [--allow-uncompiled-legacy]
//          [--ptxas <path>] [--cuobjdump <path>] [--root <workspace root>]
//
// Explained in detail, with what the machine needs and what stays a human decision:
// dev/docs/runtime-update.md.
//
// Remotes: unsloth (the default) cuts payloads from unslothai/llama.cpp "mix" releases - the
// upstream engine plus that release's published pins (Inkling DSpark drafter, ultra quants,
// CUDA perf work), with per-GFX ROCm archives that need no HIP SDK. ggml restores the plain
// upstream behavior. Tag resolution: unsloth defaults to the newest bNNNNN-mix-<sha> release
// (no stable markers exist there; our own verification is the gate), ggml to the newest
// graduated vX.Y.Z's exact build. --tag pins any release tag explicitly, either remote.
//
// Layout (overridable with --root, default: the parent of this app copy):
//   <root>/SLR Translator          <- Windows app copy (gets runtime/<tag>/win-x64)
//   <root>/SLR Translator Linux    <- Linux app copy   (gets runtime/<tag>/linux-x64)
//   <root>/Optional Runtime Packs  <- pack archives land here
//   <root>/bin/cuda-tools          <- optional: NVIDIA's ptxas/cuobjdump in bin/, compiled kernels in cache/
//
// It runs on Linux and on Windows: the verification runs the binaries of the host's own
// operating system and reads the other payload's as strings. Both app copies have to be
// present. On Windows, Python is invoked as "python" (SLR_PYTHON overrides), and the Linux
// payload is cut without executable bits because the filesystem cannot store them - the
// verification says so when it sees it, and the Linux release archive must be packed from a
// payload that was cut, or repaired, on Linux.
//
// What it does per run:
//   1. base payload per app copy via dev/fetch-llama-runtime.js (CPU + Vulkan + manifest),
//      reusing the MSVC runtime DLLs already in the old payload for the Windows cut,
//   2. optional packs (win: CUDA + ROCm, linux: CUDA + ROCm) cut into a staging tree so the
//      shipped base stays clean - then 7z'd into the packs folder with a generated INSTALL.txt,
//   3. RUNTIME_VERSION bumped in both app copies (llmRuntime.js and dev/slr-runtime.js),
//   4. verification: manifest hashes re-checked, --version/--list-devices run (linux), and
//      every flag ModelArgs emits checked against the new binaries' --help (linux) or the
//      binary strings (win),
//   5. old runtime/<tag> dirs removed unless --keep-old (the app only ever loads the pinned
//      version; the packs folder keeps the old archives).
//
// Not automated on purpose: the release notes review (flag/behaviour changes between builds
// are a human judgement) and the docs, which do not name build numbers.

const fs = require("fs");
const os = require("os");
const path = require("path");
const https = require("https");
const crypto = require("crypto");
const childProcess = require("child_process");
const PackPlan = require("../www/core/llmRuntime/lib/PackPlan");

// The flags www/core/llmRuntime/lib/ModelArgs.js can emit. A build that renamed or removed
// one of these dies at argv parse on every start, which is the one breakage no amount of
// hashing catches - so the updater checks them against the new binaries directly. The list
// is the app's own KNOWN_FLAGS (lib/Capabilities.js), so the two cannot drift: ModelArgs
// filters its argv through exactly this set at start, and the capability file written below
// records which of them the cut build actually knows. A flag missing here is no longer a
// fatal drift by itself - it becomes "disabled" on that build (the app keeps the setting and
// drops the argument) - but it stays a hard error for the SHIPPED unsloth line, where every
// flag is expected, so a silent fork regression cannot reach a release.
const Capabilities = require("../www/core/llmRuntime/lib/Capabilities");
const MODEL_ARGS_FLAGS = Capabilities.KNOWN_FLAGS;

const PACKS = [
    { platform: "win-x64", backend: "cuda", os: "win" },
    { platform: "win-x64", backend: "rocm", os: "win" },
    { platform: "linux-x64", backend: "cuda", os: "linux" },
    { platform: "linux-x64", backend: "rocm", os: "linux" }
];

// The unsloth pack set: CUDA is one portable profile per OS (PTX covers every sm), ROCm is
// one pack per graphics family per OS (each archive self-contained; the user picks their gfx).
function packsForRemote(remote, only) {
    if (remote !== "unsloth") return PACKS;
    // Two CUDA packs. The regular one (cuda12-portable) holds compiled kernels for sm 70 and
    // newer; "legacy" is for Maxwell and Pascal (sm 50 and 61 - the GTX 9xx/10xx generation),
    // which the regular one cannot run at all. Unsloth ships the legacy kernels only as PTX,
    // written by whatever CUDA compiler they build with, for the driver to translate - which
    // fails on every driver older than that compiler (see precompileLegacyPack). Both install
    // the same files, so they replace each other and the user picks one.
    const out = [
        { platform: "win-x64", backend: "cuda", os: "win" },
        { platform: "linux-x64", backend: "cuda", os: "linux" },
        { platform: "win-x64", backend: "cuda", os: "win", sub: "legacy" },
        { platform: "linux-x64", backend: "cuda", os: "linux", sub: "legacy" }
    ];
    for (const gfx of PackPlan.UNSLOTH_ROCM_GFX) {
        out.push({ platform: "win-x64", backend: "rocm", os: "win", gfx: gfx });
        out.push({ platform: "linux-x64", backend: "rocm", os: "linux", gfx: gfx });
    }
    return only ? out.filter((spec) => only.indexOf(spec.backend) !== -1) : out;
}

function isLegacyCuda(spec) { return spec.backend === "cuda" && spec.sub === "legacy"; }

function archiveLabel(spec) {
    return `${spec.platform}/${spec.backend}${packSub(spec) ? " " + packSub(spec) : ""}`;
}

// "gfx110X", "legacy", "": the qualifier a pack is logged and named by.
function packSub(spec) {
    if (spec.gfx) return `gfx${spec.gfx}`;
    return spec.sub || "";
}

function arg(name, fallback) {
    const i = process.argv.indexOf(`--${name}`);
    return i === -1 ? fallback : process.argv[i + 1];
}
function flag(name) { return process.argv.includes(`--${name}`); }

function log(step, msg) { console.log(`[update] ${step}: ${msg}`); }

function fetchText(url, redirects) {
    return new Promise((resolve, reject) => {
        https.get(url, { headers: { "user-agent": "slr-runtime-update" } }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && (redirects || 0) < 5) {
                res.resume();
                return resolve(fetchText(res.headers.location, (redirects || 0) + 1));
            }
            if (res.statusCode !== 200) return reject(new Error(`GET ${url} -> ${res.statusCode}`));
            let body = "";
            res.on("data", (d) => { body += d; });
            res.on("end", () => resolve(body));
        }).on("error", reject);
    });
}

function fetchJson(url) { return fetchText(url).then((t) => JSON.parse(t)); }

// The default target. ggml: the newest graduated vX.Y.Z, resolved to the bNNNNN build it
// points at. unsloth: the newest mix release (bNNNNN-mix-<sha>) - they have no stable markers,
// so the newest mix is the default and our own verification is the gate.
async function resolveDefaultTag(remote) {
    if (remote === "unsloth") {
        const releases = await fetchJson("https://api.github.com/repos/unslothai/llama.cpp/releases?per_page=15");
        const mix = (releases || []).find(function (r) { return /^b\d+-mix-[a-f0-9]+$/.test(r.tag_name) && !r.draft; });
        if (!mix) throw new Error("No bNNNNN-mix-<sha> release found on unslothai/llama.cpp");
        return { tag: mix.tag_name, version: null, stable: false };
    }
    const latest = await fetchJson("https://api.github.com/repos/ggml-org/llama.cpp/releases/latest");
    const nightly = (await fetchText(
        `https://github.com/ggml-org/llama.cpp/releases/download/${latest.tag_name}/nightly-tag.txt`
    )).trim();
    if (!/^b\d+$/.test(nightly)) {
        throw new Error(`${latest.tag_name}'s nightly-tag.txt does not name a build: "${nightly}"`);
    }
    return { tag: nightly, version: latest.tag_name, stable: true };
}

function run(cmd, args, opts) {
    childProcess.execFileSync(cmd, args, Object.assign({ stdio: "inherit" }, opts));
}

// Where 7zip-bin keeps its 7za for a platform - the layout its own index.js resolves ("win32"
// is the folder "win" there, and the file is 7za.exe).
function bundledSevenZip(nodeModules, platform, arch) {
    const folder = platform === "win32" ? "win" : platform === "darwin" ? "mac" : "linux";
    return path.join(nodeModules, "7zip-bin", folder, arch, platform === "win32" ? "7za.exe" : "7za");
}

function sevenZip() {
    if (process.env.SLR_7ZA) return process.env.SLR_7ZA;
    // the app's own current standalone build (this app copy — 3rdParty/7zip lives inside the
    // app tree, unlike the workspace-level bin/cuda-tools), then the npm 7zip-bin copy, then the PATH
    const vendored = path.join(__dirname, "..", "3rdParty", "7zip",
        process.platform === "win32" ? path.join("win-x64", "7za.exe") : path.join("linux-x64", "7zzs"));
    if (fs.existsSync(vendored)) return vendored;
    const bundled = bundledSevenZip(path.join(__dirname, "..", "node_modules"), process.platform, process.arch);
    return fs.existsSync(bundled) ? bundled : "7za";
}

function appCopies(root) {
    const win = path.join(root, "SLR Translator");
    const linux = path.join(root, "SLR Translator Linux");
    for (const dir of [win, linux]) {
        if (!fs.existsSync(path.join(dir, "package.json"))) {
            throw new Error(`Expected an app copy at ${dir} (pass --root <workspace root> otherwise)`);
        }
    }
    return { win, linux };
}

// The MSVC runtime DLLs for a Windows cut, reused from the payload already shipped.
function findVcruntimeDir(appRoot, newTag) {
    const runtimeRoot = path.join(appRoot, "runtime");
    if (!fs.existsSync(runtimeRoot)) return null;
    for (const name of fs.readdirSync(runtimeRoot)) {
        if (name === newTag) continue;
        const dir = path.join(runtimeRoot, name, "win-x64");
        if (fs.existsSync(path.join(dir, "vcruntime140.dll"))) return dir;
    }
    return null;
}

function cutBase(fetchScript, appRoot, platform, tag, commit, remote) {
    const extra = platform === "win"
        ? ["--vcruntime-dir", findVcruntimeDir(appRoot, tag) || ""]
        : [];
    if (platform === "win" && !extra[1]) {
        throw new Error("No existing win-x64 payload to reuse the MSVC runtime DLLs from; " +
            "cut the first Windows payload with dev/fetch-llama-runtime.js --vcruntime-dir");
    }
    log(platform, `cutting base payload ${tag}`);
    run(process.execPath, [fetchScript, "--tag", tag, "--commit", commit, "--remote", remote,
        "--platform", platform, "--out", appRoot, "--dir", "runtime"].concat(extra));
}

// Cut one backend pack into a throwaway tree (so the app copy's base payload stays clean),
// then pack exactly the pack's own files + descriptor + a generated INSTALL.txt. See
// buildPack below; kept separate from the base cut because packs must never touch the
// shipped payload.

async function main() {
    const noPacks = flag("no-packs");
    const packsOnly = flag("packs-only");
    const verifyOnly = flag("verify-only");
    const keepOld = flag("keep-old");
    const only = arg("backends") ? arg("backends").split(",").map((s) => s.trim()).filter(Boolean) : null;
    const allowCommitMismatch = flag("allow-commit-mismatch");
    const root = path.resolve(arg("root", path.join(__dirname, "..", "..")));
    const copies = appCopies(root);
    const packsDir = path.join(root, "Optional Runtime Packs");
    const fetchScript = path.join(__dirname, "fetch-llama-runtime.js");
    // The fetch script extracts Windows zips with 7za; hand it the bundled binary (Linux
    // tarballs go through tar inside the fetch script itself).
    if (!process.env.SLR_7ZA) process.env.SLR_7ZA = sevenZip();

    let tag = arg("tag");
    let version = null;
    const remote = arg("remote", "unsloth");
    if (arg("remote") === null && process.argv.includes("--upstream")) {
        throw new Error("--upstream was replaced by --remote ggml");
    }
    if (tag) {
        log("tag", `pinned to ${tag} by --tag (prereleases allowed)`);
    } else {
        const resolved = await resolveDefaultTag(remote);
        tag = resolved.tag;
        version = resolved.version;
        log("tag", remote === "unsloth" ? `newest ${remote} mix release ${tag}` : `latest stable ${resolved.version} -> build ${tag}`);
    }
    const repo = PackPlan.remoteRepo(remote);
    const release = await fetchJson(`https://api.github.com/repos/${repo}/releases/tags/${tag}`);
    // Every bNNNNN tag is flagged prerelease (only the vX.Y.Z markers are not), so the flag
    // itself is not a stop; what matters is HOW the tag was chosen - the default came through
    // the latest vX.Y.Z, an explicit --tag is the operator's own call.
    if (release.prerelease) log("tag", "note: this b-tag is flagged prerelease (normal for build tags)");
    const commit = (release.target_commitish || "").slice(0, 12) || "unknown";
    log("tag", `${tag} commit ${commit}${version ? ` (=${version})` : ""} remote ${remote}`);

    if (!verifyOnly && !packsOnly) {
        cutBase(fetchScript, copies.win, "win", tag, commit, remote);
        cutBase(fetchScript, copies.linux, "linux", tag, commit, remote);
    }

    if (!verifyOnly && !noPacks) {
        let specs = packsForRemote(remote, only);
        // A part matches every label that contains it; one written as "<label>=" names a single
        // pack exactly ("linux-x64/cuda=" is the regular Linux CUDA pack, not the legacy one beside it).
        const part = arg("packs");
        if (part) {
            specs = specs.filter((spec) => part.endsWith("=") ? archiveLabel(spec) === part.slice(0, -1) : archiveLabel(spec).includes(part));
        }
        if (!specs.length) throw new Error(`No pack matches ${part ? `"${part}" within ` : ""}${only ? only.join(",") : "this remote"}`);
        log("packs", `building: ${specs.map(archiveLabel).join(", ")}`);
        // Before a single archive is downloaded: every pack must come from the build the
        // installed runtime is. Checked again per pack after the cut (buildPack), which also
        // catches a release whose assets change while this run is in progress.
        const served = await releaseBuildCommit(remote, tag, release);
        if (served && !allowCommitMismatch) {
            for (const dir of [copies.win, copies.linux]) {
                const fp = path.join(dir, "runtime", tag, "manifest.json");
                if (!fs.existsSync(fp)) continue;
                const installedCommit = (JSON.parse(fs.readFileSync(fp, "utf8")) || {}).commit;
                if (installedCommit && installedCommit !== served) {
                    throw new Error(
                        `The release ${tag} serves build ${served} but the installed runtime in ${path.basename(dir)} ` +
                        `is build ${installedCommit}. Packs cut now would not match the runtime. Re-run the full ` +
                        `update to move everything to build ${served}, or pass --allow-commit-mismatch once the two ` +
                        `builds are known to share their source (compare the release's llama.cpp-source-commit archives).`);
                }
            }
        }
        for (const spec of specs) {
            await buildPack(fetchScript, spec, { tag, commit, packsDir, copies, remote, allowCommitMismatch,
                allowUncompiledLegacy: flag("allow-uncompiled-legacy") });
        }
    }

    if (!verifyOnly) bumpVersions(copies, tag);
    await verify(copies, tag, packsOnly, remote, release);
    if (!verifyOnly && !keepOld && !packsOnly) pruneOld(copies, tag);

    console.log(`\n[update] done: ${tag}${version ? ` (= ${version})` : ""}`);
    console.log("[update] remaining manual steps (dev/docs/runtime-update.md, \"Every bump\"):");
    console.log("[update]   - review the release notes between the old and new build, run the app once,");
    console.log("[update]     and ship both app copies plus the new pack archives.");
    console.log("[update]   - the ROCm 6 packs (Windows 10, HIP SDK 6.4.2) are a custom build - upstream");
    console.log("[update]     publishes no HIP-6 Windows assets, so this script cannot cut them. For Windows 10");
    console.log("[update]     ROCm support, run dev/build-rocm6-pack.ps1 -Tag " + tag + " on a Windows machine");
    console.log("[update]     that has HIP SDK 6.4.2.");
}

// --- packs ---------------------------------------------------------------------------------

async function buildPack(fetchScript, spec, ctx) {
    const { tag, copies } = ctx;
    const appRoot = spec.platform === "win-x64" ? copies.win : copies.linux;
    const staging = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "slr-pack-"));
    const stagingTagDir = path.join(staging, "runtime", ctx.tag);
    fs.mkdirSync(path.join(stagingTagDir, spec.platform), { recursive: true });
    // --pack needs the base manifest present (it skips files the base already owns) but must
    // not ship inside the archive, so a copy is parked outside the packed tree.
    const realManifest = path.join(appRoot, "runtime", tag, "manifest.json");
    if (!fs.existsSync(realManifest)) {
        throw new Error(`Base payload for ${tag} missing (${realManifest}); run without --packs-only first`);
    }
    fs.mkdirSync(path.join(staging, "manifest-park"), { recursive: true });
    fs.copyFileSync(realManifest, path.join(staging, "manifest-park", "manifest.json"));
    fs.copyFileSync(realManifest, path.join(stagingTagDir, "manifest.json"));
    try {
        buildPackInto(staging, fetchScript, spec, ctx);
    } finally {
        // A pack that failed must not leave half a gigabyte behind in the temporary folder.
        fs.rmSync(staging, { recursive: true, force: true });
    }
}

function buildPackInto(staging, fetchScript, spec, ctx) {
    const { tag, commit, packsDir, copies, remote } = ctx;
    const stagingTagDir = path.join(staging, "runtime", ctx.tag);
    const packArgs = [fetchScript, "--tag", tag, "--commit", commit, "--remote", remote,
        "--platform", spec.os, "--backend", spec.backend, "--pack",
        "--out", staging, "--dir", "runtime"];
    if (spec.gfx) packArgs.push("--gfx", spec.gfx);
    if (spec.sub) packArgs.push("--profile", spec.sub);
    run(process.execPath, packArgs);
    fs.rmSync(path.join(stagingTagDir, "manifest.json"), { force: true });

    const descriptorFile = spec.backend + (spec.gfx ? "-gfx" + spec.gfx : "") + ".json";
    const descriptor = JSON.parse(fs.readFileSync(path.join(stagingTagDir, "packs", descriptorFile), "utf8"));
    // A backend library must come from the same build as the runtime it loads into. Unsloth
    // replaces a release's binaries under the SAME tag (measured: b12631-mix-acc0843 was
    // re-uploaded four hours after publication with a different source commit), so a tag pins
    // nothing on its own - the commit does. Compare the pack's build with the installed one.
    const installed = JSON.parse(fs.readFileSync(path.join(staging, "manifest-park", "manifest.json"), "utf8"));
    if (installed.commit && descriptor.commit && installed.commit !== descriptor.commit && !ctx.allowCommitMismatch) {
        throw new Error(
            `${archiveLabel(spec)} was cut from build ${descriptor.commit} but the installed runtime ${tag} is ` +
            `build ${installed.commit}. Re-run the full update to move the runtime and every pack to one build, ` +
            `or pass --allow-commit-mismatch once the two builds are known to share their source ` +
            `(compare the release's llama.cpp-source-commit archives).`);
    }
    if (descriptor.commit && installed.commit && descriptor.commit !== installed.commit) {
        log(archiveLabel(spec), `NOTE: build ${descriptor.commit} differs from the installed runtime's ${installed.commit} (allowed by --allow-commit-mismatch)`);
    }
    // The ggml-org Windows companion ships the CUDA 12.4 runtime, but this build's backend was
    // compiled with CUDA 12.8 and imports an entry that DLL does not export
    // (cudaMemcpyBatchAsync): LoadLibrary fails with ERROR_PROC_NOT_FOUND and the CUDA backend
    // silently drops, leaving Vulkan only - measured on a Pascal box with driver 560.94, where
    // the identical 12.4 companion of the previous build had worked. NVIDIA's own 12.8
    // redistribution of the same DLL is the fix: the archive is pinned by hash, the staged
    // companion DLL is replaced, and the descriptor's hash is re-pointed before anything is
    // verified or archived.
    //
    // b13656: upstream stopped bundling the CUDA runtime in its CUDA archives (release notes:
    // "CUDA archives other than windows-arm64 do not include the CUDA runtime"). The ggml-org
    // Windows companion still carries cublas/cublasLt, but of the CUDA 12.4 generation while
    // the backend is a CUDA 12.8 build - so those two are replaced from NVIDIA's own 12.8
    // redistribution as well (pip wheels nvidia-cuda-runtime-cu12==12.8.90 and
    // nvidia-cublas-cu12==12.8.4.1, extracted under <root>/bin/cu12-redist; SLR_CUBLAS_REDIST
    // moves the folder), pinned by hash exactly like the cudart above. The Linux companion of
    // the same release ships same-build libraries and needs none of this. The hashes are
    // pinned here for this cut; the Linux pod formalizes them in PackPlan afterwards.
    const NVIDIA_CUBLAS_REDIST = [
        { dll: "cublas64_12.dll",
          file: "cublas12/nvidia/cublas/bin/cublas64_12.dll",
          sha256: "9513540e4ec4c51ee9e7304138c2cc255c29a8c181f9e80c38efa25738becd99" },
        { dll: "cublasLt64_12.dll",
          file: "cublas12/nvidia/cublas/bin/cublasLt64_12.dll",
          sha256: "b199d1ff892a81b7fd3d57ba1781549609b41500b36008fef326038393ad46c7" }
    ];
    if (spec.os === "win" && spec.backend === "cuda") {
        const redist = PackPlan.NVIDIA_CUDART_REDIST;
        const nvidiaArchive = path.join(staging, "nvidia-cudart.zip");
        run(process.execPath, [fetchScript, "--download", redist.url, "--out", nvidiaArchive,
            "--sha256", redist.sha256]);
        const extracted = path.join(staging, "nvidia-cudart");
        run(sevenZip(), ["x", "-y", nvidiaArchive, `-o${extracted}`, redist.entry]);
        const dll = path.join(extracted, redist.entry);
        const got = crypto.createHash("sha256").update(fs.readFileSync(dll)).digest("hex");
        if (got !== redist.dllSha256) {
            throw new Error(`${archiveLabel(spec)}: NVIDIA's cudart does not match the pinned hash\n  got:    ${got}\n  wanted: ${redist.dllSha256}`);
        }
        fs.copyFileSync(dll, path.join(stagingTagDir, spec.platform, redist.dll));
        descriptor.files[redist.dll] = redist.dllSha256;
        const cublasDir = process.env.SLR_CUBLAS_REDIST ||
            path.join(path.resolve(arg("root", path.join(__dirname, "..", ".."))), "bin", "cu12-redist");
        for (const item of NVIDIA_CUBLAS_REDIST) {
            const itemFile = path.join(cublasDir, item.file);
            if (!fs.existsSync(itemFile)) {
                throw new Error(`${archiveLabel(spec)}: NVIDIA's CUDA 12.8 redistribution for ${item.dll} was not found at ${itemFile}. ` +
                    `b13656's CUDA archives ship no CUDA runtime and the ggml-org companion only has the 12.4 cublas, so this pack ` +
                    `needs the 12.8 DLLs (pip download nvidia-cublas-cu12==12.8.4.1, extracted under bin/cu12-redist) to be usable. ` +
                    `Set SLR_CUBLAS_REDIST to move the folder.`);
            }
            const itemGot = crypto.createHash("sha256").update(fs.readFileSync(itemFile)).digest("hex");
            if (itemGot !== item.sha256) {
                throw new Error(`${archiveLabel(spec)}: NVIDIA's ${item.dll} does not match the pinned hash\n  got:    ${itemGot}\n  wanted: ${item.sha256}`);
            }
            fs.copyFileSync(itemFile, path.join(stagingTagDir, spec.platform, item.dll));
            descriptor.files[item.dll] = item.sha256;
            log(archiveLabel(spec), `${item.dll} replaced with NVIDIA's CUDA 12.8 redistribution (${item.sha256.slice(0, 12)}…)`);
        }
        fs.writeFileSync(path.join(stagingTagDir, "packs", descriptorFile), JSON.stringify(descriptor, null, 2));
        fs.rmSync(extracted, { recursive: true, force: true });
        fs.rmSync(nvidiaArchive, { force: true });
        log(archiveLabel(spec), `cudart64_12.dll replaced with NVIDIA's CUDA ${redist.version} redistribution (${redist.dllSha256.slice(0, 12)}…)`);
    }
    if (isLegacyCuda(spec)) precompileLegacyPack(spec, stagingTagDir, descriptor, descriptorFile, ctx);
    const files = Object.keys(descriptor.files).sort();
    const notices = stageNotices(staging, remote, spec);
    // The pack's own build commit, not the release's branch name.
    fs.writeFileSync(path.join(staging, "INSTALL.txt"),
        installText(spec, tag, descriptor.commit || commit, files, remote, notices));

    if (!fs.existsSync(packsDir)) fs.mkdirSync(packsDir, { recursive: true });
    const archiveName = packArchiveName(spec, tag);
    const archive = path.join(packsDir, archiveName);
    if (fs.existsSync(archive)) fs.rmSync(archive);
    log(`${spec.platform}/${spec.backend}${packSub(spec) ? " " + packSub(spec) : ""}`,
        `packing ${files.length} files${notices ? " + licenses" : " (NO license notices)"} -> ${archiveName}`);
    const archiveItems = [path.join("runtime", tag), "INSTALL.txt"];
    if (notices) archiveItems.push("licenses");
    run(sevenZip(), ["a", "-t7z", "-snl", `-mmt=on`, archive].concat(archiveItems), { cwd: staging });
}

// The folder where the project keeps its CUDA tooling when it keeps any: <root>/bin/cuda-tools,
// with NVIDIA's tools in bin/ and the kernels compiled ahead of time in cache/. Nothing needs
// it to exist - see cudaTool for the order of lookup.
function cudaToolsDir() {
    return path.join(path.resolve(arg("root", path.join(__dirname, "..", ".."))), "bin", "cuda-tools");
}

// The first executable `name` on the PATH, with the platform's executable extensions; null
// when there is none. `env` is process.env unless a test hands in its own.
function findOnPath(name, env) {
    const e = env || process.env;
    const extensions = process.platform === "win32" ? (e.PATHEXT || ".EXE").split(";") : [""];
    for (const dir of (e.PATH || "").split(path.delimiter)) {
        if (!dir) continue;
        for (const extension of extensions) {
            const candidate = path.join(dir, name + extension);
            try {
                if (fs.statSync(candidate).isFile()) return candidate;
            } catch (err) { /* not in this directory */ }
        }
    }
    return null;
}

// An executable's file name on a platform: Windows needs the extension.
function executableName(name, platform) {
    const p = platform || process.platform;
    return p === "win32" ? name + ".exe" : name;
}

// NVIDIA's tools for compiling kernels ahead of time: an explicit path, then the environment
// (SLR_PTXAS / SLR_CUOBJDUMP), then the workspace's bin/cuda-tools in BOTH layouts the
// project keeps them in - bin/ and Library/bin (the micromamba environment puts the tools in
// Library\bin, and a PATH that also carries an older toolkit's ptxas - 11.8 cannot compile
// this build's sm_50 PTX - made a pack build fail there once; measured b13559), then the
// PATH. Any CUDA 12.x toolkit's tools do as long as they still compile for sm_50 and sm_61
// (dev/docs/runtime-update.md). Null when not found.
function cudaTool(name) {
    const explicit = arg(name) || process.env["SLR_" + name.toUpperCase()];
    if (explicit) return fs.existsSync(explicit) ? explicit : null;
    for (const sub of ["bin", path.join("Library", "bin")]) {
        const kept = path.join(cudaToolsDir(), sub, executableName(name));
        if (fs.existsSync(kept)) return kept;
    }
    return findOnPath(name);
}

// The Python that runs dev/cuda-precompile.py and dev/cuda-archs.py: SLR_PYTHON, else the name
// the host's Python answers to ("python3" does not exist on Windows). `env` and `platform` are
// this host's unless a test hands in its own.
function python(env, platform) {
    const e = env || process.env;
    return e.SLR_PYTHON || ((platform || process.platform) === "win32" ? "python" : "python3");
}

// Where the kernels compiled ahead of time are kept, keyed by their PTX and compiler, so that a
// later run skips the compiling. Created when needed; null when it cannot be, in which case the
// run compiles without a cache.
function kernelCache() {
    const dir = path.join(cudaToolsDir(), "cache");
    try {
        fs.mkdirSync(dir, { recursive: true });
        return dir;
    } catch (err) {
        return null;
    }
}

// The kernels Unsloth ships for Maxwell and Pascal are PTX only, to be translated by the
// user's driver, and written by a CUDA 12.7-era compiler: every driver of the CUDA 12.6
// generation or older refuses them ("the provided PTX was compiled with an unsupported
// toolchain" - measured with 560.94 on a GTX 1080, where ggml-org's older builds with CUDA
// 12.4 PTX had worked). So before the pack is archived, dev/cuda-precompile.py compiles the
// backend's own PTX for sm 50 and sm 61 with NVIDIA's ptxas and puts the compiled kernels in
// its place. Nothing then depends on the driver's translator. Without ptxas there is no such
// pack: cutting the PTX as it ships would hand users a backend their driver may refuse, so
// that takes --allow-uncompiled-legacy as a conscious decision.
function precompileLegacyPack(spec, stagingTagDir, descriptor, descriptorFile, ctx) {
    const label = archiveLabel(spec);
    const platformDir = path.join(stagingTagDir, spec.platform);
    const name = spec.platform === "win-x64" ? "ggml-cuda.dll" : "libggml-cuda.so";
    const backend = path.join(platformDir, name);
    const ptxas = cudaTool("ptxas");
    if (!ptxas) {
        throw new Error(
            `${label}: NVIDIA's ptxas was not found, so the kernels for the GTX 9xx/10xx cannot be compiled ahead of time. ` +
            `As Unsloth ships them they are PTX that no driver of the CUDA 12.6 generation or older can translate. ` +
            `Install the tools (see dev/docs/runtime-update.md, "What it needs") or pass --ptxas <path>; ` +
            `pass --allow-uncompiled-legacy only to cut the pack exactly as it ships.`);
    }
    const done = backend + ".compiled";
    const cache = kernelCache();
    const args = ["-I", path.join(__dirname, "cuda-precompile.py"), backend,
        "--ptxas", ptxas, "--arch", "61", "--arch", "50", "--out", done];
    if (cache) args.push("--cache", cache);
    const cuobjdump = cudaTool("cuobjdump");
    if (cuobjdump) args.push("--cuobjdump", cuobjdump);
    const version = childProcess.spawnSync(ptxas, ["--version"], { encoding: "utf8" });
    const release = /release (\d+\.\d+)/.exec((version && version.stdout) || "");
    log(label, `compiling the Maxwell and Pascal kernels ahead of time with ptxas ${release ? release[1] + " from " : ""}${ptxas}` +
        (cache ? ` (cache: ${cache})` : ""));
    const shown = childProcess.spawnSync(python(), args, { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });
    if (shown.status !== 0) throw new Error(`${label}: compiling the kernels ahead of time failed (exit ${shown.status})`);
    for (const line of shown.stdout.split("\n").filter((l) => l.trim() && !l.startsWith("wrote "))) log(label, line.trim());
    fs.rmSync(backend);
    fs.renameSync(done, backend);

    // Read the result the way the verification of a cut does: by what the binary holds.
    const listed = childProcess.spawnSync(python(),
        ["-I", path.join(__dirname, "cuda-archs.py"), backend], { encoding: "utf8" });
    if (listed.status !== 0) throw new Error(`${label}: the compiled backend cannot be read: ${listed.stderr}`);
    const text = listed.stdout;
    if (!text.includes("compiled kernels (SASS): sm_50, sm_61") || !text.includes("PTX                     : (none)")) {
        throw new Error(`${label}: the compiled backend does not hold what it should:\n${text}`);
    }
    descriptor.files[name] = crypto.createHash("sha256").update(fs.readFileSync(backend)).digest("hex");
    const rewritten = PackPlan.buildPackDescriptor({ backend: descriptor.backend, platformKey: spec.platform,
        tag: descriptor.version, commit: descriptor.commit, files: descriptor.files });
    // Everything but the backend's hash must read exactly as before.
    if (JSON.stringify(rewritten) !== JSON.stringify(descriptor)) throw new Error(`${label}: rewriting the descriptor changed more than the hash`);
    fs.writeFileSync(path.join(stagingTagDir, "packs", descriptorFile), JSON.stringify(rewritten, null, 2));
    log(label, `${name}: compiled kernels for sm_50 and sm_61, no PTX left (${descriptor.files[name].slice(0, 12)}…)`);
}

// Third-party license notices for a pack. A pack redistributes other parties' binaries (the
// llama.cpp backend, AMD's ROCm libraries), and each of those licenses requires its notice
// text to travel with copies. dev/pack-notices/<remote>-<backend>-<platform> is copied
// verbatim into the staging tree as licenses/ (see dev/pack-notices/README.md). A GPU pack
// that has no reviewed set ships without one - and the log says so on every build, because
// the alternative is an archive that quietly breaks its licenses' one condition.
function stageNotices(staging, remote, spec) {
    const name = `${remote}-${spec.backend}-${spec.platform}`;
    const dir = path.join(__dirname, "pack-notices", name);
    const label = `${spec.platform}/${spec.backend}${packSub(spec) ? " " + packSub(spec) : ""}`;
    if (!fs.existsSync(dir)) {
        log(label, `NOTE: no license-notice set at dev/pack-notices/${name}; the archive ships without a licenses/ folder`);
        return false;
    }
    const out = path.join(staging, "licenses");
    fs.mkdirSync(out, { recursive: true });
    for (const entry of fs.readdirSync(dir)) {
        if (fs.statSync(path.join(dir, entry)).isFile()) fs.copyFileSync(path.join(dir, entry), path.join(out, entry));
    }
    return true;
}

function packArchiveName(spec, tag) {
    const osName = spec.platform === "win-x64" ? "win" : "linux";
    const backend = spec.backend === "cuda" ? "CUDA" : "ROCm";
    const sub = spec.gfx ? `-gfx${spec.gfx}` : (spec.sub ? `-${spec.sub}` : "");
    return `SLR-Translator-${backend}${sub}-pack-${tag}-${osName}-x64.7z`;
}

function installText(spec, tag, commit, files, remote, notices) {
    const osName = spec.platform === "win-x64" ? "Windows" : "Linux";
    const backendName = spec.backend === "cuda" ? "CUDA" : "ROCm";
    const gpu = spec.backend === "cuda"
        ? "NVIDIA" : "AMD";
    const gfxSuffix = spec.gfx ? ` gfx${spec.gfx}` : "";
    const lines = [];
    lines.push(`SLR Translator - ${backendName}${gfxSuffix} runtime pack - llama.cpp ${tag} - ${osName} x64`);
    lines.push("");
    lines.push("WHAT THIS IS");
    lines.push(`  GPU acceleration for the bundled local runtime on ${gpu} cards, using ${backendName}.`);
    lines.push(`  The base app ships CPU and Vulkan; this pack adds the ${backendName} backend.`);
    lines.push("");
    lines.push("REQUIREMENTS");
    lines.push("  - An SLR Translator version whose bundled runtime build matches this pack (" + tag + ").");
    lines.push(`  - A 64-bit ${osName} system with a ${gpu} GPU and its normal driver.`);
    if (isLegacyCuda(spec)) {
        // Coverage as measured in the compiled backend: kernels for sm 50 and sm 61, nothing else.
        lines.push("    For NVIDIA Maxwell and Pascal cards ONLY (compute capability 5.0 to 6.1): the GeForce");
        lines.push("    GTX 750 / 860 / 9xx / 10xx series and the Titan X / Titan Xp. For any newer card use the");
        lines.push("    regular CUDA pack, which carries compiled kernels for it.");
        lines.push("    The kernels for these cards are compiled, so nothing in this pack has to be translated");
        lines.push("    by the driver and it asks no more of the NVIDIA driver than the regular CUDA pack does.");
        lines.push("    The CUDA runtime libraries are inside this pack; no CUDA Toolkit installation is");
        lines.push("    required.");
    } else if (spec.backend === "cuda" && remote === "unsloth") {
        // Coverage as measured in the shipped ggml-cuda: compiled kernels and PTX for
        // sm 70, 75, 80, 86, 89, 90, 100 and 120 - and nothing for sm 61 or lower.
        lines.push("    For NVIDIA cards of the GTX 16xx / RTX 20xx generation and newer (compute capability 7.0");
        lines.push("    and up, through the RTX 50xx series). NOT for the GeForce GTX 10xx and 9xx series:");
        lines.push("    those cards need the separate CUDA legacy pack - on this one they stop with \"no kernel");
        lines.push("    image is available for execution on the device\".");
        // The oldest driver of that generation is NVIDIA's own table (CUDA toolkit release
        // notes), and it differs by platform; the Windows number once stood in the Linux pack.
        const minDriver = spec.platform === "win-x64" ? "570.65" : "570.26";
        lines.push("    Compiled kernels are included for the common architectures. A card of another");
        lines.push("    architecture in that range is translated by the driver from the included PTX at the");
        lines.push(`    first start, which needs an NVIDIA driver of the CUDA 12.8 generation or newer (${minDriver}`);
        lines.push("    or later). The CUDA runtime libraries are inside this pack; no CUDA Toolkit");
        lines.push("    installation is required.");
    } else if (spec.backend === "cuda") {
        lines.push("    No CUDA Toolkit installation is required; the CUDA runtime libraries are inside this pack.");
    } else if (remote === "unsloth") {
        lines.push(`    This pack is cut for the gfx${spec.gfx} graphics family ONLY - pick the archive that`);
        lines.push("    matches your GPU (RX 7000 dGPU / RDNA3 iGPU = gfx110X or gfx115x, RX 6000 = gfx103X,");
        lines.push("    RX 9000 = gfx120X, Vega / CDNA1 = gfx908 or gfx90a). Install at most ONE ROCm pack;");
        lines.push("    two would fight over the same files. The pack is self-contained: the HIP runtime and");
        lines.push("    its BLAS libraries are inside, so no AMD HIP SDK / ROCm installation is needed - only");
        lines.push("    the normal display driver.");
    } else {
        // The ROCm pack is deliberately NOT self-contained: it carries llama.cpp's HIP backend
        // plus the HIP runtime and its compiler companion, and the BLAS libraries come from the
        // installed ROCm / HIP SDK. The old text claimed the opposite, which is exactly the
        // misunderstanding that leaves a pack installed with no usable ROCm device.
        if (spec.platform === "win-x64") {
            lines.push("    The BLAS libraries this backend needs (hipblas, rocblas, hipblaslt) are NOT inside this");
            lines.push("    pack; they come from the installed AMD HIP SDK. The app probes the SDK's standard");
            lines.push("    install location (C:\\Program Files\\AMD\\ROCm\\<version>\\bin) on its own; if the SDK");
            lines.push("    lives somewhere else, put its bin folder on PATH or in the app's \"Local runtime extra");
            lines.push("    library folder\" option and restart the app afterwards.");
        } else {
            lines.push("    The BLAS libraries this backend needs (hipblas, rocblas, libamdhip64) are NOT inside this");
            lines.push("    pack; they come from the installed ROCm - on Linux usually the distribution's ROCm");
            lines.push("    packages.");
        }
    }
    lines.push("");
    lines.push("HOW TO INSTALL");
    lines.push("  Extract this archive into the SLR Translator folder, so the files land next to the");
    lines.push("  existing runtime folder. It adds:");
    for (const f of files) lines.push(`      runtime/${tag}/${spec.platform}/${f}`);
    lines.push(`      runtime/${tag}/packs/${spec.backend}${spec.gfx ? "-gfx" + spec.gfx : ""}.json`);
    if (spec.backend === "cuda" && remote === "unsloth") {
        lines.push("  The regular and the legacy CUDA pack use the same file names, so extracting one over");
        lines.push("  the other replaces it. Install only the one that matches your card.");
    }
    lines.push("  Nothing else is overwritten. Restart the app afterwards.");
    lines.push("");
    lines.push("HOW TO USE");
    lines.push("  In the DSLR engine options, open the Bundled Local Runtime card, set \"Local runtime");
    lines.push(`  backend\" to auto or ${spec.backend}, then press Start / Use Local Runtime. Runtime Status lists the`);
    lines.push("  installed backends and reports which one was chosen. In automatic mode a backend that");
    lines.push("  cannot be loaded is skipped and another one runs; with this backend explicitly selected,");
    lines.push("  the start fails and reports why, including the device probe's own error output.");
    lines.push("");
    lines.push("ABOUT THIS BUILD");
    if (remote === "unsloth") {
        lines.push(`  Cut from the Unsloth prebuilt ${backendName}${gfxSuffix} assets of release ${tag} - a`);
        lines.push(`  ggml-org build plus that release's published pins (commit ${commit}).`);
        if (isLegacyCuda(spec)) {
            lines.push("  The CUDA backend is that build with one change made here. Unsloth ships its kernels");
            lines.push("  for Maxwell and Pascal as PTX, for the driver to translate; they were compiled ahead");
            lines.push("  of time with NVIDIA's ptxas from that same PTX and put in their place, so that they");
            lines.push("  also run on drivers that cannot translate them. The host code is untouched. A changed");
            lines.push("  file cannot keep the signature it was given, so this backend file is unsigned.");
        }
    } else {
        lines.push(`  Cut from the official llama.cpp prebuilt ${backendName} assets of release ${tag} (commit ${commit}).`);
    }
    lines.push("");
    if (notices) {
        lines.push("LICENSES");
        lines.push("  The licenses folder in this archive holds the license notices of the third-party");
        lines.push("  components in this pack (the llama.cpp backend and AMD's ROCm libraries). Keep it");
        lines.push("  with the pack.");
        lines.push("");
    }
    lines.push("HOW TO REMOVE");
    lines.push(`  Delete runtime/${tag}/packs/${spec.backend}${spec.gfx ? "-gfx" + spec.gfx : ""}.json and the files listed above.`);
    return lines.join("\n") + "\n";
}

// --- version pins, verification, pruning ----------------------------------------------------

function bumpVersions(copies, tag) {
    const targets = [];
    for (const dir of [copies.win, copies.linux]) {
        targets.push(path.join(dir, "www", "core", "llmRuntime", "llmRuntime.js"));
        targets.push(path.join(dir, "dev", "slr-runtime.js"));
    }
    for (const file of targets) {
        if (!fs.existsSync(file)) { log("bump", `skipping missing ${file}`); continue; }
        const before = fs.readFileSync(file, "utf8");
        const after = before.replace(/(RUNTIME_VERSION\s*=\s*)"b\d+(?:-mix-[a-f0-9]+)?"/, `$1"${tag}"`);
        if (after === before) {
            if (!before.includes(`"${tag}"`)) throw new Error(`No RUNTIME_VERSION pin found in ${file}`);
            log("bump", `${path.relative(path.join(__dirname, "..", ".."), file)} already at ${tag}`);
        } else {
            fs.writeFileSync(file, after);
            log("bump", `${path.relative(path.join(__dirname, "..", ".."), file)} -> ${tag}`);
        }
    }
}

// The payload platform whose binaries this host can run: that of its own operating system. Null
// where that is neither. `platform` is process.platform unless a test hands in another one.
function hostPlatformKey(platform) {
    const p = platform || process.platform;
    return p === "win32" ? "win-x64" : p === "linux" ? "linux-x64" : null;
}

// The server binary of a payload platform, and the library its option names live in - the one
// that is read as strings where the payload cannot run.
function serverBinary(platformKey) {
    return platformKey === "win-x64" ? "llama-server.exe" : "llama-server";
}
function commonLibrary(platformKey) {
    return platformKey === "win-x64" ? "llama-common.dll" : "libllama-common.so";
}

// The common library of an installed payload, as a file to read. On Linux the unversioned name
// is a link to the versioned file; the file itself is preferred, so that a payload cut where
// links could not be made reads the same. Null when there is none.
function commonLibraryFile(dir, platformKey) {
    if (platformKey === "win-x64") {
        const dll = path.join(dir, commonLibrary(platformKey));
        return fs.existsSync(dll) ? dll : null;
    }
    let names;
    try {
        names = fs.readdirSync(dir).filter((n) => /^libllama-common\.so(\.\d+)*$/.test(n));
    } catch (err) {
        return null;
    }
    // The most versioned name is the file; the others are links to it.
    names.sort((a, b) => b.length - a.length);
    return names.length ? path.join(dir, names[0]) : null;
}

// The server implementation library (llama-server-impl.dll / libllama-server-impl.so), whose
// strings carry the option names since the b13559-era server restructure moved them out of
// the common library; the most-versioned name on Linux. Null when the payload predates the
// split and the common library still holds the names.
function serverImplLibrary(dir, platformKey) {
    if (platformKey === "win-x64") {
        const dll = path.join(dir, "llama-server-impl.dll");
        return fs.existsSync(dll) ? dll : null;
    }
    let names;
    try {
        names = fs.readdirSync(dir).filter((n) => /^libllama-server-impl\.so(\.\d+)*$/.test(n));
    } catch (err) {
        return null;
    }
    names.sort((a, b) => b.length - a.length);
    return names.length ? path.join(dir, names[0]) : null;
}

// Run llama-server in the payload dir and capture stdout+stderr: the version banner and the
// device list print on stderr, the help on stdout, so callers must not pick one channel. Only
// ever called for the host's own payload platform (hostPlatformKey).
function captureRun(dir, args, platformKey) {
    const env = Object.assign({}, process.env);
    if (platformKey !== "win-x64") env.LD_LIBRARY_PATH = dir; // a Windows payload's DLLs sit beside its exe
    const res = childProcess.spawnSync(path.join(dir, serverBinary(platformKey)), args,
        { cwd: dir, env, encoding: "utf8" });
    return (res.stdout || "") + (res.stderr || "");
}

// The build the release serves TODAY for this tag, when the remote publishes that (the
// Unsloth prebuilt manifest). Null when it cannot be read.
async function releaseBuildCommit(remote, tag, release) {
    if (remote !== "unsloth") return null;
    try {
        const asset = PackPlan.pickAsset(release.assets, "llama-prebuilt-manifest.json");
        const text = await fetchText(asset.browser_download_url);
        const commit = (JSON.parse(text) || {}).source_commit;
        return commit ? String(commit).slice(0, 12) : null;
    } catch (err) {
        return null;
    }
}

async function verify(copies, tag, packsOnly, remote, release) {
    // Unsloth replaces a release's binaries under the same tag, so what the release serves
    // today can be a different build from the one installed. That does not make the installed
    // payload wrong, but a pack cut now would not match it, and the next full update moves to
    // the new build - both worth knowing before either happens.
    if (!packsOnly) {
        const served = await releaseBuildCommit(remote, tag, release);
        for (const dir of [copies.win, copies.linux]) {
            const fp = path.join(dir, "runtime", tag, "manifest.json");
            if (!fs.existsSync(fp)) continue;
            const installedCommit = (JSON.parse(fs.readFileSync(fp, "utf8")) || {}).commit;
            if (served && installedCommit && served !== installedCommit) {
                log("verify", `${path.basename(dir)}: the release ${tag} now serves build ${served}; the installed ` +
                    `payload is build ${installedCommit} (its assets were replaced after the payload was cut).`);
            }
        }
        if (served) log("verify", `release ${tag} currently serves build ${served}`);
    }
    // The payload of the host's own operating system is run; the other one is read as strings.
    const host = hostPlatformKey();
    for (const [platformKey, appRoot] of [["win-x64", copies.win], ["linux-x64", copies.linux]]) {
        if (packsOnly) continue;
        const runnable = platformKey === host;
        const dir = path.join(appRoot, "runtime", tag, platformKey);
        const manifest = JSON.parse(fs.readFileSync(path.join(appRoot, "runtime", tag, "manifest.json"), "utf8"));
        const files = manifest.platforms[platformKey].files;
        const bad = [];
        for (const name of Object.keys(files)) {
            const fp = path.join(dir, name);
            let ok = false;
            try {
                const st = fs.lstatSync(fp);
                const target = st.isSymbolicLink() ? fs.realpathSync(fp) : fp;
                ok = crypto.createHash("sha256").update(fs.readFileSync(target)).digest("hex") === files[name];
            } catch (err) { ok = false; }
            if (!ok) bad.push(name);
        }
        if (bad.length) throw new Error(`${platformKey}: checksum mismatch for ${bad.join(", ")}`);
        log(platformKey, `${Object.keys(files).length} files hash-verified`);

        // Flag surface of the new build: a renamed/removed flag kills every start at argv
        // parse, so it is measured here. A flag the build lacks is no longer fatal by itself -
        // the app filters such flags out of the argv (lib/Capabilities.js) and the setting
        // survives - but the cut must not hide the fact, and the shipped unsloth line is held
        // to its full flag list so a silent fork regression cannot reach a release.
        const supported = [];
        const missing = [];
        let capSource;
        if (runnable) {
            const help = captureRun(dir, ["--help"], platformKey);
            // The help lists aliases mid-line ("-lv, --verbosity, --log-verbosity N"), so a
            // plain substring is the honest test: a renamed or removed flag disappears
            // entirely, which is exactly what this check exists to catch.
            capSource = "llama-server --help";
            for (const f of MODEL_ARGS_FLAGS) (help.includes(f) ? supported : missing).push(f);
        } else {
            // This payload cannot run here; its option names live in its libraries, as strings.
            // The common library held them until the server was restructured (measured on
            // b13559: the names moved into libllama-server-impl), so scan both and a flag
            // counts when either library holds it.
            const libFiles = [commonLibraryFile(dir, platformKey), serverImplLibrary(dir, platformKey)].filter(Boolean);
            if (!libFiles.length) throw new Error(`${platformKey}: no common or server-impl library found in ${dir}`);
            const libs = libFiles.map((f) => fs.readFileSync(f));
            capSource = libFiles.length > 1 ? "library scan" : "common library scan";
            // Boundary-checked like the app's own fallback scan (lib/Capabilities.js): the stem
            // must be preceded by a NUL, a dash or an underscore (start of the C string, or the
            // "--kv-resident" option-table form the b13559-era builds store the names in) and
            // followed by a NUL. A plain substring would let short names ("-m", "-c") match
            // inside unrelated words and wrongly record a flag the build lacks as supported -
            // and a wrongly supported flag is the one direction that kills starts. Both C-string
            // spellings are accepted (identifiers use underscores, help text dashes).
            const stemInLib = (lib, stem) => {
                const needle = Buffer.from(stem, "ascii");
                let at = lib.indexOf(needle);
                while (at !== -1) {
                    const before = at > 0 ? lib[at - 1] : 0;
                    const after = at + needle.length < lib.length ? lib[at + needle.length] : 0;
                    if ((before === 0 || before === 0x2d || before === 0x5f) && after === 0) return true;
                    at = lib.indexOf(needle, at + 1);
                }
                return false;
            };
            for (const f of MODEL_ARGS_FLAGS) {
                const stem = f.replace(/^-+/, "");
                const known = libs.some((lib) =>
                    stemInLib(lib, stem) || stemInLib(lib, stem.replace(/-/g, "_")));
                (known ? supported : missing).push(f);
            }
        }
        // What the previously installed build knew, so the report can say which flags this
        // build DROPS that the old one had (disabled on the new build, setting preserved).
        let previouslyMissing = null;
        const runtimeRoot = path.join(appRoot, "runtime");
        let prevTag = null;
        try {
            const prevs = fs.readdirSync(runtimeRoot)
                .filter((n) => /^b\d+(?:-mix-[a-f0-9]+)?$/.test(n) && n !== tag)
                .sort((a, b) => (parseInt((b.match(/^b(\d+)/) || [0, 0])[1], 10) || 0) - (parseInt((a.match(/^b(\d+)/) || [0, 0])[1], 10) || 0));
            if (prevs.length) {
                prevTag = prevs[0];
                const prevCaps = JSON.parse(fs.readFileSync(path.join(runtimeRoot, prevTag, "capabilities.json"), "utf8"));
                const prevKnown = ((prevCaps.platforms || {})[platformKey] || {}).flags || prevCaps.flags || [];
                previouslyMissing = MODEL_ARGS_FLAGS.filter((f) => prevKnown.indexOf(f) === -1);
            }
        } catch (err) { prevTag = null; previouslyMissing = null; }
        if (missing.length) {
            const retiredInBoth = previouslyMissing
                ? missing.filter((f) => previouslyMissing.indexOf(f) !== -1) : [];
            const newlyMissing = previouslyMissing
                ? missing.filter((f) => previouslyMissing.indexOf(f) === -1) : missing;
            for (const f of retiredInBoth) {
                log(platformKey, `RETIRED IN BOTH builds: ${f} is unknown to ${tag} AND to the previous build ${prevTag}. ` +
                    `This option now qualifies for REMOVAL from SLR Translator (options UI, profiles, docs) per the ` +
                    `retirement rule in dev/docs/runtime-update.md.`);
            }
            for (const f of newlyMissing) {
                log(platformKey, `disabled on this build: ${f} is unknown to ${tag}` +
                    (prevTag ? ` (the previous build ${prevTag} had it)` : "") +
                    ` - the app keeps the setting and drops the argument.`);
            }
            if (remote === "unsloth") {
                throw new Error(`${platformKey}: the shipped unsloth build does not know these ModelArgs flags: ${missing.join(", ")}. ` +
                    `A mix release is expected to know all of them; if a flag really moved upstream, acknowledge it in ` +
                    `dev/docs/runtime-update.md and cut with --remote ggml, or update lib/Capabilities.js if ModelArgs changed.`);
            }
            log(platformKey, `WARNING: ${missing.length} of ${MODEL_ARGS_FLAGS.length} ModelArgs flags unknown to this build - ` +
                `they will be disabled (setting kept, argument dropped) on ${tag}.`);
        } else {
            log(platformKey, `all ${MODEL_ARGS_FLAGS.length} ModelArgs flags known to the new build`);
        }

        // Record the measured flag surface in the payload. The app reads this file FIRST when
        // it resolves the capability set for the active build (before probing --help or the
        // common library), so the installed runtime knows exactly what this cut supported.
        const capsFile = path.join(appRoot, "runtime", tag, "capabilities.json");
        let caps = {};
        try { caps = JSON.parse(fs.readFileSync(capsFile, "utf8")) || {}; } catch (err) { caps = {}; }
        caps.version = tag;
        caps.remote = remote;
        caps.commit = manifest.commit || null;
        caps.generatedAt = new Date().toISOString();
        caps.flagSource = capSource;
        caps.platforms = caps.platforms || {};
        caps.platforms[platformKey] = { source: capSource, flags: supported };
        fs.writeFileSync(capsFile, JSON.stringify(caps, null, 2) + "\n", "utf8");
        log(platformKey, `capability set recorded (${supported.length}/${MODEL_ARGS_FLAGS.length} flags)`);

        if (runnable) {
            const version = captureRun(dir, ["--version"], platformKey);
            // A mix tag (bNNNNN-mix-<sha>) never appears verbatim in the banner; the build
            // number it is cut from does, on both remotes.
            const buildNo = (tag.match(/^b(\d+)/) || [])[1];
            if (!buildNo || !version.includes(buildNo)) throw new Error(`${platformKey}: --version does not report build ${buildNo}: ${version.trim()}`);
            const devices = captureRun(dir, ["--list-devices"], platformKey);
            if (!/^.+:\s+.+\(\d+ MiB, \d+ MiB free\)/m.test(devices.replace("Available devices:\n", ""))) {
                throw new Error(`${platformKey}: --list-devices output no longer matches the Backend parser:\n${devices}`);
            }
            log(platformKey, `--version ok (${version.split("\n")[0].trim()}), --list-devices format ok`);
        } else if (platformKey === "linux-x64") {
            // A filesystem that cannot store the executable bit (Windows) leaves the Linux payload's
            // programs unrunnable. Nothing can be done about it here, so it is said loudly instead.
            if (!(fs.statSync(path.join(dir, serverBinary(platformKey))).mode & 0o111)) {
                log(platformKey, "WARNING: llama-server carries no executable bit - this payload was cut on a host that cannot " +
                    "store it. Restore the bits on Linux before packing the Linux release archive: re-run the updater there, " +
                    "or extract the release's linux tarball over this folder with tar.");
            }
        }
    }
}

function pruneOld(copies, tag) {
    for (const dir of [copies.win, copies.linux]) {
        const runtimeRoot = path.join(dir, "runtime");
        for (const name of fs.readdirSync(runtimeRoot)) {
            if (/^b\d+(?:-mix-[a-f0-9]+)?$/.test(name) && name !== tag) {
                fs.rmSync(path.join(runtimeRoot, name), { recursive: true, force: true });
                log("prune", `${path.basename(dir)}/runtime/${name}`);
            }
        }
    }
}

if (require.main === module) {
    main().catch((err) => { console.error(`[update] FAILED: ${err.message}`); process.exit(1); });
}

// Exported so tooling can regenerate or verify a pack's INSTALL.txt (the archive patching
// step) without running the whole updater, and so the host-dependent lookups can be tested.
module.exports = {
    installText, MODEL_ARGS_FLAGS,
    hostPlatformKey, serverBinary, commonLibrary, commonLibraryFile, serverImplLibrary, executableName, python, bundledSevenZip,
    cudaTool, cudaToolsDir, findOnPath, kernelCache, sevenZip,
};
