"use strict";
const test = require("node:test");
const assert = require("node:assert");
const Offload = require("../lib/Offload");

test("normalizeGpuLayers accepts auto, all, zero and exact counts, rejects junk", () => {
    assert.strictEqual(Offload.normalizeGpuLayers("auto"), "auto");
    assert.strictEqual(Offload.normalizeGpuLayers("all"), "all");
    assert.strictEqual(Offload.normalizeGpuLayers(" ALL "), "all");
    assert.strictEqual(Offload.normalizeGpuLayers(0), 0);
    assert.strictEqual(Offload.normalizeGpuLayers(33), 33);
    assert.strictEqual(Offload.normalizeGpuLayers("12"), 12);
    for (const bad of ["", null, undefined, -1, "many", 1.5, "auto "]) {
        assert.strictEqual(Offload.normalizeGpuLayers(bad), undefined, String(bad));
    }
});

test("normalizeCpuMoe only accepts a real boolean true", () => {
    assert.strictEqual(Offload.normalizeCpuMoe(true), true);
    for (const bad of [false, "true", 1, "", null, undefined]) {
        assert.strictEqual(Offload.normalizeCpuMoe(bad), undefined, String(bad));
    }
});

test("normalizeCpuMoeLayers accepts zero and up, rejects negatives", () => {
    assert.strictEqual(Offload.normalizeCpuMoeLayers(0), 0);
    assert.strictEqual(Offload.normalizeCpuMoeLayers(20), 20);
    assert.strictEqual(Offload.normalizeCpuMoeLayers("8"), 8);
    for (const bad of [-1, "x", null, undefined, 2.5]) {
        assert.strictEqual(Offload.normalizeCpuMoeLayers(bad), undefined, String(bad));
    }
});

test("normalizeFitTarget accepts 0 and positive integers, rejects the rest", () => {
    assert.strictEqual(Offload.normalizeFitTarget(512), 512);
    assert.strictEqual(Offload.normalizeFitTarget("256"), 256);
    assert.strictEqual(Offload.normalizeFitTarget(0), 0);
    assert.strictEqual(Offload.normalizeFitTarget(""), undefined);
    assert.strictEqual(Offload.normalizeFitTarget(-1), undefined);
    assert.strictEqual(Offload.normalizeFitTarget("abc"), undefined);
    assert.strictEqual(Offload.normalizeFitTarget(null), undefined);
});

test("normalizeSplitMode accepts only the four llama.cpp split modes", () => {
    for (const good of Offload.SPLIT_MODES) {
        assert.strictEqual(Offload.normalizeSplitMode(good), good);
    }
    // Surrounding whitespace from a form field is trimmed rather than rejected.
    assert.strictEqual(Offload.normalizeSplitMode(" layer "), "layer");
    for (const bad of ["bogus", "", null, 3]) {
        assert.strictEqual(Offload.normalizeSplitMode(bad), undefined, String(bad));
    }
});

test("normalizeTensorSplit accepts a comma-separated numeric list", () => {
    assert.strictEqual(Offload.normalizeTensorSplit("1,1"), "1,1");
    assert.strictEqual(Offload.normalizeTensorSplit("0.7,0.3"), "0.7,0.3");
    for (const bad of ["", "a,b", "1,,2", "1;2", null]) {
        assert.strictEqual(Offload.normalizeTensorSplit(bad), undefined, String(bad));
    }
});

test("normalizeMainGpu accepts a non-negative index", () => {
    assert.strictEqual(Offload.normalizeMainGpu(0), 0);
    assert.strictEqual(Offload.normalizeMainGpu("1"), 1);
    assert.strictEqual(Offload.normalizeMainGpu(-1), undefined);
    assert.strictEqual(Offload.normalizeMainGpu("gpu0"), undefined);
});

test("normalizeOverrideTensor requires a pattern=buffer pair", () => {
    assert.strictEqual(Offload.normalizeOverrideTensor("exps=CPU"), "exps=CPU");
    assert.strictEqual(Offload.normalizeOverrideTensor("blk\\.0\\.ffn_.*=CUDA0"), "blk\\.0\\.ffn_.*=CUDA0");
    for (const bad of ["", "exps", "=CPU", null]) {
        assert.strictEqual(Offload.normalizeOverrideTensor(bad), undefined, String(bad));
    }
});

test("applyOffloadTuning sets only recognised fields and never mutates the input", () => {
    const entry = { id: "m.gguf", gpuLayers: "auto" };
    const out = Offload.applyOffloadTuning(entry, {
        gpuLayers: 20,
        cpuMoe: true,
        cpuMoeLayers: 10,
        splitMode: "layer",
        tensorSplit: "1,1",
        mainGpu: 0,
        overrideTensor: "exps=CPU"
    });
    assert.strictEqual(out.gpuLayers, 20);
    assert.strictEqual(out.cpuMoe, true);
    // cpu-moe subsumes n-cpu-moe, so the pair is resolved to the broader switch alone.
    assert.strictEqual(out.cpuMoeLayers, undefined);
    assert.strictEqual(out.splitMode, "layer");
    assert.strictEqual(out.tensorSplit, "1,1");
    assert.strictEqual(out.mainGpu, 0);
    assert.strictEqual(out.overrideTensor, "exps=CPU");
    assert.strictEqual(entry.gpuLayers, "auto");
    assert.strictEqual(entry.cpuMoe, undefined);
});

test("applyOffloadTuning leaves invalid values off the entry", () => {
    const out = Offload.applyOffloadTuning({ id: "m.gguf" }, {
        gpuLayers: "nonsense", cpuMoe: "yes", cpuMoeLayers: -2,
        splitMode: "diagonal", tensorSplit: "a,b", mainGpu: -1, overrideTensor: "exps"
    });
    assert.deepStrictEqual(out, { id: "m.gguf" });
});

test("applyOffloadTuning with no tuning keeps the entry as it was", () => {
    const out = Offload.applyOffloadTuning({ id: "m.gguf", gpuLayers: 12 }, undefined);
    assert.strictEqual(out.gpuLayers, 12);
});

test("normalizeLoadMode accepts the loader's modes and treats auto as unset", () => {
    for (const mode of ["none", "mmap", "mlock", "mmap+mlock", "dio"]) {
        assert.strictEqual(Offload.normalizeLoadMode(mode), mode);
    }
    assert.strictEqual(Offload.normalizeLoadMode(""), undefined);
    assert.strictEqual(Offload.normalizeLoadMode("auto"), undefined);
    assert.strictEqual(Offload.normalizeLoadMode(undefined), undefined);
    assert.strictEqual(Offload.normalizeLoadMode("none; rm -rf /"), undefined);
    assert.strictEqual(Offload.normalizeLoadMode("loaded"), undefined);
});

test("applyOffloadTuning carries a valid load mode and drops auto", () => {
    assert.strictEqual(Offload.applyOffloadTuning({}, { loadMode: "none" }).loadMode, "none");
    assert.strictEqual(Offload.applyOffloadTuning({}, { loadMode: "auto" }).loadMode, undefined);
});

