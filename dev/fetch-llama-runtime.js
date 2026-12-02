"use strict";
// Release-time helper. Downloads the pinned llama.cpp prebuilt assets, trims them to the
// server + backend libraries, hashes what it keeps, and writes <engine dir>/<tag>/<platform>/
// plus <engine dir>/<tag>/manifest.json. Run manually; it is not part of the app.
//
// Usage: node dev/fetch-llama-runtime.js --tag b10964 --commit <sha> --platform linux|win
//          [--backend cpu|vulkan|cuda|rocm] [--pack]
//          [--vcruntime-dir <dir>] [--out <app root>] [--dir <name>]
//
// Without --backend the base payload is installed: CPU and Vulkan, plus manifest.json.
// With --backend and --pack, an optional drop-in pack is installed instead: only that
// backend's own libraries are added to the existing payload (files already present are left
// alone) and a descriptor is written to <engine dir>/<tag>/packs/<backend>.json, which the app
// merges at start-up. --pack requires the base payload to be installed first.
// --vcruntime-dir points at the directory holding the app-local MSVC runtime DLLs
// (vcruntime140.dll, vcruntime140_1.dll, msvcp140.dll); it is required for a Windows base
// install and unused for Linux and for packs.
const fs = require("fs");
const os = require("os");
const path = require("path");
const https = require("https");
const crypto = require("crypto");
const childProcess = require("child_process");
const PackPlan = require("../www/core/llmRuntime/lib/PackPlan");

function arg(name, fallback) {
    const i = process.argv.indexOf(`--${name}`);
    if (i === -1) return fallback;
    return process.argv[i + 1];
}

// The engine directory the app resolves from localConfig.llama, overridable with --dir. A
// missing or unparsable package.json falls back to the shipped "runtime".
function resolveDirName(appRoot) {
    const override = arg("dir");
    if (override) return override;
    try {
        const manifest = JSON.parse(fs.readFileSync(path.join(appRoot, "package.json"), "utf8"));
        const config = (manifest && manifest.localConfig) || {};
        if (typeof config.llama === "string" && config.llama) return config.llama;
    } catch (err) { /* fall back to the shipped default */ }
    return "runtime";
}

function download(url, dest) {
    return new Promise((resolve, reject) => {
        const file = fs.createWriteStream(dest);
        https.get(url, { headers: { "user-agent": "slr-runtime-fetch" } }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                file.close();
                return download(res.headers.location, dest).then(resolve, reject);
            }
            if (res.statusCode !== 200) {
                file.close();
                return reject(new Error(`Download failed ${res.statusCode}: ${url}`));
            }
            res.pipe(file);
            file.on("finish", () => file.close(resolve));
        }).on("error", reject);
    });
}

function fetchJson(url) {
    return new Promise((resolve, reject) => {
        https.get(url, { headers: { "user-agent": "slr-runtime-fetch" } }, (res) => {
            let body = "";
            res.on("data", (d) => { body += d; });
            res.on("end", () => resolve(JSON.parse(body)));
        }).on("error", reject);
    });
}

