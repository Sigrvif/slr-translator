// www/core/llmRuntime/tests/ModelInfo.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const ModelInfo = require("../lib/ModelInfo");

// A minimal real GGUF writer, including a numeric array value, so readModelFile can be exercised
// through the genuine GgufMeta reader instead of a pre-classified map.
function u32(v) { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; }
function u64(v) { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; }
function f32(v) { const b = Buffer.alloc(4); b.writeFloatLE(v); return b; }
function str(s) { const b = Buffer.from(s, "utf8"); return Buffer.concat([u64(b.length), b]); }
function bool(v) { return Buffer.from([v ? 1 : 0]); }
function u32Array(values) {
    const parts = [u32(4), u64(values.length)];
    for (const v of values) parts.push(u32(v));
    return Buffer.concat(parts);
}

function strArray(values) {
    return Buffer.concat([u32(8), u64(values.length)].concat(values.map(str)));
}
// One entry of the GGUF tensor directory: name, number of dimensions, the dimensions, the
// element type, the offset of the data.
function tensorInfo(name, offset) {
    return Buffer.concat([str(name), u32(2), u64(4), u64(8), u32(0), u64(offset)]);
}

// A DFlash draft file. `tensors` names the tensors it holds, `tokenizer` puts a string array in
// front of the tensor directory the way a real tokenizer does, and the other options write the
// metadata keys the flavour rules look at (a null leaves the key out).
function writeDflashGguf(filePath, options) {
    options = options || {};
    const kvs = [
        [str("general.architecture"), u32(8), str("dflash")],
        [str("general.name"), u32(8), str(options.name === undefined ? "MiniCPM5 2B DSpark" : options.name)],
        [str("dflash.block_count"), u32(4), u32(5)],
        [str("dflash.embedding_length"), u32(4), u32(2048)]
    ];
    if (options.anchor !== null) kvs.push([str("dflash.sample_from_anchor"), u32(7), bool(options.anchor !== false)]);
    if (options.confidence !== null) kvs.push([str("dflash.has_confidence_head"), u32(7), bool(options.confidence === true)]);
    if (options.markovRank != null) kvs.push([str("dflash.dspark.markov_rank"), u32(4), u32(options.markovRank)]);
    if (options.markovContext != null) kvs.push([str("dflash.has_markov_context"), u32(7), bool(options.markovContext)]);
    kvs.push([str("dflash.target_layers"), u32(9), u32Array([2, 4])]);
    if (options.tokenizer) kvs.push([str("tokenizer.ggml.tokens"), u32(9), strArray(options.tokenizer)]);
    const tensors = (options.tensors || []).map((name, i) => tensorInfo(name, i * 64));
    const parts = [Buffer.from("GGUF", "ascii"), u32(3), u64(tensors.length), u64(kvs.length)];
    for (const kv of kvs) parts.push(kv[0], kv[1], kv[2]);
    for (const t of tensors) parts.push(t);
    fs.writeFileSync(filePath, Buffer.concat(parts));
    return filePath;
}

function writeMoeGguf(filePath) {
    const kvs = [
        [str("general.architecture"), u32(8), str("qwen35moe")],
        [str("general.name"), u32(8), str("Qwen3.6 35B A3B")],
        [str("general.file_type"), u32(4), u32(7)],
        [str("qwen35moe.block_count"), u32(4), u32(41)],
        [str("qwen35moe.embedding_length"), u32(4), u32(2048)],
        [str("qwen35moe.expert_count"), u32(4), u32(256)],
        [str("qwen35moe.expert_used_count"), u32(4), u32(8)],
        [str("qwen35moe.context_length"), u32(4), u32(262144)]
    ];
    const parts = [Buffer.from("GGUF", "ascii"), u32(3), u64(0), u64(kvs.length)];
    for (const kv of kvs) parts.push(kv[0], kv[1], kv[2]);
    fs.writeFileSync(filePath, Buffer.concat(parts));
    return filePath;
}

// A tiny writer for arbitrary scalar fields (numbers and strings), for the cases the DFlash and
// MoE writers do not cover. The numeric width is chosen from the value, mirroring the reader's own
// vocabulary (GgufMeta.test.js): a small unsigned integer is written u32, a larger one u64 so it is
// never truncated, and a non-integer is f32.
function writeModelGguf(filePath, fields) {
    const kvs = [];
    for (const key of Object.keys(fields)) {
        const value = fields[key];
        if (typeof value === "number") {
            if (Number.isInteger(value) && value >= 0 && value <= 0xffffffff) kvs.push([str(key), u32(4), u32(value)]);
            else if (Number.isInteger(value)) kvs.push([str(key), u32(10), u64(value)]);
            else kvs.push([str(key), u32(6), f32(value)]);
        } else {
            kvs.push([str(key), u32(8), str(value)]);
        }
    }
    const parts = [Buffer.from("GGUF", "ascii"), u32(3), u64(0), u64(kvs.length)];
    for (const kv of kvs) parts.push(kv[0], kv[1], kv[2]);
    fs.writeFileSync(filePath, Buffer.concat(parts));
    return filePath;
}

