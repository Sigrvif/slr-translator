// www/core/llmRuntime/lib/Offload.js
//
// Normalisation for the manual GPU/MoE offload settings. Every value that reaches the
// generated preset must be one the pinned b10964 parser accepts, so each helper either
// returns a clean value or undefined (meaning "do not emit this key at all").
"use strict";

const SPLIT_MODES = ["none", "layer", "row", "tensor"];

// The load modes the pinned b10964 parser accepts. "auto" is the llama.cpp default and is
// therefore never written; the rest are passed through to --load-mode.
const LOAD_MODES = ["none", "mmap", "mlock", "mmap+mlock", "dio"];

function toInteger(value) {
    if (typeof value === "number" && Number.isInteger(value)) return value;
    if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value.trim());
    return null;
}

// -ngl accepts either the literal "auto" or an exact layer count (0 = keep everything on
// the CPU). Anything else means "leave the registry default in place".
function normalizeGpuLayers(value) {
    if (value === undefined || value === null || value === "") return undefined;
    if (value === "auto") return "auto";
    // The engine's own spelling for "every layer plus the output weights". n_layer alone is
    // NOT everything: the output/embedding weights are one more unit beyond the block count,
    // so a card that measures-fit for N blocks may still hold N+1 units - "all" says so
    // without the user having to know either number.
    if (String(value).trim().toLowerCase() === "all") return "all";
    const n = toInteger(value);
    if (n !== null && n >= 0) return n;
    return undefined;
}

// --cpu-moe keeps every expert weight on the CPU; it is a plain switch, so only a real
// boolean is accepted (strings from a form field are not treated as truthy).
function normalizeCpuMoe(value) {
    return value === true ? true : undefined;
}
// --n-cpu-moe N keeps the expert weights of the first N layers on the CPU. 0 is a valid,
// explicit "off"; negative or non-numeric values are ignored.
function normalizeCpuMoeLayers(value) {
    const n = toInteger(value);
    if (n !== null && n >= 0) return n;
    return undefined;
}

// --fit-target is the per-device margin llama.cpp's fit leaves free. 0 is allowed (maximum
// control, and documented as OOM-risky); anything unrecognised is dropped so the engine's own
// 1024 default stands.
function normalizeFitTarget(value) {
    const n = toInteger(value);
    if (n !== null && n >= 0) return n;
    return undefined;
}

function normalizeSplitMode(value) {
    if (typeof value !== "string") return undefined;
    const v = value.trim();
    return SPLIT_MODES.indexOf(v) === -1 ? undefined : v;
}

// --tensor-split takes a comma-separated list of per-GPU fractions.
function normalizeTensorSplit(value) {
    if (typeof value !== "string") return undefined;
    const v = value.trim();
    if (!v || !/^\d+(\.\d+)?(,\d+(\.\d+)?)*$/.test(v)) return undefined;
    return v;
}

function normalizeMainGpu(value) {
    const n = toInteger(value);
    if (n !== null && n >= 0) return n;
    return undefined;
}

// --override-tensor takes one or more "pattern=buffer" pairs, e.g. "exps=CPU" or
// "exps=CPU,attn=CUDA0". Every pair must have a non-empty pattern and buffer type.
function normalizeOverrideTensor(value) {
    if (typeof value !== "string") return undefined;
    const v = value.trim();
    if (!v) return undefined;
    for (const part of v.split(",")) {
        if (!/^[^=\s]+=[^=\s]+$/.test(part.trim())) return undefined;
    }
    return v;
}

// --load-mode accepts one of the loader's mode names. "auto" is the default and means
// "do not emit the flag at all".
function normalizeLoadMode(value) {
    if (typeof value !== "string") return undefined;
    const v = value.trim();
    if (!v || v === "auto") return undefined;
    return LOAD_MODES.indexOf(v) === -1 ? undefined : v;
}

// Whether any setting actually keeps MoE expert weights in system RAM. This is a condition
// under which llama.cpp's loader reads weights back through the memory mapping while compute
// runs, which is what --load-mode none avoids. The flags can only move weights that exist:
// on a dense model --cpu-moe is ignored by llama.cpp, so it must not influence the load mode
// here either. `count` is the model's own expert count from its GGUF (null = the key is
// absent = dense; a positive number = MoE); undefined means the caller supplied no model
// facts, and the flag is then taken at its word so synthetic entries keep the old behaviour.
// The draft's flags are judged against the draft's own count (draftExpertCount) the same way.
function modelHasExperts(count) {
    if (count === undefined) return true;
    return typeof count === "number" && count > 0;
}

