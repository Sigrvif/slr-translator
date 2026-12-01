"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const Payload = require("../lib/Payload");

function tmpRoot() {
    return fs.mkdtempSync(path.join(os.tmpdir(), "llmruntime-"));
}

function writePayload(root, version, platformKey, files, dirName) {
    const runtimeDir = path.join(root, dirName || "runtime", version);
    const dir = path.join(runtimeDir, platformKey);
    fs.mkdirSync(dir, { recursive: true });
    const manifest = { version, commit: "testcommit", platforms: {} };
    manifest.platforms[platformKey] = { backends: ["cpu", "vulkan"], files: {} };
    for (const [name, content] of Object.entries(files)) {
        fs.writeFileSync(path.join(dir, name), content);
        manifest.platforms[platformKey].files[name] =
            crypto.createHash("sha256").update(content).digest("hex");
    }
    fs.writeFileSync(
        path.join(runtimeDir, "manifest.json"),
        JSON.stringify(manifest, null, 2)
    );
    return manifest;
}

test("platformDir maps supported platforms and rejects others", () => {
    assert.strictEqual(Payload.platformDir("win32", "x64"), "win-x64");
    assert.strictEqual(Payload.platformDir("linux", "x64"), "linux-x64");
    assert.throws(() => Payload.platformDir("darwin", "arm64"), /Unsupported platform/);
    assert.throws(() => Payload.platformDir("linux", "arm64"), /Unsupported arch/);
});

test("serverBinaryName differs on Windows", () => {
    assert.strictEqual(Payload.serverBinaryName("win32"), "llama-server.exe");
    assert.strictEqual(Payload.serverBinaryName("linux"), "llama-server");
});

test("resolvePayload reads and validates the pinned manifest", () => {
    const root = tmpRoot();
    writePayload(root, "b10964", "linux-x64", { "llama-server": "bin" });
    const resolved = Payload.resolvePayload({
        rootDir: root, version: "b10964", platform: "linux", arch: "x64", fs
    });
    assert.strictEqual(resolved.dir, path.join(root, "runtime", "b10964", "linux-x64"));
    assert.strictEqual(resolved.serverBinary, path.join(resolved.dir, "llama-server"));
    assert.deepStrictEqual(resolved.manifest.platforms["linux-x64"].backends, ["cpu", "vulkan"]);
});

test("resolvePayload reads a custom runtime directory name", () => {
    const root = tmpRoot();
    writePayload(root, "b10964", "linux-x64", { "llama-server": "bin" }, "runtime");
    const resolved = Payload.resolvePayload({
        rootDir: root, version: "b10964", platform: "linux", arch: "x64", fs, dirName: "runtime"
    });
    assert.strictEqual(resolved.root, path.join(root, "runtime", "b10964"));
    assert.strictEqual(resolved.dir, path.join(root, "runtime", "b10964", "linux-x64"));
    assert.strictEqual(resolved.serverBinary, path.join(resolved.dir, "llama-server"));
    assert.strictEqual(Payload.runtimeRoot(root, "b10964", "runtime"), path.join(root, "runtime", "b10964"));
    assert.strictEqual(Payload.runtimeRoot(root, "b10964"), path.join(root, "runtime", "b10964"));
});

test("resolvePayload throws when the manifest is missing", () => {
    const root = tmpRoot();
    assert.throws(
        () => Payload.resolvePayload({
            rootDir: root, version: "b10964", platform: "linux", arch: "x64", fs
        }),
        /Runtime manifest not found/
    );
});

test("verifyPayload reports corrupted files", () => {
    const root = tmpRoot();
    const manifest = writePayload(root, "b10964", "linux-x64", {
        "llama-server": "good", "libggml-cpu.so": "good"
    });
    const dir = path.join(root, "runtime", "b10964", "linux-x64");
    fs.writeFileSync(path.join(dir, "llama-server"), "tampered");
    const bad = Payload.verifyPayload({ dir, manifest, platformKey: "linux-x64", fs, crypto });
    assert.deepStrictEqual(bad, ["llama-server"]);
});

// Write a pack descriptor (and optionally its library file) next to a payload.
function writePack(root, version, descriptor, libName, libContent) {
    const runtimeDir = path.join(root, "runtime", version);
    const dir = path.join(runtimeDir, descriptor.platformKey);
    if (libName !== undefined) fs.writeFileSync(path.join(dir, libName), libContent);
    const packsDir = path.join(runtimeDir, "packs");
    fs.mkdirSync(packsDir, { recursive: true });
    fs.writeFileSync(path.join(packsDir, descriptor.backend + ".json"), JSON.stringify(descriptor, null, 2));
}