function tmpFile(name) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "modelinfo-"));
    return path.join(dir, name || "model.gguf");
}

const DFSPARK = {
    "general.architecture": "dflash", "general.type": "model", "general.name": "MiniCPM5 2B DSpark",
    "general.basename": "MiniCPM5", "dflash.block_count": 5, "dflash.embedding_length": 2048,
    "dflash.sample_from_anchor": true, "dflash.has_confidence_head": true,
    "dflash.target_layers": [2, 11, 21, 31, 40]
};
const DFLASH = {
    "general.architecture": "dflash", "general.type": "model", "general.name": "Qwen3.5 4B DFlash",
    "general.basename": "Qwen3.5", "dflash.block_count": 6, "dflash.embedding_length": 2560,
    "dflash.target_layers": [2, 6, 10, 14, 18, 22, 26, 30]
};
// The Inkling 2 generation of DSpark drafters: the markov head key is present while the
// legacy anchor/confidence bools are FALSE (they mean something else there), so only the
// markov key - which mirrors llama.cpp's own tensor-based variant detection - flavors it.
const INKLING_DSPARK = {
    "general.architecture": "dflash", "general.type": "model", "general.name": "Inkling-2-Mini",
    "dflash.block_count": 3, "dflash.embedding_length": 2304,
    "dflash.sample_from_anchor": false, "dflash.has_confidence_head": false,
    "dflash.dspark.markov_rank": 256, "dflash.target_layers": [5, 23, 41, 48]
};
const MTP_HEAD = {
    "general.architecture": "qwen35moe", "general.type": "model", "general.name": "Qwen/Qwen3.6-35B-A3B",
    "qwen35moe.block_count": 41, "qwen35moe.embedding_length": 2048, "qwen35moe.nextn_predict_layers": 1
};
const MTP_MODEL = {
    "general.architecture": "qwen35moe", "general.type": "model", "general.name": "Qwen3.6-35B-A3B-Uncensored",
    "qwen35moe.block_count": 41, "qwen35moe.embedding_length": 2048, "qwen35moe.nextn_predict_layers": 1
};
const PLAIN = {
    "general.architecture": "llama", "general.type": "model", "general.name": "Raw_Model",
    "llama.block_count": 42, "llama.embedding_length": 2048
};
const MMPROJ = {
    "general.architecture": "clip", "general.type": "mmproj", "general.name": "KL0.0764 3Ref",
    "general.basename": "KL0.0764", "clip.has_vision_encoder": true, "clip.projector_type": "qwen3vl_merger"
};

