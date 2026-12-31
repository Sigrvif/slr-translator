"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const StartConfig = require("../lib/StartConfig.js");
const ModelArgs = require("../lib/ModelArgs.js");
const { RuntimeManager, DEFAULT_CONFIG } = require("../lib/RuntimeManager.js");

// Minimal GGUF writer for the metadata paths: header plus a few string/uint32 keys.
function writeTinyGguf(filePath, arch, expertCount, expertUsed) {
    const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; };
    const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
    const str = (s) => { const b = Buffer.from(s, "utf8"); return Buffer.concat([u64(b.length), b]); };
    const kvs = [
        { k: "general.architecture", t: 8, v: str(arch) },
        { k: "general.name", t: 8, v: str("Tiny Model") }
    ];
    if (expertCount !== null && expertCount !== undefined) kvs.push({ k: arch + ".expert_count", t: 4, v: u32(expertCount) });
    if (expertUsed !== null && expertUsed !== undefined) kvs.push({ k: arch + ".expert_used_count", t: 4, v: u32(expertUsed) });
    const parts = [Buffer.from("GGUF", "ascii"), u32(3), u64(0), u64(kvs.length)];
    for (const e of kvs) parts.push(str(e.k), u32(e.t), e.v);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, Buffer.concat(parts));
}

function entry(id, extra) {
    return Object.assign({ id: id, contextSize: 32768, gpuLayers: "auto", modelPath: "/models/" + id }, extra || {});
}

function build(opts) {
    return StartConfig.buildStartConfig(Object.assign({
        opts: {}, entries: [entry("m1.gguf")], modelsDir: "/models", fs: fs
    }, opts || {}));
}

test("maps the recorded settings onto a manager config patch without touching any manager", () => {
    const cfg = build({ opts: {
        modelId: "m1.gguf", kvType: "q5_1", kvUnified: false, kvOffload: false,
        modelsMax: 2, sleepIdleSeconds: 300, threads: 6, threadsBatch: 3, port: 4567,
        backend: "cuda", libDir: ""
    } });
    assert.deepStrictEqual(cfg.managerConfigPatch, {
        kvUnified: false, kvOffload: false,
        // The cold-storage mode always travels on the patch: an unset option reads as the
        // shipped "auto" (llama.cpp's own default), which the start then names explicitly.
        lazyMode: "auto",
        // The automatic MoE cache floor: an unset option reads as the shipped 256 MiB.
        moeCacheMinMib: 256,
        // The squeezed MoE placement is on unless explicitly off.
        moeSqueezedKv: true,
        // Flash attention and the fork's further server-level knobs, in their resting values:
        // the shipped flash-attn "on", and "unset" (null/false) for every knob the options
        // card leaves empty, which the child then receives as no flag at all.
        flashAttn: "on",
        moeCacheCpuShare: null,
        fitCtxMin: undefined,
        fitUbatch: true,
        cpuHostBuffer: "auto",
        cpuMask: null, cpuRange: null, cpuMaskBatch: null, cpuRangeBatch: null,
        cpuStrict: false, cpuPrio: null, cpuPoll: null,
        modelsMax: 2, sleepIdleSeconds: 300, threads: 6, threadsBatch: 3,
        waitIdleSeconds: DEFAULT_CONFIG.waitIdleSeconds,
        port: 4567, backendPreference: "cuda", libDir: null,
        // The reasoning default travels on the patch exactly like the other server-level knobs,
        // and so do the server's effort default and thinking budget in their resting values.
        reasoning: "off", reasoningEffort: "default", reasoningBudget: -1,
        // Off is sent too: a runtime already configured with "auto" must be able to go back.
        cacheRamAuto: false,
        // No "Local runtime build" configured: the patch carries null, and the runtime module
        // reads its shipped pin.
        runtimeTag: null,
        // The b13559 server options in their resting values: every field is always on the
        // patch, null/false = the build's own default, no flag sent.
        cacheDisk: null,
        cacheDiskMaxSizeMiB: null,
        cacheDiskMinTokens: null,
        moeCacheFit: false,
        preemptPolicy: null,
        preemptRamMiB: null,
        preemptRecompute: null,
        kvUnifiedPreempt: null,
        chatInputSpecial: null,
        serviceSock: null,
        kvOffloadDir: null,
        promptHints: null,
        contextShift: null,
        warmup: null,
        checkTensors: false,
        repack: null,
        opOffload: null,
        numa: null,
        noHost: false,
        rpcServers: null,
        kvUnifiedPerSlot: null,
        ropeScaling: null,
        ropeScale: null,
        ropeFreqBase: null,
        ropeFreqScale: null,
        yarnOrigCtx: null,
        yarnExtFactor: null,
        yarnAttnFactor: null,
        yarnBetaSlow: null,
        yarnBetaFast: null
    });
    // The cache type and the expert override moved from the manager patch to the entry.
    assert.strictEqual("cacheTypeK" in cfg.managerConfigPatch, false);
    assert.strictEqual("cacheTypeV" in cfg.managerConfigPatch, false);
    assert.strictEqual("overrideKv" in cfg.managerConfigPatch, false);
    assert.strictEqual(cfg.tunedTarget.kvTypeK, "q5_1");
    assert.strictEqual(cfg.tunedTarget.kvTypeV, "q5_1");
    assert.strictEqual(cfg.tunedTarget.overrideKv, null);
    assert.strictEqual(cfg.targetId, "m1.gguf");
    assert.strictEqual(cfg.tunedTarget.id, "m1.gguf");
    assert.strictEqual(cfg.forceCpu, false);
});

test("an empty settings object produces the shipped defaults", () => {
    const cfg = build({});
    assert.strictEqual(cfg.managerConfigPatch.kvUnified, true);
    // The shipped cache placement is "auto": the manager resolves it per model once it knows
    // the card and the placement (in VRAM when it fits beside the layers, system RAM when it
    // does not). An explicit boolean or 'on'/'off' stays exactly as given.
    assert.strictEqual(cfg.managerConfigPatch.kvOffload, "auto");
    assert.strictEqual(cfg.managerConfigPatch.modelsMax, DEFAULT_CONFIG.modelsMax);
    assert.strictEqual(cfg.managerConfigPatch.sleepIdleSeconds, 0);
    assert.strictEqual(cfg.managerConfigPatch.threads, 0);
    assert.strictEqual(cfg.managerConfigPatch.threadsBatch, 0);
    assert.strictEqual("overrideKv" in cfg.managerConfigPatch, false);
    assert.strictEqual(cfg.managerConfigPatch.backendPreference, null);
    // cacheTypeK/V and backendPreference are only in the patch when the settings name them;
    // the cache type and the expert override now live on the model entry.
    assert.strictEqual("cacheTypeK" in cfg.managerConfigPatch, false);
    assert.strictEqual("cacheTypeV" in cfg.managerConfigPatch, false);
    assert.strictEqual(cfg.tunedTarget.kvTypeK, "q8_0");
    assert.strictEqual(cfg.tunedTarget.kvTypeV, "q8_0");
    assert.strictEqual(cfg.tunedTarget.overrideKv, null);
    assert.strictEqual(cfg.kvType, "q8_0");
    // An unset KV type still reaches the entry as the shipped q8_0, so an untouched install does
    // not silently drop to llama.cpp's f16 default. The split keys replace the single kvType, and
    // ModelArgs (a later task) reads them to emit --cache-type-k/--cache-type-v.
    assert.strictEqual("kvType" in cfg.tunedTarget, false, "the retired single key must not survive on the entry");
});

test("an unknown reasoning value falls back to off in the manager patch", () => {
    const cfg = build({ opts: { reasoning: "sometimes" } });
    assert.strictEqual(cfg.managerConfigPatch.reasoning, "off");
});

test("reasoning maps the real values through and defaults an unset option to off", () => {
    assert.strictEqual(build({ opts: { reasoning: "on" } }).managerConfigPatch.reasoning, "on");
    assert.strictEqual(build({ opts: { reasoning: "auto" } }).managerConfigPatch.reasoning, "auto");
    assert.strictEqual(build({ opts: {} }).managerConfigPatch.reasoning, "off");
    assert.strictEqual(build({ opts: { reasoning: "" } }).managerConfigPatch.reasoning, "off");
});

test("an unknown kvType is ignored and an unknown backend restores the automatic order", () => {
    const cfg = build({ opts: { kvType: "bogus", backend: "auto" } });
    assert.strictEqual("cacheTypeK" in cfg.managerConfigPatch, false);
    assert.strictEqual("cacheTypeV" in cfg.managerConfigPatch, false);
    assert.strictEqual(cfg.tunedTarget.kvTypeK, "q8_0");
    assert.strictEqual(cfg.tunedTarget.kvTypeV, "q8_0");
    assert.strictEqual(cfg.kvType, "q8_0");
    assert.strictEqual(cfg.managerConfigPatch.backendPreference, null);
    const untouched = build({ opts: { backend: "metal" } });
    assert.strictEqual("backendPreference" in untouched.managerConfigPatch, false);
    assert.strictEqual(untouched.forceCpu, false);
});

test("backend cpu forces the CPU start without setting a backend preference", () => {
    const cfg = build({ opts: { backend: "cpu" } });
    assert.strictEqual(cfg.forceCpu, true);
    assert.strictEqual("backendPreference" in cfg.managerConfigPatch, false);
});

test("modelsMax, sleep, threads and threadsBatch parsing restores defaults on blank values", () => {
    const cfg = build({ opts: { modelsMax: "", sleepIdleSeconds: "x", threads: 0, threadsBatch: 9 } });
    assert.strictEqual(cfg.managerConfigPatch.modelsMax, DEFAULT_CONFIG.modelsMax);
    assert.strictEqual(cfg.managerConfigPatch.sleepIdleSeconds, 0);
    assert.strictEqual(cfg.managerConfigPatch.threads, 0);
    assert.strictEqual(cfg.managerConfigPatch.threadsBatch, 0);
    assert.strictEqual(cfg.modelsMax, null);
    assert.strictEqual(cfg.threads, null);
    assert.strictEqual(cfg.threadsBatch, null);
});

test("a valid threads with a blank threadsBatch derives the batch count from threads", () => {
    const cfg = build({ opts: { threads: "4", threadsBatch: "" } });
    assert.strictEqual(cfg.managerConfigPatch.threads, 4);
    assert.strictEqual(cfg.managerConfigPatch.threadsBatch, 4);
});