function extract(archive, dest) {
    // tar does not create the destination directory the way 7za's -o switch does; without
    // this it fails on every fresh temp dir and the 7za fallback below quietly mangles the
    // symlinks (that is exactly how a broken payload got cut once).
    fs.mkdirSync(dest, { recursive: true });
    // Linux tarballs must be extracted with tar when it is available: 7za (16.02 at least)
    // turns tar symlinks into tiny regular files containing the link path and drops the
    // executable bit, which leaves a payload whose .so.0 names are broken stubs (measured on
    // the dev pod; the loader then fails with "file too short"). tar preserves both.
    if (/\.(tar\.gz|tgz)$/i.test(archive)) {
        try {
            childProcess.execFileSync("tar", ["--version"], { stdio: "ignore" });
            childProcess.execFileSync("tar", ["xzf", archive, "-C", dest], { stdio: "inherit" });
            return;
        } catch (err) {
            if (!process.env.SLR_7ZA && childProcess.spawnSync("7za", ["--help"]).status !== 0) {
                throw new Error(`Extracting ${archive} needs tar or 7za; neither is available`);
            }
            // fall through to 7za, and post-process the symlink stubs it leaves behind.
        }
    }
    const sevenZip = process.env.SLR_7ZA || "7za";
    childProcess.execFileSync(sevenZip, ["x", archive, `-o${dest}`, "-y"], { stdio: "inherit" });
    // 7-Zip treats .gz as a single-file compressor, so a .tar.gz only yields the inner .tar on
    // the first pass. The second pass is what actually produces the files; without it a Linux
    // payload or pack silently ends up empty (the only entry found is the .tar itself, which
    // matches nothing we keep).
    if (/\.(tar\.gz|tgz)$/i.test(archive)) {
        const innerName = path.basename(archive).replace(/\.tgz$/i, ".tar").replace(/\.gz$/i, "");
        const inner = path.join(dest, innerName);
        if (!fs.existsSync(inner)) {
            throw new Error(`Expected ${innerName} inside ${archive} after the first extraction pass`);
        }
        childProcess.execFileSync(sevenZip, ["x", inner, `-o${dest}`, "-y"], { stdio: "inherit" });
        fs.rmSync(inner, { force: true });
    }
}

// Archives are not laid out uniformly: the Windows zips are flat, while the Linux
// tarballs nest everything under a top-level directory. Walk the extracted tree so
// both shapes are found.
function walkFiles(dir) {
    const found = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fp = path.join(dir, entry.name);
        if (entry.isDirectory()) found.push(...walkFiles(fp));
        else found.push(fp);
    }
    return found;
}

// What a kept entry is: { target } for a symbolic link (the link's own text), { file } for
// anything else. An extractor that cannot make symlinks leaves a tiny regular file holding the
// link's target path in the link's place; such a stub is read as the link it stands for when
// its whole text is the name of an existing, larger sibling.
function entryKind(src) {
    const st = fs.lstatSync(src);
    if (st.isSymbolicLink()) return { target: fs.readlinkSync(src) };
    if (st.isFile() && st.size > 0 && st.size <= 1024) {
        let text = "";
        try { text = fs.readFileSync(src, "utf8").trim(); } catch (err) { text = ""; }
        if (text && !/[\r\n\0]/.test(text) && path.basename(text) === text) {
            let bigger = false;
            try { bigger = fs.statSync(path.join(path.dirname(src), text)).size > st.size; } catch (err) { bigger = false; }
            if (bigger) return { target: text };
        }
    }
    return { file: src };
}

// Copy a kept entry into the payload. Symlinked shared libraries (lib*.so -> lib*.so.0 ->
// lib*.so.0.x.y) are recreated as symlinks so the SONAME the loader needs stays present; the
// manifest hash is always taken from the resolved file contents. Where a link cannot be made
// (a filesystem or privilege that refuses: Windows without Developer Mode), the target's bytes
// are put under the link's name instead - the loader finds the same bytes, only the link-ness
// is lost. The executable bit is copied from the source, because a payload cut on a filesystem
// (or via an extractor) that dropped it would ship a llama-server the app cannot spawn.
function storeEntry(src, target, hashes) {
    const kind = entryKind(src);
    const name = path.basename(src);
    const dst = path.join(target, name);
    const content = kind.target ? path.resolve(path.dirname(src), kind.target) : src;
    const mode = fs.statSync(content).mode & 0o777;
    fs.rmSync(dst, { force: true });
    if (kind.target) {
        try {
            fs.symlinkSync(kind.target, dst);
        } catch (err) {
            fs.copyFileSync(content, dst);
        }
    } else {
        fs.copyFileSync(src, dst);
        if (mode & 0o111) fs.chmodSync(dst, mode);
    }
    hashes[name] = crypto.createHash("sha256").update(fs.readFileSync(content)).digest("hex");
}