test("resolvePayload merges an installed drop-in pack into the manifest", () => {
    const root = tmpRoot();
    writePayload(root, "b10964", "linux-x64", { "llama-server": "x", "libggml-cpu.so": "y" });
    const hash = crypto.createHash("sha256").update("cuda").digest("hex");
    writePack(root, "b10964", {
        backend: "cuda", platformKey: "linux-x64", version: "b10964",
        files: { "libggml-cuda.so": hash }
    }, "libggml-cuda.so", "cuda");

    const payload = Payload.resolvePayload({
        rootDir: root, version: "b10964", platform: "linux", arch: "x64", fs
    });
    assert.deepStrictEqual(payload.manifest.platforms["linux-x64"].backends, ["cpu", "vulkan", "cuda"]);
    assert.strictEqual(payload.manifest.platforms["linux-x64"].files["libggml-cuda.so"], hash);
    assert.deepStrictEqual(payload.packs.backends, ["cuda"]);
    // The pack's file is verified alongside the base payload.
    const bad = Payload.verifyPayload({
        dir: payload.dir, manifest: payload.manifest, platformKey: "linux-x64", fs, crypto
    });
    assert.deepStrictEqual(bad, []);
});

test("resolvePayload ignores a pack for another platform or a broken descriptor", () => {
    const root = tmpRoot();
    writePayload(root, "b10964", "linux-x64", { "llama-server": "x" });
    writePack(root, "b10964", { backend: "cuda", platformKey: "win-x64", files: { "ggml-cuda.dll": "h" } });
    writePack(root, "b10964", { backend: "rocm", platformKey: "linux-x64", files: "not-an-object" });
    const packsDir = path.join(root, "runtime", "b10964", "packs");
    fs.writeFileSync(path.join(packsDir, "broken.json"), "{ not json");

    const payload = Payload.resolvePayload({
        rootDir: root, version: "b10964", platform: "linux", arch: "x64", fs
    });
    assert.deepStrictEqual(payload.manifest.platforms["linux-x64"].backends, ["cpu", "vulkan"]);
    assert.deepStrictEqual(payload.packs.backends, []);
});

test("readPacks does not duplicate a backend that is already in the base manifest", () => {
    const root = tmpRoot();
    writePayload(root, "b10964", "linux-x64", { "llama-server": "x" });
    writePack(root, "b10964", {
        backend: "vulkan", platformKey: "linux-x64", files: { "libggml-vulkan.so": "h" }
    });
    const payload = Payload.resolvePayload({
        rootDir: root, version: "b10964", platform: "linux", arch: "x64", fs
    });
    assert.deepStrictEqual(payload.manifest.platforms["linux-x64"].backends, ["cpu", "vulkan"]);
});

// ROCm packs ship one per graphics family under <backend>-gfx<family>.json, and every family
// builds its own ggml-hip under the SAME file name. These tests pin how two such descriptors
// are reconciled: by the bytes on disk, never by directory order.
function writeNamedPack(root, version, descriptorName, descriptor) {
    const packsDir = path.join(root, "runtime", version, "packs");
    fs.mkdirSync(packsDir, { recursive: true });
    fs.writeFileSync(path.join(packsDir, descriptorName), JSON.stringify(descriptor, null, 2));
}
function sha256(content) {
    return crypto.createHash("sha256").update(content).digest("hex");
}

test("two packs claiming one file are settled by the installed bytes, in either directory order", () => {
    // Regression: a plain merge made the expected ggml-hip hash depend on readdir order. The
    // pack extracted last won on disk, the other descriptor's hash won in the manifest, and
    // the checksum failure refused to start the runtime.
    const cases = [
        // [descriptor names in readdir order, installed body]
        [["rocm-gfx110X.json", "rocm-gfx1151.json"], "family-1151"],   // ROCm 7 first, ROCm 6 extracted over it
        [["rocm-gfx1151.json", "rocm-gfx110X.json"], "family-1151"],
        [["rocm-gfx110X.json", "rocm-gfx1151.json"], "family-110X"]    // the other one extracted last
    ];
    for (const [names, installed] of cases) {
        const root = tmpRoot();
        writePayload(root, "b12631-mix-acc0843", "win-x64", { "llama-server.exe": "x" });
        const packs = {
            "rocm-gfx110X.json": { backend: "rocm", platformKey: "win-x64", files: {
                "ggml-hip.dll": sha256("family-110X"), "hipblas.dll": sha256("blas"), "amdhip64_7.dll": sha256("hip7") } },
            "rocm-gfx1151.json": { backend: "rocm", platformKey: "win-x64", files: {
                "ggml-hip.dll": sha256("family-1151"), "hipblas.dll": sha256("blas"), "amdhip64_6.dll": sha256("hip6") } }
        };
        for (const name of names) writeNamedPack(root, "b12631-mix-acc0843", name, packs[name]);
        // A real install has every listed file on disk; ggml-hip.dll holds whichever pack was
        // extracted last (the one that won the file on disk).
        const dir = path.join(root, "runtime", "b12631-mix-acc0843", "win-x64");
        const onDisk = { "ggml-hip.dll": installed, "hipblas.dll": "blas", "amdhip64_7.dll": "hip7", "amdhip64_6.dll": "hip6" };
        for (const f of Object.keys(onDisk)) fs.writeFileSync(path.join(dir, f), onDisk[f]);

        const resolved = Payload.resolvePayload({
            rootDir: root, version: "b12631-mix-acc0843", platform: "win32", arch: "x64", fs, crypto
        });
        // The expected hash is the installed file's, so verification passes and the start proceeds.
        assert.strictEqual(resolved.manifest.platforms["win-x64"].files["ggml-hip.dll"], sha256(installed),
            "order " + names.join(","));
        assert.deepStrictEqual(Payload.verifyPayload({
            dir: resolved.dir, manifest: resolved.manifest, platformKey: "win-x64", fs, crypto
        }), [], "order " + names.join(","));
        // A single backend is listed however many family packs are installed.
        assert.deepStrictEqual(resolved.manifest.platforms["win-x64"].backends, ["cpu", "vulkan", "rocm"]);
        // Only the contested file is reported: hipblas.dll is byte-identical in both and is not a conflict.
        // Claimants are always listed in directory order (readdirSync sorts), whichever order
        // the packs were extracted in; `kept` is the one whose bytes are installed.
        assert.deepStrictEqual(resolved.packs.conflicts, [{
            file: "ggml-hip.dll",
            descriptors: names.slice().sort(),
            kept: sha256(installed) === sha256("family-110X") ? "rocm-gfx110X.json" : "rocm-gfx1151.json"
        }], "order " + names.join(","));
        // Uncontested files from both descriptors are still merged - which is why the conflict
        // must be surfaced rather than merely tolerated.
        assert.ok(resolved.packs.files["amdhip64_7.dll"] && resolved.packs.files["amdhip64_6.dll"]);
    }
});

