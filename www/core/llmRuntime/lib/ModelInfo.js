// www/core/llmRuntime/lib/ModelInfo.js
//
// Content-based GGUF classification. Nothing here looks at a filename: a projector is identified
// by general.type, a DFlash/DSpark draft by its architecture plus what the file holds (see
// DSPARK_TENSOR), and an MTP head by nextn_predict_layers together with a tensor count far
// below one tensor per block.
"use strict";
const nodePath = require("path");
const GgufMeta = require("./GgufMeta");

const COMMON_KEYS = [
    "general.type", "general.architecture", "general.name", "general.basename", "general.size_label",
    "general.file_type", "general.quantized_by", "clip.has_vision_encoder", "clip.projector_type"
];
const ARCH_KEYS = ["block_count", "embedding_length", "expert_count", "expert_used_count", "context_length", "nextn_predict_layers", "attention.key_length", "attention.value_length",
    // Two loop vocabularies exist for the looped architectures (the unrolled layer depth a
    // draft anchors against): the compact Inkling 2 quants declare loop.start/loop.end/
    // loop.count, the UD requants num_loops/loop.core_start/loop.core_end. Both feed the same
    // unroll formula.
    "loop.start", "loop.end", "loop.count", "num_loops", "loop.core_start", "loop.core_end"];
const DFLASH_KEYS = ["sample_from_anchor", "has_confidence_head", "block_size", "target_layers", "dspark.markov_rank"];

// llama.cpp calls a DFlash draft a DSpark draft when it carries a Markov head, and it recognises
// that head by exactly one fact: a tensor named markov_w1.weight. That holds for both drafter
// layouts the engine runs (the fused Inkling 2 one and the f_rnn one), while the metadata keys
// only sometimes say so: the fused Inkling 2 drafters carry dflash.dspark.markov_rank, an f_rnn
// drafter carries has_markov_context, and neither is what the engine asks. The server refuses a
// draft-dspark type for a draft without that tensor, so this is the rule and the keys below are
// only the fallback for a file whose tensor directory cannot be read.
const DSPARK_TENSOR = "markov_w1.weight";

// The per-layer embedding tables some architectures carry beside the plain token embedding -
// Qwen4's n-gram table ("engram", per_layer_token_embd) is the large one. llama.cpp marks these
// tensors read-lazy at load time and streams their rows from the mapped file on demand, so the
// bytes never take part in the GPU placement (they are input-layer weights), and under the
// shipped --lazy-mode auto the tensors above 4 GiB do not even stay resident in system RAM.
// The threshold mirrors the runtime's own auto_lazy_min_size; the name prefix is the GGUF-side
// shape of the tensors the loader marks (which is decided per architecture there).
const COLD_TENSOR_RE = /^per_layer_/;
const AUTO_LAZY_MIN_BYTES = 4 * 1024 * 1024 * 1024;

// llama.cpp's split convention: "<base>-00001-of-00003.gguf". The server is pointed at the
// first shard and finds the others by filename, so a continuation shard must never become a
// selectable model of its own.
const SPLIT_SHARD_RE = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i;

function parseSplitShard(filePath) {
    const m = nodePath.basename(String(filePath || "")).match(SPLIT_SHARD_RE);
    if (!m) return null;
    const index = parseInt(m[2], 10);
    const count = parseInt(m[3], 10);
    if (!(index >= 1) || !(count >= 1) || index > count) return null;
    return { base: m[1], index: index, count: count };
}

function intOrNull(value) {
    return typeof value === "number" && isFinite(value) ? Math.trunc(value) : null;
}

// tensor_count is the third header field, immediately after magic and version, so this reads 24
// bytes and never touches the (potentially huge) metadata table.
function tensorCountOf(filePath, fs) {
    let fd = null;
    try {
        fd = fs.openSync(filePath, "r");
        const head = Buffer.alloc(24);
        const got = fs.readSync(fd, head, 0, 24, 0);
        if (got < 12) return null;
        if (head.slice(0, 4).toString("ascii") !== GgufMeta.GGUF_MAGIC) return null;
        const version = head.readUInt32LE(4);
        return version === 1 ? head.readUInt32LE(8) : Number(head.readBigUInt64LE(8));
    } catch (err) {
        return null;
    } finally {
        if (fd !== null) { try { fs.closeSync(fd); } catch (err) { /* already closed */ } }
    }
}

function flavorFromName(name) {
    const text = String(name || "").toLowerCase();
    if (text.indexOf("dspark") !== -1) return "dspark";
    if (text.indexOf("dflash") !== -1) return "dflash";
    return null;
}