function hasCpuExpertOffload(value) {
    if (!value) return false;
    if (value.cpuMoe === true && modelHasExperts(value.expertCount)) return true;
    const layers = toInteger(value.cpuMoeLayers);
    if (layers !== null && layers > 0 && modelHasExperts(value.expertCount)) return true;
    if (value.draftCpuMoe === true && modelHasExperts(value.draftExpertCount)) return true;
    const draftLayers = toInteger(value.draftCpuMoeLayers);
    if (draftLayers !== null && draftLayers > 0 && modelHasExperts(value.draftExpertCount)) return true;
    if (typeof value.overrideTensor === "string" && modelHasExperts(value.expertCount)) {
        for (const part of value.overrideTensor.split(",")) {
            const m = part.trim().match(/^([^=\s]+)=([^=\s]+)$/);
            if (!m) continue;
            if (/^exps$/i.test(m[1]) && /^(cpu|accel_host)$/i.test(m[2])) return true;
        }
    }
    return false;
}

// The offload keys the generated preset may carry, in the order they are written. Each
// maps an entry field to the preset key and its normaliser. `n-gpu-layers` is handled
// separately because it always has a value (its "auto" default).
const OFFLOAD_KEYS = [
    { field: "cpuMoe", key: "cpu-moe", normalize: normalizeCpuMoe },
    { field: "cpuMoeLayers", key: "n-cpu-moe", normalize: normalizeCpuMoeLayers },
    { field: "splitMode", key: "split-mode", normalize: normalizeSplitMode },
    { field: "tensorSplit", key: "tensor-split", normalize: normalizeTensorSplit },
    { field: "mainGpu", key: "main-gpu", normalize: normalizeMainGpu },
    { field: "overrideTensor", key: "override-tensor", normalize: normalizeOverrideTensor }
];

// A model that cannot be held entirely in the selected device's memory has to compute some of
// its weights on the CPU, and those weights are then read back through the memory mapping. The
// file is compared against a fraction of VRAM rather than all of it, because the KV cache and
// the compute buffers need room too: a model that only just fits the file would still offload.
const VRAM_FIT_FACTOR = 0.9;

function fitsInVram(modelBytes, vramMiB, factor) {
    const bytes = Number(modelBytes);
    const vram = Number(vramMiB);
    const f = typeof factor === "number" && factor > 0 ? factor : VRAM_FIT_FACTOR;
    // An unknown size or an unknown card means "assume it fits", which keeps mmap. That is the
    // previous behaviour, and guessing wrong here would slow every load for no benefit.
    if (!isFinite(bytes) || bytes <= 0) return true;
    if (!isFinite(vram) || vram <= 0) return true;
    return bytes <= vram * 1024 * 1024 * f;
}

// Approximate bytes per KV element per quantization type, from the ggml block layouts (a q8_0
// block holds 32 elements in 34 bytes, a q4_0 block in 18). The sub-q8 entries err high; this
// only feeds the load-mode recommendation, where erring high means 'none' a little too often.
const KV_TYPE_BYTES = {
    f32: 4, f16: 2, bf16: 2, q8_0: 1.0625, q5_1: 0.75, q5_0: 0.6875,
    q4_1: 0.6875, q4_0: 0.5625, iq4_nl: 0.5625
};