// hasCpuExpertOffload mirrors the exact condition llama.cpp's loader warns about: expert
// weights sitting in system RAM while the file is still memory-mapped.
test("hasCpuExpertOffload ignores each way experts can be kept on the CPU", () => {
    assert.strictEqual(Offload.hasCpuExpertOffload({ cpuMoe: true }), true);
    assert.strictEqual(Offload.hasCpuExpertOffload({ cpuMoeLayers: 24 }), true);
    assert.strictEqual(Offload.hasCpuExpertOffload({ overrideTensor: "exps=CPU" }), true);
    assert.strictEqual(Offload.hasCpuExpertOffload({ overrideTensor: "attn=CUDA0,exps=CPU" }), true);
});

// The expert flags can only move weights that exist: on a dense model (expertCount null, the
// GGUF key absent) llama.cpp ignores --cpu-moe, so the setting must not flip the load mode
// either. A positive count is a MoE; an absent field means the caller supplied no model facts
// and the flag is taken at its word.
test("hasCpuExpertOffload ignores expert settings on a model that has no experts", () => {
    assert.strictEqual(Offload.hasCpuExpertOffload({ cpuMoe: true, expertCount: null }), false);
    assert.strictEqual(Offload.hasCpuExpertOffload({ cpuMoeLayers: 24, expertCount: null }), false);
    assert.strictEqual(Offload.hasCpuExpertOffload({ overrideTensor: "exps=CPU", expertCount: null }), false);
    assert.strictEqual(Offload.hasCpuExpertOffload({ cpuMoe: true, expertCount: 0 }), false);
    // The draft's flags are judged against the draft's own expert count.
    assert.strictEqual(Offload.hasCpuExpertOffload({ draftCpuMoe: true, draftExpertCount: null }), false);
    assert.strictEqual(Offload.hasCpuExpertOffload({ draftCpuMoeLayers: 4, draftExpertCount: null }), false);
});

test("hasCpuExpertOffload keeps counting expert settings on a model that has experts", () => {
    assert.strictEqual(Offload.hasCpuExpertOffload({ cpuMoe: true, expertCount: 256 }), true);
    assert.strictEqual(Offload.hasCpuExpertOffload({ cpuMoeLayers: 24, expertCount: 8 }), true);
    assert.strictEqual(Offload.hasCpuExpertOffload({ overrideTensor: "exps=CPU", expertCount: 8 }), true);
    assert.strictEqual(Offload.hasCpuExpertOffload({ draftCpuMoe: true, draftExpertCount: 64 }), true);
    assert.strictEqual(Offload.hasCpuExpertOffload({ draftCpuMoeLayers: 4, draftExpertCount: 64 }), true);
});

test("hasCpuExpertOffload ignores settings that do not put experts on the CPU", () => {
    assert.strictEqual(Offload.hasCpuExpertOffload({}), false);
    assert.strictEqual(Offload.hasCpuExpertOffload(undefined), false);
    assert.strictEqual(Offload.hasCpuExpertOffload({ cpuMoe: false }), false);
    // 0 is an explicit "off" for the layer form, not a CPU placement.
    assert.strictEqual(Offload.hasCpuExpertOffload({ cpuMoeLayers: 0 }), false);
    // A GPU override, or a non-expert tensor pinned to the CPU, is not the warned-about case.
    assert.strictEqual(Offload.hasCpuExpertOffload({ overrideTensor: "exps=CUDA0" }), false);
    assert.strictEqual(Offload.hasCpuExpertOffload({ overrideTensor: "attn=CPU" }), false);
});

// Verified against b10964: the parser accepts both switches and silently lets --cpu-moe win,
// so the preset must never carry the pointless pair.
test("resolveMoEExclusivity drops n-cpu-moe when all experts are already on the CPU", () => {
    const out = Offload.resolveMoEExclusivity({ cpuMoe: true, cpuMoeLayers: 24 });
    assert.strictEqual(out.cpuMoe, true);
    assert.strictEqual(out.cpuMoeLayers, undefined);
});

test("resolveMoEExclusivity leaves n-cpu-moe alone when cpu-moe is off", () => {
    const out = Offload.resolveMoEExclusivity({ cpuMoeLayers: 24 });
    assert.strictEqual(out.cpuMoeLayers, 24);
    assert.strictEqual(Offload.resolveMoEExclusivity({ cpuMoe: false, cpuMoeLayers: 24 }).cpuMoeLayers, 24);
});

test("resolveMoEExclusivity drops draftCpuMoeLayers when draftCpuMoe is true", () => {
    const out = Offload.resolveMoEExclusivity({ cpuMoe: true, cpuMoeLayers: 2, draftCpuMoe: true, draftCpuMoeLayers: 4 });
    assert.strictEqual(out.cpuMoeLayers, undefined);
    assert.strictEqual(out.draftCpuMoeLayers, undefined);
    assert.strictEqual(out.cpuMoe, true);
    assert.strictEqual(out.draftCpuMoe, true);
});

test("applyOffloadTuning resolves the MoE pair as a whole", () => {
    const out = Offload.applyOffloadTuning({ id: "m.gguf" }, { cpuMoe: true, cpuMoeLayers: 24 });
    assert.strictEqual(out.cpuMoe, true);
    assert.strictEqual(out.cpuMoeLayers, undefined);
});

// With experts on the CPU, mmap makes the loader read them back through the mapping, which is
// what costs prompt-processing time. A run lasts hours and the model stays loaded, so the
// slower load is paid once - hence 'none' is the default rather than an opt-in. Choosing a
// mode explicitly always wins, which is how a user opts out.
test("resolveLoadMode chooses none when experts are kept on the CPU", () => {
    assert.strictEqual(Offload.resolveLoadMode(undefined, { cpuMoe: true }), "none");
    assert.strictEqual(Offload.resolveLoadMode("", { cpuMoeLayers: 24 }), "none");
    assert.strictEqual(Offload.resolveLoadMode("auto", { overrideTensor: "exps=CPU" }), "none");
    assert.strictEqual(Offload.resolveLoadMode(undefined, { cpuMoe: true, cpuMoeLayers: 24 }), "none");
});

test("resolveLoadMode leaves a model with no CPU experts on the loader default", () => {
    assert.strictEqual(Offload.resolveLoadMode(undefined, {}), undefined);
    assert.strictEqual(Offload.resolveLoadMode("auto", { gpuLayers: 0 }), undefined);
    assert.strictEqual(Offload.resolveLoadMode("", { cpuMoe: false }), undefined);
    // A GPU override, or a non-expert tensor on the CPU, is not the warned-about case.
    assert.strictEqual(Offload.resolveLoadMode(undefined, { overrideTensor: "exps=CUDA0" }), undefined);
    assert.strictEqual(Offload.resolveLoadMode(undefined, { cpuMoeLayers: 0 }), undefined);
});

test("an explicit load mode always overrides the recommendation", () => {
    // 'mmap' is the documented opt-out for a model larger than free RAM.
    assert.strictEqual(Offload.resolveLoadMode("mmap", { cpuMoe: true, expertCount: 8 }), "mmap");
    assert.strictEqual(Offload.resolveLoadMode("mmap+mlock", { cpuMoe: true, expertCount: 8 }), "mmap+mlock");
    assert.strictEqual(Offload.resolveLoadMode("none", { cpuMoe: true, expertCount: 8 }), "none");
    assert.strictEqual(Offload.resolveLoadMode("dio", { cpuMoe: true, expertCount: 8 }), "dio");
});

