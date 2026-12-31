"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const ModelArgs = require("../lib/ModelArgs");

const ENTRY = {
    id: "MiniCPM5-2B-heretic-abliterated-Q8_0.gguf",
    modelPath: "/models/MiniCPM5.gguf",
    arch: "llama", expertCount: null,
    contextSize: 32768, gpuLayers: 0, kvTypeK: "q8_0", kvTypeV: "q8_0",
    loadMode: "mmap", cpuMoe: false, cpuMoeLayers: "", splitMode: "", tensorSplit: "",
    mainGpu: "", overrideTensor: ""
};
const GLOBALS = { host: "127.0.0.1", port: 41234, threads: 6, cacheRamMiB: 4096, ctxCheckpoints: 16 };

function has(args, flag, value) {
    const i = args.indexOf(flag);
    return i !== -1 && (value === undefined || args[i + 1] === String(value));
}

test("emits the model's own settings as real arguments", () => {
    const a = ModelArgs.buildModelArgs(ENTRY, GLOBALS);
    assert.ok(has(a, "-m", "/models/MiniCPM5.gguf"));
    assert.ok(has(a, "--alias", ENTRY.id));
    assert.ok(has(a, "--host", "127.0.0.1"));
    assert.ok(has(a, "--port", 41234));
    assert.ok(has(a, "-c", 32768));
    assert.ok(has(a, "-ngl", 0));
    assert.ok(has(a, "--cache-type-k", "q8_0"));
    assert.ok(has(a, "--cache-type-v", "q8_0"));
    assert.ok(has(a, "--load-mode", "mmap"));
    assert.ok(has(a, "--threads", 6));
    assert.ok(has(a, "--metrics"));
    assert.ok(has(a, "--jinja"));
    assert.ok(has(a, "--offline"));
});
test("omits every setting the model has not set", () => {
    const a = ModelArgs.buildModelArgs({ id: "x.gguf", modelPath: "/m/x.gguf" }, GLOBALS);
    for (const flag of ["-c", "-ngl", "--cache-type-k", "--cache-type-v", "--batch-size", "--ubatch-size", "--load-mode", "--override-tensor", "--split-mode", "--tensor-split", "--main-gpu", "--override-kv", "--model-draft", "--spec-type", "--spec-draft-type-k", "--spec-draft-type-v", "--spec-draft-p-min", "--moe-cache-mib", "--spec-draft-n-ubatch", "--mmproj", "--chat-template-file"]) {
        assert.strictEqual(a.indexOf(flag), -1, flag + " must be omitted when unset");
    }
});
test("never emits the tuning knob the retired preset parser rejected", () => {
    // Moved from Preset.test.js: the old INI generator carefully omitted spec-draft-conf-min
    // because the pinned engine's preset parser refused it. The per-model CLI path has no
    // --spec-draft-conf-min flag, and must never grow one. (spec-draft-p-min is a real flag on
    // this engine and is covered by the p-min tests below.)
    const a = ModelArgs.buildModelArgs(Object.assign({}, ENTRY, {
        specType: "draft-mtp", specDraftConfMin: 0, specDraftPMin: 0.5
    }), GLOBALS);
    assert.strictEqual(a.indexOf("--spec-draft-conf-min"), -1, "--spec-draft-conf-min must never be emitted");
});
test("always raises verbosity so the placement report is parseable", () => {
    // The Offload/Draft offload status lines are parsed from the per-buffer placement llama.cpp
    // prints only at debug verbosity, and that report is the only way to verify a placement
    // choice worked. That holds for an explicit layer count exactly as for auto (a user who
    // forces -ngl 32 must be able to see where the weights went), so the report is unconditional.
    const auto = ModelArgs.buildModelArgs(Object.assign({}, ENTRY, { gpuLayers: "auto" }), GLOBALS);
    assert.ok(has(auto, "--verbosity", 4));
    const unset = ModelArgs.buildModelArgs({ id: "x.gguf", modelPath: "/m/x.gguf" }, GLOBALS);
    assert.ok(has(unset, "--verbosity", 4));
    const explicit = ModelArgs.buildModelArgs(Object.assign({}, ENTRY, { gpuLayers: 20 }), GLOBALS);
    assert.ok(has(explicit, "--verbosity", 4), "a manual layer count still needs the placement report");
    const cpu = ModelArgs.buildModelArgs(Object.assign({}, ENTRY, { gpuLayers: 0 }), GLOBALS);
    assert.ok(has(cpu, "--verbosity", 4));
});
test("emits speculation, projector, template and the expert override", () => {
    const a = ModelArgs.buildModelArgs(Object.assign({}, ENTRY, {
        arch: "qwen35moe", expertCount: 256, overrideKv: { "qwen35moe.expert_used_count": "int:3" },
        draftPath: "/m/draft.gguf", specType: "draft-dspark", specDraftNMax: 2, specDraftNMin: 0,
        mmprojPath: "/m/mm.gguf", chatTemplatePath: "/t/x.jinja"
    }), GLOBALS);
    assert.ok(has(a, "--override-kv", "qwen35moe.expert_used_count=int:3"));
    assert.ok(has(a, "--model-draft", "/m/draft.gguf"));
    assert.ok(has(a, "--spec-type", "draft-dspark"));
    assert.ok(has(a, "--spec-draft-n-max", 2));
    assert.ok(has(a, "--spec-draft-n-min", 0));
    assert.ok(has(a, "--mmproj", "/m/mm.gguf"));
    assert.ok(has(a, "--chat-template-file", "/t/x.jinja"));
});
test("an embedded MTP head emits spec-type with no model-draft", () => {
    const a = ModelArgs.buildModelArgs(Object.assign({}, ENTRY, { specType: "draft-mtp" }), GLOBALS);
    assert.ok(has(a, "--spec-type", "draft-mtp"));
    assert.strictEqual(a.indexOf("--model-draft"), -1);
});
test("emits the MoE CPU flags and the thread-batch override", () => {
    const a = ModelArgs.buildModelArgs(Object.assign({}, ENTRY, { cpuMoe: true, cpuMoeLayers: 18 }), Object.assign({}, GLOBALS, { threadsBatch: 8 }));
    assert.ok(has(a, "--cpu-moe"));
    assert.ok(has(a, "--n-cpu-moe", 18));
    assert.ok(has(a, "--threads-batch", 8));
});
test("suppresses --threads-batch when it equals --threads", () => {
    const a = ModelArgs.buildModelArgs(ENTRY, Object.assign({}, GLOBALS, { threadsBatch: GLOBALS.threads }));
    assert.strictEqual(a.indexOf("--threads-batch"), -1);
});
test("emits --parallel from the entry for a positive integer only, ignoring any global", () => {
    const on = ModelArgs.buildModelArgs(Object.assign({}, ENTRY, { parallelSlots: 8 }), GLOBALS);
    assert.ok(has(on, "--parallel", 8));
    for (const value of ["", 0, -1, "8", "abc", 2.5, NaN, null, undefined]) {
        const off = ModelArgs.buildModelArgs(Object.assign({}, ENTRY, { parallelSlots: value }), GLOBALS);
        assert.strictEqual(off.indexOf("--parallel"), -1, "--parallel must be omitted for " + String(value));
    }
    // A parallel value on the globals is dead: the setting is per model now.
    const globalOnly = ModelArgs.buildModelArgs(ENTRY, Object.assign({}, GLOBALS, { parallel: 8 }));
    assert.strictEqual(globalOnly.indexOf("--parallel"), -1, "the globals must not emit --parallel");
});
test("emits --slot-save-path", () => {
    const a = ModelArgs.buildModelArgs(ENTRY, Object.assign({}, GLOBALS, { slotSavePath: "/saves" }));
    assert.ok(has(a, "--slot-save-path", "/saves"));
});
test("kv flags default to the positive form", () => {
    const a = ModelArgs.buildModelArgs(ENTRY, GLOBALS);
    assert.ok(has(a, "--kv-unified"));
    assert.ok(has(a, "--kv-offload"));
});
test("kv flags emit the negative form when disabled", () => {
    const a = ModelArgs.buildModelArgs(ENTRY, Object.assign({}, GLOBALS, { kvUnified: false, kvOffload: false }));
    assert.ok(has(a, "--no-kv-unified"));
    assert.ok(has(a, "--no-kv-offload"));
    assert.strictEqual(a.indexOf("--kv-unified"), -1);
    assert.strictEqual(a.indexOf("--kv-offload"), -1);
});
test("emits the device, flash-attn and cache server args the old router received", () => {
    const a = ModelArgs.buildModelArgs(ENTRY, Object.assign({}, GLOBALS, {
        device: "Vulkan0", flashAttn: "on", cacheReuseChunk: 256, cachePrompt: true, cacheIdleSlots: true
    }));
    assert.ok(has(a, "--device", "Vulkan0"));
    assert.ok(has(a, "--flash-attn", "on"));
    assert.ok(has(a, "--cache-reuse", 256));
    assert.ok(has(a, "--cache-prompt"));
    assert.ok(has(a, "--cache-idle-slots"));
});
test("omits the device flag and cache toggles when they are unset", () => {
    const a = ModelArgs.buildModelArgs(ENTRY, GLOBALS);
    for (const flag of ["--device", "--flash-attn", "--cache-reuse", "--cache-prompt", "--cache-idle-slots"]) {
        assert.strictEqual(a.indexOf(flag), -1, flag + " must be omitted when unset");
    }
});
test("--reasoning is emitted from the globals and defaults to off", () => {
    const a = ModelArgs.buildModelArgs(ENTRY, Object.assign({}, GLOBALS, { reasoning: "off" }));
    assert.ok(has(a, "--reasoning", "off"));
});
test("--reasoning is omitted when the globals do not carry a value", () => {
    const a = ModelArgs.buildModelArgs(ENTRY, GLOBALS);
    assert.strictEqual(a.indexOf("--reasoning"), -1);
});
test("the split KV types are emitted from their own fields", () => {
    const args = ModelArgs.buildModelArgs({ modelPath: "m.gguf", kvTypeK: "f16", kvTypeV: "q8_0" }, { port: 1234 });
    assert.deepStrictEqual(args.slice(args.indexOf("--cache-type-k"), args.indexOf("--cache-type-k") + 2), ["--cache-type-k", "f16"]);
    assert.deepStrictEqual(args.slice(args.indexOf("--cache-type-v"), args.indexOf("--cache-type-v") + 2), ["--cache-type-v", "q8_0"]);
});
test("batch sizes are emitted only for positive integers", () => {
    assert.strictEqual(ModelArgs.buildModelArgs({ modelPath: "m.gguf", batchSize: 1024, ubatchSize: 256 }, {}).indexOf("--batch-size") !== -1, true);
    assert.strictEqual(ModelArgs.buildModelArgs({ modelPath: "m.gguf", batchSize: 0, ubatchSize: -1 }, {}).indexOf("--batch-size"), -1);
    assert.strictEqual(ModelArgs.buildModelArgs({ modelPath: "m.gguf", batchSize: 1.5 }, {}).indexOf("--batch-size"), -1);
    assert.strictEqual(ModelArgs.buildModelArgs({ modelPath: "m.gguf" }, {}).indexOf("--ubatch-size"), -1);
});
test("one draft KV type fills both draft flags; p-min is emitted when set, including zero", () => {
    const args = ModelArgs.buildModelArgs({ modelPath: "m.gguf", draftPath: "d.gguf", draftKvType: "f16", specDraftPMin: 0 }, {});
    const k = args.indexOf("--spec-draft-type-k");
    assert.deepStrictEqual(args.slice(k, k + 2), ["--spec-draft-type-k", "f16"]);
    const v = args.indexOf("--spec-draft-type-v");
    assert.deepStrictEqual(args.slice(v, v + 2), ["--spec-draft-type-v", "f16"]);
    const p = args.indexOf("--spec-draft-p-min");
    assert.deepStrictEqual(args.slice(p, p + 2), ["--spec-draft-p-min", "0"]);
});
test("p-min and draft KV are omitted when empty", () => {
    const args = ModelArgs.buildModelArgs({ modelPath: "m.gguf", specDraftPMin: "", draftKvType: "" }, {});
    assert.strictEqual(args.indexOf("--spec-draft-p-min"), -1);
    assert.strictEqual(args.indexOf("--spec-draft-type-k"), -1);
});
test("draft offload flags are emitted only when a draft is paired", () => {
    const args = ModelArgs.buildModelArgs({
        id: "m", modelPath: "/m.gguf", contextSize: 4096, gpuLayers: "auto",
        draftPath: "/d.gguf", specType: "draft-mtp",
        draftGpuLayers: 99, draftCpuMoe: true
    }, { port: 1234 });
    assert.ok(args.includes("--spec-draft-ngl"), "draft ngl emitted");
    assert.strictEqual(args[args.indexOf("--spec-draft-ngl") + 1], "99");
    assert.ok(args.includes("--spec-draft-cpu-moe"), "draft cpu-moe emitted");
});