// The KV cache the start will allocate, from the facts the model entry carries: context size,
// layer count and the per-layer attention K/V widths llama.cpp reads from the GGUF. Unknown
// facts contribute nothing rather than a guess. Sliding-window layers cap their cache at the
// window, which this deliberately ignores: an over-estimate errs toward 'none', which only
// costs load time, and llama.cpp's own fit still decides the real placement.
function estimateKvBytes(entry) {
    const e = entry || {};
    const layers = typeof e.blockCount === "number" && e.blockCount > 0 ? e.blockCount : null;
    const ctx = typeof e.contextSize === "number" && e.contextSize > 0 ? e.contextSize : null;
    if (!layers || !ctx) return 0;
    const kWidth = typeof e.attnKeyLength === "number" && e.attnKeyLength > 0 ? e.attnKeyLength : null;
    const vWidth = typeof e.attnValueLength === "number" && e.attnValueLength > 0 ? e.attnValueLength : null;
    if (!kWidth || !vWidth) return 0;
    const kBytes = KV_TYPE_BYTES[e.kvTypeK] !== undefined ? KV_TYPE_BYTES[e.kvTypeK] : 2;
    const vBytes = KV_TYPE_BYTES[e.kvTypeV] !== undefined ? KV_TYPE_BYTES[e.kvTypeV] : 2;
    return Math.ceil(ctx * layers * (kWidth * kBytes + vWidth * vBytes));
}

// A manual GPU layer count below the model's full height is a partial offload the user asked
// for: those layers live in system RAM and are read during compute, exactly like an expert
// split. The output/embedding weights are one more unit beyond the blocks, so 'all' is
// blockCount + 1; a count at or above it is a full offload with nothing left in RAM.
function isExplicitPartialOffload(entry) {
    const e = entry || {};
    if (typeof e.gpuLayers !== "number" || !Number.isInteger(e.gpuLayers) || e.gpuLayers <= 0) return false;
    if (typeof e.blockCount !== "number" || !(e.blockCount > 0)) return false;
    return e.gpuLayers < e.blockCount + 1;
}

// The KV-cache estimate with the one server-level choice that changes its size applied:
// without flash attention the cache is f32 regardless of the chosen type, twice the
// estimate's assumed f16 element size.
function kvBytesFor(entry, flashAttnOff) {
    let kv = estimateKvBytes(entry);
    if (kv > 0 && flashAttnOff === true) kv *= 2;
    return kv;
}

// The model's cold per-layer embeddings (see ModelInfo): tensors the loader streams from the
// mapped file instead of keeping resident. They are input-layer weights, so they never take
// part in the GPU placement whatever the lazy-mode setting says - the bytes are excluded from
// the VRAM side of every estimate here.
function coldBytesOf(entry) {
    const n = Number(entry && entry.coldBytes);
    return isFinite(n) && n > 0 ? n : 0;
}

// The part of those bytes the loader will not even keep in system RAM: under "on" every cold
// tensor streams, under "auto" only the ones above 4 GiB (the runtime's own auto_lazy_min_size,
// mirrored by ModelInfo's coldLazyBytes), under "off" none. This is the load-mode heuristic's
// half of the lazy story, and it is why the heuristic must know the lazy setting: lazy reading
// only works through the memory mapping. With --load-mode none the flag is silently
// ineffective and the whole table loads into RAM anyway (measured upstream behaviour), so a
// start with cold storage to stream has to stay on mmap.
function lazyExcludedBytes(entry, ctx) {
    const mode = ctx && (ctx.lazyMode === "on" || ctx.lazyMode === "off") ? ctx.lazyMode : "auto";
    const e = entry || {};
    if (mode === "on") return coldBytesOf(e);
    if (mode === "off") return 0;
    const n = Number(e.coldLazyBytes);
    return isFinite(n) && n > 0 ? n : 0;
}

// Everything a start reads into memory before the first request: the target file, the paired
// draft and projector files, and the KV cache it will allocate. The cache term counts only
// while it will actually live in VRAM (ctx.kvOffload false keeps it in system RAM, where it
// contends with nothing the load mode cares about). The caller's ctx carries the file sizes it
// can measure; anything unknown contributes nothing.
function totalStartBytes(entry, ctx) {
    const c = ctx || {};
    let total = c.kvOffload === false ? 0 : kvBytesFor(entry, c.flashAttnOff);
    // The cold bytes the lazy mode will stream are read row-by-row on demand rather than
    // loaded, so they do not contend for the load's memory and drop out of the model's term.
    let modelTerm = Number(c.modelBytes);
    if (isFinite(modelTerm) && modelTerm > 0) modelTerm = Math.max(0, modelTerm - lazyExcludedBytes(entry, c));
    const sizes = [modelTerm, c.draftBytes, c.mmprojBytes];
    for (let i = 0; i < sizes.length; i++) {
        const n = Number(sizes[i]);
        if (isFinite(n) && n > 0) total += n;
    }
    return total;
}