// Download and extract every archive a backend needs into one directory. CUDA on Windows is
// split across two archives (the backend build plus the CUDA runtime), so a backend is not
// necessarily a single download. For the unsloth remote the cudart companion still comes from
// ggml-org (pure NVIDIA runtime libraries, llama.cpp-agnostic): the release JSON and the tag
// in the archive name are the UPSTREAM ones in that case.
async function fetchBackendArchives({ tag, platformKey, backend, release, tmp, remote, upstreamTag, ggmlRelease, gfx, sub }) {
    const spec = PackPlan.backendAsset(platformKey, backend, remote);   // throws for unsupported combos
    const out = path.join(tmp, backend + (gfx ? "-gfx" + gfx : ""));
    const archives = [];
    const primary = { name: PackPlan.assetName(tag, platformKey, backend, remote, gfx, sub), release: release };
    archives.push(primary);
    if (spec.cudart && (remote || "ggml") === "ggml") {
        archives.push({ name: PackPlan.cudartAssetName(platformKey, backend, tag), release: release });
    } else if (spec.cudart) {
        if (!ggmlRelease) throw new Error("unsloth CUDA needs --upstream-tag to fetch the ggml-org cudart companion");
        archives.push({ name: PackPlan.cudartAssetName(platformKey, backend, upstreamTag), release: ggmlRelease });
    }
    for (const item of archives) {
        const asset = PackPlan.pickAsset(item.release.assets, item.name);
        const archive = path.join(tmp, item.name);
        await download(asset.browser_download_url, archive);
        extract(archive, out);
    }
    return out;
}

// The Unsloth releases publish llama-prebuilt-manifest.json alongside the binaries: the exact
// source commit, the upstream build the mix is based on, and the pin list (merged_prs) the
// binaries carry. That is the provenance the payload manifest records.
async function fetchUnslothManifest(release, tmp) {
    const asset = PackPlan.pickAsset(release.assets, "llama-prebuilt-manifest.json");
    const dest = path.join(tmp, "llama-prebuilt-manifest.json");
    await download(asset.browser_download_url, dest);
    return JSON.parse(fs.readFileSync(dest, "utf8"));
}