test("draft offload flags are absent without a draft", () => {
    const args = ModelArgs.buildModelArgs({
        id: "m", modelPath: "/m.gguf", contextSize: 4096, gpuLayers: "auto",
        draftGpuLayers: 99, draftCpuMoe: true
    }, { port: 1234 });
    assert.ok(!args.includes("--spec-draft-ngl"), "no draft, no draft ngl");
    assert.ok(!args.includes("--spec-draft-cpu-moe"), "no draft, no draft cpu-moe");
});

test("draft MoE switches are mutually exclusive, the broad one wins", () => {
    const args = ModelArgs.buildModelArgs({
        id: "m", modelPath: "/m.gguf", contextSize: 4096, draftPath: "/d.gguf", specType: "draft-mtp",
        draftCpuMoe: true, draftCpuMoeLayers: 3
    }, { port: 1234 });
    assert.ok(args.includes("--spec-draft-cpu-moe"));
    assert.ok(!args.includes("--spec-draft-n-cpu-moe"), "n-cpu-moe dropped when cpu-moe is set");
});

test("--moe-cache-mib is emitted only for a real positive size on a MoE model", () => {
    const args = ModelArgs.buildModelArgs({
        id: "m", modelPath: "/m.gguf", contextSize: 4096, expertCount: 128, moeCacheMib: 2048
    }, { port: 1234 });
    assert.ok(has(args, "--moe-cache-mib", 2048));

    for (const bad of [undefined, null, "", 0, -512]) {
        const without = ModelArgs.buildModelArgs({
            id: "m", modelPath: "/m.gguf", contextSize: 4096, expertCount: 128, moeCacheMib: bad
        }, { port: 1234 });
        assert.strictEqual(without.indexOf("--moe-cache-mib"), -1, "not emitted for " + String(bad));
    }

    // A dense model must never see the flag: llama.cpp refuses the whole start otherwise
    // ("MoE cache requires a MoE model", measured on b12110).
    for (const dense of [undefined, null, 0]) {
        const refused = ModelArgs.buildModelArgs({
            id: "m", modelPath: "/m.gguf", contextSize: 4096, expertCount: dense, moeCacheMib: 2048
        }, { port: 1234 });
        assert.strictEqual(refused.indexOf("--moe-cache-mib"), -1, "dense model (" + String(dense) + ") must not emit it");
    }
});