test("classifyModel marks an mmproj by general.type", () => {
    const info = ModelInfo.classifyModel(MMPROJ, 334);
    assert.strictEqual(info.kind, "projector");
    assert.strictEqual(info.vision, true);
    assert.strictEqual(info.projectorType, "qwen3vl_merger");
});
test("classifyModel distinguishes DSpark from DFlash by the anchor/confidence keys", () => {
    assert.strictEqual(ModelInfo.classifyModel(DFSPARK, 62).specType, "draft-dspark");
    assert.strictEqual(ModelInfo.classifyModel(DFSPARK, 62).flavorSource, "keys");
    assert.strictEqual(ModelInfo.classifyModel(DFLASH, 69).specType, "draft-dflash");
    // The DFlash fixture carries no anchor/confidence keys, so the flavor is corroborated from
    // the model name and the provenance is "name", not "keys".
    assert.strictEqual(ModelInfo.classifyModel(DFLASH, 69).flavorSource, "name");
});
test("classifyModel flavors the Inkling-generation DSpark by its markov head key", () => {
    // The real Inkling 2 drafter shape: markov_rank present, both legacy bools false. Only
    // the markov key separates it from a plain DFlash draft, and llama.cpp's own variant
    // detection makes the same call (markov tensor presence).
    const info = ModelInfo.classifyModel(INKLING_DSPARK, 54);
    assert.strictEqual(info.kind, "draft");
    assert.strictEqual(info.specType, "draft-dspark");
    assert.strictEqual(info.flavorSource, "keys");
});
test("classifyModel computes the unrolled depth of a looped architecture from its loop keys", () => {
    // The real Inkling 2 Mini: 24 blocks, layers 6..18 looped 3 times -> upstream's
    // n_layer_all = n_phys + (passes-1)*(end-start) = 24 + 2*12 = 48. The DSpark release
    // draft anchors target_layers [5, 23, 41, 48] against those 48 slots, not against
    // block_count, which is exactly why the pairing needs this number.
    const LOOP = {
        "general.architecture": "inkling2_loop", "general.type": "model", "general.name": "Inkling 2 Mini",
        "inkling2_loop.block_count": 24, "inkling2_loop.embedding_length": 2304,
        "inkling2_loop.expert_count": 128, "inkling2_loop.expert_used_count": 8,
        "inkling2_loop.loop.start": 6, "inkling2_loop.loop.end": 18, "inkling2_loop.loop.count": 3
    };
    const info = ModelInfo.classifyModel(LOOP, 900);
    assert.strictEqual(info.kind, "model");
    assert.strictEqual(info.blockCount, 24);
    assert.strictEqual(info.loopDepth, 48);
    // A single-pass loop does not unroll anything, so the depth equals the block count.
    assert.strictEqual(ModelInfo.classifyModel(Object.assign({}, LOOP, { "inkling2_loop.loop.count": 1 }), 900).loopDepth, 24);
    // A plain architecture has no loop keys and reports null, like every other absent key.
    assert.strictEqual(ModelInfo.classifyModel(PLAIN, 100).loopDepth, null);
    // A malformed loop (end not past start, or end beyond the blocks) yields null rather than
    // a number a pairing bound could trust.
    assert.strictEqual(ModelInfo.classifyModel(Object.assign({}, LOOP, { "inkling2_loop.loop.end": 6 }), 900).loopDepth, null);
    assert.strictEqual(ModelInfo.classifyModel(Object.assign({}, LOOP, { "inkling2_loop.loop.end": 30 }), 900).loopDepth, null);
});
test("classifyModel calls a compact nextn file an mtp-head and a full one mtp-capable", () => {
    const head = ModelInfo.classifyModel(MTP_HEAD, 23);
    assert.strictEqual(head.kind, "mtp-head");
    assert.strictEqual(head.specType, "draft-mtp");
    assert.strictEqual(head.mtpCapable, false);
    const full = ModelInfo.classifyModel(MTP_MODEL, 753);
    assert.strictEqual(full.kind, "model");
    assert.strictEqual(full.mtpCapable, true);
    assert.strictEqual(full.specType, "draft-mtp");
});
test("classifyModel calls a dedicated -assistant architecture a head whatever the tensor ratio", () => {
    // The real gemma-4 MTP heads declare "gemma4-assistant" with their OWN block count of 4
    // and 49 tensors - 12 per block, comfortably inside whole-model territory - so the
    // tensor-ratio test alone would offer them as standalone models. The architecture is the
    // separator: an assistant release is a head, never a target.
    const GEMMA4_ASSISTANT = {
        "general.architecture": "gemma4-assistant", "general.type": "model",
        "general.name": "Gemma 4 12B It Assistant", "general.basename": "gemma-4",
        "gemma4-assistant.block_count": 4, "gemma4-assistant.embedding_length": 1024,
        "gemma4-assistant.nextn_predict_layers": 4
    };
    const info = ModelInfo.classifyModel(GEMMA4_ASSISTANT, 49);
    assert.strictEqual(info.kind, "mtp-head");
    assert.strictEqual(info.specType, "draft-mtp");
    assert.strictEqual(info.mtpCapable, false);
});
test("classifyModel leaves a plain model with no spec type", () => {
    const info = ModelInfo.classifyModel(PLAIN, 381);
    assert.strictEqual(info.kind, "model");
    assert.strictEqual(info.specType, null);
    assert.strictEqual(info.mtpCapable, false);
});
test("classifyModel falls back to the model name when the flavor keys are absent", () => {
    const named = Object.assign({}, DFLASH, { "general.name": "Something DSpark rocket" });
    const info = ModelInfo.classifyModel(named, 69);
    assert.strictEqual(info.specType, "draft-dspark");
    assert.strictEqual(info.flavorSource, "name");
});
test("a dflash file whose tags say dspark is draft-dspark (flavour from tags)", () => {
    const info = ModelInfo.classifyModel({
        "general.architecture": "dflash", "general.type": "model", "general.name": "Source",
        "general.tags": ["speculative-decoding", "dspark", "dflash", "specforge", "sglang"],
        "dflash.block_count": 5, "dflash.embedding_length": 5120,
        "dflash.target_layers": [5, 17, 29, 41, 53]
    }, 62);
    assert.strictEqual(info.kind, "draft");
    assert.strictEqual(info.specType, "draft-dspark");
    assert.strictEqual(info.flavorSource, "tags");
});
test("tags naming only dflash give draft-dflash", () => {
    const info = ModelInfo.classifyModel({
        "general.architecture": "dflash", "general.type": "model", "general.name": "Source",
        "general.tags": ["dflash", "speculative-decoding"], "dflash.embedding_length": 5120
    }, 62);
    assert.strictEqual(info.specType, "draft-dflash");
    assert.strictEqual(info.flavorSource, "tags");
});
test("tag precedence is by membership, not position: dflash-then-dspark is still draft-dspark", () => {
    const info = ModelInfo.classifyModel({
        "general.architecture": "dflash", "general.type": "model", "general.name": "Source",
        "general.tags": ["dflash", "dspark"], "dflash.embedding_length": 5120
    }, 62);
    assert.strictEqual(info.specType, "draft-dspark");
    assert.strictEqual(info.flavorSource, "tags");
});
test("explicit flavour keys still win over tags", () => {
    const info = ModelInfo.classifyModel({
        "general.architecture": "dflash", "general.type": "model", "general.name": "Source",
        "general.tags": ["dspark"], "dflash.sample_from_anchor": false,
        "dflash.embedding_length": 5120
    }, 62);
    assert.strictEqual(info.specType, "draft-dflash");
    assert.strictEqual(info.flavorSource, "keys");
});