test("cacheRam 'auto' hands the sizing to llama.cpp, and the next fixed amount takes it back", () => {
    // The option "size it automatically" arrives as llama.cpp's own word. No number travels
    // with it: --cache-ram takes one value or the other.
    const auto = build({ opts: { cacheRam: "auto" } });
    assert.strictEqual(auto.managerConfigPatch.cacheRamAuto, true);
    assert.strictEqual("cacheRamMiB" in auto.managerConfigPatch, false, "no number is sent with auto");
    assert.strictEqual(auto.cacheRamAuto, true);
    assert.strictEqual(auto.cacheRamMiB, null);
    for (const spelling of ["Auto", " AUTO "]) {
        assert.strictEqual(build({ opts: { cacheRam: spelling } }).managerConfigPatch.cacheRamAuto, true, String(spelling));
    }

    // Sent as false on every other start, so unticking the option reaches a runtime whose
    // configuration still carries the earlier true.
    const off = build({ opts: { cacheRam: "2048" } });
    assert.strictEqual(off.managerConfigPatch.cacheRamAuto, false);
    assert.strictEqual(off.managerConfigPatch.cacheRamMiB, 2048);
    assert.strictEqual(off.cacheRamAuto, false);
    const blank = build({ opts: { cacheRam: "" } });
    assert.strictEqual(blank.managerConfigPatch.cacheRamAuto, false);
    assert.strictEqual("cacheRamMiB" in blank.managerConfigPatch, false, "a cleared field keeps the default");

    // Anything that is neither "auto" nor a number is still dropped.
    const other = build({ opts: { cacheRam: "automatic" } });
    assert.strictEqual(other.managerConfigPatch.cacheRamAuto, false);
    assert.strictEqual("cacheRamMiB" in other.managerConfigPatch, false);
});

test("KV cache knobs patch only in-range values and keep the default otherwise", () => {
    // cacheRam and ctx-checkpoints accept 0 (disable the prompt cache / no minimum spacing);
    // cache-reuse requires a positive value. Anything out of range is left out of the patch so
    // the RuntimeManager default stands.
    const cfg = build({ opts: { cacheRam: "2048", ctxCheckpoints: "4", cacheReuse: "128" } });
    assert.strictEqual(cfg.managerConfigPatch.cacheRamMiB, 2048);
    assert.strictEqual(cfg.managerConfigPatch.ctxCheckpoints, 4);
    assert.strictEqual(cfg.managerConfigPatch.cacheReuseChunk, 128);
    assert.strictEqual(cfg.cacheRamMiB, 2048);
    assert.strictEqual(cfg.ctxCheckpoints, 4);
    assert.strictEqual(cfg.cacheReuseChunk, 128);

    // 0 is valid for cache-ram and ctx-checkpoints, but not for cache-reuse.
    const zeros = build({ opts: { cacheRam: "0", ctxCheckpoints: "0", cacheReuse: "0" } });
    assert.strictEqual(zeros.managerConfigPatch.cacheRamMiB, 0);
    assert.strictEqual(zeros.managerConfigPatch.ctxCheckpoints, 0);
    assert.strictEqual("cacheReuseChunk" in zeros.managerConfigPatch, false);

    // Blank, negative and non-numeric values leave the field out of the patch entirely.
    for (const bad of ["", "  ", "abc", "-1", "-2048", null, undefined, NaN]) {
        const out = build({ opts: { cacheRam: bad, ctxCheckpoints: bad, cacheReuse: bad } });
        assert.strictEqual("cacheRamMiB" in out.managerConfigPatch, false, "cacheRam must stay unset for " + String(bad));
        assert.strictEqual("ctxCheckpoints" in out.managerConfigPatch, false, "ctxCheckpoints must stay unset for " + String(bad));
        assert.strictEqual("cacheReuseChunk" in out.managerConfigPatch, false, "cacheReuse must stay unset for " + String(bad));
    }
});

test("the card's draft/fit options reach the selected entry and fitTarget only accepts integers", () => {
    const cfg = build({ opts: {
        modelId: "m1.gguf",
        draftGpuLayers: "8", draftCpuMoe: true, draftCpuMoeLayers: 3,
        fitTarget: "512"
    } });
    assert.strictEqual(cfg.tunedTarget.draftGpuLayers, 8);
    // The broad draft MoE switch wins over the finer layer count, exactly as the target's own pair.
    assert.strictEqual(cfg.tunedTarget.draftCpuMoe, true);
    assert.strictEqual("draftCpuMoeLayers" in cfg.tunedTarget, false);
    assert.strictEqual(cfg.tunedTarget.fitTarget, 512);
    // A non-numeric fit margin is dropped entirely, so ModelArgs can never emit "--fit-target abc".
    const bad = build({ opts: { modelId: "m1.gguf", fitTarget: "abc" } });
    assert.strictEqual("fitTarget" in bad.tunedTarget, false);
    // 0 is a real value (documented as OOM-risky), not "unset".
    assert.strictEqual(build({ opts: { modelId: "m1.gguf", fitTarget: 0 } }).tunedTarget.fitTarget, 0);
    assert.strictEqual("fitTarget" in build({}).tunedTarget, false);
});

test("with profiles present the draft placement comes from the profile; fitTarget decorates the selected entry", () => {
    const entries = [entry("a.gguf"), entry("b.gguf")];
    const cfg = build({
        entries: entries,
        opts: { modelId: "b.gguf", draftGpuLayers: 99, fitTarget: 256 },
        profiles: { "a.gguf": {}, "b.gguf": { draftGpuLayers: 12 } }
    });
    // The card's global draft value no longer stomps the per-model one: the draft placement
    // trio is profile state, so the profile's own value stands (an untouched profile resolves
    // to the "auto" default). Before the move, opts.draftGpuLayers was stamped onto the
    // selected entry on every start, which made the setting server-wide despite the profiles.
    assert.strictEqual(cfg.tunedModels[0].draftGpuLayers, "auto");
    assert.strictEqual(cfg.tunedTarget.draftGpuLayers, 12);
    // The VRAM headroom stays a card-level setting and decorates only the selected entry.
    assert.strictEqual(cfg.tunedModels[0].fitTarget, undefined);
    assert.strictEqual(cfg.tunedTarget.fitTarget, 256);
    // The draft flags only reach the entry; ModelArgs gates their emission on the draft pairing.
    const args = ModelArgs.buildModelArgs(cfg.tunedTarget, { device: null });
    assert.strictEqual(args.indexOf("--spec-draft-ngl"), -1, "no draft paired, so no draft flag");
    assert.strictEqual(args.indexOf("--fit-target"), -1, "no device, so no fit margin");
});

test("waitIdleSeconds maps to seconds; parallel slots are no longer a manager setting", () => {
    const cfg = build({ opts: { waitIdleSeconds: "120", parallel: 4 } });
    assert.strictEqual(cfg.managerConfigPatch.waitIdleSeconds, 120);
    assert.strictEqual(cfg.waitIdleSeconds, 120);
    // The old global parallel option is retired: it never reaches the manager patch.
    assert.strictEqual(cfg.managerConfigPatch.parallel, undefined);
    assert.strictEqual(cfg.parallel, undefined);
    // 0 is kept (disables the wait); empty/invalid restores the shipped 30 minutes.
    assert.strictEqual(build({ opts: { waitIdleSeconds: 0 } }).managerConfigPatch.waitIdleSeconds, 0);
    assert.strictEqual(build({ opts: { waitIdleSeconds: "" } }).managerConfigPatch.waitIdleSeconds, DEFAULT_CONFIG.waitIdleSeconds);
    assert.strictEqual(build({ opts: { waitIdleSeconds: "abc" } }).managerConfigPatch.waitIdleSeconds, DEFAULT_CONFIG.waitIdleSeconds);
});

test("a fractional waitIdleSeconds is a real cap (0.5 -> 500 ms) and does not disable the wait", () => {
    // parseInt("0.5") is 0, and 0 means "do not wait" - so a fractional value used to silently
    // disable the model-switch wait. Number() keeps it, and the manager turns it into 500 ms.
    const cfg = build({ opts: { waitIdleSeconds: "0.5" } });
    assert.strictEqual(cfg.managerConfigPatch.waitIdleSeconds, 0.5);
    assert.strictEqual(cfg.waitIdleSeconds, 0.5);
    const manager = new RuntimeManager({ config: { platformKey: "linux-x64", waitIdleSeconds: cfg.managerConfigPatch.waitIdleSeconds } });
    assert.strictEqual(manager._waitForIdleTimeoutMs(), 500);
    assert.ok(manager._waitForIdleTimeoutMs() > 0, "0.5 s must not disable the wait");
    // Whitespace-only is "not set", like an empty field.
    assert.strictEqual(build({ opts: { waitIdleSeconds: "   " } }).managerConfigPatch.waitIdleSeconds, DEFAULT_CONFIG.waitIdleSeconds);
});

test("a profile's parallelSlots reaches the entry; an invalid value leaves it unset", () => {
    const entries = [
        entry("a.gguf", { arch: "qwen35", modelPath: "/m/a.gguf" }),
        entry("b.gguf", { arch: "gemma4", modelPath: "/m/b.gguf" })
    ];
    const cfg = build({ entries: entries, profiles: { "a.gguf": { parallelSlots: 4 }, "b.gguf": {} } });
    const a = cfg.tunedModels.find(function (m) { return m.id === "a.gguf"; });
    const b = cfg.tunedModels.find(function (m) { return m.id === "b.gguf"; });
    assert.strictEqual(a.parallelSlots, 4);
    assert.strictEqual("parallelSlots" in b, false, "a model without the setting must not carry the key");
    // The manager patch must not grow a global parallel field from the profile.
    assert.strictEqual(cfg.managerConfigPatch.parallel, undefined);
    // Invalid values (0, negative, fractional, string) leave the entry without the key.
    for (const bad of [0, -1, 2.5, "4", "", null, undefined, NaN]) {
        const out = build({ entries: [entry("a.gguf", { arch: "qwen35", modelPath: "/m/a.gguf" })],
            profiles: { "a.gguf": { parallelSlots: bad } } });
        assert.strictEqual("parallelSlots" in out.tunedTarget, false, "parallelSlots must stay unset for " + String(bad));
    }
});

test("only the model whose profile sets parallelSlots emits --parallel in its argv", () => {
    const entries = [
        entry("a.gguf", { arch: "qwen35", modelPath: "/m/a.gguf" }),
        entry("b.gguf", { arch: "gemma4", modelPath: "/m/b.gguf" })
    ];
    const cfg = build({ entries: entries, modelsDir: "/models",
        profiles: { "a.gguf": { parallelSlots: 3 }, "b.gguf": {} } });
    const a = cfg.tunedModels.find(function (m) { return m.id === "a.gguf"; });
    const b = cfg.tunedModels.find(function (m) { return m.id === "b.gguf"; });
    const argsA = ModelArgs.buildModelArgs(a, { host: "127.0.0.1", port: 8730 });
    const argsB = ModelArgs.buildModelArgs(b, { host: "127.0.0.1", port: 8731 });
    assert.strictEqual(argsA[argsA.indexOf("--parallel") + 1], "3");
    assert.strictEqual(argsB.indexOf("--parallel"), -1, "the other model must not get --parallel");
});