test("--spec-draft-n-ubatch rides the draft block and needs a draft", () => {
    const args = ModelArgs.buildModelArgs({
        id: "m", modelPath: "/m.gguf", contextSize: 4096, draftPath: "/d.gguf", specType: "draft-mtp",
        draftUbatchSize: 256
    }, { port: 1234 });
    assert.ok(has(args, "--spec-draft-n-ubatch", 256));

    const noDraft = ModelArgs.buildModelArgs({
        id: "m", modelPath: "/m.gguf", contextSize: 4096, draftUbatchSize: 256
    }, { port: 1234 });
    assert.ok(!noDraft.includes("--spec-draft-n-ubatch"), "no draft, no draft ubatch");
});

test("--cache-ram takes llama.cpp's 'auto' when the option is on, and the MiB otherwise", () => {
    assert.strictEqual(has(ModelArgs.buildModelArgs(ENTRY, GLOBALS), "--cache-ram", 4096), true,
        "without the option the MiB are sent, as before");
    assert.strictEqual(has(ModelArgs.buildModelArgs(ENTRY, Object.assign({}, GLOBALS, { cacheRamAuto: false })), "--cache-ram", 4096), true);
    const auto = ModelArgs.buildModelArgs(ENTRY, Object.assign({}, GLOBALS, { cacheRamAuto: true }));
    assert.strictEqual(has(auto, "--cache-ram", "auto"), true);
    assert.strictEqual(auto.filter((a) => a === "--cache-ram").length, 1, "--cache-ram is given exactly once");
});

test("--fit-target is emitted on the GPU path only", () => {
    const withGpu = ModelArgs.buildModelArgs({ id: "m", modelPath: "/m.gguf", fitTarget: 512 },
        { port: 1234, device: "Vulkan0" });
    const i = withGpu.indexOf("--fit-target");
    assert.ok(i !== -1, "emitted with a device");
    assert.strictEqual(withGpu[i + 1], "512");

    const withoutGpu = ModelArgs.buildModelArgs({ id: "m", modelPath: "/m.gguf", fitTarget: 512 },
        { port: 1234 });
    assert.ok(withoutGpu.indexOf("--fit-target") === -1, "omitted without a device");
});