test("readModelFile materialises dflash.target_layers through the real GGUF reader", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "modelinfo-target-layers-"));
    const file = writeDflashGguf(path.join(dir, "MiniCPM5-2B-DSpark-Q8_0.gguf"), { tensors: ["markov_w1.weight"] });
    const info = ModelInfo.readModelFile({ filePath: file, fs: fs });
    assert.strictEqual(info.kind, "draft");
    assert.strictEqual(info.arch, "dflash");
    assert.strictEqual(info.specType, "draft-dspark");
    // The C1 regression: before the fix this was always null because every array was skipped.
    assert.deepStrictEqual(info.targetLayers, [2, 4]);
});

// llama.cpp (src/models/dflash.cpp) calls a draft DSpark when it holds a tensor named
// markov_w1.weight, in either drafter layout, and refuses --spec-type draft-dspark for a draft
// without it. The app sends that type, so it has to reach the same verdict from the file.
test("a DFlash draft is DSpark exactly when the file holds the markov head tensor", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "modelinfo-markov-"));
    const read = (name, options) => ModelInfo.readModelFile({ filePath: writeDflashGguf(path.join(dir, name), options), fs: fs });

    // The fused Inkling 2 layout: the markov_rank key says so too.
    const fused = read("fused.gguf", { anchor: false, confidence: false, markovRank: 256, tensors: ["dspark_hidden_out.weight", "markov_w1.weight"] });
    assert.strictEqual(fused.specType, "draft-dspark");
    assert.strictEqual(fused.flavorSource, "tensors");

    // The f_rnn layout (ggml-org#32218): no markov_rank key, the anchor/confidence bools false,
    // so before the tensor directory was read this was taken for a plain DFlash draft.
    const rnn = read("rnn.gguf", {
        anchor: false, confidence: false, markovContext: true,
        tensors: ["markov_w1.weight", "markov_w2.weight", "markov_ctx_norm.weight"], tokenizer: ["a", "b", "c"]
    });
    assert.strictEqual(rnn.specType, "draft-dspark", "the tensor settles it where the keys do not");
    assert.strictEqual(rnn.flavorSource, "tensors");

    // A plain DFlash draft that samples from the anchor is still a plain DFlash draft: the
    // server would refuse draft-dspark for it.
    const plain = read("plain.gguf", { name: "Qwen3.5 4B DFlash", anchor: true, tensors: ["enc.output_norm.weight", "fc.weight"] });
    assert.strictEqual(plain.specType, "draft-dflash");
    assert.strictEqual(plain.flavorSource, "tensors");
    const bare = read("bare.gguf", { name: "dspark-named-but-plain", anchor: true, markovRank: 256, tensors: ["fc.weight"] });
    assert.strictEqual(bare.specType, "draft-dflash", "no markov tensor, whatever the keys and the name say");
});