test("a blank port uses the default port argument; an omitted argument reads DEFAULT_CONFIG", () => {
    assert.strictEqual(build({ opts: { port: "" }, defaultPort: 4321 }).managerConfigPatch.port, 4321);
    assert.strictEqual(build({ opts: {} }).managerConfigPatch.port, DEFAULT_CONFIG.port);
    assert.strictEqual(build({ opts: { port: " 8080 " } }).managerConfigPatch.port, 8080);
});

test("an invalid port throws with normalizePort's reason naming the value", () => {
    for (const bad of [0, -1, 65536, 70000, 1.5, "1.5", "abc", "1e2", "0x50"]) {
        assert.throws(() => build({ opts: { port: bad } }),
            (err) => /invalid port/.test(err.message) && err.message.includes(String(bad)),
            "port " + String(bad));
    }
});

test("selects the requested model, else a paired draft, else the first entry", () => {
    const entries = [
        entry("a.gguf"),
        entry("b.gguf", { draftPath: "/models/draft.gguf", specType: "draft-dflash", specDraftNMax: 8 }),
        entry("c.gguf")
    ];
    assert.strictEqual(build({ entries, opts: { modelId: "c.gguf" } }).targetId, "c.gguf");
    assert.strictEqual(build({ entries, opts: {} }).targetId, "b.gguf");
    assert.strictEqual(build({ entries: [entry("z.gguf")], opts: {} }).targetId, "z.gguf");
});

test("tunes context length, draft bounds and offload onto the target entry only", () => {
    const entries = [
        entry("m1.gguf", { draftPath: "/models/draft.gguf", specType: "draft-dflash", specDraftNMax: 16 }),
        entry("m2.gguf")
    ];
    const cfg = build({ entries, opts: {
        modelId: "m1.gguf", contextLength: 1024, draftMax: 10, draftMin: 2, gpuLayers: 7, cpuMoe: true
    } });
    const target = cfg.tunedModels.find((e) => e.id === "m1.gguf");
    const other = cfg.tunedModels.find((e) => e.id === "m2.gguf");
    assert.strictEqual(target.contextSize, 1024);
    assert.strictEqual(target.specDraftNMax, 10);
    assert.strictEqual(target.specDraftNMin, 2);
    assert.strictEqual(target.gpuLayers, 7);
    assert.strictEqual(target.cpuMoe, true);
    assert.strictEqual(other.contextSize, 32768);
    assert.strictEqual(other.gpuLayers, "auto");
});

test("a below-minimum context length leaves the registry default in place", () => {
    const cfg = build({ opts: { contextLength: 100 } });
    assert.strictEqual(cfg.tunedTarget.contextSize, 32768);
});

test("buildStartConfig throws the no-models message for an empty model list", () => {
    assert.throws(() => build({ entries: [] }),
        /No GGUF models found in \/models\. Put GGUF files in data\/llama\/models\/\./);
});

test("an expert override is keyed by the model's architecture and checked against its metadata", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "startcfg-moe-"));
    const p = path.join(root, "moe.gguf");
    writeTinyGguf(p, "gemma4", 128, 8);
    const entries = [entry("moe.gguf", { modelPath: p })];
    const cfg = build({ entries, opts: { expertCount: 8 } });
    assert.deepStrictEqual(cfg.tunedTarget.overrideKv, { "gemma4.expert_used_count": "int:8" });
    assert.strictEqual("overrideKv" in cfg.managerConfigPatch, false);
    assert.deepStrictEqual(cfg.expertInfo, { count: 8, available: 128, arch: "gemma4" });
});

test("expert overrides keep the addon's validation errors", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "startcfg-expert-"));
    const dense = path.join(root, "dense.gguf");
    const moe = path.join(root, "moe.gguf");
    const broken = path.join(root, "broken.gguf");
    writeTinyGguf(dense, "qwen35", null, null);
    writeTinyGguf(moe, "gemma4", 128, 8);
    fs.writeFileSync(broken, "not a gguf");
    assert.throws(() => build({ entries: [entry("dense.gguf", { modelPath: dense })], opts: { expertCount: 3 } }),
        /not a Mixture-of-Experts model/);
    assert.throws(() => build({ entries: [entry("moe.gguf", { modelPath: moe })], opts: { expertCount: 999 } }),
        /has only 128 experts, so 999 cannot be used\./);
    assert.throws(() => build({ entries: [entry("broken.gguf", { modelPath: broken })], opts: { expertCount: 3 } }),
        /Could not read the model's architecture/);
    assert.throws(() => build({ entries: [entry("nope.gguf", { modelPath: null })], opts: { expertCount: 3 } }),
        /no file path, so the expert count cannot be applied/);
    // A non-numeric or below-1 expertCount is simply not applied.
    const ignored = build({ entries: [entry("m1.gguf")], opts: { expertCount: "abc" } });
    assert.strictEqual(ignored.expertInfo, null);
    assert.strictEqual(ignored.tunedTarget.overrideKv, null);
});

test("an extra library folder must exist as a directory, and a blank one is cleared", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "startcfg-libdir-"));
    const real = path.join(root, "rocm");
    fs.mkdirSync(real, { recursive: true });
    assert.strictEqual(build({ opts: { libDir: real } }).managerConfigPatch.libDir, real);
    assert.strictEqual(build({ opts: { libDir: "  " } }).managerConfigPatch.libDir, null);
    assert.strictEqual(build({ opts: {} }).managerConfigPatch.libDir, null);
    const missing = path.join(root, "missing");
    assert.throws(() => build({ opts: { libDir: missing + "  " } }),
        new Error("The extra library folder does not exist: " + missing));
});

test("a saved chat template is picked up from the templates dir by the model id", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "startcfg-tpl-"));
    const templatesDir = path.join(root, "templates");
    fs.mkdirSync(templatesDir, { recursive: true });
    const saved = path.join(templatesDir, "m1.gguf.jinja");
    fs.writeFileSync(saved, "{% for m in messages %}{{ m.content }}{% endfor %}");
    const cfg = build({ opts: {}, templatesDir: templatesDir });
    assert.strictEqual(cfg.tunedTarget.chatTemplatePath, saved);
    const none = build({ opts: {}, templatesDir: path.join(root, "empty") });
    assert.strictEqual(none.tunedTarget.chatTemplatePath, undefined);
    // A null templates dir reads as "no override" rather than throwing.
    const skipped = build({ opts: {}, templatesDir: null });
    assert.strictEqual(skipped.tunedTarget.chatTemplatePath, undefined);
});

test("templateFileName sanitises path-hostile model ids like the editor does", () => {
    assert.strictEqual(StartConfig.templateFileName("a/b\\c:d*e?f\"g<h>i|j.gguf"), "a_b_c_d_e_f_g_h_i_j.gguf.jinja");
    assert.strictEqual(StartConfig.templateFileName("../../evil.gguf"), ".._.._evil.gguf.jinja");
    assert.strictEqual(StartConfig.templateFileName(""), "model.jinja");
    assert.strictEqual(StartConfig.templateFileName(null), "model.jinja");
    assert.strictEqual(StartConfig.templateFileName("trailing..."), "trailing.jinja");
});

test("cache type and the expert override travel with each model entry, not the manager", () => {
    const out = build({
        entries: [
            entry("a.gguf", { arch: "qwen35moe", modelPath: "/m/a.gguf", expertCount: 256 }),
            entry("b.gguf", { arch: "qwen35moe", modelPath: "/m/b.gguf" })
        ],
        opts: { modelId: "a.gguf", kvType: "q8_0", expertCount: 3 }
    });
    const a = out.tunedModels.find(function (m) { return m.id === "a.gguf"; });
    const b = out.tunedModels.find(function (m) { return m.id === "b.gguf"; });
    assert.strictEqual(a.kvTypeK, "q8_0");
    assert.strictEqual(a.kvTypeV, "q8_0");
    assert.deepStrictEqual(a.overrideKv, { "qwen35moe.expert_used_count": "int:3" });
    assert.strictEqual(b.kvTypeK, "q8_0");
    assert.strictEqual(b.kvTypeV, "q8_0");
    assert.strictEqual(b.overrideKv, undefined);
    assert.strictEqual(out.managerConfigPatch.cacheTypeK, undefined);
    assert.strictEqual(out.managerConfigPatch.overrideKv, undefined);
});

// --- Per-model profiles (Task 9b) --------------------------------------------------------

test("profiles decorate every model section with that model's own settings", () => {
    const entries = [
        entry("a.gguf", { arch: "qwen35", modelPath: "/m/a.gguf" }),
        entry("b.gguf", { arch: "gemma4", modelPath: "/m/b.gguf" })
    ];
    const profiles = {
        "a.gguf": { contextLength: 8192, kvType: "q5_1", gpuLayers: 12, cpuMoeLayers: 4 },
        "b.gguf": { contextLength: 4096, kvType: "f16", gpuLayers: 0, mainGpu: 1 }
    };
    const cfg = build({ entries: entries, opts: { modelId: "b.gguf" }, profiles: profiles });
    const a = cfg.tunedModels.find(function (m) { return m.id === "a.gguf"; });
    const b = cfg.tunedModels.find(function (m) { return m.id === "b.gguf"; });
    // Not just the selected target: each entry carries its own profile.
    assert.strictEqual(a.contextSize, 8192);
    assert.strictEqual(a.kvTypeK, "q5_1");
    assert.strictEqual(a.kvTypeV, "q5_1");
    assert.strictEqual(a.gpuLayers, 12);
    assert.strictEqual(a.cpuMoeLayers, 4);
    assert.strictEqual(b.contextSize, 4096);
    assert.strictEqual(b.kvTypeK, "f16");
    assert.strictEqual(b.kvTypeV, "f16");
    assert.strictEqual(b.gpuLayers, 0);
    assert.strictEqual(b.mainGpu, 1);
    // The status scalar describes the selected entry.
    assert.strictEqual(cfg.kvType, "f16");
    assert.strictEqual(cfg.tunedTarget.id, "b.gguf");
    // Each model's own server arguments carry the profile: the retired INI split into sections,
    // the per-model argv does the same per child. The cache-type flags are read from the split
    // entry keys by ModelArgs in a later task; StartConfig's own contract is the keys above.
    const argsA = ModelArgs.buildModelArgs(a, { host: "127.0.0.1", port: 8730 });
    const argsB = ModelArgs.buildModelArgs(b, { host: "127.0.0.1", port: 8731 });
    assert.strictEqual(argsA[argsA.indexOf("-c") + 1], "8192");
    assert.strictEqual(argsA[argsA.indexOf("-ngl") + 1], "12");
    assert.strictEqual(argsA[argsA.indexOf("--n-cpu-moe") + 1], "4");
    assert.strictEqual(argsB[argsB.indexOf("-c") + 1], "4096");
    assert.strictEqual(argsB[argsB.indexOf("-ngl") + 1], "0");
    assert.strictEqual(argsB[argsB.indexOf("--main-gpu") + 1], "1");
});