test("argument order groups the new flags where the plan says", () => {
    const args = ModelArgs.buildModelArgs({ modelPath: "m.gguf", kvTypeK: "f16", kvTypeV: "q8_0", batchSize: 1024, ubatchSize: 256,
        draftPath: "d.gguf", specType: "draft-mtp", draftKvType: "f16", specDraftNMin: 0, specDraftPMin: 0.25 }, {});
    assert.ok(args.indexOf("--cache-type-v") < args.indexOf("--batch-size"));
    assert.ok(args.indexOf("--batch-size") < args.indexOf("--ubatch-size"));
    assert.ok(args.indexOf("--model-draft") < args.indexOf("--spec-draft-type-k"));
    assert.ok(args.indexOf("--spec-draft-n-min") < args.indexOf("--spec-draft-p-min"));
});

test("--reasoning-effort and --reasoning-budget are emitted only where the server is the one acting", () => {
    const low = ModelArgs.buildModelArgs(ENTRY, Object.assign({}, GLOBALS, { reasoningEffort: "low", reasoningBudget: 2048 }));
    assert.ok(has(low, "--reasoning-effort", "low"));
    assert.ok(has(low, "--reasoning-budget", "2048"));
    // The resting values are the server's own defaults and emit nothing.
    const resting = ModelArgs.buildModelArgs(ENTRY, Object.assign({}, GLOBALS, { reasoningEffort: "default", reasoningBudget: -1 }));
    assert.strictEqual(resting.indexOf("--reasoning-effort"), -1);
    assert.strictEqual(resting.indexOf("--reasoning-budget"), -1);
    // An effort of none and a budget of 0 are enforced by the front door per request; the server's
    // own --reasoning-budget 0 only ends a block the moment it opens, and the model opens the next.
    const enforced = ModelArgs.buildModelArgs(ENTRY, Object.assign({}, GLOBALS, { reasoningEffort: "none", reasoningBudget: 0 }));
    assert.strictEqual(enforced.indexOf("--reasoning-effort"), -1);
    assert.strictEqual(enforced.indexOf("--reasoning-budget"), -1);
    // Globals that carry nothing at all (an older caller) emit nothing either.
    const bare = ModelArgs.buildModelArgs(ENTRY, GLOBALS);
    assert.strictEqual(bare.indexOf("--reasoning-effort"), -1);
    assert.strictEqual(bare.indexOf("--reasoning-budget"), -1);
});

test("emits the engine's 'all' spelling verbatim for the GPU and draft layer counts", () => {
    // -ngl all is the engine's own "every layer plus the output weights" (its --help names it);
    // the shipped build honours it (measured: full model buffer on the GPU).
    const a = ModelArgs.buildModelArgs(Object.assign({}, ENTRY, { gpuLayers: "all" }), GLOBALS);
    assert.ok(has(a, "-ngl", "all"));
    const d = ModelArgs.buildModelArgs(Object.assign({}, ENTRY, {
        gpuLayers: "all", draftPath: "/models/draft.gguf", draftGpuLayers: "all", specType: "draft-dflash"
    }), GLOBALS);
    assert.ok(has(d, "--spec-draft-ngl", "all"));
});

test("a per-model cache placement overrides the server-level switch", () => {
    // The "auto" setting is resolved per model at start and stamped on the entry; the stamp
    // wins over the globals, which may still carry the unresolved word.
    const off = ModelArgs.buildModelArgs(Object.assign({}, ENTRY, { kvOffload: false }),
        Object.assign({}, GLOBALS, { kvOffload: "auto" }));
    assert.ok(off.includes("--no-kv-offload") && !off.includes("--kv-offload"));
    const on = ModelArgs.buildModelArgs(Object.assign({}, ENTRY, { kvOffload: true }),
        Object.assign({}, GLOBALS, { kvOffload: "auto" }));
    assert.ok(on.includes("--kv-offload") && !on.includes("--no-kv-offload"));
    // Without a stamp the globals decide, and an unresolved "auto" falls to the engine's own
    // default (offload on).
    const globalOff = ModelArgs.buildModelArgs(ENTRY, Object.assign({}, GLOBALS, { kvOffload: false }));
    assert.ok(globalOff.includes("--no-kv-offload"));
    const globalAuto = ModelArgs.buildModelArgs(ENTRY, Object.assign({}, GLOBALS, { kvOffload: "auto" }));
    assert.ok(globalAuto.includes("--kv-offload"));
});

test("the lazy mode for the cold per-layer embeddings is a real argument of every start", () => {
    for (const mode of ["auto", "on", "off"]) {
        const a = ModelArgs.buildModelArgs(ENTRY, Object.assign({}, GLOBALS, { lazyMode: mode }));
        assert.ok(has(a, "--lazy-mode", mode), mode);
    }
    // Without the global nothing is emitted (the server's own default is auto).
    const bare = ModelArgs.buildModelArgs(ENTRY, GLOBALS);
    assert.strictEqual(bare.indexOf("--lazy-mode"), -1);
});

// --- The fork's further options ---------------------------------------------------------

test("the new server-level knobs reach the child only when set", () => {
    const g = Object.assign({}, GLOBALS, {
        flashAttn: "auto", moeCacheCpuShare: 0.25, fitCtxMin: 2048,
        cpuMask: "00ff", cpuRange: "0-7", cpuMaskBatch: "ff00", cpuRangeBatch: "8-15",
        cpuStrict: true, cpuPrio: -1, cpuPoll: 30
    });
    const a = ModelArgs.buildModelArgs(ENTRY, g);
    for (const [flag, value] of [["--flash-attn", "auto"], ["--moe-cache-cpu-share", "0.25"],
        ["--fit-ctx", "2048"], ["--cpu-mask", "00ff"], ["--cpu-range", "0-7"],
        ["--cpu-mask-batch", "ff00"], ["--cpu-range-batch", "8-15"], ["--cpu-strict", "1"],
        ["--prio", "-1"], ["--poll", "30"]]) {
        assert.ok(has(a, flag, value), flag + " must be emitted with " + value);
    }
});