test("without a readable tensor directory the metadata keys still approximate the flavour", () => {
    const meta = { "general.architecture": "dflash", "dflash.sample_from_anchor": false, "dflash.has_confidence_head": false };
    // null = the directory could not be read.
    const rank = ModelInfo.classifyModel(Object.assign({}, meta, { "dflash.dspark.markov_rank": 256 }), 40, null);
    assert.strictEqual(rank.specType, "draft-dspark");
    assert.strictEqual(rank.flavorSource, "keys");
    const anchor = ModelInfo.classifyModel(Object.assign({}, meta, { "dflash.sample_from_anchor": true }), 40, null);
    assert.strictEqual(anchor.specType, "draft-dspark");
    const plain = ModelInfo.classifyModel(meta, 40, null);
    assert.strictEqual(plain.specType, "draft-dflash");
    // An empty object is a directory that was read and holds no markov tensor - not "unknown".
    const read = ModelInfo.classifyModel(Object.assign({}, meta, { "dflash.dspark.markov_rank": 256 }), 40, {});
    assert.strictEqual(read.specType, "draft-dflash");
    // A file whose directory cannot be read falls back inside readModelFile as well.
    const info = ModelInfo.readModelFile({
        filePath: "/nonexistent/dspark.gguf", fs: fs,
        readMetadata: () => ({ "general.architecture": "dflash", "dflash.dspark.markov_rank": 256 })
    });
    assert.strictEqual(info.specType, "draft-dspark");
    assert.strictEqual(info.flavorSource, "keys");
});

test("readTensorNames finds tensors behind a tokenizer-sized metadata table", () => {
    const GgufMeta = require("../lib/GgufMeta");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ggufmeta-tensors-"));
    const tokens = [];
    for (let i = 0; i < 5000; i++) tokens.push("token-" + i + "-" + "x".repeat(i % 40));
    const file = writeDflashGguf(path.join(dir, "draft.gguf"), {
        tensors: ["enc.output_norm.weight", "markov_w1.weight", "markov_w2.weight", "blk.0.fc.weight"], tokenizer: tokens
    });
    const wanted = ["markov_w1.weight", "blk.0.fc.weight", "selector_hidden.weight"];
    assert.deepStrictEqual(GgufMeta.readTensorNames({ filePath: file, fs: fs, wanted }), {
        "markov_w1.weight": true, "blk.0.fc.weight": true
    });
    // Wanted names are matched whole, not as substrings, and asked for once is enough.
    assert.deepStrictEqual(GgufMeta.readTensorNames({ filePath: file, fs: fs, wanted: ["markov"] }), {});
    assert.deepStrictEqual(GgufMeta.readTensorNames({ filePath: file, fs: fs, wanted: ["markov_w2.weight", "markov_w2.weight"] }),
        { "markov_w2.weight": true });
    // A file without tensors holds none of them - that is an answer, not a failure.
    assert.deepStrictEqual(GgufMeta.readTensorNames({
        filePath: writeDflashGguf(path.join(dir, "none.gguf"), { tensors: [] }), fs: fs, wanted
    }), {});
    // Not a GGUF file, a truncated one, or one whose directory lies beyond the byte budget: unknown.
    const notGguf = path.join(dir, "plain.bin");
    fs.writeFileSync(notGguf, Buffer.alloc(4096, 0x41));
    assert.strictEqual(GgufMeta.readTensorNames({ filePath: notGguf, fs: fs, wanted }), null);
    const whole = fs.readFileSync(file);
    const truncated = path.join(dir, "cut.gguf");
    fs.writeFileSync(truncated, whole.subarray(0, whole.length - 20));
    assert.strictEqual(GgufMeta.readTensorNames({ filePath: truncated, fs: fs, wanted }), null);
    assert.strictEqual(GgufMeta.readTensorNames({ filePath: file, fs: fs, wanted, maxBytes: 1024 }), null);
    assert.strictEqual(GgufMeta.readTensorNames({ filePath: path.join(dir, "missing.gguf"), fs: fs, wanted }), null);
    // Nothing asked, nothing answered - and no file read at all.
    assert.deepStrictEqual(GgufMeta.readTensorNames({ filePath: file, fs: fs, wanted: [] }), {});
});

test("readModelFile exposes the publisher from general.quantized_by", () => {
    const file = writeModelGguf(tmpFile("pub.gguf"), {
        "general.architecture": "qwen35", "general.type": "model",
        "general.quantized_by": "HauhauCS", "qwen35.block_count": 4
    });
    const info = ModelInfo.readModelFile({ filePath: file, fs: fs });
    assert.strictEqual(info.publisher, "HauhauCS");
});

test("readModelFile reads context_length and expert_used_count through the real GGUF reader", () => {
    assert.ok(ModelInfo.ARCH_KEYS.indexOf("context_length") !== -1);
    assert.ok(ModelInfo.ARCH_KEYS.indexOf("expert_used_count") !== -1);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "modelinfo-moe-"));
    const file = writeMoeGguf(path.join(dir, "qwen35moe-Q8_0.gguf"));
    const info = ModelInfo.readModelFile({ filePath: file, fs: fs });
    assert.strictEqual(info.arch, "qwen35moe");
    assert.strictEqual(info.blockCount, 41);
    assert.strictEqual(info.contextLength, 262144);
    assert.strictEqual(info.expertCount, 256);
    assert.strictEqual(info.expertUsedCount, 8);
    assert.strictEqual(info.fileType, 7);
});