test("a profile's resolved defaults own the runtime keys; a below-minimum context is ignored", () => {
    const entries = [entry("a.gguf", { contextSize: 16384, gpuLayers: 3 })];
    const cfg = build({ entries: entries, profiles: { "a.gguf": { kvType: "q4_0" } } });
    // resolveProfile fills every key, so a stored profile's absent keys use the shipped defaults.
    assert.strictEqual(cfg.tunedTarget.contextSize, 32768);
    assert.strictEqual(cfg.tunedTarget.gpuLayers, "auto");
    assert.strictEqual(cfg.tunedTarget.kvTypeK, "q4_0");
    assert.strictEqual(cfg.tunedTarget.kvTypeV, "q4_0");
    // A below-minimum context length is ignored, leaving the entry's detected value in place.
    const low = build({ entries: entries, profiles: { "a.gguf": { contextLength: 100 } } });
    assert.strictEqual(low.tunedTarget.contextSize, 16384);
});

test("profiles' specMode off drops every speculation key", () => {
    const entries = [entry("a.gguf", {
        draftPath: "/models/d.gguf", specType: "draft-dflash", specDraftNMax: 8, specDraftNMin: 1
    })];
    const cfg = build({ entries: entries, profiles: { "a.gguf": { specMode: "off" } } });
    const a = cfg.tunedTarget;
    assert.strictEqual("specType" in a, false);
    assert.strictEqual("draftPath" in a, false);
    assert.strictEqual("specDraftNMax" in a, false);
    assert.strictEqual("specDraftNMin" in a, false);
    const args = ModelArgs.buildModelArgs(cfg.tunedTarget, { host: "127.0.0.1", port: 8730 });
    assert.strictEqual(args.indexOf("--spec-type"), -1);
    assert.strictEqual(args.indexOf("--model-draft"), -1);
});

test("a profile's MoE GPU cache and draft ubatch reach argv; the draft one needs a draft", () => {
    // With a draft paired, both profile knobs ride the entry into argv. The target is a MoE
    // model (expertCount from GGUF detection): the cache flag is refused outright on a dense
    // model upstream, so it only ever rides an expert-carrying entry.
    const entries = [entry("a.gguf", { expertCount: 128, draftPath: "/models/d.gguf", specType: "draft-dflash" })];
    const cfg = build({
        entries: entries,
        profiles: { "a.gguf": { moeCacheMib: 2048, draftUbatchSize: 256 } }
    });
    let args = ModelArgs.buildModelArgs(cfg.tunedTarget, { host: "127.0.0.1", port: 8730 });
    assert.strictEqual(args[args.indexOf("--moe-cache-mib") + 1], "2048");
    assert.strictEqual(args[args.indexOf("--spec-draft-n-ubatch") + 1], "256");

    // Without a draft the draft's batch flag is dropped from the entry entirely (it only tunes
    // the draft context), while the MoE cache stays: it is a placement knob, not a spec one.
    const plain = build({
        entries: [entry("a.gguf", { expertCount: 128 })],
        profiles: { "a.gguf": { moeCacheMib: 2048, draftUbatchSize: 256 } }
    });
    assert.strictEqual("draftUbatchSize" in plain.tunedTarget, false);
    args = ModelArgs.buildModelArgs(plain.tunedTarget, { host: "127.0.0.1", port: 8730 });
    assert.strictEqual(args.indexOf("--spec-draft-n-ubatch"), -1);
    assert.strictEqual(args[args.indexOf("--moe-cache-mib") + 1], "2048");

    // A dense model ignores a stored cache value entirely - the key never reaches the entry, so
    // the start cannot be refused upstream ("MoE cache requires a MoE model").
    const dense = build({
        entries: [entry("a.gguf")],
        profiles: { "a.gguf": { moeCacheMib: 2048 } }
    });
    assert.strictEqual("moeCacheMib" in dense.tunedTarget, false);
    args = ModelArgs.buildModelArgs(dense.tunedTarget, { host: "127.0.0.1", port: 8730 });
    assert.strictEqual(args.indexOf("--moe-cache-mib"), -1);

    // Empty/zero/non-positive values never reach the child: upstream's own defaults stand.
    const untouched = build({ entries: [entry("a.gguf", { expertCount: 128 })], profiles: { "a.gguf": { moeCacheMib: "", draftUbatchSize: 0 } } });
    args = ModelArgs.buildModelArgs(untouched.tunedTarget, { host: "127.0.0.1", port: 8730 });
    assert.strictEqual(args.indexOf("--moe-cache-mib"), -1);
    assert.strictEqual(args.indexOf("--spec-draft-n-ubatch"), -1);
});

test("a forced draftId emits that draft with its detected spec type and the profile bounds", () => {
    const entries = [entry("a.gguf"), entry("b.gguf")];
    const associations = {
        byTarget: {
            "a.gguf": { draft: { id: "chosen.gguf", specType: "draft-dspark" }, mmproj: null },
            "b.gguf": { draft: null, mmproj: null }
        },
        drafts: [{ id: "chosen.gguf", specType: "draft-dspark" }],
        projectors: []
    };
    const cfg = build({
        entries: entries, modelsDir: "/models", associations: associations,
        profiles: { "a.gguf": { draftId: "chosen.gguf", draftMax: 5, draftMin: 2 } }
    });
    const a = cfg.tunedTarget;
    assert.strictEqual(a.draftPath, path.join("/models", "chosen.gguf"));
    assert.strictEqual(a.specType, "draft-dspark");
    assert.strictEqual(a.specDraftNMax, 5);
    assert.strictEqual(a.specDraftNMin, 2);
    const args = ModelArgs.buildModelArgs(cfg.tunedTarget, { host: "127.0.0.1", port: 8730 });
    assert.strictEqual(args[args.indexOf("--spec-type") + 1], "draft-dspark");
    assert.strictEqual(args[args.indexOf("--model-draft") + 1], path.join("/models", "chosen.gguf"));
    assert.strictEqual(args[args.indexOf("--spec-draft-n-max") + 1], "5");
    assert.strictEqual(args[args.indexOf("--spec-draft-n-min") + 1], "2");
});

test("an embedded MTP head keeps spec-type with no model-draft even with profiles", () => {
    const entries = [entry("a.gguf", { specType: "draft-mtp", mtpCapable: true })];
    const cfg = build({ entries: entries, profiles: { "a.gguf": {} } });
    assert.strictEqual(cfg.tunedTarget.specType, "draft-mtp");
    assert.strictEqual("draftPath" in cfg.tunedTarget, false);
    const args = ModelArgs.buildModelArgs(cfg.tunedTarget, { host: "127.0.0.1", port: 8730 });
    assert.strictEqual(args[args.indexOf("--spec-type") + 1], "draft-mtp");
    assert.strictEqual(args.indexOf("--model-draft"), -1);
});

test("a profile's draft bounds and p-min reach an embedded MTP head; the draft KV type does not", () => {
    // The MTP drafting loop reads n-max/n-min/p-min itself, so those profile fields apply to a
    // self-drafting model. The draft KV type needs a real draft file (an embedded head's
    // context derives from the target's), so it still does not reach one.
    const entries = [entry("a.gguf", { specType: "draft-mtp", mtpCapable: true, specDraftNMax: 2 })];
    const cfg = build({
        entries: entries, modelsDir: "/models",
        profiles: { "a.gguf": { draftMax: 4, draftMin: 1, specDraftPMin: 0.05, draftKvType: "q8_0" } }
    });
    const t = cfg.tunedTarget;
    assert.strictEqual(t.specType, "draft-mtp");
    assert.strictEqual("draftPath" in t, false);
    assert.strictEqual(t.specDraftNMax, 4);
    assert.strictEqual(t.specDraftNMin, 1);
    assert.strictEqual(t.specDraftPMin, 0.05);
    assert.strictEqual("draftKvType" in t, false);
    const args = ModelArgs.buildModelArgs(t, { host: "127.0.0.1", port: 8730 });
    assert.strictEqual(args[args.indexOf("--spec-draft-n-max") + 1], "4");
    assert.strictEqual(args[args.indexOf("--spec-draft-n-min") + 1], "1");
    assert.strictEqual(args[args.indexOf("--spec-draft-p-min") + 1], "0.05");
    assert.strictEqual(args.indexOf("--model-draft"), -1);
    assert.strictEqual(args.indexOf("--spec-draft-type-k"), -1);
});

test("specMode off still strips every speculation key from an embedded-head model", () => {
    const entries = [entry("a.gguf", { specType: "draft-mtp", mtpCapable: true, specDraftNMax: 2 })];
    const cfg = build({
        entries: entries, modelsDir: "/models", profiles: { "a.gguf": { specMode: "off", draftMax: 4 } }
    });
    const t = cfg.tunedTarget;
    assert.strictEqual("specType" in t, false);
    assert.strictEqual("mtpCapable" in t, false);
    assert.strictEqual("specDraftNMax" in t, false);
    assert.strictEqual("specDraftPMin" in t, false);
    const args = ModelArgs.buildModelArgs(t, { host: "127.0.0.1", port: 8730 });
    assert.strictEqual(args.indexOf("--spec-type"), -1);
    assert.strictEqual(args.indexOf("--spec-draft-n-max"), -1);
    assert.strictEqual(args.indexOf("--spec-draft-p-min"), -1);
});

test("mmprojMode off drops the detected projector and mmprojId forces one", () => {
    const entries = [entry("a.gguf", { mmprojPath: "/models/detected.mmproj" })];
    const off = build({
        entries: entries, modelsDir: "/models", profiles: { "a.gguf": { mmprojMode: "off" } }
    });
    assert.strictEqual("mmprojPath" in off.tunedTarget, false);
    const forced = build({
        entries: entries, modelsDir: "/models", profiles: { "a.gguf": { mmprojId: "chosen.mmproj" } }
    });
    assert.strictEqual(forced.tunedTarget.mmprojPath, path.join("/models", "chosen.mmproj"));
    // The default "auto" keeps whatever detection found.
    const kept = build({ entries: entries, modelsDir: "/models", profiles: { "a.gguf": {} } });
    assert.strictEqual(kept.tunedTarget.mmprojPath, "/models/detected.mmproj");
});