test("unset server-level knobs are omitted, and a zero MoE share stays omitted", () => {
    const a = ModelArgs.buildModelArgs(ENTRY, Object.assign({}, GLOBALS, {
        flashAttn: "on", moeCacheCpuShare: 0, fitCtxMin: null, cpuMask: null, cpuRange: null,
        cpuMaskBatch: null, cpuRangeBatch: null, cpuStrict: false, cpuPrio: null, cpuPoll: null
    }));
    for (const flag of ["--moe-cache-cpu-share", "--fit-ctx", "--cpu-mask", "--cpu-range",
        "--cpu-mask-batch", "--cpu-range-batch", "--cpu-strict", "--prio", "--poll"]) {
        assert.strictEqual(a.indexOf(flag), -1, flag + " must be omitted when unset");
    }
    // The shipped flash-attn "on" is named explicitly, as it always was.
    assert.ok(has(a, "--flash-attn", "on"));
    // An out-of-range priority or polling level is dropped, never forwarded.
    const bad = ModelArgs.buildModelArgs(ENTRY, Object.assign({}, GLOBALS, { cpuPrio: 9, cpuPoll: 300 }));
    assert.strictEqual(bad.indexOf("--prio"), -1);
    assert.strictEqual(bad.indexOf("--poll"), -1);
});

test("dense FFN offload, the full SWA cache and the projector opt-out are per model", () => {
    const a = ModelArgs.buildModelArgs(Object.assign({}, ENTRY, {
        nCpuFfn: 6, swaFull: true, mmprojPath: "/models/mmproj.gguf", mmprojOffload: false,
        imageMinTokens: 64, imageMaxTokens: 4096
    }), GLOBALS);
    for (const [flag, value] of [["-ncffn", 6], ["--swa-full", undefined], ["--no-mmproj-offload", undefined],
        ["--image-min-tokens", 64], ["--image-max-tokens", 4096]]) {
        assert.ok(has(a, flag, value), flag + " must be emitted");
    }
});

test("extra shards ride --shard as one comma-separated list", () => {
    const a = ModelArgs.buildModelArgs(Object.assign({}, ENTRY, { extraShards: "/ssd/engram.gguf,/other/more.gguf" }), GLOBALS);
    assert.ok(has(a, "--shard", "/ssd/engram.gguf,/other/more.gguf"));
    assert.strictEqual(ModelArgs.buildModelArgs(ENTRY, GLOBALS).indexOf("--shard"), -1);
});

test("LoRA adapters split by form: plain paths on --lora, scaled pairs on --lora-scaled", () => {
    const both = ModelArgs.buildModelArgs(Object.assign({}, ENTRY, {
        loraPlain: "/lora/a.gguf", loraScaledList: "/lora/b.gguf:0.8,/lora/c.gguf:1.25"
    }), GLOBALS);
    assert.ok(has(both, "--lora", "/lora/a.gguf"));
    assert.ok(has(both, "--lora-scaled", "/lora/b.gguf:0.8,/lora/c.gguf:1.25"));
    const none = ModelArgs.buildModelArgs(ENTRY, GLOBALS);
    assert.strictEqual(none.indexOf("--lora"), -1);
    assert.strictEqual(none.indexOf("--lora-scaled"), -1);
});

test("an n-gram spec type emits the family's own arguments and never a draft model", () => {
    const simple = ModelArgs.buildModelArgs(Object.assign({}, ENTRY, {
        specType: "ngram-simple", ngramSizeM: 32, ngramSizeN: 8, ngramMinHits: 2, specDraftNMax: 4
    }), GLOBALS);
    assert.ok(has(simple, "--spec-type", "ngram-simple"));
    assert.ok(has(simple, "--spec-ngram-simple-size-m", 32));
    assert.ok(has(simple, "--spec-ngram-simple-size-n", 8));
    assert.ok(has(simple, "--spec-ngram-simple-min-hits", 2));
    assert.ok(has(simple, "--spec-draft-n-max", 4), "the token bounds still apply");
    assert.strictEqual(simple.indexOf("--model-draft"), -1);
    assert.strictEqual(simple.indexOf("--spec-draft-ngl"), -1);

    const mod = ModelArgs.buildModelArgs(Object.assign({}, ENTRY, {
        specType: "ngram-mod", ngramModMin: 16, ngramModMax: 48, ngramModMatch: 32
    }), GLOBALS);
    assert.ok(has(mod, "--spec-type", "ngram-mod"));
    assert.ok(has(mod, "--spec-ngram-mod-n-min", 16));
    assert.ok(has(mod, "--spec-ngram-mod-n-max", 48));
    assert.ok(has(mod, "--spec-ngram-mod-n-match", 32));
    assert.strictEqual(mod.indexOf("--spec-ngram-simple-size-m"), -1);

    const cache = ModelArgs.buildModelArgs(Object.assign({}, ENTRY, {
        specType: "ngram-cache", ngramLookupStatic: "/cache/static.bin", ngramLookupDynamic: "/cache/dyn.bin"
    }), GLOBALS);
    assert.ok(has(cache, "--lookup-cache-static", "/cache/static.bin"));
    assert.ok(has(cache, "--lookup-cache-dynamic", "/cache/dyn.bin"));

    // The tuners of a family that is not active are never emitted.
    const untuned = ModelArgs.buildModelArgs(Object.assign({}, ENTRY, { specType: "ngram-simple", ngramModMatch: 32 }), GLOBALS);
    assert.strictEqual(untuned.indexOf("--spec-ngram-mod-n-match"), -1);
});

