// www/core/llmRuntime/tests/Capabilities.test.js
//
// The capability set of the active runtime payload (lib/Capabilities.js): file, --help probe,
// common-library scan, and the ModelArgs filter contract. See that file for the design; the
// short version: a flag the build does not know is dropped from the argv, never from the
// stored settings, so switching between the unsloth mix line and a plain ggml-org upstream
// build never loses the user's values.
"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Capabilities = require("../lib/Capabilities");
const ModelArgs = require("../lib/ModelArgs");

function tmpDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), "caps-test-"));
}

// A representative entry that exercises every family of flags ModelArgs can emit, including
// the computed n-gram ones and both pair members.
function fullEntry() {
    return {
        id: "m", modelPath: "/models/m.gguf",
        extraShards: "/models/a.gguf,/models/b.gguf",
        loraPlain: "/lora/x.gguf", loraScaledList: "/lora/y.gguf:0.5",
        fitTarget: "2048", contextSize: 8192, kvTypeK: "q8_0", kvTypeV: "q8_0",
        kvResident: 1024, batchSize: 512, ubatchSize: 256, loadMode: "auto",
        chatTemplatePath: "/t.jinja", mmprojPath: "/mmproj.gguf", mmprojOffload: false,
        imageMinTokens: 4, imageMaxTokens: 1024,
        specDraftNMax: 3, specDraftNMin: 1, specDraftPMin: 0.5,
        specType: "ngram-map-k", ngramSizeM: 3, ngramSizeN: 8, ngramMinHits: 2,
        cpuMoe: true, cpuMoeLayers: 4, moeCacheMib: 512, nCpuFfn: 2, swaFull: true,
        splitMode: "layer", tensorSplit: "3,1", mainGpu: 0,
        overrideTensor: "exps=CPU", overrideKv: { "llama.expert_used_count": "int:4" },
        parallelSlots: 2
    };
}

function fullGlobals() {
    return {
        host: "127.0.0.1", port: 1234, device: "Vulkan0",
        fitCtxMin: 2048, fitUbatch: true, cpuHostBuffer: "auto",
        reasoning: "off", reasoningEffort: "default", reasoningBudget: null,
        flashAttn: "on", threads: 4, threadsBatch: 8,
        lazyMode: "auto", moeCacheCpuShare: 0.5,
        cpuMask: "ff", cpuRange: "0-7", cpuMaskBatch: "ffff", cpuRangeBatch: "0-15",
        cpuStrict: true, cpuPrio: 2, cpuPoll: 50,
        cacheRamMiB: 4096, cacheRamAuto: false, cacheReuseChunk: 256,
        cachePrompt: true, cacheIdleSlots: 2, ctxCheckpoints: 16, slotSavePath: "/slots",
        kvUnified: false, kvOffload: false
    };
}

test("variantOf separates the unsloth mix tags from plain upstream tags", () => {
    assert.strictEqual(Capabilities.variantOf("b13171-mix-b01aa90"), "unsloth");
    assert.strictEqual(Capabilities.variantOf("b13536"), "ggml");
    assert.strictEqual(Capabilities.variantOf("v1.2.3"), "ggml");
    assert.strictEqual(Capabilities.variantOf(""), "ggml");
    assert.strictEqual(Capabilities.variantOf(null), "ggml");
});