// The recommended mode for an entry the caller did not set explicitly. 'none' is recommended
// whenever part of the model's weights will be read from system RAM while compute runs -
// MoE or dense alike:
//   - expert weights kept on the CPU by an explicit setting the model actually has experts
//     for (the options show these);
//   - a manual GPU layer count below the model's full height (a partial offload by design);
//   - a start whose files plus KV cache do not fit the selected device, which llama.cpp
//     resolves by offloading part of the model on its own. Nothing in the options reveals
//     that, so it is computed here from the entry against the card.
// With no GPU in play there is nothing for the mapping to contend with - measurements on a
// CPU-only setup showed no benefit at all - so it stays on mmap.
function resolveAutoLoadMode(entry, ctx) {
    const e = entry || {};
    const c = ctx || {};
    // Cold storage that will stream needs the mapping: --load-mode none is silently
    // ineffective for lazy reading and would force the whole table resident - exactly what
    // the feature exists to avoid. The expert-mapping contention "none" otherwise avoids is
    // the smaller loss; a user who wants "none" anyway names it explicitly.
    if (lazyExcludedBytes(e, c) > 0) return undefined;
    if (hasCpuExpertOffload(e)) return "none";
    if (isExplicitPartialOffload(e)) return "none";
    if (!c.gpuActive) return undefined;
    if (e.gpuLayers === 0) return undefined;
    if (fitsInVram(totalStartBytes(e, c), c.vramMiB)) return undefined;
    return "none";
}

// The layer count a start should BEGIN with when the placement would otherwise be the engine's
// own fit ("auto", or the key absent, which is the same default). The fit decides from trial
// measurements, and those can come out wrong - measured: it printed "need to reduce device
// memory by 1075 MiB" and still placed every layer, and the child died on the allocation. For a
// model whose files plus KV cache clearly exceed the selected card the outcome is known before
// the first byte is read, so the same numbers the load-mode recommendation uses also size an
// initial partial offload: the file's bytes per -ngl unit (the blocks plus the output weights)
// against the card minus everything else that must fit beside the weights. undefined leaves the
// fit in charge - when the estimate says it fits (except when the KV cache lives in system RAM:
// there the card holds only the weights, the estimate sizes that exactly, and the fit has been
// measured under-placing such starts, so the full count is taken), when the facts to size it are
// missing, or when the entry names an explicit placement (a count, "all", 0), which is the
// user's word and is never replaced. A derived count below 1 layer is undefined for the same
// reason the retry refuses to empty the GPU: that is a move to the CPU, a decision for the user.
// `ctx` carries what the entry alone cannot: the selected card (gpuActive, vramMiB), the file
// sizes, and the two server-level choices that change what fits beside the weights (kvOffload
// false keeps the cache in RAM; flash-attn off forces the cache to f32, twice the estimate's
// assumed f16 element size).
function autoGpuLayers(entry, ctx) {
    const e = entry || {};
    const c = ctx || {};
    if (!c.gpuActive || !(Number(c.vramMiB) > 0)) return undefined;
    if (e.gpuLayers !== undefined && e.gpuLayers !== null && e.gpuLayers !== "auto") return undefined;
    const blocks = typeof e.blockCount === "number" && e.blockCount > 0 ? e.blockCount : null;
    const bytes = Number(c.modelBytes);
    if (!blocks || !isFinite(bytes) || bytes <= 0) return undefined;
    const units = blocks + 1;
    // The cold per-layer embeddings never take part in the placement (input-layer weights
    // the loader streams), so the per-unit size divides only the bytes that can be placed.
    const placeable = Math.max(0, bytes - coldBytesOf(e));
    const perUnit = placeable / units;
    if (!isFinite(perUnit) || perUnit <= 0) return undefined;
    // The same fraction of the card `fitsInVram` judges against: KV cache and compute buffers
    // need room too, so a start that only just fits the file would still offload.
    let reserved = kvBytesFor(e, c.flashAttnOff);
    if (c.kvOffload === false) reserved = 0;
    if (Number(c.mmprojBytes) > 0) reserved += Number(c.mmprojBytes);
    // The draft is a second placement the same child makes; while its own choice is also the
    // fit's, reserving its whole file keeps the target's count honest about sharing the card.
    if (e.draftPath && e.draftGpuLayers !== 0 && Number(c.draftBytes) > 0) reserved += Number(c.draftBytes);
    const layers = Math.floor((c.vramMiB * 1024 * 1024 * VRAM_FIT_FACTOR - reserved) / perUnit);
    if (!isFinite(layers) || layers < 1 || layers >= units) {
        // When the whole placement fits and the KV cache lives in system RAM, take it: the card
        // then holds only the weights and the compute buffers, which this estimate sizes
        // exactly, and the engine's fit has been measured under-placing such a start - it
        // balances its companions (a paired draft, the desktop's share of the card) against the
        // target and trims layers the card could hold, where a manual full count starts and
        // runs fine. With the cache in VRAM the fit has a real trade to make (layers against
        // the cache), so it stays in charge.
        if (c.kvOffload === false && isFinite(layers) && layers >= units) return units;
        return undefined;
    }
    return layers;
}