test("fit-ubatch and cpu-host-buffer are server-level flags with their engine values", () => {
    const on = ModelArgs.buildModelArgs(ENTRY, Object.assign({}, GLOBALS, {
        fitUbatch: true, cpuHostBuffer: "auto"
    }));
    assert.ok(has(on, "--fit-ubatch", "on"));
    assert.ok(has(on, "--cpu-host-buffer", "auto"));
    const off = ModelArgs.buildModelArgs(ENTRY, Object.assign({}, GLOBALS, {
        fitUbatch: false, cpuHostBuffer: "on"
    }));
    assert.ok(has(off, "--fit-ubatch", "off"));
    assert.ok(has(off, "--cpu-host-buffer", "on"));
    const bare = ModelArgs.buildModelArgs(ENTRY, GLOBALS);
    assert.strictEqual(bare.indexOf("--fit-ubatch"), -1);
    assert.strictEqual(bare.indexOf("--cpu-host-buffer"), -1);
    // Only the engine's real values are ever forwarded.
    const bad = ModelArgs.buildModelArgs(ENTRY, Object.assign({}, GLOBALS, {
        fitUbatch: "on", cpuHostBuffer: "off"
    }));
    assert.strictEqual(bad.indexOf("--fit-ubatch"), -1);
    assert.strictEqual(bad.indexOf("--cpu-host-buffer"), -1);
});

test("spec-draft-adaptive and kv-resident are per-model flags only in their usable range", () => {
    const on = ModelArgs.buildModelArgs(Object.assign({}, ENTRY, {
        draftPath: "/m/draft.gguf", specType: "draft-dflash",
        specDraftAdaptive: true, kvResident: 4096
    }), GLOBALS);
    assert.ok(on.includes("--spec-draft-adaptive"));
    assert.ok(has(on, "--kv-resident", 4096));
    // Adaptive draft length belongs to a paired draft, never to an n-gram family or an MTP head.
    for (const extra of [
        { specDraftAdaptive: true },
        { draftPath: "/m/draft.gguf", specType: "ngram-simple", specDraftAdaptive: true },
        { specType: "draft-mtp", specDraftAdaptive: true }
    ]) {
        assert.strictEqual(
            ModelArgs.buildModelArgs(Object.assign({}, ENTRY, extra), GLOBALS).indexOf("--spec-draft-adaptive"),
            -1, JSON.stringify(extra));
    }
    const off = ModelArgs.buildModelArgs(Object.assign({}, ENTRY, {
        draftPath: "/m/draft.gguf", specType: "draft-dflash", specDraftAdaptive: false
    }), GLOBALS);
    assert.strictEqual(off.indexOf("--spec-draft-adaptive"), -1);
    for (const value of [0, -1, 1.5, "4096", null, undefined]) {
        const a = ModelArgs.buildModelArgs(Object.assign({}, ENTRY, { kvResident: value }), GLOBALS);
        assert.strictEqual(a.indexOf("--kv-resident"), -1, "kvResident=" + String(value));
    }
});

// --- b13559 server options ------------------------------------------------------------------
// Emitted only for a real value (blank/unset = build default = no flag), and dropped
// wholesale by the capability filter on a payload that predates them.
function b13559Globals() {
    return {
        host: "127.0.0.1", port: 1234,
        cacheDisk: "/tmp/pc", cacheDiskMaxSizeMiB: -1, cacheDiskMinTokens: 512,
        moeCacheFit: true, preemptPolicy: "fcfs", preemptRamMiB: 4096,
        preemptRecompute: "on", kvUnifiedPreempt: "off",
        chatInputSpecial: "off", serviceSock: "/tmp/llama.sock"
    };
}

test("emits the b13559 server options for real values only", () => {
    const args = ModelArgs.buildModelArgs({}, b13559Globals());
    for (const a of ["--cache-disk", "/tmp/pc", "--cache-disk-max-size", "-1",
        "--cache-disk-min-tokens", "512", "--moe-cache-fit", "--preempt-policy", "fcfs",
        "--preempt-ram", "4096", "--preempt-recompute", "--no-kv-unified-preempt",
        "--no-chat-input-special", "--service-sock", "/tmp/llama.sock"]) {
        assert.ok(args.indexOf(a) !== -1, "expected " + a + " in the argv");
    }
});

test("resting b13559 values emit nothing (the build defaults stand)", () => {
    const args = ModelArgs.buildModelArgs({}, {
        cacheDisk: "", cacheDiskMaxSizeMiB: null, cacheDiskMinTokens: null,
        moeCacheFit: false, preemptPolicy: null, preemptRamMiB: null,
        preemptRecompute: null, kvUnifiedPreempt: null,
        chatInputSpecial: null, serviceSock: ""
    });
    for (const f of ["--cache-disk", "--cache-disk-max-size", "--cache-disk-min-tokens",
        "--moe-cache-fit", "--preempt-policy", "--preempt-ram", "--preempt-recompute",
        "--no-preempt-recompute", "--kv-unified-preempt", "--no-kv-unified-preempt",
        "--chat-input-special", "--no-chat-input-special", "--service-sock"]) {
        assert.ok(args.indexOf(f) === -1, "resting value must not emit " + f);
    }
});

test("the b13559 on/off pairs follow the stored choice and are capability-gated on the positive flag", () => {
    const g = b13559Globals();
    // "on" flips each pair to its positive member.
    const onArgs = ModelArgs.buildModelArgs({}, Object.assign({}, g, {
        preemptRecompute: "on", kvUnifiedPreempt: "on", chatInputSpecial: "on" }));
    assert.ok(onArgs.indexOf("--preempt-recompute") !== -1);
    assert.ok(onArgs.indexOf("--kv-unified-preempt") !== -1);
    assert.ok(onArgs.indexOf("--chat-input-special") !== -1);
    // A build without the family gets neither member, for every pair.
    const caps = { flags: ["-m", "--host", "--port", "--cache-disk", "--cache-disk-max-size",
        "--cache-disk-min-tokens", "--moe-cache-fit", "--preempt-policy", "--preempt-ram",
        "--service-sock"] }; // note: no preempt-recompute / kv-unified-preempt / chat-input-special
    const filtered = ModelArgs.buildModelArgs({}, g, caps);
    for (const f of ["--preempt-recompute", "--no-preempt-recompute", "--kv-unified-preempt",
        "--no-kv-unified-preempt", "--chat-input-special", "--no-chat-input-special"]) {
        assert.ok(filtered.indexOf(f) === -1, "unsupported pair member survived: " + f);
    }
    // The supported b13559 flags still pass the same filter.
    assert.ok(filtered.indexOf("--cache-disk") !== -1);
    assert.ok(filtered.indexOf("--moe-cache-fit") !== -1);
});