test("applyOffloadTuning applies the recommendation through the tuning path", () => {
    assert.strictEqual(Offload.applyOffloadTuning({}, { cpuMoe: true }).loadMode, "none");
    assert.strictEqual(Offload.applyOffloadTuning({}, { cpuMoeLayers: 20 }).loadMode, "none");
    assert.strictEqual(Offload.applyOffloadTuning({}, { cpuMoe: true, loadMode: "mmap" }).loadMode, "mmap");
    assert.strictEqual(Offload.applyOffloadTuning({}, { gpuLayers: 0 }).loadMode, undefined);
});

// Auto has two triggers: an explicit MoE setting, which the options show, and a model that
// cannot fit in the selected GPU, which llama.cpp resolves by offloading on its own. The
// second one is invisible in the options, so it is computed from size against VRAM.
const GiB = 1024 * 1024 * 1024;

test("fitsInVram compares the file against a fraction of the card, not all of it", () => {
    // 19 GB model, 8 GiB card: cannot fit, so CPU weights are certain.
    assert.strictEqual(Offload.fitsInVram(19 * GiB, 8192), false);
    // 4 GB model, 8 GiB card: fits comfortably.
    assert.strictEqual(Offload.fitsInVram(4 * GiB, 8192), true);
    // 7.5 GB on an 8 GiB card fits the file but leaves no room for KV/compute, so it counts
    // as not fitting at the 90% threshold.
    assert.strictEqual(Offload.fitsInVram(7.5 * GiB, 8192), false);
});

test("fitsInVram assumes it fits when the size or the card is unknown", () => {
    // Unknown means keep mmap: a wrong guess here would slow every load for no benefit.
    for (const [bytes, vram] of [[null, 8192], [undefined, 8192], [0, 8192], [4 * GiB, null], [4 * GiB, 0], [4 * GiB, undefined]]) {
        assert.strictEqual(Offload.fitsInVram(bytes, vram), true, `${bytes} / ${vram}`);
    }
});

test("resolveAutoLoadMode uses the size trigger when the model does not fit", () => {
    const entry = { id: "m.gguf", gpuLayers: "auto" };
    assert.strictEqual(Offload.resolveAutoLoadMode(entry, { gpuActive: true, vramMiB: 8192, modelBytes: 19 * GiB }), "none");
});

test("resolveAutoLoadMode keeps mmap when the model fits", () => {
    const entry = { id: "m.gguf", gpuLayers: "auto" };
    assert.strictEqual(Offload.resolveAutoLoadMode(entry, { gpuActive: true, vramMiB: 8192, modelBytes: 4 * GiB }), undefined);
});

test("resolveAutoLoadMode never triggers without a GPU", () => {
    const entry = { id: "m.gguf", gpuLayers: "auto" };
    // No GPU backend, or the model entirely on the CPU: nothing contends with the mapping.
    assert.strictEqual(Offload.resolveAutoLoadMode(entry, { gpuActive: false, vramMiB: 8192, modelBytes: 19 * GiB }), undefined);
    assert.strictEqual(Offload.resolveAutoLoadMode({ gpuLayers: 0 }, { gpuActive: true, vramMiB: 8192, modelBytes: 19 * GiB }), undefined);
});

test("resolveAutoLoadMode still honours the explicit MoE trigger without any GPU context", () => {
    assert.strictEqual(Offload.resolveAutoLoadMode({ cpuMoe: true }, undefined), "none");
    assert.strictEqual(Offload.resolveAutoLoadMode({ cpuMoeLayers: 24 }, {}), "none");
});

test("an explicit mode still overrides the size trigger", () => {
    const entry = { id: "m.gguf", gpuLayers: "auto" };
    const ctx = { gpuActive: true, vramMiB: 8192, modelBytes: 19 * GiB };
    assert.strictEqual(Offload.resolveLoadMode("mmap", entry, ctx), "mmap");
    assert.strictEqual(Offload.resolveLoadMode("none", entry, ctx), "none");
});

// A manual layer count below the model's full height leaves those layers in system RAM by
// design, so it derives 'none' exactly like an expert split - dense or MoE alike. The
// output/embedding weights are one more unit beyond the blocks, so blockCount + 1 is "all".
test("a manual layer count below the model's height is a partial offload and derives none", () => {
    assert.strictEqual(Offload.resolveAutoLoadMode({ gpuLayers: 41, blockCount: 48 }, {}), "none");
    assert.strictEqual(Offload.applyOffloadTuning({ gpuLayers: 41, blockCount: 48 }, {}).loadMode, "none");
    assert.strictEqual(Offload.resolveAutoLoadMode({ gpuLayers: 49, blockCount: 48 }, {}), undefined);
    assert.strictEqual(Offload.resolveAutoLoadMode({ gpuLayers: "all", blockCount: 48 }, {}), undefined);
    assert.strictEqual(Offload.resolveAutoLoadMode({ gpuLayers: "auto", blockCount: 48 }, {}), undefined);
    // Without the block count nothing can be compared, so the setting stands.
    assert.strictEqual(Offload.resolveAutoLoadMode({ gpuLayers: 41 }, {}), undefined);
});

// The KV estimate from the entry's own facts: context, layers, per-layer K/V widths and the
// cache types. The numbers are the reporter's dense gemma-4 12B (32768 ctx, 48 layers,
// 512-wide K and V, q8_0 both sides); llama.cpp's real cache was smaller because
// sliding-window layers cap their cells, so the estimate deliberately errs high.
test("estimateKvBytes approximates the cache from context, layers and widths", () => {
    const bytes = Offload.estimateKvBytes({
        contextSize: 32768, blockCount: 48, attnKeyLength: 512, attnValueLength: 512,
        kvTypeK: "q8_0", kvTypeV: "q8_0"
    });
    assert.strictEqual(bytes, Math.ceil(32768 * 48 * (512 * 1.0625 + 512 * 1.0625)));
    // Unknown facts contribute nothing rather than a guess.
    assert.strictEqual(Offload.estimateKvBytes({ contextSize: 32768 }), 0);
    assert.strictEqual(Offload.estimateKvBytes({ blockCount: 48 }), 0);
    assert.strictEqual(Offload.estimateKvBytes({ contextSize: 32768, blockCount: 48 }), 0);
    assert.strictEqual(Offload.estimateKvBytes({}), 0);
});

// The size trigger must see the whole start - the model file, the paired draft and projector,
// and the KV cache - or a start with a big draft or context reads as "fits" and keeps mmap
// while llama.cpp offloads part of it anyway (the reporter's case: a 6.9 GiB file that "fits"
// an 8 GiB card at the 90% threshold until the 1.6 GiB KV estimate is counted).
test("the size trigger counts the draft, the projector and the KV estimate", () => {
    const reporterEntry = {
        id: "m.gguf", gpuLayers: "auto",
        contextSize: 32768, blockCount: 48, attnKeyLength: 512, attnValueLength: 512,
        kvTypeK: "q8_0", kvTypeV: "q8_0"
    };
    const fitsFile = { gpuActive: true, vramMiB: 8273, modelBytes: 7219673376 };
    // The file alone fits 0.9 x 8273 MiB; with the KV estimate it does not.
    assert.strictEqual(Offload.resolveAutoLoadMode(reporterEntry, fitsFile), "none");
    const noKvFacts = Object.assign({}, reporterEntry, { blockCount: null, attnKeyLength: null, attnValueLength: null });
    assert.strictEqual(Offload.resolveAutoLoadMode(noKvFacts, fitsFile), undefined);
    // A draft that does not fit alongside flips a start that otherwise would.
    assert.strictEqual(Offload.resolveAutoLoadMode(
        { id: "m.gguf", gpuLayers: "auto" },
        { gpuActive: true, vramMiB: 8192, modelBytes: 7 * GiB, draftBytes: 242 * 1024 * 1024, mmprojBytes: null }
    ), "none");
    assert.strictEqual(Offload.resolveAutoLoadMode(
        { id: "m.gguf", gpuLayers: "auto" },
        { gpuActive: true, vramMiB: 8192, modelBytes: 7 * GiB, draftBytes: null, mmprojBytes: null }
    ), undefined);
});