// The KV-cache placement for one model under the "auto" setting, decided from the placement
// the start will use (`ctx.gpuLayers`: a count, "all" for every unit, or undefined when the
// placement could not be sized): the cache rides in VRAM when it fits beside those layers, and
// goes to system RAM when it does not. The layers are never trimmed to make room for the cache
// - that priority is the reason the setting exists; with the cache forced into VRAM the
// engine's fit was measured trading layers for it (25 of 37 units assigned on a start whose
// weights fit with room to spare, where the same start with an explicit full count and the
// cache in RAM ran the whole model fine). true means VRAM, false means system RAM. Unsizable
// starts - no GPU (where the flag is inert), a missing file size or block count, an unknown
// placement, a model without the cache facts - keep the engine's own default (true) rather
// than guessing.
function autoKvOffload(entry, ctx) {
    const e = entry || {};
    const c = ctx || {};
    if (!c.gpuActive || !(Number(c.vramMiB) > 0)) return true;
    const kvBytes = kvBytesFor(e, c.flashAttnOff);
    if (!(kvBytes > 0)) return true;
    const blocks = typeof e.blockCount === "number" && e.blockCount > 0 ? e.blockCount : null;
    const bytes = Number(c.modelBytes);
    if (!blocks || !isFinite(bytes) || bytes <= 0) return true;
    const units = blocks + 1;
    const placed = c.gpuLayers === "all" ? units
        : (typeof c.gpuLayers === "number" && Number.isInteger(c.gpuLayers) && c.gpuLayers > 0 && c.gpuLayers <= units ? c.gpuLayers : null);
    if (placed === null) return true;
    // Same cold-tensor exclusion as autoGpuLayers: the streamed embeddings take no part in
    // the placement, so they must not inflate the per-unit reservation.
    const placeable = Math.max(0, bytes - coldBytesOf(e));
    let reserved = placed * (placeable / units);
    if (Number(c.mmprojBytes) > 0) reserved += Number(c.mmprojBytes);
    if (e.draftPath && e.draftGpuLayers !== 0 && Number(c.draftBytes) > 0) reserved += Number(c.draftBytes);
    return reserved + kvBytes <= c.vramMiB * 1024 * 1024 * VRAM_FIT_FACTOR;
}

// The smallest MoE GPU cache the auto placement keeps for an expert model, in MiB. Hot experts
// mirrored into this cache recover much of the speed the CPU placement costs, and a cache that
// starts at zero measures as no benefit at all. The floor exists so the KV cache cannot
// eliminate the cache entirely - it does not take a position on how big a useful cache is,
// which depends on the model: 256 MiB protects a small expert model's cache without forcing
// the KV cache out of VRAM (the tier the floor decides between), where the shipped 2048 MiB
// until 3.091 did exactly that on cards the KV cache barely fit beside. The options card
// exposes the floor ("MoE cache minimum"), and a per-model cache size still overrides the
// whole automatic sizing.
const MIN_MOE_CACHE_MIB = 256;