test("a profile's expert count is applied per entry, keyed by that entry's architecture", () => {
    const entries = [
        entry("a.gguf", { arch: "qwen35moe", expertCount: 256, modelPath: "/m/a.gguf" }),
        entry("b.gguf", { arch: "gemma4", expertCount: 128, modelPath: "/m/b.gguf" })
    ];
    const cfg = build({ entries: entries, profiles: { "a.gguf": { expertCount: 4 }, "b.gguf": { expertCount: 8 } } });
    const a = cfg.tunedModels.find(function (m) { return m.id === "a.gguf"; });
    const b = cfg.tunedModels.find(function (m) { return m.id === "b.gguf"; });
    assert.deepStrictEqual(a.overrideKv, { "qwen35moe.expert_used_count": "int:4" });
    assert.deepStrictEqual(b.overrideKv, { "gemma4.expert_used_count": "int:8" });
    assert.deepStrictEqual(cfg.overrideKv, { "qwen35moe.expert_used_count": "int:4" });
    assert.deepStrictEqual(cfg.expertInfo, { count: 4, available: 256, arch: "qwen35moe" });
});

test("a bad profile expert count throws only for the selected model", () => {
    const entries = [
        entry("a.gguf", { arch: "qwen35", expertCount: null, modelPath: "/m/a.gguf" }),
        entry("b.gguf", { arch: "gemma4", expertCount: 128, modelPath: "/m/b.gguf" })
    ];
    const profiles = { "a.gguf": { expertCount: 3 }, "b.gguf": { expertCount: 3 } };
    // The selected model's bad value must reject the start with the historical message.
    assert.throws(
        () => build({ entries: entries, opts: { modelId: "a.gguf" }, profiles: profiles }),
        /not a Mixture-of-Experts model/
    );
    // The same map with a valid model selected leaves the bad non-target override off.
    const ok = build({ entries: entries, opts: { modelId: "b.gguf" }, profiles: profiles });
    const a = ok.tunedModels.find(function (m) { return m.id === "a.gguf"; });
    assert.strictEqual(a.overrideKv, undefined);
    const b = ok.tunedModels.find(function (m) { return m.id === "b.gguf"; });
    assert.deepStrictEqual(b.overrideKv, { "gemma4.expert_used_count": "int:3" });
});

test("no profiles map keeps the legacy single-model behaviour byte-for-byte", () => {
    const entries = [
        entry("a.gguf", { draftPath: "/models/d.gguf", specType: "draft-dflash", specDraftNMax: 16 }),
        entry("b.gguf")
    ];
    const opts = { modelId: "a.gguf", contextLength: 1024, draftMax: 10, draftMin: 2, gpuLayers: 7 };
    const withKey = build({ entries: entries, opts: opts, profiles: undefined, associations: null });
    const withoutKey = build({ entries: entries, opts: opts });
    assert.deepStrictEqual(withKey, withoutKey);
    // Every entry keeps the legacy cache type, and the non-target keeps the registry values.
    const b = withKey.tunedModels.find(function (m) { return m.id === "b.gguf"; });
    assert.strictEqual(b.contextSize, 32768);
    assert.strictEqual(b.gpuLayers, "auto");
});

// RuntimeInfo reads these facts for /v1/models meta and the /props fallback, so whatever path
// StartConfig takes (profiles or the legacy single-model tuning) they must survive onto the
// effective entries the manager serves.
test("the GGUF fact fields survive both profile and legacy tuning", () => {
    const facts = { contextLengthTrain: 131072, bytes: 2674565120, hasVision: true, ftype: "7", arch: "qwen35" };
    const entries = [entry("a.gguf", facts)];
    for (const built of [
        build({ entries: entries, profiles: { "a.gguf": { contextLength: 4096 } } }),
        build({ entries: entries, opts: { modelId: "a.gguf", contextLength: 4096 } })
    ]) {
        const a = built.tunedTarget;
        assert.strictEqual(a.contextSize, 4096);
        assert.strictEqual(a.contextLengthTrain, 131072);
        assert.strictEqual(a.bytes, 2674565120);
        assert.strictEqual(a.hasVision, true);
        assert.strictEqual(a.ftype, "7");
        assert.strictEqual(a.arch, "qwen35");
    }
    // An untouched non-target still carries its own facts.
    const multi = build({ entries: [entry("a.gguf"), entry("b.gguf", facts)], opts: { modelId: "a.gguf" } });
    const b = multi.tunedModels.find(function (m) { return m.id === "b.gguf"; });
    assert.strictEqual(b.contextLengthTrain, 131072);
    assert.strictEqual(b.ftype, "7");
});

test("a profile's split KV types and batch sizes reach the entry", () => {
    const cfg = build({
        entries: [entry("a.gguf", { draftPath: "/models/d.gguf" })],
        profiles: { "a.gguf": { kvTypeK: "f16", kvTypeV: "q8_0", batchSize: 1024, ubatchSize: 256,
            specDraftPMin: 0.25, draftKvType: "f16" } },
        associations: { byTarget: {}, drafts: [] }
    });
    const e = cfg.tunedTarget;
    assert.strictEqual(e.kvTypeK, "f16");
    assert.strictEqual(e.kvTypeV, "q8_0");
    assert.strictEqual(e.batchSize, 1024);
    assert.strictEqual(e.ubatchSize, 256);
    assert.strictEqual(e.specDraftPMin, 0.25);
    assert.strictEqual(e.draftKvType, "f16");
    assert.strictEqual(e.kvType, undefined);
});

test("an unknown KV type in a profile falls back to the default on the entry", () => {
    const cfg = build({
        entries: [entry("a.gguf")],
        profiles: { "a.gguf": { kvTypeK: "nope", kvTypeV: "nope" } }
    });
    assert.strictEqual(cfg.tunedTarget.kvTypeK, "q8_0");
    assert.strictEqual(cfg.tunedTarget.kvTypeV, "q8_0");
});

// Important 2 of the whole-feature review: the ubatch <= effective batch guard lived only in
// ModelProfiles.validate, which at the time had no production caller, so batchSize="" +
// ubatchSize=4096 reached the child as --ubatch-size 4096. The Start handler now calls the
// validator (DSLREngine.js), and this live path still clamps it for the non-interactive paths
// (console replay, auto-start), which nobody watches. Keep the guard.
test("a profile's ubatchSize is clamped to the effective batch so argv can never exceed it", () => {
    // No logical batch size set: the effective batch is the runtime's own default (2048), so an
    // oversized physical batch is clamped to that rather than reaching the child as 4096.
    const unset = build({
        entries: [entry("a.gguf", { draftPath: "/models/d.gguf" })],
        profiles: { "a.gguf": { batchSize: "", ubatchSize: 4096 } }
    });
    assert.strictEqual(unset.tunedTarget.ubatchSize, 2048);
    let args = ModelArgs.buildModelArgs(unset.tunedTarget, { host: "127.0.0.1", port: 8730 });
    assert.strictEqual(args[args.indexOf("--ubatch-size") + 1], "2048");
    assert.strictEqual(args.indexOf("--batch-size"), -1);
    // An explicit logical batch size lowers the bound: the physical size may not exceed it.
    const explicit = build({
        entries: [entry("a.gguf", { draftPath: "/models/d.gguf" })],
        profiles: { "a.gguf": { batchSize: 1024, ubatchSize: 4096 } }
    });
    assert.strictEqual(explicit.tunedTarget.ubatchSize, 1024);
    args = ModelArgs.buildModelArgs(explicit.tunedTarget, { host: "127.0.0.1", port: 8730 });
    assert.strictEqual(args[args.indexOf("--batch-size") + 1], "1024");
    assert.strictEqual(args[args.indexOf("--ubatch-size") + 1], "1024");
    // A physical size already at or below the effective batch is left alone.
    const ok = build({
        entries: [entry("a.gguf", { draftPath: "/models/d.gguf" })],
        profiles: { "a.gguf": { batchSize: 4096, ubatchSize: 256 } }
    });
    assert.strictEqual(ok.tunedTarget.ubatchSize, 256);
});

// Minor 3 / spec 3.3: "off" drops every speculation key, and a draft KV type or p-min with no
// --model-draft is meaningless, so neither may survive onto an entry that has no draft.
test("draft-only profile keys are dropped under specMode off", () => {
    const entries = [entry("a.gguf", { draftPath: "/models/d.gguf", specType: "draft-dflash" })];
    const cfg = build({ entries, profiles: { "a.gguf": { specMode: "off", specDraftPMin: 0.25, draftKvType: "f16" } } });
    assert.strictEqual("specDraftPMin" in cfg.tunedTarget, false);
    assert.strictEqual("draftKvType" in cfg.tunedTarget, false);
    const args = ModelArgs.buildModelArgs(cfg.tunedTarget, { host: "127.0.0.1", port: 8730 });
    assert.strictEqual(args.indexOf("--spec-draft-p-min"), -1);
    assert.strictEqual(args.indexOf("--spec-draft-type-k"), -1);
    assert.strictEqual(args.indexOf("--spec-draft-type-v"), -1);
});

test("draft-only profile keys are dropped when the entry has no draft model", () => {
    const cfg = build({ entries: [entry("a.gguf")], profiles: { "a.gguf": { specDraftPMin: 0.25, draftKvType: "f16" } } });
    assert.strictEqual("specDraftPMin" in cfg.tunedTarget, false);
    assert.strictEqual("draftKvType" in cfg.tunedTarget, false);
    const args = ModelArgs.buildModelArgs(cfg.tunedTarget, { host: "127.0.0.1", port: 8730 });
    assert.strictEqual(args.indexOf("--spec-draft-p-min"), -1);
    assert.strictEqual(args.indexOf("--spec-draft-type-k"), -1);
});