// The starting count for an "auto" entry whose load cannot fit the card: the fit's trial
// measurements can come out wrong, and the failed child then costs a whole model read before
// the retry derives what this estimate already knew. undefined always means "let the fit
// decide" - it is returned for every fit, every unknown, and every explicit placement.
test("autoGpuLayers sizes a partial offload for a clear non-fit", () => {
    // 10 GiB over 49 -ngl units (48 blocks + output) against a budget of 0.9 x 8 GiB: a count
    // well below the full placement, derived here independently of the implementation.
    const layers = Offload.autoGpuLayers(
        { id: "m.gguf", gpuLayers: "auto", blockCount: 48 },
        { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB }
    );
    const expected = Math.floor((8192 * 1024 * 1024 * Offload.VRAM_FIT_FACTOR) / (10 * GiB / 49));
    assert.strictEqual(layers, expected);
    assert.ok(layers > 0 && layers < 49, `a partial count, got ${layers}`);
    // An absent key means the same "auto" default as the explicit word.
    assert.strictEqual(
        Offload.autoGpuLayers({ id: "m.gguf", blockCount: 48 }, { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB }),
        layers
    );
});

test("autoGpuLayers leaves the fit in charge when the start fits or cannot be sized", () => {
    const entry = { id: "m.gguf", gpuLayers: "auto", blockCount: 48 };
    // Fits with room for KV and compute beside the weights.
    assert.strictEqual(Offload.autoGpuLayers(entry, { gpuActive: true, vramMiB: 24576, modelBytes: 10 * GiB }), undefined);
    // Missing facts: no block count, no file size, no card.
    assert.strictEqual(Offload.autoGpuLayers({ id: "m.gguf" }, { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB }), undefined);
    assert.strictEqual(Offload.autoGpuLayers({ id: "m.gguf", blockCount: 48 }, { gpuActive: true, vramMiB: 8192 }), undefined);
    assert.strictEqual(Offload.autoGpuLayers(entry, { gpuActive: false, vramMiB: 8192, modelBytes: 10 * GiB }), undefined);
    assert.strictEqual(Offload.autoGpuLayers(entry, undefined), undefined);
});

test("autoGpuLayers never replaces an explicit placement", () => {
    const ctx = { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB };
    assert.strictEqual(Offload.autoGpuLayers({ id: "m.gguf", gpuLayers: 12, blockCount: 48 }, ctx), undefined);
    assert.strictEqual(Offload.autoGpuLayers({ id: "m.gguf", gpuLayers: "all", blockCount: 48 }, ctx), undefined);
    assert.strictEqual(Offload.autoGpuLayers({ id: "m.gguf", gpuLayers: 0, blockCount: 48 }, ctx), undefined);
});

test("autoGpuLayers reserves the KV cache, the projector and the draft", () => {
    const base = { id: "m.gguf", gpuLayers: "auto", blockCount: 48 };
    // Without KV facts the estimate is 0, so this is the plain weights-only count.
    const plain = Offload.autoGpuLayers(base, { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB });
    const kvEntry = Object.assign({}, base, {
        contextSize: 32768, attnKeyLength: 512, attnValueLength: 512, kvTypeK: "f16", kvTypeV: "f16"
    });
    const withKv = Offload.autoGpuLayers(kvEntry, { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB });
    const perUnit = (10 * GiB) / 49;
    const kvBytes = Offload.estimateKvBytes(kvEntry);
    assert.strictEqual(withKv, Math.floor((8192 * 1024 * 1024 * Offload.VRAM_FIT_FACTOR - kvBytes) / perUnit));
    assert.ok(withKv < plain, "reserving the cache lowers the count");
    // Flash attention off forces the cache to f32, twice the assumed f16 element size.
    const noFa = Offload.autoGpuLayers(kvEntry, { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB, flashAttnOff: true });
    assert.strictEqual(noFa, Math.floor((8192 * 1024 * 1024 * Offload.VRAM_FIT_FACTOR - 2 * kvBytes) / perUnit));
    assert.ok(noFa < withKv, "an f32 cache lowers the count further");
    // KV offload disabled: the cache stays in RAM and reserves nothing.
    assert.strictEqual(
        Offload.autoGpuLayers(kvEntry, { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB, kvOffload: false }), plain
    );
    // Projector and draft bytes come off the same budget - the draft only when the start
    // actually pairs one - and a draft kept on the CPU does not.
    const withOthers = Offload.autoGpuLayers(Object.assign({}, base, { draftPath: "/models/d.gguf" }),
        { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB, mmprojBytes: 400 * 1024 * 1024, draftBytes: 900 * 1024 * 1024 });
    assert.strictEqual(withOthers,
        Math.floor((8192 * 1024 * 1024 * Offload.VRAM_FIT_FACTOR - 1300 * 1024 * 1024) / perUnit));
    assert.ok(withOthers < plain, "companions lower the count");
    const draftOnCpu = Offload.autoGpuLayers(Object.assign({}, base, { draftPath: "/models/d.gguf", draftGpuLayers: 0 }),
        { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB, draftBytes: 900 * 1024 * 1024 });
    assert.strictEqual(draftOnCpu, plain, "a CPU draft reserves nothing");
});

test("autoGpuLayers refuses to empty the GPU", () => {
    // A 10 GiB model whose KV cache alone outgrows an 8 GiB card would derive a count below 1:
    // that is a move to the CPU, a decision for the user, so the fit (and the failure advice)
    // keeps it.
    const entry = {
        id: "m.gguf", gpuLayers: "auto", blockCount: 48,
        contextSize: 262144, attnKeyLength: 512, attnValueLength: 512, kvTypeK: "f16", kvTypeV: "f16"
    };
    assert.ok(Offload.estimateKvBytes(entry) > 8192 * 1024 * 1024 * Offload.VRAM_FIT_FACTOR, "the cache alone overflows");
    assert.strictEqual(Offload.autoGpuLayers(entry, { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB }), undefined);
});