test("a single pack reports no conflicts, and a file the base already owns is not contested by packs alone", () => {
    const root = tmpRoot();
    writePayload(root, "b12631-mix-acc0843", "win-x64", { "llama-server.exe": "x" });
    writeNamedPack(root, "b12631-mix-acc0843", "rocm-gfx1151.json", {
        backend: "rocm", platformKey: "win-x64", files: { "ggml-hip.dll": sha256("family-1151") }
    });
    const resolved = Payload.resolvePayload({
        rootDir: root, version: "b12631-mix-acc0843", platform: "win32", arch: "x64", fs, crypto
    });
    assert.deepStrictEqual(resolved.packs.conflicts, []);
});

test("nested descriptor keys (a pack's kernel data) are verified like flat ones", () => {
    // The self-contained Windows 10 ROCm packs list their rocblas/hipblaslt kernel files under
    // nested keys; verifyPayload resolves every key against the platform dir.
    const root = tmpRoot();
    writePayload(root, "b12631-mix-acc0843", "win-x64", { "llama-server.exe": "x" });
    const dir = path.join(root, "runtime", "b12631-mix-acc0843", "win-x64");
    fs.mkdirSync(path.join(dir, "rocblas", "library"), { recursive: true });
    fs.writeFileSync(path.join(dir, "rocblas", "library", "TensileLibrary.dat"), "kernels");
    writeNamedPack(root, "b12631-mix-acc0843", "rocm-gfx1151.json", {
        backend: "rocm", platformKey: "win-x64",
        files: { "rocblas/library/TensileLibrary.dat": sha256("kernels"), "ggml-hip.dll": sha256("hip") }
    });
    const resolved = Payload.resolvePayload({
        rootDir: root, version: "b12631-mix-acc0843", platform: "win32", arch: "x64", fs, crypto
    });
    assert.deepStrictEqual(Payload.verifyPayload({
        dir: resolved.dir, manifest: resolved.manifest, platformKey: "win-x64", fs, crypto
    }), ["ggml-hip.dll"]);   // listed in the descriptor but absent on disk
    fs.writeFileSync(path.join(dir, "ggml-hip.dll"), "hip");
    assert.deepStrictEqual(Payload.verifyPayload({
        dir: resolved.dir, manifest: resolved.manifest, platformKey: "win-x64", fs, crypto
    }), []);
});

test("without a crypto module a contested file keeps the first descriptor read (the old behaviour)", () => {
    const root = tmpRoot();
    writePayload(root, "b12631-mix-acc0843", "win-x64", { "llama-server.exe": "x" });
    fs.writeFileSync(path.join(root, "runtime", "b12631-mix-acc0843", "win-x64", "ggml-hip.dll"), "second");
    writeNamedPack(root, "b12631-mix-acc0843", "rocm-a.json", {
        backend: "rocm", platformKey: "win-x64", files: { "ggml-hip.dll": sha256("first") }
    });
    writeNamedPack(root, "b12631-mix-acc0843", "rocm-b.json", {
        backend: "rocm", platformKey: "win-x64", files: { "ggml-hip.dll": sha256("second") }
    });
    const resolved = Payload.resolvePayload({
        rootDir: root, version: "b12631-mix-acc0843", platform: "win32", arch: "x64", fs
    });
    assert.strictEqual(resolved.manifest.platforms["win-x64"].files["ggml-hip.dll"], sha256("first"));
    assert.deepStrictEqual(resolved.packs.conflicts, [{ file: "ggml-hip.dll", descriptors: ["rocm-a.json", "rocm-b.json"], kept: "rocm-a.json" }]);
});