// DSpark and DFlash releases tag themselves. The real DSpark file lists *both* tags, so the
// specific one wins regardless of where it appears in the array: membership, not position,
// matching flavorFromName's order-independent lookup.
function flavorFromTags(tags) {
    if (!Array.isArray(tags)) return null;
    for (let i = 0; i < tags.length; i++) {
        if (String(tags[i] || "").toLowerCase() === "dspark") return "dspark";
    }
    for (let i = 0; i < tags.length; i++) {
        if (String(tags[i] || "").toLowerCase() === "dflash") return "dflash";
    }
    return null;
}

function classifyModel(meta, tensorCount, tensors) {
    if (!meta || typeof meta !== "object") return null;
    const arch = meta["general.architecture"] || null;
    const info = {
        kind: "model",
        arch: arch,
        name: meta["general.name"] || null,
        basename: meta["general.basename"] || null,
        sizeLabel: meta["general.size_label"] || null,
        blockCount: arch ? intOrNull(meta[arch + ".block_count"]) : null,
        embeddingLength: arch ? intOrNull(meta[arch + ".embedding_length"]) : null,
        expertCount: arch ? intOrNull(meta[arch + ".expert_count"]) : null,
        expertUsedCount: arch ? intOrNull(meta[arch + ".expert_used_count"]) : null,
        contextLength: arch ? intOrNull(meta[arch + ".context_length"]) : null,
        nextn: arch ? intOrNull(meta[arch + ".nextn_predict_layers"]) : null,
        // The per-layer attention KV widths, in elements. Together with the block count and
        // context length they size the KV cache a start will allocate, which is what the
        // load-mode recommendation's VRAM accounting estimates from.
        attnKeyLength: arch ? intOrNull(meta[arch + ".attention.key_length"]) : null,
        attnValueLength: arch ? intOrNull(meta[arch + ".attention.value_length"]) : null,
        // The GGUF's quantization enum (general.file_type). Exposed raw: the names in
        // llama.cpp's llama_ftype enum are version-dependent, so the number is the value the
        // file actually declares. RuntimeInfo surfaces it as /v1/models meta.ftype.
        fileType: intOrNull(meta["general.file_type"]),
        // The publisher who released the quant (general.quantized_by), surfaced in the UI as a
        // hint of where a file came from.
        publisher: meta["general.quantized_by"] || null,
        tensorCount: typeof tensorCount === "number" ? tensorCount : null,
        specType: null,
        mtpCapable: false,
        targetLayers: null,
        // The unrolled layer depth of a looped architecture (inkling2_loop), read from the
        // arch's loop keys. Upstream computes n_layer_all = n_phys + (passes-1)*(end-start)
        // and treats it as the model's real layer count, so a DFlash draft for such a target
        // anchors against these slots, not against block_count (the Inkling 2 Mini DSpark:
        // target_layers [5, 23, 41, 48] against 24 blocks that unroll to 48 slots). null when
        // the arch declares no (valid) loop.
        loopDepth: null,
        vision: meta["clip.has_vision_encoder"] === true,
        projectorType: meta["clip.projector_type"] || null,
        flavorSource: "none"
    };
    const loopStart = intOrNull(meta[arch + ".loop.start"]) !== null
        ? intOrNull(meta[arch + ".loop.start"])
        : intOrNull(meta[arch + ".loop.core_start"]);
    const loopEnd = intOrNull(meta[arch + ".loop.end"]) !== null
        ? intOrNull(meta[arch + ".loop.end"])
        : intOrNull(meta[arch + ".loop.core_end"]);
    const loopCount = intOrNull(meta[arch + ".loop.count"]) !== null
        ? intOrNull(meta[arch + ".loop.count"])
        : intOrNull(meta[arch + ".num_loops"]);
    if (loopStart !== null && loopEnd !== null && loopCount !== null &&
        loopEnd > loopStart && loopCount >= 1 && info.blockCount !== null && info.blockCount > loopEnd) {
        info.loopDepth = info.blockCount + (loopEnd - loopStart) * (loopCount - 1);
    }
    if (meta["general.type"] === "mmproj" || (arch === "clip" && info.vision)) {
        info.kind = "projector";
        return info;
    }
    if (arch === "dflash") {
        info.kind = "draft";
        info.targetLayers = Array.isArray(meta["dflash.target_layers"]) ? meta["dflash.target_layers"].slice() : null;
        const anchor = meta["dflash.sample_from_anchor"];
        const confidence = meta["dflash.has_confidence_head"];
        if (tensors) {
            // The tensor directory was read (readTensorNames); it settles the question.
            info.specType = tensors[DSPARK_TENSOR] ? "draft-dspark" : "draft-dflash";
            info.flavorSource = "tensors";
            return info;
        }
        // Without the tensor directory the keys are an approximation. The markov head key is the
        // architecture-level DSpark marker: the Inkling 2 drafters carry
        // dflash.dspark.markov_rank while their anchor/confidence bools are false (those mean
        // something else in that generation). It outranks the legacy bools for that reason.
        const markovRank = intOrNull(meta["dflash.dspark.markov_rank"]);
        if (markovRank !== null && markovRank > 0) {
            info.specType = "draft-dspark";
            info.flavorSource = "keys";
        } else if (anchor === true || confidence === true) {
            info.specType = "draft-dspark";
            info.flavorSource = "keys";
        } else if (anchor === false || confidence === false) {
            info.specType = "draft-dflash";
            info.flavorSource = "keys";
        } else {
            const tagged = flavorFromTags(meta["general.tags"]);
            if (tagged) {
                info.specType = tagged === "dspark" ? "draft-dspark" : "draft-dflash";
                info.flavorSource = "tags";
            } else {
                const named = flavorFromName(info.name);
                info.specType = named === "dspark" ? "draft-dspark" : "draft-dflash";
                info.flavorSource = named ? "name" : "none";
            }
        }
        return info;
    }
    if (info.nextn !== null && info.nextn >= 1) {
        info.specType = "draft-mtp";
        // A whole model has roughly 9-22 tensors per block; an MTP head has far fewer (the real
        // file: 23 tensors for 41 declared blocks). Below two per block it cannot be a model.
        // A dedicated "<arch>-assistant" architecture is head-only whatever the ratio says: the
        // gemma-4 heads declare "gemma4-assistant" with their own 4 blocks and 49 tensors -
        // 12 per block, comfortably inside whole-model territory - so only the architecture
        // separates them from a real model that carries an embedded head.
        const assistantArch = typeof arch === "string" && /-assistant$/.test(arch);
        const complete = !assistantArch
            && !(info.blockCount && info.tensorCount && info.tensorCount < info.blockCount * 2);
        if (complete) info.mtpCapable = true;
        else info.kind = "mtp-head";
        return info;
    }
    return info;
}