// The fit's balancing can trim layers a card could hold when the KV cache lives in system RAM
// (measured on the shipped build: a start whose weights fit with room to spare was placed at
// about two thirds of the model while the same start with an explicit full count ran fine).
// A weights-only card is exactly computable, so the estimate takes the whole placement there.
test("autoGpuLayers takes the full placement when the KV cache lives in system RAM", () => {
    const entry = { id: "m.gguf", gpuLayers: "auto", blockCount: 36 };
    // Weights fit with room to spare, cache in RAM: the full 37 units replace the fit.
    assert.strictEqual(
        Offload.autoGpuLayers(entry, { gpuActive: true, vramMiB: 8192, modelBytes: 5 * GiB, kvOffload: false }), 37
    );
    // With the cache in VRAM the fit has a real trade to make: it stays in charge.
    assert.strictEqual(
        Offload.autoGpuLayers(entry, { gpuActive: true, vramMiB: 24576, modelBytes: 5 * GiB }), undefined
    );
    assert.strictEqual(
        Offload.autoGpuLayers(entry, { gpuActive: true, vramMiB: 24576, modelBytes: 5 * GiB, kvOffload: true }), undefined
    );
    // Companions that cannot sit beside the weights still yield the partial count, not the full one.
    const paired = Object.assign({}, entry, { draftPath: "/m/d.gguf" });
    const partial = Offload.autoGpuLayers(paired,
        { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB, draftBytes: 2 * GiB, kvOffload: false });
    const perUnit = (10 * GiB) / 37;
    assert.strictEqual(partial, Math.floor((8192 * 1024 * 1024 * Offload.VRAM_FIT_FACTOR - 2 * GiB) / perUnit));
    assert.ok(partial > 0 && partial < 37, "a partial count, got " + partial);
});

test("totalStartBytes skips the KV estimate when the cache lives in system RAM", () => {
    const entry = {
        id: "m.gguf", contextSize: 524288, blockCount: 36,
        attnKeyLength: 256, attnValueLength: 256, kvTypeK: "f16", kvTypeV: "f16"
    };
    const kv = Offload.estimateKvBytes(entry);
    assert.ok(kv > 0, "the entry must have a KV estimate");
    // In VRAM the cache counts; in system RAM it contends with nothing the load mode cares
    // about, so a fully-placed model with a huge RAM cache keeps mmap instead of "none".
    assert.strictEqual(Offload.totalStartBytes(entry, { modelBytes: 5 * GiB }), 5 * GiB + kv);
    assert.strictEqual(Offload.totalStartBytes(entry, { modelBytes: 5 * GiB, kvOffload: false }), 5 * GiB);
    assert.strictEqual(Offload.resolveAutoLoadMode(entry, { gpuActive: true, vramMiB: 8192, modelBytes: 5 * GiB, kvOffload: false }), undefined);
    assert.strictEqual(Offload.resolveAutoLoadMode(entry, { gpuActive: true, vramMiB: 8192, modelBytes: 5 * GiB }), "none");
});

// The "auto" cache setting resolves per model, from the placement the start will use: the
// cache rides in VRAM when it fits beside the layers and goes to system RAM when it does not,
// because the layers always come first - with the cache forced into VRAM the fit was measured
// trading layers for it.
test("autoKvOffload keeps the cache in VRAM while it fits beside the placement", () => {
    const entry = { id: "m.gguf", blockCount: 36 };
    // 5 GiB weights fully placed + 512 MiB cache on an 8 GiB card at the 90% budget: fits.
    assert.strictEqual(
        Offload.autoKvOffload(entry, { gpuActive: true, vramMiB: 8192, modelBytes: 5 * GiB, gpuLayers: 37 }), true
    );
});

test("autoKvOffload sends an oversized cache to system RAM", () => {
    // The reported case: 4.1 GiB model fully placed, ~18 GiB cache at the long context.
    const entry = {
        id: "m.gguf", blockCount: 36,
        contextSize: 524288, attnKeyLength: 256, attnValueLength: 256, kvTypeK: "f16", kvTypeV: "f16"
    };
    const kv = Offload.kvBytesFor(entry, false);
    assert.ok(kv > 8192 * 1024 * 1024, "the cache alone must exceed the card");
    assert.strictEqual(
        Offload.autoKvOffload(entry, { gpuActive: true, vramMiB: 8192, modelBytes: 4375023328, gpuLayers: 37 }), false
    );
    // A partial placement frees room: a cache that fits beside 20 layers stays in VRAM.
    const smallCache = {
        id: "m.gguf", blockCount: 36,
        contextSize: 8192, attnKeyLength: 256, attnValueLength: 256, kvTypeK: "f16", kvTypeV: "f16"
    };
    assert.strictEqual(
        Offload.autoKvOffload(smallCache, { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB, gpuLayers: 20 }), true
    );
    // "all" means the full placement: 37 units of a 6.8 GiB model (6957 MiB) plus the 288 MiB
    // cache sits under the 7372.8 MiB budget.
    assert.strictEqual(
        Offload.autoKvOffload(smallCache, { gpuActive: true, vramMiB: 8192, modelBytes: 6.8 * GiB, gpuLayers: "all" }), true
    );
    // Flash-attention off doubles the cache (f32, 576 MiB) and tips that start over.
    assert.strictEqual(
        Offload.autoKvOffload(smallCache, { gpuActive: true, vramMiB: 8192, modelBytes: 6.8 * GiB, gpuLayers: "all", flashAttnOff: true }), false
    );
});

test("autoKvOffload keeps the engine default when it cannot size the start", () => {
    const entry = { id: "m.gguf", blockCount: 36 };
    // No GPU: the flag is inert there. No facts: nothing to size. Unknown placement: ditto.
    assert.strictEqual(Offload.autoKvOffload(entry, { gpuActive: false, vramMiB: 8192, modelBytes: 5 * GiB, gpuLayers: 37 }), true);
    assert.strictEqual(Offload.autoKvOffload(entry, { gpuActive: true, vramMiB: 8192, gpuLayers: 37 }), true);
    assert.strictEqual(Offload.autoKvOffload(entry, { gpuActive: true, vramMiB: 8192, modelBytes: 5 * GiB }), true);
    assert.strictEqual(Offload.autoKvOffload({}, { gpuActive: true, vramMiB: 8192, modelBytes: 5 * GiB, gpuLayers: 37 }), true);
});

// The MoE auto placement: for an expert model a partial -ngl puts expert tensors on the GPU,
// which is the one thing an MoE gives up cheaply. The tiers: everything fits -> null (the dense
// path takes it); otherwise experts on RAM, every layer on the GPU, and the MoE GPU cache (at
// least 2 GiB) with the KV cache in VRAM - then, if even that overflows, the KV cache in RAM
// and the MoE cache filling the remaining VRAM.
const MOE_ENTRY = {
    id: "moe.gguf", gpuLayers: "auto", blockCount: 36, expertCount: 128,
    contextSize: 8192, attnKeyLength: 256, attnValueLength: 256, kvTypeK: "f16", kvTypeV: "f16"
};

test("autoMoePlacement stays out when everything fits or the facts are missing", () => {
    // 3.5 GiB model + small cache on a big card: tier 1, the dense path handles it.
    assert.strictEqual(Offload.autoMoePlacement(
        Object.assign({}, MOE_ENTRY, { expertBytes: 3 * GiB }),
        { gpuActive: true, vramMiB: 24576, modelBytes: 3.5 * GiB, kvAuto: true }), null);
    // Not an MoE, or no expert-byte split to size the strategy with.
    assert.strictEqual(Offload.autoMoePlacement(
        Object.assign({}, MOE_ENTRY, { expertCount: null }),
        { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB, kvAuto: true }), null);
    assert.strictEqual(Offload.autoMoePlacement(
        Object.assign({}, MOE_ENTRY, { expertBytes: null }),
        { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB, kvAuto: true }), null);
    // No GPU: nothing to place.
    assert.strictEqual(Offload.autoMoePlacement(
        Object.assign({}, MOE_ENTRY, { expertBytes: 8 * GiB }),
        { gpuActive: false, vramMiB: 8192, modelBytes: 10 * GiB, kvAuto: true }), null);
    assert.strictEqual(Offload.autoMoePlacement(MOE_ENTRY,
        { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB, kvAuto: true }), null);
});