test('emits the b13656 additions only for real values', () => {
    const args = ModelArgs.buildModelArgs({}, { kvOffloadDir: '/tmp/kv', promptHints: 'off' });
    assert.ok(args.indexOf('--kv-offload-dir') !== -1 && args.indexOf('/tmp/kv') !== -1);
    assert.ok(args.indexOf('--prompt-hints') !== -1 && args.indexOf('off') !== -1);
    const resting = ModelArgs.buildModelArgs({}, { kvOffloadDir: '', promptHints: null });
    assert.ok(resting.indexOf('--kv-offload-dir') === -1);
    assert.ok(resting.indexOf('--prompt-hints') === -1);
});

test('moe-cache-mib accepts the b13656 auto value for expert models', () => {
    const entry = { id: 'm', modelPath: '/m.gguf', expertCount: 8, moeCacheMib: 'auto' };
    const args = ModelArgs.buildModelArgs(entry, { host: '127.0.0.1', port: 1 });
    const at = args.indexOf('--moe-cache-mib');
    assert.ok(at !== -1);
    assert.strictEqual(args[at + 1], 'auto');
    const dense = ModelArgs.buildModelArgs({ id: 'd', modelPath: '/d.gguf', expertCount: 0, moeCacheMib: 'auto' },
        { host: '127.0.0.1', port: 1 });
    assert.ok(dense.indexOf('--moe-cache-mib') === -1);
});

test("emits the context, load, placement and RoPE options for real values", () => {
    const g = {
        contextShift: "on", warmup: "off", checkTensors: true, repack: "off",
        opOffload: "on", numa: "distribute", noHost: true, rpcServers: "h:50052",
        kvUnifiedPerSlot: 16384, ropeScaling: "yarn", ropeScale: 4, ropeFreqBase: 5000000,
        ropeFreqScale: 0.25, yarnOrigCtx: 32768, yarnExtFactor: -1,
        yarnAttnFactor: 1.75, yarnBetaSlow: 32, yarnBetaFast: 0.5
    };
    const args = ModelArgs.buildModelArgs({}, g);
    for (const a of ["--context-shift", "--no-warmup", "--check-tensors", "--no-repack",
        "--op-offload", "--numa", "distribute", "--no-host", "--rpc", "h:50052",
        "--kv-unified-per-slot", "16384", "--rope-scaling", "yarn", "--rope-scale", "4",
        "--rope-freq-base", "5000000", "--rope-freq-scale", "0.25", "--yarn-orig-ctx", "32768",
        "--yarn-ext-factor", "-1", "--yarn-attn-factor", "1.75", "--yarn-beta-slow", "32",
        "--yarn-beta-fast", "0.5"]) {
        assert.ok(args.indexOf(a) !== -1, "expected " + a);
    }
    // Resting values emit nothing.
    const rest = ModelArgs.buildModelArgs({}, {
        contextShift: null, warmup: null, checkTensors: false, repack: null, opOffload: null,
        numa: null, noHost: false, rpcServers: null, kvUnifiedPerSlot: null, ropeScaling: null,
        ropeScale: null, ropeFreqBase: null, ropeFreqScale: null, yarnOrigCtx: null,
        yarnExtFactor: null, yarnAttnFactor: null, yarnBetaSlow: null, yarnBetaFast: null
    });
    for (const f of ["--context-shift", "--no-warmup", "--check-tensors", "--no-repack",
        "--op-offload", "--numa", "--no-host", "--rpc", "--kv-unified-per-slot",
        "--rope-scaling", "--rope-scale", "--rope-freq-base", "--rope-freq-scale",
        "--yarn-orig-ctx", "--yarn-ext-factor", "--yarn-attn-factor", "--yarn-beta-slow",
        "--yarn-beta-fast"]) {
        assert.ok(rest.indexOf(f) === -1, "resting must not emit " + f);
    }
});

test("emits the b13656 per-model additions with their gates", () => {
    const vision = { id: "v", modelPath: "/v.gguf", mmprojPath: "/mm.gguf",
        mmprojDevice: "Vulkan0", mtmdBatchMaxTokens: 512,
        controlVector: "/cv/a.gguf,/cv/b.gguf", grammarFile: "/g.gbnf" };
    const args = ModelArgs.buildModelArgs(vision, { host: "127.0.0.1", port: 1 });
    for (const a of ["--mmproj-device", "Vulkan0", "--mtmd-batch-max-tokens", "512",
        "--control-vector", "/cv/a.gguf,/cv/b.gguf", "--grammar-file", "/g.gbnf"]) {
        assert.ok(args.indexOf(a) !== -1, "expected " + a);
    }
    // Without a projector the projector-only args stay away.
    const noVision = ModelArgs.buildModelArgs({ id: "n", modelPath: "/n.gguf",
        mmprojDevice: "CUDA0", mtmdBatchMaxTokens: 512 }, { host: "127.0.0.1", port: 1 });
    assert.ok(noVision.indexOf("--mmproj-device") === -1);
    assert.ok(noVision.indexOf("--mtmd-batch-max-tokens") === -1);
    // Draft thread tuning rides only with a paired draft.
    const draft = { id: "d", modelPath: "/d.gguf", draftPath: "/draft.gguf",
        specDraftPrio: -1, specDraftPoll: 1 };
    const dArgs = ModelArgs.buildModelArgs(draft, { host: "127.0.0.1", port: 1 });
    assert.ok(dArgs.indexOf("--spec-draft-prio") !== -1 && dArgs.indexOf("-1") !== -1);
    assert.ok(dArgs.indexOf("--spec-draft-poll") !== -1 && dArgs.indexOf("1") !== -1);
    const noDraft = ModelArgs.buildModelArgs({ id: "x", modelPath: "/x.gguf",
        specDraftPrio: -1, specDraftPoll: 1 }, { host: "127.0.0.1", port: 1 });
    assert.ok(noDraft.indexOf("--spec-draft-prio") === -1);
    assert.ok(noDraft.indexOf("--spec-draft-poll") === -1);
});