test("fromFile reads the updater's capability file and refuses a foreign tag", () => {
    const dir = tmpDir();
    try {
        const fsMock = require("fs");
        const root = path.join(dir, "runtime", "b13536");
        fsMock.mkdirSync(root, { recursive: true });
        const doc = {
            version: "b13536", remote: "ggml", commit: "abc123",
            platforms: { "linux-x64": { source: "llama-server --help", flags: ["-m", "--port"] } }
        };
        fsMock.writeFileSync(path.join(root, "capabilities.json"), JSON.stringify(doc));
        const caps = Capabilities.fromFile({ root: root, tag: "b13536", platformKey: "linux-x64", fs: fsMock });
        assert.ok(caps);
        assert.strictEqual(caps.remote, "ggml");
        assert.deepStrictEqual(caps.flags, ["-m", "--port"]);
        // A file written for another tag must not describe this payload.
        assert.strictEqual(Capabilities.fromFile({ root: root, tag: "b99999", platformKey: "linux-x64", fs: fsMock }), null);
        // A missing or corrupt file reads as null, never throws.
        assert.strictEqual(Capabilities.fromFile({ root: path.join(dir, "nope"), tag: "b13536", platformKey: "linux-x64", fs: fsMock }), null);
        fsMock.writeFileSync(path.join(root, "capabilities.json"), "{broken");
        assert.strictEqual(Capabilities.fromFile({ root: root, tag: "b13536", platformKey: "linux-x64", fs: fsMock }), null);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("fromHelp keeps only known flags the help text mentions", () => {
    const fakeChildProcess = {
        spawnSync: function () {
            return { stdout: "usage: llama-server -m, --alias, --port, --threads N, --fit-ubatch on|off\nmore text to pad the output past the sanity floor of sixty-four characters\n", stderr: "" };
        }
    };
    const caps = Capabilities.fromHelp({ dir: "/x", serverBinary: "llama-server", platformKey: "linux-x64", childProcess: fakeChildProcess });
    assert.ok(caps);
    assert.ok(caps.flags.indexOf("--fit-ubatch") !== -1);
    assert.ok(caps.flags.indexOf("--kv-resident") === -1);
    // A failed or empty run reads as null so the next source gets its turn.
    const dead = { spawnSync: function () { return { stdout: "", stderr: "" }; } };
    assert.strictEqual(Capabilities.fromHelp({ dir: "/x", serverBinary: "llama-server", platformKey: "linux-x64", childProcess: dead }), null);
    assert.strictEqual(Capabilities.fromHelp({ dir: "/x", serverBinary: "llama-server", platformKey: "linux-x64",
        childProcess: { spawnSync: function () { throw new Error("no exec"); } } }), null);
});

test("fromLibrary byte-scans the common library for dashless flag names", () => {
    const dir = tmpDir();
    try {
        // A fake libllama-common.so.1.2.3 carrying two flag names and nothing else.
        const lib = path.join(dir, "libllama-common.so.1.2.3");
        fs.writeFileSync(lib, Buffer.concat([
            Buffer.from("\0junk\0"),
            Buffer.from("fit_ubatch\0cpu_host_buffer\0more-bytes-to-make-the-file-nonempty\0")
        ]));
        const caps = Capabilities.fromLibrary({ dir: dir, platformKey: "linux-x64", fs: fs });
        assert.ok(caps);
        assert.deepStrictEqual(caps.flags, ["--fit-ubatch", "--cpu-host-buffer"]);
        // No library at all: null.
        assert.strictEqual(Capabilities.fromLibrary({ dir: tmpDir(), platformKey: "linux-x64", fs: fs }), null);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("resolveCapabilities prefers the file, then help, then the library scan; null when nothing", () => {
    const dir = tmpDir();
    try {
        const root = path.join(dir, "runtime", "b13536");
        const platformDir = path.join(root, "linux-x64");
        fs.mkdirSync(platformDir, { recursive: true });
        const manifest = { version: "b13536", commit: "abc", platforms: { "linux-x64": { backends: ["cpu"], files: {} } } };
        fs.writeFileSync(path.join(root, "manifest.json"), JSON.stringify(manifest));
        const payload = { root: root, dir: platformDir, manifest: manifest };
        // 1. The file wins when it matches the tag.
        fs.writeFileSync(path.join(root, "capabilities.json"), JSON.stringify({
            version: "b13536", platforms: { "linux-x64": { flags: ["-m"] } }
        }));
        let caps = Capabilities.resolveCapabilities({ payload: payload, platformKey: "linux-x64", fs: fs, childProcess: null, hostPlatform: "linux" });
        assert.deepStrictEqual(caps.flags, ["-m"]);
        assert.strictEqual(caps.source, "capabilities.json");
        // 2. Without a file, the host platform runs --help.
        fs.unlinkSync(path.join(root, "capabilities.json"));
        const fakeChild = { spawnSync: function () { return { stdout: "x".repeat(100) + " --kv-resident N --threads", stderr: "" }; } };
        caps = Capabilities.resolveCapabilities({ payload: payload, platformKey: "linux-x64", fs: fs, childProcess: fakeChild, hostPlatform: "linux" });
        assert.strictEqual(caps.source, "llama-server --help");
        assert.ok(caps.flags.indexOf("--kv-resident") !== -1);
        // A foreign platform is never run; it goes straight to the library scan.
        const foreign = Capabilities.resolveCapabilities({ payload: payload, platformKey: "win-x64", fs: fs, childProcess: fakeChild, hostPlatform: "linux" });
        assert.strictEqual(foreign, null); // no llama-common.dll in this fake dir
        // 3. Nothing at all: null (ModelArgs then filters nothing).
        const empty = Capabilities.resolveCapabilities({ payload: { root: path.join(dir, "gone"), dir: dir, manifest: manifest }, platformKey: "linux-x64", fs: fs, childProcess: null, hostPlatform: "linux" });
        assert.strictEqual(empty, null);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("unsupportedFlags lists KNOWN_FLAGS the active set lacks", () => {
    assert.deepStrictEqual(Capabilities.unsupportedFlags(null), []);
    assert.deepStrictEqual(Capabilities.unsupportedFlags({ flags: Capabilities.KNOWN_FLAGS }), []);
    const un = Capabilities.unsupportedFlags({ flags: ["-m", "--port"] });
    assert.ok(un.indexOf("--kv-resident") !== -1);
    assert.ok(un.indexOf("-m") === -1);
});

test("META: every flag literal in ModelArgs.js is in KNOWN_FLAGS", () => {
    // The filter can only keep flags it knows about; a flag ModelArgs emits but KNOWN_FLAGS
    // lacks would be silently dropped on every build. Parse the source and collect every
    // string literal that looks like a CLI flag.
    const src = fs.readFileSync(path.join(__dirname, "..", "lib", "ModelArgs.js"), "utf8");
    const literals = src.match(/"[^"]*"|'[^']*'/g) || [];
    const flags = [];
    for (const raw of literals) {
        const s = raw.slice(1, -1);
        if (/^-{1,2}[A-Za-z]/.test(s) && flags.indexOf(s) === -1) flags.push(s);
    }
    const known = {};
    for (const f of Capabilities.KNOWN_FLAGS) known[f] = true;
    const unknown = flags.filter((f) => !known[f]);
    assert.deepStrictEqual(unknown, [],
        "ModelArgs emits flags KNOWN_FLAGS does not list: " + unknown.join(", "));
});

test("META: building a full argv with the full capability set emits only known flags", () => {
    const caps = { flags: Capabilities.KNOWN_FLAGS.slice() };
    const args = ModelArgs.buildModelArgs(fullEntry(), fullGlobals(), caps);
    const known = {};
    for (const f of Capabilities.KNOWN_FLAGS) known[f] = true;
    const unknown = [];
    for (const a of args) {
        if (/^-{1,2}/.test(a) && !known[a]) unknown.push(a);
    }
    assert.deepStrictEqual(unknown, [], "argv contains flags outside KNOWN_FLAGS: " + unknown.join(", "));
});

test("ModelArgs drops an unsupported flag AND its value, keeps everything else", () => {
    const entry = fullEntry();
    const globals = fullGlobals();
    const full = ModelArgs.buildModelArgs(entry, globals, { flags: Capabilities.KNOWN_FLAGS.slice() });
    // Upstream lacks the fork's extras: drop them all and compare.
    const unsupported = ["--fit-ubatch", "--cpu-host-buffer", "--kv-resident", "--spec-draft-adaptive",
        "--spec-ngram-map-k-size-m", "--lazy-mode", "--moe-cache-cpu-share", "--cpu-mask",
        "--fit-ctx", "--shard"];
    const missing = [];
    for (const f of Capabilities.KNOWN_FLAGS) {
        if (unsupported.indexOf(f) !== -1) continue;
        missing.push(f);
    }
    const filtered = ModelArgs.buildModelArgs(entry, globals, { flags: missing });
    // None of the dropped flags (or their values) may survive...
    for (const a of filtered) {
        assert.ok(unsupported.indexOf(a) === -1, "unsupported flag survived the filter: " + a);
        assert.ok(a !== "/models/a.gguf,/models/b.gguf", "a dropped flag's value survived: " + a);
    }
    // ...and every other flag with an emitted counterpart in the full argv is still there.
    const keptSet = {};
    for (const a of filtered) if (/^-{1,2}/.test(a)) keptSet[a] = true;
    const fullSet = {};
    for (const a of full) if (/^-{1,2}/.test(a)) fullSet[a] = true;
    for (const f of Object.keys(fullSet)) {
        if (unsupported.indexOf(f) === -1) {
            assert.ok(keptSet[f], "supported flag was lost by the filter: " + f);
        }
    }
});

test("ModelArgs pair members are gated on the positive flag's name", () => {
    const globals = fullGlobals(); // kvUnified: false, kvOffload: false -> the --no- members
    // A build that knows --kv-unified emits the --no- form (the flag family exists).
    const withPair = ModelArgs.buildModelArgs({}, Object.assign({}, globals), { flags: ["--kv-unified", "--kv-offload", "-m"] });
    assert.ok(withPair.indexOf("--no-kv-unified") !== -1);
    assert.ok(withPair.indexOf("--no-kv-offload") !== -1);
    // A build that knows neither gets neither - not a bare unknown flag.
    const without = ModelArgs.buildModelArgs({}, Object.assign({}, globals), { flags: ["-m"] });
    assert.ok(without.indexOf("--no-kv-unified") === -1);
    assert.ok(without.indexOf("--kv-unified") === -1);
    assert.ok(without.indexOf("--no-kv-offload") === -1);
    assert.ok(without.indexOf("--kv-offload") === -1);
});

test("ModelArgs with no capability set emits the full argv unchanged (legacy behaviour)", () => {
    const entry = fullEntry();
    const globals = fullGlobals();
    const legacy = ModelArgs.buildModelArgs(entry, globals);
    assert.deepStrictEqual(ModelArgs.buildModelArgs(entry, globals, null), legacy);
    assert.deepStrictEqual(ModelArgs.buildModelArgs(entry, globals, {}), legacy);
    assert.deepStrictEqual(ModelArgs.buildModelArgs(entry, globals, { flags: "not-an-array" }), legacy);
});

test("the updater's MODEL_ARGS_FLAGS is the app's KNOWN_FLAGS (one source of truth)", () => {
    // The updater requires ../www/core/llmRuntime/lib/Capabilities.js directly, so this holds
    // by construction there; the check here keeps a hand-rolled list from sneaking back in.
    const updater = fs.readFileSync(path.join(__dirname, "..", "..", "..", "..", "dev", "update-llama-runtime.js"), "utf8");
    assert.ok(updater.indexOf("const MODEL_ARGS_FLAGS = Capabilities.KNOWN_FLAGS;") !== -1,
        "update-llama-runtime.js must seed MODEL_ARGS_FLAGS from Capabilities.KNOWN_FLAGS");
});