// The placement for an expert model (MoE) under the automatic settings. The dense logic above
// splits layers blindly: a partial -ngl puts whichever tensors fall inside the placed layers on
// the GPU - expert tensors included - while the one thing an MoE gives up cheaply is the
// experts themselves, which is exactly what --cpu-moe does, and --moe-cache-mib then mirrors
// the hot ones back into the VRAM that is left. The tiers, in order:
//   1. the whole model plus the KV cache fits the card: everything in VRAM. Not handled here -
//      returning null lets the dense path take it (full layers, cache per its own decision);
//   2. not everything fits: all experts in system RAM, every layer assigned to the GPU, the KV
//      cache in VRAM, and the MoE GPU cache at least MIN_MOE_CACHE_MIB, expanded to whatever
//      room is left on the card;
//   2.5 the squeezed expert-dominated shape: tier 2 does not fit, the experts dominate the
//      placeable bytes (more than half - the A3B shape), and the KV cache fits VRAM at all:
//      the KV cache stays in VRAM and the layer placement stays "auto" (the fit trims it),
//      so the layers that end up off the GPU compute their experts natively on the CPU.
//      Measured on a Qwen4-35B-A3B + GTX 1080 at 262k context this beat tier 3 by 2x
//      (5.2 -> 10.5 tok/s generation, prompt processing identical): tier 3 gathers each
//      token's experts over the bus for GPU compute, while the trimmed split runs them at
//      RAM bandwidth with no bus hop, and the tiny dense side makes the lost layers cheap.
//      The options card can opt out (preferSqueezedKv false restores tier 3), and an
//      explicit cache-in-RAM choice still lands in tier 3;
//   3. even that does not fit (or 2.5 did not apply): experts in system RAM, every layer on
//      the GPU, the KV cache in system RAM, and the MoE GPU cache fills the remaining VRAM.
// A MoE GPU cache size the user entered is honoured instead of the automatic size in both
// tiers (it decides the tier it fits into, and is trimmed to the remaining room in tier 3);
// the expert placement itself is still the strategy's. The strategy also runs under an
// explicit KV choice, restricted to the tier that honours it: cache-in-VRAM selected means
// tier 2 only, cache-in-RAM selected means tier 3 only, and a tier that does not fit falls
// through to the dense logic rather than overriding the choice. Returns { tier, fields } -
// fields stamped onto the entry (cpuMoe, gpuLayers, kvOffload, moeCacheMib) - or null when
// the strategy does not apply: no GPU, not an MoE with a usable expert-byte split, an
// explicit placement or expert setting (the user's word), an explicit KV choice whose tier
// does not fit, or tier 1. `ctx` needs gpuActive, vramMiB, modelBytes, expertBytes
// (ModelInfo's split of the file), draftBytes, mmprojBytes, flashAttnOff, kvAuto (true when
// the cache setting is "auto"), kvSetting (the explicit choice - true or false - when
// kvAuto is false), and minMoeCacheMib (the options card's automatic floor; absent keeps the
// shipped MIN_MOE_CACHE_MIB), and preferSqueezedKv (false opts out of tier 2.5, restoring
// tier 3 for squeezed expert-dominated models).
function autoMoePlacement(entry, ctx) {
    const e = entry || {};
    const c = ctx || {};
    if (!c.gpuActive || !(Number(c.vramMiB) > 0)) return null;
    if (!(e.expertCount > 0) || !(Number(e.expertBytes) > 0)) return null;
    const blocks = typeof e.blockCount === "number" && e.blockCount > 0 ? e.blockCount : null;
    const bytes = Number(c.modelBytes);
    if (!blocks || !isFinite(bytes) || bytes <= 0) return null;
    // Only the fit's own placements are replaced; an explicit count is the user's.
    if (e.gpuLayers !== undefined && e.gpuLayers !== null && e.gpuLayers !== "auto") return null;
    // The expert placement is the user's word when they named it; a MoE GPU cache size is not -
    // it only sizes the cache, so it is honoured instead of the automatic expansion.
    if (e.cpuMoe === true) return null;
    if (normalizeCpuMoeLayers(e.cpuMoeLayers) !== undefined) return null;
    const userCache = (Number.isInteger(e.moeCacheMib) && e.moeCacheMib > 0) ? e.moeCacheMib : null;
    // The automatic floor: the options card can raise it (reserve a bigger cache) or lower it
    // to 0 (let the KV cache take all the room); anything else keeps the shipped value.
    const floorMib = (Number.isInteger(c.minMoeCacheMib) && c.minMoeCacheMib >= 0)
        ? c.minMoeCacheMib : MIN_MOE_CACHE_MIB;
    const budget = c.vramMiB * 1048576 * VRAM_FIT_FACTOR;
    const kv = kvBytesFor(e, c.flashAttnOff);
    let companions = Number(c.mmprojBytes) > 0 ? Number(c.mmprojBytes) : 0;
    if (e.draftPath && e.draftGpuLayers !== 0 && Number(c.draftBytes) > 0) companions += Number(c.draftBytes);
    // Tier 1: the whole model plus the cache fits - the dense path handles it. The cold
    // embeddings drop out of the model's term (they stream; they are never placed).
    const placeable = Math.max(0, bytes - coldBytesOf(e));
    if (placeable + kv + companions <= budget) return null;
    const noe = Math.max(0, placeable - Number(e.expertBytes));
    if (!(noe > 0) || !isFinite(kv)) return null;
    const cacheBytes = (userCache !== null ? userCache : floorMib) * 1048576;
    // Tier 2 keeps the cache in VRAM: under "auto", or when the user chose cache-in-VRAM.
    if (noe + kv + companions + cacheBytes <= budget && (c.kvAuto === true || c.kvSetting === true)) {
        return {
            tier: 2,
            fields: {
                cpuMoe: true, gpuLayers: blocks + 1, kvOffload: true,
                moeCacheMib: userCache !== null ? userCache
                    : Math.floor((budget - noe - kv - companions) / 1048576)
            }
        };
    }
    // Tier 2.5: the squeezed expert-dominated shape (see the tier list above). Guards beyond
    // tier 2's failure: the experts must dominate the placeable bytes, the KV cache must fit
    // VRAM at all (no layer trim can make an oversized cache fit), the KV choice must allow
    // VRAM, and the options card must not have opted out. The gpuLayers stamp is deliberately
    // omitted - the fit stays in charge when the cache is in VRAM, which is the regime this
    // tier lives in - and the automatic MoE GPU cache is deliberately not named: in this
    // shape it is inert (the unplaced layers compute their experts on the CPU; the placed
    // ones keep theirs in VRAM), so naming it would only reserve VRAM. A size the user
    // entered is honoured as their word.
    if (Number(e.expertBytes) >= noe && kv <= budget &&
        (c.kvAuto === true || c.kvSetting === true) && c.preferSqueezedKv !== false) {
        const fields = { kvOffload: true };
        if (userCache !== null) fields.moeCacheMib = userCache;
        return { tier: 2.5, fields: fields };
    }
    // Tier 3 keeps the cache in system RAM: under "auto", or when the user chose cache-in-RAM.
    if (noe + companions <= budget && (c.kvAuto === true || c.kvSetting === false)) {
        // The user's cache size is trimmed to the remaining room; the automatic size fills it.
        const remaining = Math.floor((budget - noe - companions) / 1048576);
        return {
            tier: 3,
            fields: {
                cpuMoe: true, gpuLayers: blocks + 1, kvOffload: false,
                moeCacheMib: userCache !== null ? Math.min(userCache, remaining) : remaining
            }
        };
    }
    // Even the experts-on-CPU start does not fit, or the KV choice excludes every tier that
    // fits: the dense partial-offload logic is the only shape left.
    return null;
}