async function main() {
    const tag = arg("tag");
    const commit = arg("commit", "unknown");
    const platform = arg("platform");
    const backendArg = arg("backend");
    const remote = arg("remote", "unsloth");
    const gfx = arg("gfx");
    const sub = arg("profile");
    const upstreamTag = arg("upstream-tag");
    const pack = process.argv.includes("--pack");
    const appRoot = path.resolve(arg("out", path.join(__dirname, "..")));
    if (!tag || !platform) throw new Error("Usage: --tag <tag> --platform linux|win [--backend cpu|vulkan|cuda|rocm] [--pack] [--commit <sha>] [--remote ggml|unsloth] [--gfx <id>] [--profile <name>] [--upstream-tag <bNNNNN>] [--vcruntime-dir <dir>] [--out <app root>] [--dir <name>]");
    if (pack && ["cuda", "rocm"].indexOf(backendArg) === -1) {
        throw new Error("--pack needs --backend cuda or --backend rocm");
    }

    const platformKey = platform === "win" ? "win-x64" : "linux-x64";
    const repo = PackPlan.remoteRepo(remote);
    const release = await fetchJson(`https://api.github.com/repos/${repo}/releases/tags/${tag}`);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "llama-fetch-"));
    // Unsloth provenance (exact source commit, upstream base tag, pin list) plus the ggml
    // release JSON their cudart companion archive is cut from.
    let unslothManifest = null;
    let ggmlRelease = null;
    let effectiveUpstreamTag = upstreamTag;
    if (remote === "unsloth") {
        unslothManifest = await fetchUnslothManifest(release, tmp);
        if (!effectiveUpstreamTag && unslothManifest.upstream_tag) effectiveUpstreamTag = unslothManifest.upstream_tag;
    }
    if (remote === "unsloth" && PackPlan.backendAsset(platformKey, backendArg || "cpu", remote).cudart && effectiveUpstreamTag) {
        ggmlRelease = await fetchJson(`https://api.github.com/repos/ggml-org/llama.cpp/releases/tags/${effectiveUpstreamTag}`);
    }
    // For unsloth the prebuilt manifest's source_commit describes the binaries (the git tag
    // alone does not - the pins are applied in CI); for ggml the caller's --commit stands.
    const effectiveCommit = (remote === "unsloth" && unslothManifest && unslothManifest.source_commit)
        ? unslothManifest.source_commit.slice(0, 12)
        : commit;
    const dirName = resolveDirName(appRoot);
    const target = path.join(appRoot, dirName, tag, platformKey);
    const manifestPath = path.join(appRoot, dirName, tag, "manifest.json");

    if (pack) {
        // Additive install: the base payload already owns the shared libraries, so only the
        // backend's own new files are copied and everything already present is left as it is.
        if (!fs.existsSync(manifestPath)) {
            throw new Error(`Install the base payload first: ${manifestPath} not found`);
        }
        const base = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
        const known = (base.platforms && base.platforms[platformKey] && base.platforms[platformKey].files) || {};
        const out = await fetchBackendArchives({ tag, platformKey, backend: backendArg, release, tmp, remote, upstreamTag: effectiveUpstreamTag, ggmlRelease, gfx, sub });
        const files = {};
        let skipped = 0;
        for (const src of walkFiles(out)) {
            const baseName = path.basename(src);
            if (!PackPlan.shouldKeep(baseName, platformKey, backendArg)) continue;
            if (known[baseName]) { skipped++; continue; }
            storeEntry(src, target, files);
        }
        const packsDir = path.join(appRoot, dirName, tag, "packs");
        fs.mkdirSync(packsDir, { recursive: true });
        const descriptorFile = backendArg + (gfx ? "-gfx" + gfx : "") + ".json";
        fs.writeFileSync(
            path.join(packsDir, descriptorFile),
            JSON.stringify(PackPlan.buildPackDescriptor({ backend: backendArg, platformKey, tag, commit: effectiveCommit, files }), null, 2)
        );
        console.log(`Wrote ${backendArg}${gfx ? " gfx" + gfx : ""} pack: ${Object.keys(files).length} new file(s), ${skipped} already present`);
        fs.rmSync(tmp, { recursive: true, force: true });
        return;
    }

    const backends = backendArg ? [backendArg] : ["cpu", "vulkan"];
    fs.mkdirSync(target, { recursive: true });
    const hashes = {};
    for (const backend of backends) {
        const out = await fetchBackendArchives({ tag, platformKey, backend, release, tmp, remote, upstreamTag: effectiveUpstreamTag, ggmlRelease, gfx });
        for (const src of walkFiles(out)) {
            if (!PackPlan.shouldKeep(path.basename(src), platformKey, backend)) continue;
            storeEntry(src, target, hashes);
        }
    }

    for (const extra of PackPlan.planExtraFiles({ platformKey, vcruntimeDir: arg("vcruntime-dir"), fs, path })) {
        fs.copyFileSync(extra.source, path.join(target, extra.name));
        hashes[extra.name] = crypto.createHash("sha256").update(fs.readFileSync(extra.source)).digest("hex");
    }

    const manifestExtra = remote === "unsloth" ? {
        source: "unslothai/llama.cpp",
        upstreamTag: effectiveUpstreamTag,
        pins: ((unslothManifest && unslothManifest.merged_prs) || []).map(function (pr) {
            return pr.repo + "#" + pr.number + " " + pr.title;
        })
    } : undefined;
    fs.writeFileSync(
        manifestPath,
        JSON.stringify(PackPlan.buildManifest({ tag, commit: effectiveCommit, platformKey, backends, hashes, extra: manifestExtra }), null, 2)
    );
    console.log(`Wrote ${target} with ${Object.keys(hashes).length} files`);
    // The staging tree (downloaded archives + extraction) is throwaway; without this every
    // update run leaks its multi-GB payload into the temp directory.
    fs.rmSync(tmp, { recursive: true, force: true });
}

if (require.main === module) {
    main().catch((err) => { console.error(err); process.exit(1); });
}

// Exported so the payload's file handling can be tested without downloading anything.
module.exports = { storeEntry, entryKind };