test("a numeric metadata value above 2^32 survives the round trip through the real GGUF reader", () => {
    const file = writeModelGguf(tmpFile("big.gguf"), {
        "general.architecture": "qwen35", "general.type": "model",
        "qwen35.context_length": 1099511627776
    });
    const info = ModelInfo.readModelFile({ filePath: file, fs: fs });
    assert.strictEqual(info.contextLength, 1099511627776);
});

test("classifyModel reports null context_length and expert_used_count when absent", () => {
    const info = ModelInfo.classifyModel(PLAIN, 381);
    assert.strictEqual(info.contextLength, null);
    assert.strictEqual(info.expertUsedCount, null);
});

// The per-layer attention KV widths feed the load-mode recommendation's VRAM accounting
// (the KV cache estimate), so they travel the same discovery path as the block count.
test("classifyModel exposes the attention K/V widths and reports null when absent", () => {
    const withWidths = ModelInfo.classifyModel(Object.assign({}, PLAIN, {
        "llama.attention.key_length": 512,
        "llama.attention.value_length": 512
    }), 381);
    assert.strictEqual(withWidths.attnKeyLength, 512);
    assert.strictEqual(withWidths.attnValueLength, 512);
    const bare = ModelInfo.classifyModel(PLAIN, 381);
    assert.strictEqual(bare.attnKeyLength, null);
    assert.strictEqual(bare.attnValueLength, null);
});

test("readModelFile materialises the attention widths through the real GGUF reader", () => {
    const file = writeModelGguf(tmpFile("attn.gguf"), {
        "general.architecture": "gemma4", "general.type": "model",
        "gemma4.block_count": 48, "gemma4.embedding_length": 3840,
        "gemma4.attention.key_length": 512, "gemma4.attention.value_length": 512
    });
    const info = ModelInfo.readModelFile({ filePath: file, fs: fs });
    assert.strictEqual(info.blockCount, 48);
    assert.strictEqual(info.attnKeyLength, 512);
    assert.strictEqual(info.attnValueLength, 512);
});

test("classifyModel exposes the GGUF general.file_type enum", () => {
    assert.ok(ModelInfo.COMMON_KEYS.indexOf("general.file_type") !== -1);
    const info = ModelInfo.classifyModel(Object.assign({}, PLAIN, { "general.file_type": 7 }), 381);
    assert.strictEqual(info.fileType, 7);
    // Absent -> null, so the registry can emit "".
    assert.strictEqual(ModelInfo.classifyModel(PLAIN, 381).fileType, null);
});

// readTensorLayout splits the file by tensor offsets so the auto placement can size the MoE
// strategy: the "…exps" tensors are the part --cpu-moe can keep in system RAM; everything else
// has to sit beside the compute buffers.
test("readModelFile splits an MoE file into expert and non-expert bytes", () => {
    // A small builder for a GGUF with a real tensor directory: header, metadata, the tensor
    // records, padding to the 32-byte alignment, then tensor data to the end of the file.
    function writeGguf(filePath, kvs, records) {
        const parts = [Buffer.from("GGUF", "ascii"), u32(3), u64(records.length), u64(kvs.length)];
        for (const kv of kvs) parts.push(kv[0], kv[1], kv[2]);
        for (const [name, offset] of records) parts.push(str(name), u32(2), u64(4), u64(8), u32(1), u64(offset));
        const headSize = Buffer.concat(parts).length;
        parts.push(Buffer.alloc(Math.ceil(headSize / 32) * 32 - headSize));
        parts.push(Buffer.alloc(2048)); // data to the end of the file, past the last offset
        fs.writeFileSync(filePath, Buffer.concat(parts));
    }
    const base = [
        [str("general.architecture"), u32(8), str("qwen35moe")],
        [str("general.name"), u32(8), str("Qwen3.6 35B A3B")],
        [str("qwen35moe.block_count"), u32(4), u32(41)],
        [str("qwen35moe.context_length"), u32(4), u32(262144)]
    ];
    const records = [
        ["tok_embd.weight", 0],
        ["blk.0.ffn_gate_exps.weight", 128],
        ["blk.0.ffn_down_exps.weight", 640],
        ["output.weight", 1152]
    ];
    const file = tmpFile("moe-tensors.gguf");
    writeGguf(file, base.concat([
        [str("qwen35moe.expert_count"), u32(4), u32(256)],
        [str("qwen35moe.expert_used_count"), u32(4), u32(8)]
    ]), records);
    const info = ModelInfo.readModelFile({ filePath: file, fs });
    assert.strictEqual(info.expertCount, 256);
    // Both exps tensors span 128..1152; tok_embd and output are the non-expert rest.
    assert.strictEqual(info.expertBytes, 1024);
    // The same shape without an expert count is dense and carries no split.
    const denseFile = tmpFile("dense-tensors.gguf");
    writeGguf(denseFile, base, records);
    const denseInfo = ModelInfo.readModelFile({ filePath: denseFile, fs });
    assert.strictEqual(denseInfo.expertCount, null);
    assert.strictEqual(denseInfo.expertBytes, null);
});