test("the effort default and the thinking budget are validated onto the patch", () => {
    // A listed level and a budget of -1 or more are kept exactly.
    const chosen = build({ opts: { modelId: "m1.gguf", reasoning: "on", reasoningEffort: "low", reasoningBudget: "0" } });
    assert.strictEqual(chosen.managerConfigPatch.reasoning, "on");
    assert.strictEqual(chosen.managerConfigPatch.reasoningEffort, "low");
    assert.strictEqual(chosen.managerConfigPatch.reasoningBudget, 0, "0 is a real value: end a block at once");
    assert.strictEqual(chosen.reasoningEffort, "low");
    assert.strictEqual(chosen.reasoningBudget, 0);
    const big = build({ opts: { modelId: "m1.gguf", reasoningEffort: "max", reasoningBudget: 4096 } });
    assert.strictEqual(big.managerConfigPatch.reasoningEffort, "max");
    assert.strictEqual(big.managerConfigPatch.reasoningBudget, 4096);
    // Anything outside the server's vocabulary is the resting value, never a flag that could
    // make a template refuse every request.
    for (const bad of ["ultra", "HIGH", "", null, undefined, 3]) {
        const cfg = build({ opts: { modelId: "m1.gguf", reasoningEffort: bad } });
        assert.strictEqual(cfg.managerConfigPatch.reasoningEffort, "default", "level " + String(bad));
    }
    // A blank field (the option's own cleared state) or a mistyped one is "no limit".
    for (const bad of ["", null, undefined, "abc", -5, "-2", 1.9]) {
        const cfg = build({ opts: { modelId: "m1.gguf", reasoningBudget: bad } });
        assert.strictEqual(cfg.managerConfigPatch.reasoningBudget, -1, "budget " + String(bad));
    }
    // A start that predates both options still produces both, so a child never reads undefined.
    const old = build({ opts: { modelId: "m1.gguf" } });
    assert.strictEqual(old.managerConfigPatch.reasoningEffort, "default");
    assert.strictEqual(old.managerConfigPatch.reasoningBudget, -1);
});

test("an effort default of none is kept as the level it is", () => {
    const cfg = build({ opts: { modelId: "m1.gguf", reasoning: "on", reasoningEffort: "none" } });
    assert.strictEqual(cfg.managerConfigPatch.reasoningEffort, "none",
        "the bottom of the ladder the model offers; the front door enforces it, so no flag is needed for it");
});

test("the KV cache placement accepts every spelling and maps to the canonical three", () => {
    // The select's words and the checkbox era's booleans are the explicit placements; the
    // select's "auto" - and anything unrecognised, including an absent key - is the layers-first
    // resolution the manager runs once it knows the card.
    assert.strictEqual(build({ opts: { kvOffload: true } }).managerConfigPatch.kvOffload, true);
    assert.strictEqual(build({ opts: { kvOffload: false } }).managerConfigPatch.kvOffload, false);
    assert.strictEqual(build({ opts: { kvOffload: "on" } }).managerConfigPatch.kvOffload, true);
    assert.strictEqual(build({ opts: { kvOffload: "off" } }).managerConfigPatch.kvOffload, false);
    assert.strictEqual(build({ opts: { kvOffload: "auto" } }).managerConfigPatch.kvOffload, "auto");
    assert.strictEqual(build({ opts: { kvOffload: "junk" } }).managerConfigPatch.kvOffload, "auto");
    assert.strictEqual(build({}).managerConfigPatch.kvOffload, "auto");
    assert.strictEqual(build({}).kvOffload, "auto", "the resolved word travels for the status and the record");
});

test("the cold-storage mode maps junk to auto and reaches the patch, the result and the tuning", () => {
    for (const [value, want] of [["on", "on"], ["off", "off"], ["auto", "auto"], [undefined, "auto"], [true, "auto"], ["maybe", "auto"]]) {
        const cfg = build({ opts: { modelId: "m1.gguf", lazyMode: value, profiles: {} } });
        assert.strictEqual(cfg.managerConfigPatch.lazyMode, want, String(value));
        assert.strictEqual(cfg.lazyMode, want, String(value));
    }
    // The tuning objects carry the mode so the pre-device load-mode recommendation is
    // lazy-aware: a streaming cold tensor keeps mmap there too (where the manager would
    // otherwise recommend none for a user-set expert split).
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "startconfig-lazy-"));
    const modelsDir = path.join(dir, "models");
    fs.mkdirSync(modelsDir, { recursive: true });
    fs.writeFileSync(path.join(modelsDir, "m1.gguf"), "x");
    const entry = {
        id: "m1.gguf", arch: "llama", expertCount: 128, blockCount: 10,
        contextLengthTrain: null, bytes: 1024, expertBytes: 512, coldBytes: 512, coldLazyBytes: 512,
        hasVision: false, ftype: "", modelPath: path.join(modelsDir, "m1.gguf"),
        contextSize: 4096, gpuLayers: "auto", cpuMoe: true
    };
    const cfg = build({
        opts: { modelId: "m1.gguf", lazyMode: "auto", profiles: {} },
        entries: [entry], modelsDir, fs
    });
    assert.strictEqual(cfg.tunedTarget.loadMode, undefined,
        "a streaming cold tensor keeps the mapping instead of the expert none");
    assert.strictEqual(cfg.tunedTarget.coldBytes, 512, "the cold facts survive tuning");
    const cfgOff = build({
        opts: { modelId: "m1.gguf", lazyMode: "off", profiles: {} },
        entries: [entry], modelsDir, fs
    });
    assert.strictEqual(cfgOff.tunedTarget.loadMode, "none",
        "lazy off restores the expert-mapping recommendation");
});

test("the automatic MoE cache floor maps 0 to no floor and junk to the shipped default", () => {
    const MIN = 256;
    for (const [value, want] of [[0, 0], [512, 512], ["1024", 1024], [undefined, MIN], [-5, MIN], ["junk", MIN], ["", MIN]]) {
        const cfg = build({ opts: { modelId: "m1.gguf", moeCacheMinMib: value } });
        assert.strictEqual(cfg.managerConfigPatch.moeCacheMinMib, want, String(value));
        assert.strictEqual(cfg.moeCacheMinMib, want, String(value));
    }
});

test("the squeezed MoE opt-out survives the mapping only as a real false", () => {
    for (const [value, want] of [[true, true], [undefined, true], [false, false], ["off", true]]) {
        const cfg = build({ opts: { modelId: "m1.gguf", moeSqueezedKv: value } });
        assert.strictEqual(cfg.managerConfigPatch.moeSqueezedKv, want, String(value));
        assert.strictEqual(cfg.moeSqueezedKv, want, String(value));
    }
});

// --- The fork's further options ---------------------------------------------------------

test("the new server-level settings validate and land on the patch", () => {
    const cfg = build({ opts: {
        flashAttn: "off", moeCacheCpuShare: "0.5", fitCtxMin: 2048,
        cpuMask: "00ff", cpuRange: "0-7", cpuMaskBatch: "junk!!", cpuRangeBatch: "8-15",
        cpuStrict: true, cpuPrio: "-1", cpuPoll: 300
    } });
    const p = cfg.managerConfigPatch;
    assert.strictEqual(p.flashAttn, "off");
    assert.strictEqual(p.moeCacheCpuShare, 0.5);
    assert.strictEqual(p.fitCtxMin, 2048);
    assert.strictEqual(p.cpuMask, "00ff");
    assert.strictEqual(p.cpuRange, "0-7");
    assert.strictEqual(p.cpuMaskBatch, null, "a junk mask is dropped");
    assert.strictEqual(p.cpuRangeBatch, "8-15");
    assert.strictEqual(p.cpuStrict, true);
    assert.strictEqual(p.cpuPrio, -1);
    assert.strictEqual(p.cpuPoll, null, "an out-of-range polling level is dropped");
});

test("unknown flash-attn values restore the shipped on", () => {
    assert.strictEqual(build({ opts: { flashAttn: "maybe" } }).managerConfigPatch.flashAttn, "on");
    assert.strictEqual(build({ opts: {} }).managerConfigPatch.flashAttn, "on");
    assert.strictEqual(build({ opts: { flashAttn: "auto" } }).managerConfigPatch.flashAttn, "auto");
});

test("a MoE cache share outside 0-1 is dropped, 0 stays unset", () => {
    assert.strictEqual(build({ opts: { moeCacheCpuShare: 1.5 } }).managerConfigPatch.moeCacheCpuShare, null);
    assert.strictEqual(build({ opts: { moeCacheCpuShare: 0 } }).managerConfigPatch.moeCacheCpuShare, null);
    assert.strictEqual(build({ opts: { moeCacheCpuShare: "" } }).managerConfigPatch.moeCacheCpuShare, null);
    assert.strictEqual(build({ opts: { moeCacheCpuShare: 0.25 } }).managerConfigPatch.moeCacheCpuShare, 0.25);
});

test("an n-gram specTypeOverride forces the family and drops the detected draft", () => {
    const target = entry("m1.gguf", { draftPath: "/models/draft.gguf", specType: "draft-dspark", mtpCapable: false });
    const cfg = build({
        opts: { modelId: "m1.gguf" },
        profiles: { "m1.gguf": { specTypeOverride: "ngram-simple", draftMax: 5, draftMin: 1 } },
        entries: [target]
    });
    assert.strictEqual(cfg.tunedTarget.specType, "ngram-simple");
    assert.strictEqual(cfg.tunedTarget.draftPath, undefined, "the detected draft is not served");
    assert.strictEqual(cfg.tunedTarget.mtpCapable, undefined);
    assert.strictEqual(cfg.tunedTarget.specDraftNMax, 5, "the token bounds still apply");
    assert.strictEqual(cfg.tunedTarget.specDraftNMin, 1);
    const args = ModelArgs.buildModelArgs(cfg.tunedTarget, { host: "127.0.0.1", port: 8730 });
    assert.ok(args.indexOf("--spec-type") !== -1 && args[args.indexOf("--spec-type") + 1] === "ngram-simple");
    assert.strictEqual(args.indexOf("--model-draft"), -1);
});

test("specMode off still wins over an n-gram override", () => {
    const cfg = build({
        opts: { modelId: "m1.gguf" },
        profiles: { "m1.gguf": { specMode: "off", specTypeOverride: "ngram-simple" } }
    });
    assert.strictEqual(cfg.tunedTarget.specType, undefined);
    const args = ModelArgs.buildModelArgs(cfg.tunedTarget, { host: "127.0.0.1", port: 8730 });
    assert.strictEqual(args.indexOf("--spec-type"), -1);
});

test("the served model's extra shards and LoRA files are checked at start", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slr-extras-"));
    const real = path.join(dir, "real.gguf");
    fs.writeFileSync(real, "x");
    assert.throws(
        () => build({ opts: { modelId: "m1.gguf" }, profiles: { "m1.gguf": { extraShards: " /nope/engram.gguf " } } }),
        /The extra shard file does not exist: \/nope\/engram\.gguf/
    );
    assert.throws(
        () => build({ opts: { modelId: "m1.gguf" }, profiles: { "m1.gguf": { lora: "/nope/adapter.gguf" } } }),
        /The LoRA adapter file does not exist: \/nope\/adapter\.gguf/
    );
    const ok = build({ opts: { modelId: "m1.gguf" }, profiles: { "m1.gguf": {
        extraShards: " " + real + " ,  " + real,
        lora: real + ":0.8," + real
    } } });
    assert.strictEqual(ok.tunedTarget.extraShards, real + "," + real, "the list is normalised");
    assert.strictEqual(ok.tunedTarget.loraPlain, real);
    assert.strictEqual(ok.tunedTarget.loraScaledList, real + ":0.8");
    // A Windows-style path with a drive letter must not read as a scale.
    const win = build({ opts: { modelId: "m1.gguf" }, profiles: { "m1.gguf": { lora: real } } });
    assert.strictEqual(win.tunedTarget.loraPlain, real);
    assert.strictEqual(win.tunedTarget.loraScaledList, undefined);
    fs.rmSync(dir, { recursive: true, force: true });
});