test("autoMoePlacement never overrides an explicit placement or expert setting", () => {
    const ctx = { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB, expertBytes: 8 * GiB, kvAuto: true };
    assert.strictEqual(Offload.autoMoePlacement(Object.assign({}, MOE_ENTRY, { expertBytes: 8 * GiB, gpuLayers: 20 }), ctx), null);
    assert.strictEqual(Offload.autoMoePlacement(Object.assign({}, MOE_ENTRY, { expertBytes: 8 * GiB, gpuLayers: "all" }), ctx), null);
    assert.strictEqual(Offload.autoMoePlacement(Object.assign({}, MOE_ENTRY, { expertBytes: 8 * GiB, cpuMoe: true }), ctx), null);
    assert.strictEqual(Offload.autoMoePlacement(Object.assign({}, MOE_ENTRY, { expertBytes: 8 * GiB, cpuMoeLayers: 8 }), ctx), null);
    // A MoE GPU cache size is not a placement word: the strategy applies and honours the size.
    const withCache = Offload.autoMoePlacement(
        Object.assign({}, MOE_ENTRY, { expertBytes: 8 * GiB, moeCacheMib: 4096 }), ctx);
    assert.strictEqual(withCache.tier, 2);
    assert.strictEqual(withCache.fields.moeCacheMib, 4096);
    // In tier 3 a cache larger than the remaining room is trimmed to what fits.
    const bigCache = Object.assign({}, MOE_ENTRY, { expertBytes: 8 * GiB, moeCacheMib: 6000, contextSize: 524288 });
    const r3 = Offload.autoMoePlacement(bigCache, { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB, kvAuto: true });
    assert.strictEqual(r3.tier, 3);
    assert.strictEqual(r3.fields.moeCacheMib,
        Math.min(6000, Math.floor((8192 * 1024 * 1024 * Offload.VRAM_FIT_FACTOR - 2 * GiB) / 1048576)));
});

// An explicit KV choice restricts the strategy to the tier that honours it: cache-in-VRAM
// selected keeps tier 2 (KV beside the layers, as chosen), cache-in-RAM selected keeps tier 3.
test("an explicit KV choice restricts the MoE tiers instead of disabling the strategy", () => {
    const entry = Object.assign({}, MOE_ENTRY, { expertBytes: 8 * GiB });
    // Cache-in-VRAM chosen: tier 2 when it fits, dense fallback when it does not.
    const on = Offload.autoMoePlacement(entry,
        { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB, kvAuto: false, kvSetting: true });
    assert.strictEqual(on.tier, 2);
    assert.strictEqual(on.fields.kvOffload, true);
    assert.strictEqual(Offload.autoMoePlacement(
        Object.assign({}, entry, { contextSize: 524288 }),
        { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB, kvAuto: false, kvSetting: true }), null,
        "tier 2 does not fit beside a long-context cache, and tier 3 would break the choice");
    // Cache-in-RAM chosen: tier 3 when it fits, dense fallback when it does not.
    const off = Offload.autoMoePlacement(
        Object.assign({}, entry, { contextSize: 524288 }),
        { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB, kvAuto: false, kvSetting: false });
    assert.strictEqual(off.tier, 3);
    assert.strictEqual(off.fields.kvOffload, false);
    // With a short context the cache-in-RAM tier fits easily and honours the choice.
    const offShort = Offload.autoMoePlacement(entry,
        { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB, kvAuto: false, kvSetting: false });
    assert.strictEqual(offShort.tier, 3);
    assert.strictEqual(offShort.fields.kvOffload, false);
});

test("autoMoePlacement tier 2: experts on CPU, KV in VRAM, cache expanded to the room left", () => {
    // 10 GiB model of which 8 GiB are experts: 2 GiB of non-expert weights, small cache - the
    // card holds those plus the 2 GiB cache floor, and the rest of the budget becomes cache.
    const r = Offload.autoMoePlacement(Object.assign({}, MOE_ENTRY, { expertBytes: 8 * GiB }),
        { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB, kvAuto: true });
    assert.strictEqual(r.tier, 2);
    assert.strictEqual(r.fields.cpuMoe, true);
    assert.strictEqual(r.fields.gpuLayers, 37, "every layer assigned; the experts ride in RAM");
    assert.strictEqual(r.fields.kvOffload, true);
    assert.strictEqual(r.fields.moeCacheMib,
        Math.floor((8192 * 1024 * 1024 * Offload.VRAM_FIT_FACTOR - 2 * GiB - Offload.estimateKvBytes(MOE_ENTRY)) / 1048576));
    assert.ok(r.fields.moeCacheMib >= Offload.MIN_MOE_CACHE_MIB, "the cache starts at its floor or above");
    assert.strictEqual(Offload.MIN_MOE_CACHE_MIB, 256);
});

