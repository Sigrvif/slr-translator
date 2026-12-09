"use strict";
const test = require("node:test");
const assert = require("node:assert");
const RuntimeCommands = require("../lib/RuntimeCommands.js");

// A recording with per-model profiles (what a modern editor start saves) and a pre-profiles
// one (the legacy top-level keys). Every option is exercised against both, because `set`
// must write the keys a start of each shape actually reads.
const PROFILE_SETTINGS = {
    modelId: "m1.gguf",
    kvOffload: "auto",
    lazyMode: "auto",
    moeCacheMinMib: 256,
    moeSqueezedKv: true,
    threads: 8,
    fitTarget: 512,
    profiles: {
        "m1.gguf": { contextLength: 32768, gpuLayers: 10, moeCacheMib: 512, expertCount: "" }
    }
};

const LEGACY_SETTINGS = {
    modelId: "m1.gguf",
    contextLength: 32768,
    kvType: "q8_0",
    gpuLayers: 10,
    kvOffload: true,
    threads: null
};

const CTX = {
    targetId: "m1.gguf",
    models: [{ id: "m1.gguf", expertCount: 8 }, { id: "m2.gguf", expertCount: 0 }]
};

function hasKey(obj, key) { return Object.prototype.hasOwnProperty.call(obj, key); }

test("context changes the selected model's profile and never the input object", () => {
    const result = RuntimeCommands.applyOption(PROFILE_SETTINGS, "context", "8192", CTX);
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.settings.profiles["m1.gguf"].contextLength, 8192);
    // The rest of the profile, the other models and the input itself stay untouched.
    assert.strictEqual(result.settings.profiles["m1.gguf"].moeCacheMib, 512);
    assert.strictEqual(PROFILE_SETTINGS.profiles["m1.gguf"].contextLength, 32768);
    assert.ok(/8192/.test(result.message) && /[Rr]estart/.test(result.message), result.message);
});

test("context reports an unchanged value without writing", () => {
    const result = RuntimeCommands.applyOption(PROFILE_SETTINGS, "context", "32768", CTX);
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.unchanged, true);
    assert.strictEqual(result.settings, PROFILE_SETTINGS);
    assert.match(result.message, /already/);
});

test("context auto clears the stored length so the model's own default applies", () => {
    const result = RuntimeCommands.applyOption(PROFILE_SETTINGS, "context", "auto", CTX);
    assert.strictEqual(result.ok, true);
    assert.strictEqual(hasKey(result.settings.profiles["m1.gguf"], "contextLength"), false);
    assert.match(result.message, /own default/);
});

test("context in a pre-profiles recording writes the legacy key", () => {
    const result = RuntimeCommands.applyOption(LEGACY_SETTINGS, "context", "4096", CTX);
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.settings.contextLength, 4096);
    assert.strictEqual(hasKey(result.settings, "profiles"), false, "a legacy recording must not grow a profile map");
});

test("context values below 512 and non-numbers are refused", () => {
    for (const bad of ["300", "abc", "12.5", "", "+512"]) {
        const result = RuntimeCommands.applyOption(PROFILE_SETTINGS, "context", bad, CTX);
        assert.strictEqual(result.ok, false, bad);
        assert.match(result.error, /512/);
    }
});

test("kv sets both sides of the split in the profile, the single key in legacy", () => {
    const profiled = RuntimeCommands.applyOption(PROFILE_SETTINGS, "kv", "Q5_1", CTX);
    assert.strictEqual(profiled.ok, true);
    assert.strictEqual(profiled.settings.profiles["m1.gguf"].kvTypeK, "q5_1");
    assert.strictEqual(profiled.settings.profiles["m1.gguf"].kvTypeV, "q5_1");
    const legacy = RuntimeCommands.applyOption(LEGACY_SETTINGS, "kv", "f16", CTX);
    assert.strictEqual(legacy.ok, true);
    assert.strictEqual(legacy.settings.kvType, "f16");
});

test("an unknown KV cache type is refused with the accepted list", () => {
    const result = RuntimeCommands.applyOption(PROFILE_SETTINGS, "kv", "q9_0", CTX);
    assert.strictEqual(result.ok, false);
    assert.match(result.error, /q8_0/);
});

test("gpu layers accepts 0 (all on the CPU) and auto clears", () => {
    const zero = RuntimeCommands.applyOption(PROFILE_SETTINGS, "gpu-layers", "0", CTX);
    assert.strictEqual(zero.ok, true);
    assert.strictEqual(zero.settings.profiles["m1.gguf"].gpuLayers, 0);
    assert.match(zero.message, /0 layers/);
    const cleared = RuntimeCommands.applyOption(PROFILE_SETTINGS, "gpu-layers", "auto", CTX);
    assert.strictEqual(cleared.ok, true);
    assert.strictEqual(hasKey(cleared.settings.profiles["m1.gguf"], "gpuLayers"), false);
    assert.match(cleared.message, /auto/);
});