test("a metadata override merges over the expert override and validates its parts", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slr-ovkv-"));
    const modelPath = path.join(dir, "m1.gguf");
    writeTinyGguf(modelPath, "llama", 8, 4);
    const cfg = build({
        opts: { modelId: "m1.gguf" },
        profiles: { "m1.gguf": { expertCount: 6, overrideKv: "llama.context_length=int:65536,rope.scaling=float:1.5" } },
        entries: [entry("m1.gguf", { modelPath: modelPath })]
    });
    assert.deepStrictEqual(cfg.tunedTarget.overrideKv, {
        "llama.expert_used_count": "int:6",
        "llama.context_length": "int:65536",
        "rope.scaling": "float:1.5"
    });
    assert.throws(
        () => build({ opts: { modelId: "m1.gguf" }, profiles: { "m1.gguf": { overrideKv: "nope" } } }),
        /Invalid metadata override "nope"/
    );
    fs.rmSync(dir, { recursive: true, force: true });
});

test("the per-model fork fields ride the profile onto the entry", () => {
    const cfg = build({
        opts: { modelId: "m1.gguf" },
        profiles: { "m1.gguf": { nCpuFfn: 6, swaFull: true, mmprojOffload: false,
            imageMinTokens: 64, imageMaxTokens: 4096, ngramSizeN: 10 } }
    });
    const t = cfg.tunedTarget;
    assert.strictEqual(t.nCpuFfn, 6);
    assert.strictEqual(t.swaFull, true);
    assert.strictEqual(t.mmprojOffload, false);
    assert.strictEqual(t.imageMinTokens, 64);
    assert.strictEqual(t.imageMaxTokens, 4096);
    assert.strictEqual(t.ngramSizeN, 10);
    // A dense model with no mmproj still carries mmprojOffload false; ModelArgs only emits
    // the flag beside an actual projector.
    const args = ModelArgs.buildModelArgs(t, { host: "127.0.0.1", port: 8730 });
    assert.strictEqual(args.indexOf("--no-mmproj-offload"), -1);
});

test("the b13171 server-level fit-ubatch and cpu-host-buffer knobs normalise", () => {
    const defaults = build({});
    assert.strictEqual(defaults.managerConfigPatch.fitUbatch, true);
    assert.strictEqual(defaults.managerConfigPatch.cpuHostBuffer, "auto");
    const off = build({ opts: { fitUbatch: false, cpuHostBuffer: "on" } });
    assert.strictEqual(off.managerConfigPatch.fitUbatch, false);
    assert.strictEqual(off.managerConfigPatch.cpuHostBuffer, "on");
    for (const value of ["off", "false"]) {
        assert.strictEqual(build({ opts: { fitUbatch: value } }).managerConfigPatch.fitUbatch, false, String(value));
    }
    for (const value of ["maybe", "on", true, 0, null]) {
        assert.strictEqual(build({ opts: { fitUbatch: value } }).managerConfigPatch.fitUbatch, true, String(value));
    }
    for (const value of ["junk", "off", false, null, undefined]) {
        assert.strictEqual(build({ opts: { cpuHostBuffer: value } }).managerConfigPatch.cpuHostBuffer, "auto", String(value));
    }
});

test("the b13171 profile fields reach the tuned entry and spec-off drops adaptive", () => {
    const cfg = build({
        entries: [entry("a.gguf")],
        profiles: { "a.gguf": { specDraftAdaptive: true, kvResident: 2048 } }
    });
    assert.strictEqual(cfg.tunedTarget.specDraftAdaptive, true);
    assert.strictEqual(cfg.tunedTarget.kvResident, 2048);
    const off = build({
        entries: [entry("a.gguf")],
        profiles: { "a.gguf": { specMode: "off", specDraftAdaptive: true } }
    });
    assert.strictEqual("specDraftAdaptive" in off.tunedTarget, false);
    const def = build({ entries: [entry("a.gguf")], profiles: { "a.gguf": {} } });
    assert.strictEqual(def.tunedTarget.specDraftAdaptive, undefined);
    assert.strictEqual(def.tunedTarget.kvResident, undefined);
});

// --- Local runtime build (runtimeTag) -------------------------------------------------------
// The "Local runtime build" option names the runtime/<tag> payload a start resolves. An
// unset option reads as null on the patch (the runtime module then uses its shipped pin);
// a configured value must LOOK like a payload tag, so a typo is refused here instead of
// surfacing later as a missing-manifest error. Whether the tag is installed is enforced
// where the payload is resolved (llmRuntime.js / dev/slr-runtime.js), which knows the
// runtime folder.
test("runtimeTag passes through onto the manager patch", () => {
    const cfg = build({ opts: { runtimeTag: "  b13536-mix-deadbee  " } });
    assert.strictEqual(cfg.managerConfigPatch.runtimeTag, "b13536-mix-deadbee");
    const plain = build({ opts: { runtimeTag: "b13536" } });
    assert.strictEqual(plain.managerConfigPatch.runtimeTag, "b13536");
});

test("runtimeTag defaults to null without the option or with a blank value", () => {
    assert.strictEqual(build({}).managerConfigPatch.runtimeTag, null);
    assert.strictEqual(build({ opts: { runtimeTag: "" } }).managerConfigPatch.runtimeTag, null);
    assert.strictEqual(build({ opts: { runtimeTag: "   " } }).managerConfigPatch.runtimeTag, null);
    assert.strictEqual(build({ opts: { runtimeTag: null } }).managerConfigPatch.runtimeTag, null);
});

test("a runtimeTag that is not a payload tag is refused", () => {
    for (const bad of ["../../etc", "latest", "b", "v3.1.0", "b12x33", "b123 mix"]) {
        assert.throws(() => build({ opts: { runtimeTag: bad } }),
            (err) => /not a runtime tag/.test(err.message), "expected refusal for: " + bad);
    }
});

// --- b13559 server options (disk prompt cache, MoE-cache fit, preemption, service socket) ---
// Every field is always on the patch; null/false reads as the build's own default (no flag
// sent), so a blanked option actively resets a previously started value. Junk folds to null
// rather than being refused - these are best-effort tuning knobs.
test("the b13559 server options normalize onto the patch", () => {
    const cfg = build({ opts: {
        cacheDiskEnabled: true, cacheDisk: "  /tmp/promptcache  ", cacheDiskMaxSize: "-1",
        cacheDiskMinTokens: "512",
        moeCacheFit: true, preemptPolicy: "fcfs", preemptRam: "4096",
        preemptRecompute: "on", kvUnifiedPreempt: "off", chatInputSpecial: "off",
        serviceSock: " /tmp/llama.sock "
    } });
    const p = cfg.managerConfigPatch;
    assert.strictEqual(p.cacheDisk, "/tmp/promptcache");
    assert.strictEqual(p.cacheDiskMaxSizeMiB, -1);
    assert.strictEqual(p.cacheDiskMinTokens, 512);
    assert.strictEqual(p.moeCacheFit, true);
    assert.strictEqual(p.preemptPolicy, "fcfs");
    assert.strictEqual(p.preemptRamMiB, 4096);
    assert.strictEqual(p.preemptRecompute, "on");
    assert.strictEqual(p.kvUnifiedPreempt, "off");
    assert.strictEqual(p.chatInputSpecial, "off");
    assert.strictEqual(p.serviceSock, "/tmp/llama.sock");
});

test("blank, mistyped and out-of-range b13559 values fold to the build default", () => {
    const cfg = build({ opts: {
        cacheDiskEnabled: true, cacheDisk: "   ", cacheDiskMaxSize: "abc", cacheDiskMinTokens: "-4",
        moeCacheFit: "no", preemptPolicy: "lifo", preemptRam: "0",
        preemptRecompute: "auto", kvUnifiedPreempt: 1, chatInputSpecial: null,
        serviceSock: ""
    } });
    const p = cfg.managerConfigPatch;
    // Ticked, but blank/junk fields: the path resolves to the app folder and the size to the
    // 5120 MiB default; the min-tokens junk folds to the build default.
    assert.strictEqual(p.cacheDisk, "/prompt-cache"); // dirname(modelsDir=/models) is /
    assert.strictEqual(p.cacheDiskMaxSizeMiB, 5120);
    assert.strictEqual(p.cacheDiskMinTokens, null);
    // Unticked, nothing is written even with a path set.
    const off = build({ opts: { cacheDiskEnabled: false, cacheDisk: "/tmp/pc", cacheDiskMaxSize: "512" } });
    assert.strictEqual(off.managerConfigPatch.cacheDisk, null);
    assert.strictEqual(off.managerConfigPatch.cacheDiskMaxSizeMiB, null);
    assert.strictEqual(off.managerConfigPatch.cacheDiskMinTokens, null);
    assert.strictEqual(p.moeCacheFit, false);
    assert.strictEqual(p.preemptPolicy, null);
    assert.strictEqual(p.preemptRamMiB, null);
    assert.strictEqual(p.preemptRecompute, null);
    assert.strictEqual(p.kvUnifiedPreempt, null);
    assert.strictEqual(p.chatInputSpecial, null);
    assert.strictEqual(p.serviceSock, null);
});

test("preempt-ram accepts a positive MiB cap and the -1 unlimited form", () => {
    assert.strictEqual(build({ opts: { preemptRam: "-1" } }).managerConfigPatch.preemptRamMiB, -1);
    assert.strictEqual(build({ opts: { preemptRam: 8192 } }).managerConfigPatch.preemptRamMiB, 8192);
    assert.strictEqual(build({ opts: { preemptRam: "-2" } }).managerConfigPatch.preemptRamMiB, null);
});