// The load mode actually used when the caller did not name one. An explicit mode always wins,
// so choosing 'mmap' is the opt-out. Otherwise the recommendation applies: weights read from
// system RAM while the file is mapped are what the loader warns about and what costs
// prompt-processing time - measured 116 -> 198 tokens/s on a Vulkan GPU with a 26B A4B and
// its experts on the CPU, and about 105 -> 73 tokens/s on a dense 12B with 8 of 49 layers
// on the CPU once the OS had evicted the mapped pages; 'none' kept both flat. A translation
// run lasts hours and the model stays loaded by default, so the slower load is paid once and
// normally worth it, which is why this is the recommendation rather than an opt-in. `ctx`
// carries the GPU details the entry alone cannot express; without it only the explicit
// expert and layer-count triggers apply.
function resolveLoadMode(requested, entry, ctx) {
    const explicit = normalizeLoadMode(requested);
    if (explicit !== undefined) return explicit;
    return resolveAutoLoadMode(entry, ctx);
}

// Apply every recognised offload setting from a tuning object onto a model entry. Returns
// a new entry; the input is not mutated. Only fields with a valid value are set.
function applyOffloadTuning(entry, tuning) {
    const t = tuning || {};
    let out = Object.assign({}, entry);
    const gpuLayers = normalizeGpuLayers(t.gpuLayers);
    if (gpuLayers !== undefined) out.gpuLayers = gpuLayers;
    // The draft is a second model inside the same child, so it needs its own placement trio.
    // These reuse the target's normalisers verbatim (no new normalisation logic); they only
    // reach a flag when the entry is actually paired (ModelArgs gates on draftPath).
    const draftGpuLayers = normalizeGpuLayers(t.draftGpuLayers);
    if (draftGpuLayers !== undefined) out.draftGpuLayers = draftGpuLayers;
    const draftCpuMoe = normalizeCpuMoe(t.draftCpuMoe);
    if (draftCpuMoe !== undefined) out.draftCpuMoe = draftCpuMoe;
    const draftCpuMoeLayers = normalizeCpuMoeLayers(t.draftCpuMoeLayers);
    if (draftCpuMoeLayers !== undefined) out.draftCpuMoeLayers = draftCpuMoeLayers;
    for (const spec of OFFLOAD_KEYS) {
        const value = spec.normalize(t[spec.field]);
        if (value !== undefined) out[spec.field] = value;
    }
    // The MoE pair is resolved before the load mode is chosen, because the choice depends on
    // whether experts ended up on the CPU.
    out = resolveMoEExclusivity(out);
    // A mode the user picked is theirs; anything the runtime worked out is marked, so the
    // status line can show which of the two it was.
    const explicitMode = normalizeLoadMode(t.loadMode);    if (explicitMode !== undefined) {
        out.loadMode = explicitMode;
        out.loadModeAuto = false;
    } else {
        // The lazy setting rides the tuning object (StartConfig supplies it) so this
        // pre-device recommendation already knows a streaming cold tensor needs mmap.
        const recommended = resolveAutoLoadMode(out, { lazyMode: t.lazyMode });
        if (recommended !== undefined) {
            out.loadMode = recommended;
            out.loadModeAuto = true;
        }
    }
    return out;
}