test("moe cache is per-model only: it sets, clears and refuses in a legacy recording", () => {
    const set = RuntimeCommands.applyOption(PROFILE_SETTINGS, "moe-cache", "1024", CTX);
    assert.strictEqual(set.ok, true);
    assert.strictEqual(set.settings.profiles["m1.gguf"].moeCacheMib, 1024);
    const off = RuntimeCommands.applyOption(PROFILE_SETTINGS, "moe-cache", "off", CTX);
    assert.strictEqual(off.ok, true);
    assert.strictEqual(hasKey(off.settings.profiles["m1.gguf"], "moeCacheMib"), false);
    const zero = RuntimeCommands.applyOption(PROFILE_SETTINGS, "moe-cache", "0", CTX);
    assert.strictEqual(zero.ok, false);
    assert.match(zero.error, /off/);
    const legacy = RuntimeCommands.applyOption(LEGACY_SETTINGS, "moe-cache", "1024", CTX);
    assert.strictEqual(legacy.ok, false);
    assert.match(legacy.error, /per-model settings/);
});

test("experts validates against the selected model's own expert count", () => {
    const ok = RuntimeCommands.applyOption(PROFILE_SETTINGS, "experts", "5", CTX);
    assert.strictEqual(ok.ok, true);
    assert.strictEqual(ok.settings.profiles["m1.gguf"].expertCount, 5);
    const tooMany = RuntimeCommands.applyOption(PROFILE_SETTINGS, "experts", "9", CTX);
    assert.strictEqual(tooMany.ok, false);
    assert.match(tooMany.error, /only 8 experts/);
    // The clear runs on the profile that actually stores a count; clearing from the
    // stored default is a no-op ("already the model's default"), like any unchanged set.
    const cleared = RuntimeCommands.applyOption(ok.settings, "experts", "auto", CTX);
    assert.strictEqual(cleared.ok, true);
    assert.strictEqual(hasKey(cleared.settings.profiles["m1.gguf"], "expertCount"), false);
    const alreadyDefault = RuntimeCommands.applyOption(PROFILE_SETTINGS, "experts", "auto", CTX);
    assert.strictEqual(alreadyDefault.unchanged, true);
});

test("model resolves a file name or stem, case-insensitively, and reports misses", () => {
    const stem = RuntimeCommands.applyOption(PROFILE_SETTINGS, "model", "m2", CTX);
    assert.strictEqual(stem.ok, true);
    assert.strictEqual(stem.settings.modelId, "m2.gguf");
    const exact = RuntimeCommands.applyOption(PROFILE_SETTINGS, "model", "M1.GGUF", CTX);
    assert.strictEqual(exact.ok, true);
    assert.strictEqual(exact.settings.modelId, "m1.gguf");
    assert.strictEqual(exact.unchanged, true);
    const miss = RuntimeCommands.applyOption(PROFILE_SETTINGS, "model", "nope.gguf", CTX);
    assert.strictEqual(miss.ok, false);
    assert.match(miss.error, /Available: m1\.gguf, m2\.gguf/);
});

test("kv-offload, lazy and squeezed-kv accept their words and store them", () => {
    const kv = RuntimeCommands.applyOption(PROFILE_SETTINGS, "kv-offload", "ON", CTX);
    assert.strictEqual(kv.settings.kvOffload, "on");
    assert.match(kv.message, /\(was auto\)/);
    const lazy = RuntimeCommands.applyOption(PROFILE_SETTINGS, "lazy", "off", CTX);
    assert.strictEqual(lazy.settings.lazyMode, "off");
    const sq = RuntimeCommands.applyOption(PROFILE_SETTINGS, "squeezed-kv", "off", CTX);
    assert.strictEqual(sq.settings.moeSqueezedKv, false);
    const sqBack = RuntimeCommands.applyOption(sq.settings, "squeezed-kv", "on", CTX);
    assert.strictEqual(sqBack.settings.moeSqueezedKv, true);
    // A stored boolean (the checkbox era) reads as on/off in messages.
    const legacyBool = RuntimeCommands.applyOption(LEGACY_SETTINGS, "kv-offload", "auto", CTX);
    assert.match(legacyBool.message, /\(was on\)/);
});

test("enum options refuse anything outside their vocabulary", () => {
    for (const [option, value] of [["kv-offload", "middle"], ["lazy", "maybe"],
        ["squeezed-kv", "true"], ["backend", "nvidia"]]) {
        const result = RuntimeCommands.applyOption(PROFILE_SETTINGS, option, value, CTX);
        assert.strictEqual(result.ok, false, option + " " + value);
    }
});