// A split model folds its shards into one entry: the first shard's bytes grow by the sibling
// shards' file sizes, the tensor facts (expert and cold bytes) sum across shards, and a
// continuation shard is never an entry of its own - the server is pointed at the first shard
// and finds the others by filename (llama.cpp's "-00001-of-00002" convention).
test("readModelFile folds split shards into the first shard and hides the continuation", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "modelinfo-split-"));
    function writeShard(name, kvs, records, tailBytes) {
        const parts = [Buffer.from("GGUF", "ascii"), u32(3), u64(records.length), u64(kvs.length)];
        for (const kv of kvs) parts.push(kv[0], kv[1], kv[2]);
        for (const [name2, offset] of records) parts.push(str(name2), u32(2), u64(4), u64(8), u32(1), u64(offset));
        const headSize = Buffer.concat(parts).length;
        parts.push(Buffer.alloc(Math.ceil(headSize / 32) * 32 - headSize));
        parts.push(Buffer.alloc(tailBytes));
        const filePath = path.join(dir, name);
        fs.writeFileSync(filePath, Buffer.concat(parts));
        return filePath;
    }
    const base = [
        [str("general.architecture"), u32(8), str("qwen4exp")],
        [str("general.name"), u32(8), str("Qwen4 35B A3B")],
        [str("qwen4exp.block_count"), u32(4), u32(40)],
        [str("qwen4exp.expert_count"), u32(4), u32(256)],
        [str("qwen4exp.expert_used_count"), u32(4), u32(8)],
        [str("qwen4exp.context_length"), u32(4), u32(1048576)]
    ];
    // Shard 1: dense weights plus the experts. Shard 2: exactly one cold per-layer embedding
    // (the engram), the way unsloth-style splits isolate it. Its single record runs to EOF, so
    // its bytes are the file's data tail - small here, which also exercises the boundary:
    // under 4 GiB the cold tensor is real but not auto-lazy.
    const shard1 = writeShard("Model-00001-of-00002.gguf", base, [
        ["token_embd.weight", 0],
        ["blk.0.ffn_gate_exps.weight", 128],
        ["blk.0.ffn_up_exps.weight", 640],
        ["output.weight", 1152]
    ], 2048);
    const shard2 = writeShard("Model-00002-of-00002.gguf", [
        [str("general.name"), u32(8), str("engram")]
    ], [
        ["per_layer_token_embd.weight", 0]
    ], 3072);
    const info = ModelInfo.readModelFile({ filePath: shard1, fs });
    const shard2Size = fs.statSync(shard2).size;
    assert.strictEqual(info.bytes, fs.statSync(shard1).size + shard2Size);
    assert.strictEqual(info.expertBytes, 1024);
    // The engram's bytes straight from the layout reader: its single record runs to EOF.
    const GgufMeta = require("../lib/GgufMeta");
    const shard2Layout = GgufMeta.readTensorLayout({ filePath: shard2, fs });
    assert.strictEqual(info.coldBytes, shard2Layout.tensors[0].bytes);
    assert.strictEqual(info.coldLazyBytes, null);
    // The continuation shard is never selectable, whatever its metadata says.
    assert.strictEqual(ModelInfo.readModelFile({ filePath: shard2, fs }), null);
});