test("the automatic cache floor is the options card's to shape, and lowering it keeps the KV cache in VRAM", () => {
    // The floor exists so the KV cache cannot eliminate the cache entirely - nothing more.
    // The exact shape the old 2048 floor got wrong: 10 GiB of which 8 GiB experts (2 GiB to
    // place) with a 128k context's KV cache (4.5 GiB) leaves 717 MiB of the card. 2048 MiB
    // does not fit there, so the start fell to tier 3 - KV cache in system RAM - which costs
    // more than a 717 MiB cache does; 256 MiB (the shipped floor) fits, and so does 0.
    const entry = Object.assign({}, MOE_ENTRY, { contextSize: 131072, expertBytes: 8 * GiB });
    const noe = 2 * GiB;
    const kv = Offload.kvBytesFor(entry, false);
    const budget = 8192 * 1048576 * Offload.VRAM_FIT_FACTOR;
    assert.strictEqual(noe + kv, 6979321856, "fixture sanity: the squeezed shape");
    assert.ok(noe + kv + 256 * 1048576 <= budget, "a 256 MiB cache fits beside this KV cache");
    assert.ok(noe + kv + 2048 * 1048576 > budget, "a 2048 MiB cache does not");
    // The shipped floor keeps the KV cache in VRAM with a small cache beside it.
    const shipped = Offload.autoMoePlacement(entry, { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB, kvAuto: true });
    assert.strictEqual(shipped.tier, 2);
    assert.strictEqual(shipped.fields.kvOffload, true);
    assert.strictEqual(shipped.fields.moeCacheMib, 716);
    // The old floor, named explicitly, no longer reaches tier 3 by itself: the squeezed
    // expert-dominated shape (experts 8 GiB of 10 GiB, KV cache fitting VRAM) takes tier 2.5 -
    // the KV cache stays in VRAM, the layer placement stays with the fit, and no MoE cache is
    // named (it would be inert here).
    const oldFloor = Offload.autoMoePlacement(entry,
        { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB, kvAuto: true, minMoeCacheMib: 2048 });
    assert.strictEqual(oldFloor.tier, 2.5);
    assert.strictEqual(oldFloor.fields.kvOffload, true);
    assert.strictEqual(oldFloor.fields.cpuMoe, undefined);
    assert.strictEqual(oldFloor.fields.gpuLayers, undefined);
    assert.strictEqual(oldFloor.fields.moeCacheMib, undefined);
    // The opt-out restores the old shape: tier 3 with the KV cache in system RAM.
    const optedOut = Offload.autoMoePlacement(entry,
        { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB, kvAuto: true, minMoeCacheMib: 2048,
          preferSqueezedKv: false });
    assert.strictEqual(optedOut.tier, 3);
    assert.strictEqual(optedOut.fields.kvOffload, false);
    assert.strictEqual(optedOut.fields.cpuMoe, true);
    // Floor 0 keeps the tier and lets the cache be exactly the room that is left.
    const none = Offload.autoMoePlacement(entry,
        { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB, kvAuto: true, minMoeCacheMib: 0 });
    assert.strictEqual(none.tier, 2);
    assert.strictEqual(none.fields.kvOffload, true);
    assert.strictEqual(none.fields.moeCacheMib, 716);
    // Raising the floor reserves more room: past the remaining room this shape defers to
    // tier 2.5 (KV cache in VRAM, layers to the fit) unless the opt-out restores tier 3.
    const raised = Offload.autoMoePlacement(entry,
        { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB, kvAuto: true, minMoeCacheMib: 4096 });
    assert.strictEqual(raised.tier, 2.5);
    const raisedOff = Offload.autoMoePlacement(entry,
        { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB, kvAuto: true, minMoeCacheMib: 4096,
          preferSqueezedKv: false });
    assert.strictEqual(raisedOff.tier, 3);
    assert.strictEqual(raisedOff.fields.kvOffload, false);
    // A user-named cache size too big for tier 2 rides tier 2.5 as their word (it is inert in
    // this shape, but it is theirs); one that fits beside the KV cache takes tier 2 as before.
    const named = Offload.autoMoePlacement(Object.assign({}, entry, { moeCacheMib: 4096 }),
        { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB, kvAuto: true, minMoeCacheMib: 2048 });
    assert.strictEqual(named.tier, 2.5);
    assert.strictEqual(named.fields.moeCacheMib, 4096);
    const fitsTier2 = Offload.autoMoePlacement(Object.assign({}, entry, { moeCacheMib: 512 }),
        { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB, kvAuto: true, minMoeCacheMib: 2048 });
    assert.strictEqual(fitsTier2.tier, 2);
    assert.strictEqual(fitsTier2.fields.moeCacheMib, 512);
    // Tier 2.5 does not take models whose dense side dominates: with experts under half the
    // placeable bytes, the old shape stands (tier 3 - which fits here: 7 GiB of non-expert
    // weights plus the KV cache just clears the card).
    const denseSide = Object.assign({}, MOE_ENTRY, { contextSize: 131072, expertBytes: 3 * GiB });
    assert.strictEqual(Offload.autoMoePlacement(denseSide,
        { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB, kvAuto: true, minMoeCacheMib: 2048 }).tier, 3);
    // Nor when the KV cache cannot fit VRAM at all: no layer trim can make that fit.
    const hugeKv = Object.assign({}, MOE_ENTRY, { contextSize: 524288, expertBytes: 8 * GiB });
    assert.strictEqual(Offload.autoMoePlacement(hugeKv,
        { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB, kvAuto: true, minMoeCacheMib: 2048 }).tier, 3);
    // Nor on an explicit cache-in-RAM choice: the user's word outranks the tier.
    assert.strictEqual(Offload.autoMoePlacement(entry,
        { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB, kvAuto: false, kvSetting: false,
          minMoeCacheMib: 2048 }).tier, 3);
    // A per-model cache size still overrides the automatic sizing entirely, and decides the
    // tier it fits into (512 MiB clears the squeezed start at a size the user named).
    const userSize = Offload.autoMoePlacement(Object.assign({}, entry, { moeCacheMib: 512 }),
        { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB, kvAuto: true, minMoeCacheMib: 2048 });
    assert.strictEqual(userSize.tier, 2);
    assert.strictEqual(userSize.fields.moeCacheMib, 512);
});

test("autoMoePlacement tier 3: a cache that does not fit beside the KV cache sends the cache to RAM", () => {
    // The reported shape: a long context's cache (18.4 GiB) cannot sit beside anything - tier 3
    // keeps every layer on the GPU, puts the cache in system RAM and fills the card with the
    // MoE GPU cache.
    const entry = Object.assign({}, MOE_ENTRY, {
        expertBytes: 8 * GiB, contextSize: 524288, blockCount: 36
    });
    const kv = Offload.kvBytesFor(entry, false);
    assert.ok(kv > 8 * GiB, "the cache must dwarf the card for this tier");
    const r = Offload.autoMoePlacement(entry, { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB, kvAuto: true });
    assert.strictEqual(r.tier, 3);
    assert.strictEqual(r.fields.cpuMoe, true);
    assert.strictEqual(r.fields.gpuLayers, 37);
    assert.strictEqual(r.fields.kvOffload, false);
    assert.strictEqual(r.fields.moeCacheMib,
        Math.floor((8192 * 1024 * 1024 * Offload.VRAM_FIT_FACTOR - 2 * GiB) / 1048576));
    // A model without experts is not an MoE, whatever its file size.
    assert.strictEqual(Offload.autoMoePlacement(
        { id: "dense.gguf", gpuLayers: "auto", blockCount: 36, expertCount: null },
        { gpuActive: true, vramMiB: 8192, modelBytes: 10 * GiB, kvAuto: true }), null);
});

test("autoMoePlacement falls back to the dense logic when the non-expert side alone overflows", () => {
    // 12 GiB of non-expert weights on an 8 GiB card: even experts-on-CPU cannot fit - the dense
    // partial-offload split is the only shape left.
    assert.strictEqual(Offload.autoMoePlacement(
        Object.assign({}, MOE_ENTRY, { expertBytes: 2 * GiB }),
        { gpuActive: true, vramMiB: 8192, modelBytes: 12 * GiB, kvAuto: true }), null);
});

// The cold per-layer embeddings (Qwen4's n-gram "engram" shape): the bytes never take part in
// the GPU placement, and the lazy mode decides whether they even stay in system RAM.
test("lazyExcludedBytes follows the lazy mode and the 4 GiB auto threshold", () => {
    const entry = { coldBytes: 10 * GiB, coldLazyBytes: 9 * GiB };
    // "auto" (also the shape of an absent setting) excludes only what will actually stream.
    assert.strictEqual(Offload.lazyExcludedBytes(entry, { lazyMode: "auto" }), 9 * GiB);
    assert.strictEqual(Offload.lazyExcludedBytes(entry, {}), 9 * GiB);
    assert.strictEqual(Offload.lazyExcludedBytes(entry, { lazyMode: "on" }), 10 * GiB);
    assert.strictEqual(Offload.lazyExcludedBytes(entry, { lazyMode: "off" }), 0);
    // Junk normalises to auto, mirroring StartConfig.
    assert.strictEqual(Offload.lazyExcludedBytes(entry, { lazyMode: "sometimes" }), 9 * GiB);
    // Cold tensors at or below the auto threshold stay resident: nothing excluded.
    const small = { coldBytes: 3 * GiB, coldLazyBytes: null };
    assert.strictEqual(Offload.lazyExcludedBytes(small, { lazyMode: "auto" }), 0);
    assert.strictEqual(Offload.lazyExcludedBytes(small, { lazyMode: "on" }), 3 * GiB);
    // No cold facts at all: nothing excluded under any mode.
    for (const mode of ["auto", "on", "off", undefined]) {
        assert.strictEqual(Offload.lazyExcludedBytes({}, { lazyMode: mode }), 0, String(mode));
    }
});