// --- disk prompt cache master switch --------------------------------------------------------
// "Enable disk prompt cache" is the one-checkbox opt-in: unticked, nothing is written;
// ticked with an empty path, the app resolves data/llama/prompt-cache (built from the models
// directory) and an empty max size to the 5120 MiB SLR default (measured: a full 236k-token
// session is ~2.4 GiB of state on Qwen4-35B-A3B and ~4.6 GiB on Spark-X2.6-4B).
test("the disk cache master switch resolves the default folder and size", () => {
    const cfg = build({ opts: { cacheDiskEnabled: true } });
    const p = cfg.managerConfigPatch;
    assert.strictEqual(p.cacheDisk, "/prompt-cache"); // dirname(modelsDir=/models) is /
    assert.strictEqual(p.cacheDiskMaxSizeMiB, 5120);
    assert.strictEqual(p.cacheDiskMinTokens, null);
});

test("an explicit path and size win over the disk cache defaults", () => {
    const cfg = build({ opts: {
        cacheDiskEnabled: "true", cacheDisk: "/mnt/fastdrive/pc", cacheDiskMaxSize: "8192",
        cacheDiskMinTokens: "256"
    } });
    const p = cfg.managerConfigPatch;
    assert.strictEqual(p.cacheDisk, "/mnt/fastdrive/pc");
    assert.strictEqual(p.cacheDiskMaxSizeMiB, 8192);
    assert.strictEqual(p.cacheDiskMinTokens, 256);
});

// --- b13656 additions -----------------------------------------------------------------------
test('the b13656 server options normalize onto the patch', () => {
    const cfg = build({ opts: {
        kvOffloadDir: ' /tmp/kvpage ', promptHints: 'off'
    } });
    const p = cfg.managerConfigPatch;
    assert.strictEqual(p.kvOffloadDir, '/tmp/kvpage');
    assert.strictEqual(p.promptHints, 'off');
    const def = build({ opts: { kvOffloadDir: '', promptHints: 'maybe' } });
    assert.strictEqual(def.managerConfigPatch.kvOffloadDir, null);
    assert.strictEqual(def.managerConfigPatch.promptHints, null);
});

// --- b13656 context/load/placement/RoPE options ---------------------------------------------
test("the context, load and placement options normalize onto the patch", () => {
    const cfg = build({ opts: {
        contextShift: "on", warmup: "off", checkTensors: true, repack: "off", opOffload: "on",
        numa: "distribute", noHost: true, rpcServers: " 10.0.0.2:50052 ", kvUnifiedPerSlot: "16384",
        ropeScaling: "yarn", ropeScale: "4", ropeFreqBase: "5000000", ropeFreqScale: "0.25",
        yarnOrigCtx: "32768", yarnExtFactor: "-1", yarnAttnFactor: "1.75",
        yarnBetaSlow: "32", yarnBetaFast: "0.5"
    } });
    const p = cfg.managerConfigPatch;
    assert.strictEqual(p.contextShift, "on");
    assert.strictEqual(p.warmup, "off");
    assert.strictEqual(p.checkTensors, true);
    assert.strictEqual(p.repack, "off");
    assert.strictEqual(p.opOffload, "on");
    assert.strictEqual(p.numa, "distribute");
    assert.strictEqual(p.noHost, true);
    assert.strictEqual(p.rpcServers, "10.0.0.2:50052");
    assert.strictEqual(p.kvUnifiedPerSlot, 16384);
    assert.strictEqual(p.ropeScaling, "yarn");
    assert.strictEqual(p.ropeScale, 4);
    assert.strictEqual(p.ropeFreqBase, 5000000);
    assert.strictEqual(p.ropeFreqScale, 0.25);
    assert.strictEqual(p.yarnOrigCtx, 32768);
    assert.strictEqual(p.yarnExtFactor, -1);
    assert.strictEqual(p.yarnAttnFactor, 1.75);
    assert.strictEqual(p.yarnBetaSlow, 32);
    assert.strictEqual(p.yarnBetaFast, 0.5);
});

test("junk in the context, load and placement options folds to the build default", () => {
    const cfg = build({ opts: {
        contextShift: "maybe", warmup: 1, checkTensors: "no", repack: "", opOffload: null,
        numa: "aggressive", noHost: "no", rpcServers: "  ", kvUnifiedPerSlot: "0",
        ropeScaling: "yarnn", ropeScale: "-2", ropeFreqBase: "abc", ropeFreqScale: null,
        yarnOrigCtx: "-5", yarnExtFactor: "x"
    } });
    const p = cfg.managerConfigPatch;
    assert.strictEqual(p.contextShift, null);
    assert.strictEqual(p.warmup, null);
    assert.strictEqual(p.checkTensors, false);
    assert.strictEqual(p.repack, null);
    assert.strictEqual(p.opOffload, null);
    assert.strictEqual(p.numa, null);
    assert.strictEqual(p.noHost, false);
    assert.strictEqual(p.rpcServers, null);
    assert.strictEqual(p.kvUnifiedPerSlot, null);
    assert.strictEqual(p.ropeScaling, null);
    assert.strictEqual(p.ropeScale, null);
    assert.strictEqual(p.ropeFreqBase, null);
    assert.strictEqual(p.ropeFreqScale, null);
    assert.strictEqual(p.yarnOrigCtx, null);
    assert.strictEqual(p.yarnExtFactor, null);
});

// --- per-model default sampling (third-party clients) ---------------------------------------
// Stored in the model profile and mapped onto that model's entry. Blank/absent fields leave
// the key out, so ModelArgs emits no flag and llama-server keeps its own default. Zero and -1
// are real values.
test("per-model sampling defaults map from the profile onto the tuned entry", () => {
    const cfg = build({ entries: [entry("a.gguf")], profiles: { "a.gguf": {
        samplingSamplers: "penalties;top_p;temperature", samplingSeed: -1,
        samplingIgnoreEos: true, samplingTemperature: 0.7, samplingTopK: 0, samplingTopP: 0.9,
        samplingMinP: 0.03, samplingTopNSigma: 1.5, samplingXtcProbability: 0.5,
        samplingXtcThreshold: 0.2, samplingTypicalP: 0.8, samplingRepeatLastN: 32,
        samplingRepeatPenalty: 1.1, samplingPresencePenalty: 0.2, samplingFrequencyPenalty: 0.1,
        samplingPenalizePrompt: "off", samplingDryMultiplier: 0.8, samplingDryBase: 1.5,
        samplingDryAllowedLength: 3, samplingDryPenaltyLastN: 40,
        samplingDrySequenceBreaker: "none", samplingAdaptiveTarget: 0.5,
        samplingAdaptiveDecay: 0.85, samplingDynatempRange: 0.2, samplingDynatempExp: 0.9,
        samplingMirostat: 2, samplingMirostatLr: 0.2, samplingMirostatEnt: 4.5
    } } });
    const t = cfg.tunedTarget;
    assert.strictEqual(t.samplingSamplers, "penalties;top_p;temperature");
    assert.strictEqual(t.samplingSeed, -1);
    assert.strictEqual(t.samplingIgnoreEos, true);
    assert.strictEqual(t.samplingTemperature, 0.7);
    assert.strictEqual(t.samplingTopK, 0);
    assert.strictEqual(t.samplingTopP, 0.9);
    assert.strictEqual(t.samplingMinP, 0.03);
    assert.strictEqual(t.samplingTopNSigma, 1.5);
    assert.strictEqual(t.samplingXtcProbability, 0.5);
    assert.strictEqual(t.samplingXtcThreshold, 0.2);
    assert.strictEqual(t.samplingTypicalP, 0.8);
    assert.strictEqual(t.samplingRepeatLastN, 32);
    assert.strictEqual(t.samplingRepeatPenalty, 1.1);
    assert.strictEqual(t.samplingPresencePenalty, 0.2);
    assert.strictEqual(t.samplingFrequencyPenalty, 0.1);
    assert.strictEqual(t.samplingPenalizePrompt, "off");
    assert.strictEqual(t.samplingDryMultiplier, 0.8);
    assert.strictEqual(t.samplingDryBase, 1.5);
    assert.strictEqual(t.samplingDryAllowedLength, 3);
    assert.strictEqual(t.samplingDryPenaltyLastN, 40);
    assert.strictEqual(t.samplingDrySequenceBreaker, "none");
    assert.strictEqual(t.samplingAdaptiveTarget, 0.5);
    assert.strictEqual(t.samplingAdaptiveDecay, 0.85);
    assert.strictEqual(t.samplingDynatempRange, 0.2);
    assert.strictEqual(t.samplingDynatempExp, 0.9);
    assert.strictEqual(t.samplingMirostat, 2);
    assert.strictEqual(t.samplingMirostatLr, 0.2);
    assert.strictEqual(t.samplingMirostatEnt, 4.5);
});

test("junk in per-model sampling fields is dropped at the entry boundary", () => {
    const cfg = build({ entries: [entry("a.gguf")], profiles: { "a.gguf": {
        samplingSamplers: "   ", samplingSeed: "abc", samplingIgnoreEos: "no",
        samplingTemperature: "warm", samplingTopK: 1.5, samplingTopP: null,
        samplingMinP: "", samplingTopNSigma: "x", samplingXtcProbability: "",
        samplingXtcThreshold: "", samplingTypicalP: "", samplingRepeatLastN: 2.5,
        samplingRepeatPenalty: "", samplingPresencePenalty: "", samplingFrequencyPenalty: "",
        samplingPenalizePrompt: "maybe", samplingDryMultiplier: "", samplingDryBase: "",
        samplingDryAllowedLength: "4", samplingDryPenaltyLastN: 0,
        samplingDrySequenceBreaker: "  ", samplingAdaptiveTarget: "", samplingAdaptiveDecay: "",
        samplingDynatempRange: "", samplingDynatempExp: "", samplingMirostat: 1.2,
        samplingMirostatLr: "", samplingMirostatEnt: ""
    } } });
    const t = cfg.tunedTarget;
    const absent = ["samplingSamplers", "samplingSeed", "samplingIgnoreEos",
        "samplingTemperature", "samplingTopK", "samplingTopP", "samplingMinP",
        "samplingTopNSigma", "samplingXtcProbability", "samplingXtcThreshold",
        "samplingTypicalP", "samplingRepeatLastN", "samplingRepeatPenalty",
        "samplingPresencePenalty", "samplingFrequencyPenalty", "samplingPenalizePrompt",
        "samplingDryMultiplier", "samplingDryBase", "samplingDryAllowedLength",
        "samplingDrySequenceBreaker", "samplingAdaptiveTarget", "samplingAdaptiveDecay",
        "samplingDynatempRange", "samplingDynatempExp", "samplingMirostat",
        "samplingMirostatLr", "samplingMirostatEnt"];
    for (const k of absent) assert.strictEqual(k in t, false, k + " must be absent from the entry");
    // 0 is a real value and survives (dry penalty last n = 0 disables it).
    assert.strictEqual(t.samplingDryPenaltyLastN, 0);
});