// The cold tensors are recognised by their per_layer_ prefix (ModelInfo mirrors the loader's
// per-architecture marks), and below the auto threshold only coldBytes is set.
test("readModelFile detects cold per-layer embeddings by name prefix", () => {
    function writeCold(filePath, coldName) {
        const kvs = [
            [str("general.architecture"), u32(8), str("qwen4exp")],
            [str("qwen4exp.block_count"), u32(4), u32(40)]
        ];
        const records = [
            [coldName, 0],
            ["output.weight", 1024]
        ];
        const parts = [Buffer.from("GGUF", "ascii"), u32(3), u64(records.length), u64(kvs.length)];
        for (const kv of kvs) parts.push(kv[0], kv[1], kv[2]);
        for (const [name, offset] of records) parts.push(str(name), u32(2), u64(4), u64(8), u32(1), u64(offset));
        const headSize = Buffer.concat(parts).length;
        parts.push(Buffer.alloc(Math.ceil(headSize / 32) * 32 - headSize));
        parts.push(Buffer.alloc(2048));
        fs.writeFileSync(filePath, Buffer.concat(parts));
        return filePath;
    }
    const qwen = ModelInfo.readModelFile({ filePath: writeCold(tmpFile("cold-qwen.gguf"), "per_layer_token_embd.weight"), fs });
    assert.strictEqual(qwen.coldBytes, 1024);
    assert.strictEqual(qwen.coldLazyBytes, null);
    // A different architecture's spelling of the same idea matches the same prefix.
    const gemma = ModelInfo.readModelFile({ filePath: writeCold(tmpFile("cold-gemma.gguf"), "per_layer_embd.weight"), fs });
    assert.strictEqual(gemma.coldBytes, 1024);
    assert.strictEqual(gemma.coldLazyBytes, null);
    // A model without such tensors carries nulls, mirroring expertBytes.
    const plain = ModelInfo.readModelFile({
        filePath: writeCold(tmpFile("cold-plain.gguf"), "token_embd.weight"), fs
    });
    assert.strictEqual(plain.coldBytes, null);
    assert.strictEqual(plain.coldLazyBytes, null);
});

// --- The recursive scan and the second loop vocabulary ----------------------------------

test("listGgufFiles walks subfolders and ids files by their relative path", () => {
    const real = require("node:fs");
    const os = require("node:os");
    const nodePath = require("node:path");
    const dir = real.mkdtempSync(nodePath.join(os.tmpdir(), "slr-walk-"));
    real.mkdirSync(nodePath.join(dir, "Qwen4"));
    real.mkdirSync(nodePath.join(dir, "Qwen4", "deep"));
    real.writeFileSync(nodePath.join(dir, "top.gguf"), "x");
    real.writeFileSync(nodePath.join(dir, "Qwen4", "mmproj-Florence-2B.gguf"), "x");
    real.writeFileSync(nodePath.join(dir, "Qwen4", "deep", "nested.gguf"), "x");
    real.writeFileSync(nodePath.join(dir, "Qwen4", "notes.txt"), "x");
    const files = ModelInfo.listGgufFiles({ modelsDir: dir, fs: real });
    assert.deepStrictEqual(files.map((f) => f.id),
        ["Qwen4/deep/nested.gguf", "Qwen4/mmproj-Florence-2B.gguf", "top.gguf"]);
    assert.strictEqual(files[2].path, nodePath.join(dir, "top.gguf"));
    real.rmSync(dir, { recursive: true, force: true });
});

test("listGgufFiles keeps plain-string readdir results as flat files", () => {
    // The shape the test fakes (and an embedding without dirent support) provide.
    const files = ModelInfo.listGgufFiles({
        modelsDir: "/models",
        fs: { readdirSync: () => ["a.gguf", "b.txt"], statSync: () => ({ isFile: () => true }) }
    });
    assert.deepStrictEqual(files.map((f) => f.id), ["a.gguf"]);
});

test("classifyModel reads the UD loop vocabulary (num_loops / core_start / core_end)", () => {
    // The Inkling 2 Mini UD requants name their loop keys differently from the compact quants;
    // without this vocabulary the DSpark draft's [5, 23, 41, 48] anchors fail the bound by one
    // and the pairing silently never happens.
    const meta = {
        "general.architecture": "inkling2",
        "inkling2.block_count": 48,
        "inkling2.embedding_length": 2304,
        "inkling2.num_loops": 3,
        "inkling2.loop.core_start": 6,
        "inkling2.loop.core_end": 18
    };
    const info = ModelInfo.classifyModel(meta, 10, null);
    assert.strictEqual(info.loopDepth, 72, "48 blocks + (18-6) * (3-1)");
    // The compact vocabulary is unchanged.
    const compact = ModelInfo.classifyModel(Object.assign({}, meta, {
        "inkling2.block_count": 24,
        "inkling2.loop.start": 6,
        "inkling2.loop.end": 18,
        "inkling2.loop.count": 3,
        "inkling2.num_loops": undefined,
        "inkling2.loop.core_start": undefined,
        "inkling2.loop.core_end": undefined
    }), 10, null);
    assert.strictEqual(compact.loopDepth, 48);
    // And with both vocabularies present the compact keys win (same formula, same numbers).
    const both = ModelInfo.classifyModel(Object.assign({}, meta, {
        "inkling2.loop.start": 6,
        "inkling2.loop.end": 18,
        "inkling2.loop.count": 3
    }), 10, null);
    assert.strictEqual(both.loopDepth, 72);
});