function readModelFile({ filePath, fs, readMetadata, readTensorNames }) {
    const read = readMetadata || GgufMeta.readMetadata;
    const readTensors = readTensorNames || GgufMeta.readTensorNames;
    if (!filePath || !fs) return null;
    // A continuation shard is never an entry of its own: it cannot be loaded alone, and its
    // bytes fold into the first shard's facts below. Some split styles duplicate the full
    // metadata into every shard, so without this rule a split model would be offered once per
    // shard; with it only the first shard can ever be selected.
    const split = parseSplitShard(filePath);
    if (split && split.index > 1) return null;
    const common = read({ filePath: filePath, fs: fs, keys: COMMON_KEYS });
    const arch = common["general.architecture"];
    if (!arch) return null;
    const keys = ARCH_KEYS.map(function (key) { return arch + "." + key; });
    if (arch === "dflash") {
        for (let i = 0; i < DFLASH_KEYS.length; i++) keys.push("dflash." + DFLASH_KEYS[i]);
        // DSpark vs DFlash is decided by the release tags when the anchor/confidence keys are
        // absent, so the tag array is only read for draft architectures.
        keys.push("general.tags");
    }
    const extra = read({ filePath: filePath, fs: fs, keys: keys });
    // Only a draft file needs its tensor directory (it settles DSpark against DFlash), so only
    // that architecture pays for the walk through the tokenizer arrays.
    const tensors = arch === "dflash" ? readTensors({ filePath: filePath, fs: fs, wanted: [DSPARK_TENSOR] }) : null;
    const info = classifyModel(Object.assign({}, common, extra), tensorCountOf(filePath, fs), tensors);
    if (!info) return null;
    let bytes = null;
    try { bytes = fs.statSync(filePath).size; } catch (err) { bytes = null; }
    info.id = nodePath.basename(filePath);
    info.path = filePath;
    // The split's sibling shards fold into the file size: the server loads the whole split
    // while this file is only its first shard, so every placement estimate would under-count
    // by the missing shards. A shard that is missing or unreadable simply contributes nothing.
    if (split && split.index === 1 && bytes !== null) {
        let names = null;
        try { names = fs.readdirSync(nodePath.dirname(filePath)); } catch (err) { names = null; }
        if (names) {
            for (let i = 2; i <= split.count; i++) {
                const name = split.base + "-" + String(i).padStart(5, "0") + "-of-" +
                    String(split.count).padStart(5, "0") + ".gguf";
                if (names.indexOf(name) === -1) continue;
                let size = null;
                try { size = fs.statSync(nodePath.join(nodePath.dirname(filePath), name)).size; } catch (err) { size = null; }
                if (size !== null) bytes += size;
            }
        }
    }
    info.bytes = bytes;
    // The facts the placement math splits a model by, read from the tensor directories of the
    // file and its split siblings:
    //   - expertBytes: the "…exps" tensors' share, which --cpu-moe keeps in system RAM
    //     (null for a dense model, or when no directory could be read);
    //   - coldBytes: the per-layer embeddings (see COLD_TENSOR_RE) the loader streams instead
    //     of placing - never part of the GPU side;
    //   - coldLazyBytes: the subset above the runtime's auto threshold, which the shipped
    //     --lazy-mode auto does not even keep resident in system RAM.
    info.expertBytes = null;
    info.coldBytes = null;
    info.coldLazyBytes = null;
    let expertSum = 0;
    let coldSum = 0;
    let coldLazySum = 0;
    const layoutPaths = [filePath];
    if (split && split.index === 1) {
        for (let i = 2; i <= split.count; i++) {
            const name = split.base + "-" + String(i).padStart(5, "0") + "-of-" +
                String(split.count).padStart(5, "0") + ".gguf";
            layoutPaths.push(nodePath.join(nodePath.dirname(filePath), name));
        }
    }
    for (let i = 0; i < layoutPaths.length; i++) {
        const layout = GgufMeta.readTensorLayout({ filePath: layoutPaths[i], fs: fs });
        if (!layout) continue;
        for (const t of layout.tensors) {
            if (t.name.indexOf("exps") !== -1) expertSum += t.bytes;
            if (COLD_TENSOR_RE.test(t.name)) {
                coldSum += t.bytes;
                if (t.bytes > AUTO_LAZY_MIN_BYTES) coldLazySum += t.bytes;
            }
        }
    }
    if (info.expertCount !== null && info.expertCount > 0 && expertSum > 0 &&
        bytes !== null && expertSum < bytes) {
        info.expertBytes = expertSum;
    }
    if (coldSum > 0) info.coldBytes = coldSum;
    if (coldLazySum > 0) info.coldLazyBytes = coldLazySum;
    return info;
}