test("moe-cache-min keeps 0 (no floor) and default restores the shipped one", () => {
    const zero = RuntimeCommands.applyOption(PROFILE_SETTINGS, "moe-cache-min", "0", CTX);
    assert.strictEqual(zero.ok, true);
    assert.strictEqual(zero.settings.moeCacheMinMib, 0);
    assert.match(zero.message, /none/);
    const cleared = RuntimeCommands.applyOption(PROFILE_SETTINGS, "moe-cache-min", "default", CTX);
    assert.strictEqual(cleared.ok, true);
    assert.strictEqual(hasKey(cleared.settings, "moeCacheMinMib"), false);
    assert.match(cleared.message, /256 MiB/);
});

test("threads, fit-margin and backend write their card-level keys and clear", () => {
    const threads = RuntimeCommands.applyOption(PROFILE_SETTINGS, "threads", "4", CTX);
    assert.strictEqual(threads.settings.threads, 4);
    const autoThreads = RuntimeCommands.applyOption(PROFILE_SETTINGS, "threads", "auto", CTX);
    assert.strictEqual(hasKey(autoThreads.settings, "threads"), false);
    const margin = RuntimeCommands.applyOption(PROFILE_SETTINGS, "fit-margin", "1024", CTX);
    assert.strictEqual(margin.settings.fitTarget, 1024);
    const clearedMargin = RuntimeCommands.applyOption(PROFILE_SETTINGS, "fit-margin", "default", CTX);
    assert.strictEqual(hasKey(clearedMargin.settings, "fitTarget"), false);
    const backend = RuntimeCommands.applyOption(PROFILE_SETTINGS, "backend", "vulkan", CTX);
    assert.strictEqual(backend.settings.backend, "vulkan");
});

test("an unknown option is refused with a pointer at help", () => {
    const result = RuntimeCommands.applyOption(PROFILE_SETTINGS, "ctx", "8192", CTX);
    assert.strictEqual(result.ok, false);
    assert.match(result.error, /help/);
});

test("describeSettings shows the per-model and server blocks with the stored values", () => {
    const text = RuntimeCommands.describeSettings(PROFILE_SETTINGS, "m1.gguf");
    assert.match(text, /Per model - m1\.gguf/);
    assert.match(text, /context: 32768 tokens/);
    assert.match(text, /kv cache: q8_0 \(K and V\)/);
    assert.match(text, /gpu layers: 10 layers/);
    assert.match(text, /moe cache: 512 MiB/);
    assert.match(text, /experts: the model's default/);
    assert.match(text, /kv placement: auto/);
    assert.match(text, /threads: 8 threads/);
    assert.match(text, /fit margin: 512 MiB/);
    assert.match(text, /backend: auto/);
});

test("describeSettings in a legacy recording reads the top-level keys", () => {
    const text = RuntimeCommands.describeSettings(LEGACY_SETTINGS, "m1.gguf");
    assert.match(text, /context: 32768 tokens/);
    assert.match(text, /gpu layers: 10 layers/);
    assert.doesNotMatch(text, /moe cache:/, "the profile-only MoE cache is absent without profiles");
    assert.match(text, /threads: auto \(all cores\)/);
});

test("resolveModelId matches ids and stems exactly", () => {
    const models = [{ id: "Alpha.gguf" }, { id: "beta-2.gguf" }];
    assert.strictEqual(RuntimeCommands.resolveModelId(models, "beta-2.gguf"), "beta-2.gguf");
    assert.strictEqual(RuntimeCommands.resolveModelId(models, "BETA-2"), "beta-2.gguf");
    assert.strictEqual(RuntimeCommands.resolveModelId(models, "alpha.GGUF"), "Alpha.gguf");
    assert.strictEqual(RuntimeCommands.resolveModelId(models, "alpha-2"), null);
    assert.strictEqual(RuntimeCommands.resolveModelId(models, ""), null);
    assert.strictEqual(RuntimeCommands.resolveModelId([], "alpha"), null);
});

test("resolveModelId matches nested ids, their stems, and unique bare names", () => {
    const models = [{ id: "Qwen4/model.gguf" }, { id: "Gemma4/model.gguf" }, { id: "top.gguf" }];
    // Exact path and exact stem.
    assert.strictEqual(RuntimeCommands.resolveModelId(models, "Gemma4/model.gguf"), "Gemma4/model.gguf");
    assert.strictEqual(RuntimeCommands.resolveModelId(models, "qwen4/model"), "Qwen4/model.gguf");
    // An ambiguous bare name refuses rather than guessing.
    assert.strictEqual(RuntimeCommands.resolveModelId(models, "model.gguf"), null);
    // A bare name unique across the folders resolves.
    assert.strictEqual(RuntimeCommands.resolveModelId(models, "top.gguf"), "top.gguf");
    assert.strictEqual(RuntimeCommands.resolveModelId(models, "TOP"), "top.gguf");
});