// The preset must never carry both MoE switches at once. llama.cpp accepts the pair and
// silently lets --cpu-moe win (verified against b10964: both keys produce byte-identical
// placement to --cpu-moe alone), so emitting both is redundant rather than conflicting. When
// a fully-populated form requests both, the broader switch is the one the user can see is in
// charge, so n-cpu-moe - the finer setting it would override - is dropped. The draft's own
// pair is resolved the same way, independently of the target's.
function resolveMoEExclusivity(entry) {
    const out = Object.assign({}, entry);
    if (out.cpuMoe === true) delete out.cpuMoeLayers;
    if (out.draftCpuMoe === true) delete out.draftCpuMoeLayers;
    return out;
}

module.exports = {
    SPLIT_MODES,
    LOAD_MODES,
    normalizeGpuLayers,
    normalizeCpuMoe,
    normalizeCpuMoeLayers,
    normalizeFitTarget,
    normalizeSplitMode,
    normalizeTensorSplit,
    normalizeMainGpu,
    normalizeOverrideTensor,
    normalizeLoadMode,
    hasCpuExpertOffload,
    resolveLoadMode,
    resolveAutoLoadMode,
    fitsInVram,
    autoGpuLayers,
    autoKvOffload,
    autoMoePlacement,
    MIN_MOE_CACHE_MIB,
    kvBytesFor,
    estimateKvBytes,
    coldBytesOf,
    lazyExcludedBytes,
    isExplicitPartialOffload,
    totalStartBytes,
    KV_TYPE_BYTES,
    VRAM_FIT_FACTOR,
    OFFLOAD_KEYS,
    applyOffloadTuning,
    resolveMoEExclusivity
};