// --- per-model default sampling (third-party clients) ------------------------------------------
// These become llama-server's default_generation_settings for THIS model's requests that omit
// their own sampling fields. Emitted only for real values (0 and -1 are real); resting values
// emit nothing. Capability filtering drops them on a build that does not know a flag.
test("emits per-model sampling defaults for real values", () => {
    const entry = {
        id: "m.gguf", modelPath: "/m.gguf",
        samplingSamplers: "penalties;top_k;top_p;temperature", samplingSeed: -1,
        samplingIgnoreEos: true, samplingTemperature: 0.7, samplingTopK: 0, samplingTopP: 0.9,
        samplingMinP: 0.03, samplingTopNSigma: 1.5, samplingXtcProbability: 0.5,
        samplingXtcThreshold: 0.2, samplingTypicalP: 0.8, samplingRepeatLastN: 32,
        samplingRepeatPenalty: 1.1, samplingPresencePenalty: 0.2, samplingFrequencyPenalty: 0.1,
        samplingPenalizePrompt: "off", samplingDryMultiplier: 0.8, samplingDryBase: 1.5,
        samplingDryAllowedLength: 3, samplingDryPenaltyLastN: 40,
        samplingDrySequenceBreaker: "none", samplingAdaptiveTarget: 0.5,
        samplingAdaptiveDecay: 0.85, samplingDynatempRange: 0.2, samplingDynatempExp: 0.9,
        samplingMirostat: 2, samplingMirostatLr: 0.2, samplingMirostatEnt: 4.5
    };
    const args = ModelArgs.buildModelArgs(entry, { host: "127.0.0.1", port: 1 });
    const pairs = [
        ["--samplers", "penalties;top_k;top_p;temperature"], ["--seed", "-1"],
        ["--temp", "0.7"], ["--top-k", "0"], ["--top-p", "0.9"], ["--min-p", "0.03"],
        ["--top-nsigma", "1.5"], ["--xtc-probability", "0.5"], ["--xtc-threshold", "0.2"],
        ["--typical-p", "0.8"], ["--repeat-last-n", "32"], ["--repeat-penalty", "1.1"],
        ["--presence-penalty", "0.2"], ["--frequency-penalty", "0.1"],
        ["--dry-multiplier", "0.8"], ["--dry-base", "1.5"], ["--dry-allowed-length", "3"],
        ["--dry-penalty-last-n", "40"], ["--dry-sequence-breaker", "none"],
        ["--adaptive-target", "0.5"], ["--adaptive-decay", "0.85"],
        ["--dynatemp-range", "0.2"], ["--dynatemp-exp", "0.9"],
        ["--mirostat", "2"], ["--mirostat-lr", "0.2"], ["--mirostat-ent", "4.5"]
    ];
    for (const [flag, value] of pairs) {
        const at = args.indexOf(flag);
        assert.ok(at !== -1, "expected " + flag);
        assert.strictEqual(args[at + 1], value, "wrong value after " + flag);
    }
    assert.ok(args.indexOf("--ignore-eos") !== -1);
    assert.ok(args.indexOf("--no-penalize-prompt") !== -1);
    assert.ok(args.indexOf("--penalize-prompt") === -1);
    const on = ModelArgs.buildModelArgs({ id: "m", modelPath: "/m", samplingPenalizePrompt: "on" },
        { host: "127.0.0.1", port: 1 });
    assert.ok(on.indexOf("--penalize-prompt") !== -1);
    assert.ok(on.indexOf("--no-penalize-prompt") === -1);
});

test("resting per-model sampling defaults emit nothing", () => {
    const args = ModelArgs.buildModelArgs({ id: "m", modelPath: "/m" }, { host: "127.0.0.1", port: 1 });
    for (const f of ["--samplers", "--seed", "--ignore-eos", "--temp", "--top-k", "--top-p",
        "--min-p", "--top-nsigma", "--xtc-probability", "--xtc-threshold", "--typical-p",
        "--repeat-last-n", "--repeat-penalty", "--presence-penalty", "--frequency-penalty",
        "--penalize-prompt", "--no-penalize-prompt", "--dry-multiplier", "--dry-base",
        "--dry-allowed-length", "--dry-penalty-last-n", "--dry-sequence-breaker",
        "--adaptive-target", "--adaptive-decay", "--dynatemp-range", "--dynatemp-exp",
        "--mirostat", "--mirostat-lr", "--mirostat-ent"]) {
        assert.ok(args.indexOf(f) === -1, "resting must not emit " + f);
    }
});

test("per-model sampling defaults are capability-filtered like every other flag", () => {
    const caps = { flags: ["-m", "--temp", "--top-p"] };
    const args = ModelArgs.buildModelArgs({
        id: "m", modelPath: "/m", samplingTemperature: 0.5, samplingTopP: 0.8,
        samplingTopK: 40, samplingSeed: 7, samplingIgnoreEos: true, samplingPenalizePrompt: "off"
    }, { host: "127.0.0.1", port: 1 }, caps);
    assert.ok(args.indexOf("--temp") !== -1);
    assert.ok(args.indexOf("--top-p") !== -1);
    for (const f of ["--top-k", "--seed", "--ignore-eos", "--no-penalize-prompt"]) {
        assert.ok(args.indexOf(f) === -1, "unsupported flag survived: " + f);
    }
});