// Every .gguf under a models directory, subfolders included, as the ids the runtime keys on:
// the path RELATIVE to the models directory with forward slashes. The folder is the user's
// namespace - release folders keep identically-named sidecar files apart (two models whose
// vision heads both ship as "mmproj-Florence-2B.gguf" cannot share one flat folder at all).
// Flat files keep the bare filename ids they always had, so an existing install's drafts.json,
// per-model profiles and selected model keep working unchanged. Sorted by id for a
// deterministic scan. Fail-soft: an unreadable directory yields [] (the callers report or
// degrade), symlinked directories are not followed (a cycle would walk forever), symlinked
// files are read, and the walk is depth-capped as a further guard.
function listGgufFiles(opts) {
    const dir = opts && opts.modelsDir;
    const fs = opts && opts.fs;
    if (!dir || !fs) return [];
    const out = [];
    const walk = function (abs, rel, depth) {
        if (depth > 8) return;
        let entries;
        try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch (err) { return; }
        if (!entries) return;
        for (let i = 0; i < entries.length; i++) {
            const e = entries[i];
            // Plain strings (a readdirSync without dirent support - some embeddings, some
            // tests) can only mean files in the caller's flat vocabulary.
            const name = typeof e === "string" ? e : e.name;
            if (!name) continue;
            const childAbs = nodePath.join(abs, name);
            const childRel = rel ? rel + "/" + name : name;
            if (typeof e !== "string" && typeof e.isDirectory === "function" && e.isDirectory()) {
                walk(childAbs, childRel, depth + 1);
                continue;
            }
            let isFile = typeof e !== "string" && typeof e.isFile === "function" ? e.isFile() : true;
            if (!isFile && typeof e === "object" && typeof e.isSymbolicLink === "function" && e.isSymbolicLink()) {
                let stat = null;
                try { stat = fs.statSync(childAbs); } catch (err) { stat = null; }
                isFile = !!(stat && stat.isFile());
            }
            if (!isFile) continue;
            if (!/\.gguf$/i.test(name)) continue;
            out.push({ id: childRel, path: childAbs });
        }
    };
    walk(dir, "", 0);
    out.sort(function (a, b) { return a.id < b.id ? -1 : a.id > b.id ? 1 : 0; });
    return out;
}

module.exports = { COMMON_KEYS, ARCH_KEYS, DFLASH_KEYS, DSPARK_TENSOR, AUTO_LAZY_MIN_BYTES, COLD_TENSOR_RE, intOrNull, tensorCountOf, classifyModel, parseSplitShard, listGgufFiles, readModelFile };