test("cold tensors drop out of the MoE tiers - the single-file engram case places like the split one", () => {
    // The shape of Qwen4-35B-A3B as ONE file: 20 GiB of which 8 GiB experts and 10 GiB the
    // cold table. Without the exclusion the non-expert side alone (12 GiB) overflows an
    // 8 GiB card and the strategy falls back to the dense logic.
    const entry = Object.assign({}, MOE_ENTRY, { expertBytes: 8 * GiB });
    assert.strictEqual(Offload.autoMoePlacement(entry,
        { gpuActive: true, vramMiB: 8192, modelBytes: 20 * GiB, kvAuto: true }), null);
    // With the cold facts the same file places at tier 2 like its split sibling: the
    // non-expert weights that actually place are 2 GiB.
    const r = Offload.autoMoePlacement(Object.assign({}, entry, { coldBytes: 10 * GiB, coldLazyBytes: 10 * GiB }),
        { gpuActive: true, vramMiB: 8192, modelBytes: 20 * GiB, kvAuto: true });
    assert.strictEqual(r.tier, 2);
    assert.strictEqual(r.fields.gpuLayers, 37);
    assert.strictEqual(r.fields.moeCacheMib,
        Math.floor((8192 * 1024 * 1024 * Offload.VRAM_FIT_FACTOR - 2 * GiB - Offload.estimateKvBytes(MOE_ENTRY)) / 1048576));
    // Tier 1 counts the cold bytes out too: 6 GiB placeable + small cache fits a 12 GiB card,
    // where the raw file size would deny it.
    assert.strictEqual(Offload.autoMoePlacement(
        Object.assign({}, MOE_ENTRY, { expertBytes: 3 * GiB, coldBytes: 14 * GiB, coldLazyBytes: 14 * GiB }),
        { gpuActive: true, vramMiB: 12288, modelBytes: 20 * GiB, kvAuto: true }), null,
        "placeable 6 GiB + cache fits: tier 1, the dense path takes it");
});

test("a streaming cold tensor keeps the load mode on mmap even with experts on the CPU", () => {
    const entry = {
        id: "engram.gguf", gpuLayers: "auto", blockCount: 36, expertCount: 128,
        cpuMoe: true, coldBytes: 10 * GiB, coldLazyBytes: 10 * GiB
    };
    // Under auto/on the table streams: "none" would load it wholesale, so mmap stands.
    assert.strictEqual(Offload.resolveAutoLoadMode(entry, { gpuActive: true, vramMiB: 8192, lazyMode: "auto" }), undefined);
    assert.strictEqual(Offload.resolveAutoLoadMode(entry, { gpuActive: true, vramMiB: 8192, lazyMode: "on" }), undefined);
    assert.strictEqual(Offload.resolveLoadMode(undefined, entry, { gpuActive: true, vramMiB: 8192, lazyMode: "auto" }), undefined);
    // Lazy off: nothing streams, the expert-mapping recommendation applies again.
    assert.strictEqual(Offload.resolveAutoLoadMode(entry, { gpuActive: true, vramMiB: 8192, lazyMode: "off" }), "none");
    // An explicit user mode still wins over the recommendation.
    assert.strictEqual(Offload.resolveLoadMode("none", entry, { gpuActive: true, vramMiB: 8192, lazyMode: "auto" }), "none");
    // Small cold tensors under auto stay resident, so the expert recommendation applies.
    const small = Object.assign({}, entry, { coldBytes: 3 * GiB, coldLazyBytes: null });
    assert.strictEqual(Offload.resolveAutoLoadMode(small, { gpuActive: true, vramMiB: 8192, lazyMode: "auto" }), "none");
});

test("totalStartBytes counts a streaming cold tensor as disk, a resident one as RAM", () => {
    const entry = { coldBytes: 10 * GiB, coldLazyBytes: 9 * GiB };
    const ctx = { modelBytes: 20 * GiB, kvOffload: false };
    assert.strictEqual(Offload.totalStartBytes(entry, Object.assign({ lazyMode: "auto" }, ctx)), 11 * GiB);
    assert.strictEqual(Offload.totalStartBytes(entry, Object.assign({ lazyMode: "on" }, ctx)), 10 * GiB);
    assert.strictEqual(Offload.totalStartBytes(entry, Object.assign({ lazyMode: "off" }, ctx)), 20 * GiB);
    // Without cold facts this is the plain sum.
    assert.strictEqual(Offload.totalStartBytes({}, ctx), 20 * GiB);
});

test("autoGpuLayers and autoKvOffload size from the placeable bytes, not the file size", () => {
    // A dense model whose file includes an 11 GiB cold table: the card judges only the 7 GiB
    // that can be placed (7 GiB across 37 units against 8192 MiB x 0.9 leaves 38 units of
    // headroom), so the weights-only takeover fires where the raw size would split.
    const dense = { id: "d.gguf", gpuLayers: "auto", blockCount: 36, coldBytes: 11 * GiB, coldLazyBytes: 11 * GiB };
    const ctx = { gpuActive: true, vramMiB: 8192, modelBytes: 18 * GiB, kvOffload: false, flashAttnOff: false };
    assert.strictEqual(Offload.autoGpuLayers(dense, ctx), 37,
        "7 GiB placeable fits the card: full count instead of the fit");
    // The same file without the cold facts reads as an 18 GiB model: a partial count.
    const plain = { id: "d.gguf", gpuLayers: "auto", blockCount: 36 };
    const partial = Offload.autoGpuLayers(plain, ctx);
    assert.ok(partial < 37, "18 GiB of placeable weights on an 8 GiB card must split");
    // autoKvOffload reserves per placed unit from the placeable bytes: 37 units of 8 GiB plus
    // the cache fits a 24576 MiB card; 37 units of the full 26 GiB file does not.
    const kvEntry = { blockCount: 36, contextSize: 8192, attnKeyLength: 256, attnValueLength: 256, kvTypeK: "f16", kvTypeV: "f16" };
    assert.strictEqual(Offload.autoKvOffload(
        Object.assign({}, kvEntry, { coldBytes: 18 * GiB, coldLazyBytes: 18 * GiB }),
        { gpuActive: true, vramMiB: 24576, modelBytes: 26 * GiB, gpuLayers: "all", flashAttnOff: false }), true);
    assert.strictEqual(Offload.autoKvOffload(kvEntry,
        { gpuActive: true, vramMiB: 24576, modelBytes: 26 * GiB, gpuLayers: "all", flashAttnOff: false }), false);
});
