#!/usr/bin/env node
// dev/make-template-probe.js
//
// Builds a synthetic model of a few dozen MB that carries a real model's tokenizer and chat
// template, so llama-server can be asked what it does with that template - the capability report
// in /props, the prompt it renders for a request, the fields it accepts - without loading the real
// model. For a 13 GB model that is the difference between a probe and a pod: a real load holds the
// whole weight set in RAM, this one holds 25 MB.
//
// Only the metadata is read from the source, in a stream; the tensor data is never touched. The
// synthetic part is a one-block llama-architecture model whose attention and feed-forward weights
// are zero, so what it emits after a token depends on that token alone. Its output is a fixed,
// chosen sequence (the real model's behaviour cannot be reproduced this way, and nothing here
// tries):
//   --always-token TEXT   every token is followed by that one token
//   --script JSON        a list of [token, nextToken] pairs: `token` is followed by `nextToken`
//                        instead. Exact token texts; each token at most once as the first of a pair.
// Without either the model emits token 0 throughout. The sequence starts after whatever token the
// template leaves last in the prompt (/apply-template prints the prompt): Inkling 2 ends it with the
// user turn's <|end_message|> and the model emits its own <|message_model|>, so a script for that
// model starts with that pair.
//
// usage: node dev/make-template-probe.js <source.gguf> <out.gguf> [--always-token TEXT] [--script JSON]
//   e.g. node dev/make-template-probe.js Inkling.gguf /tmp/probe.gguf --always-token "<|end_message|>" \
//          --script '[["<|message_model|>","<|content_thinking|>"],["<|content_thinking|>","Hello"]]'
// Then, with the runtime's own server (CPU is enough; 25 MB, no GPU needed):
//   llama-server -m /tmp/probe.gguf -c 512 -ngl 0 --no-warmup --jinja --reasoning off --port 18765 --no-webui
//   curl -s localhost:18765/props                                      -> chat_template_caps
//   curl -s localhost:18765/apply-template -d '{"messages":[{"role":"user","content":"Hi"}],"reasoning_effort":"none"}'
"use strict";
const fs = require("fs");

// GGUF scalar types, in bytes. Strings and arrays are handled separately.
const SIZES = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };
const STRING = 8, ARRAY = 9;
const F32 = 0, UINT32 = 4, FLOAT32 = 6;

function parseArgs(argv) {
    const out = { source: null, out: null, alwaysToken: "", script: [] };
    const positional = [];
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === "--always-token") out.alwaysToken = argv[++i];
        else if (argv[i] === "--script") out.script = JSON.parse(argv[++i]);
        else positional.push(argv[i]);
    }
    if (positional.length !== 2) {
        throw new Error("usage: make-template-probe.js <source.gguf> <out.gguf> [--always-token TEXT] [--script JSON]");
    }
    out.source = positional[0];
    out.out = positional[1];
    const bad = !Array.isArray(out.script) || out.script.some(function (pair) {
        return !Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || typeof pair[1] !== "string";
    });
    if (bad) throw new Error("--script must be a JSON list of [token, nextToken] string pairs");
    return out;
}

// A buffered forward-only reader over a file's metadata.
function reader(fd, label) {
    const buf = Buffer.alloc(256 * 1024);
    let len = 0, pos = 0, base = 0;
    function need(n) {
        while (len - pos < n) {
            if (pos > 0) { buf.copy(buf, 0, pos, len); base += pos; len -= pos; pos = 0; }
            const read = fs.readSync(fd, buf, len, Math.min(buf.length - len, 1 << 20), base + len);
            if (read <= 0) throw new Error("unexpected end of " + label);
            len += read;
        }
    }
    const bytes = function (n) { need(n); const b = Buffer.from(buf.subarray(pos, pos + n)); pos += n; return b; };
    return {
        bytes: bytes,
        u32: function () { return bytes(4).readUInt32LE(0); },
        u64: function () { return Number(bytes(8).readBigUInt64LE(0)); },
        // A version 2/3 string: its byte length, then its bytes.
        str: function () { return bytes(Number(bytes(8).readBigUInt64LE(0))); },
        // Back to the first byte: the metadata is walked twice.
        restart: function () { len = 0; pos = 0; base = 0; }
    };
}

function skipValue(r, type) {
    if (type === STRING) r.str();
    else if (SIZES[type]) r.bytes(SIZES[type]);
    else throw new Error("unsupported metadata type " + type);
}

function skipArray(r, elementType, count) {
    if (elementType === STRING) { for (let j = 0; j < count; j++) r.str(); return; }
    if (!SIZES[elementType]) throw new Error("unsupported array element type " + elementType);
    let left = count * SIZES[elementType];
    while (left > 0) { const take = Math.min(left, 65536); r.bytes(take); left -= take; }
}

// Reads the header and every metadata value of a version 2 or 3 file, in order. For each key,
// visit(key, type, array, skip) may consume the value itself - to copy it, or through skip() -
// and return true; a false return makes the walker skip it. Returns the vocabulary size.
function walkMetadata(r, visit) {
    if (r.bytes(4).toString("ascii") !== "GGUF") throw new Error("not a GGUF file");
    const version = r.u32();
    if (version !== 2 && version !== 3) throw new Error("unsupported GGUF version " + version);
    r.u64();                                               // tensor count
    const count = r.u64();
    let vocabulary = 0;
    for (let i = 0; i < count; i++) {
        const key = r.str().toString("utf8");
        const type = r.u32();
        if (type === ARRAY) {
            const elementType = r.u32(), n = r.u64();
            if (visit(key, type, { elementType: elementType, count: n }, function () { skipArray(r, elementType, n); })) continue;
            if (key === "tokenizer.ggml.tokens") vocabulary = n;
            skipArray(r, elementType, n);
        } else if (!visit(key, type, null, function () { skipValue(r, type); })) {
            skipValue(r, type);
        }
    }
    return vocabulary;
}

// Little-endian integers as GGUF stores them.
const u32 = function (n) { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0, 0); return b; };
const u64 = function (n) { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n), 0); return b; };
const f32 = function (n) { const b = Buffer.alloc(4); b.writeFloatLE(n, 0); return b; };

// A tensor's directory entry: name, dimension count, dimensions, type, offset.
function tensorEntry(name, dims, type, offset) {
    const nameBuf = Buffer.from(name, "utf8");
    const parts = [u64(nameBuf.length), nameBuf, u32(dims.length)];
    dims.forEach(function (d) { parts.push(u64(d)); });
    parts.push(u32(type), u64(offset));
    return Buffer.concat(parts);
}

function makeTemplateProbe(opts) {
    const fd = fs.openSync(opts.source, "r");
    try {
        const r = reader(fd, opts.source);
        // Pass 1 learns the vocabulary size, which the tensor shapes need before anything is written.
        const vocabulary = walkMetadata(r, function () { return false; });
        if (!vocabulary) throw new Error("the source has no tokenizer.ggml.tokens");

        // Every token the script names gets its own embedding dimension, so the model can tell
        // those tokens apart; eight dimensions when it names none.
        const tokens = [];
        const note = function (t) { if (tokens.indexOf(t) === -1) tokens.push(t); };
        opts.script.forEach(function (pair) { note(pair[0]); note(pair[1]); });
        if (opts.alwaysToken) note(opts.alwaysToken);
        const EMBD = Math.max(8, tokens.length), HEADS = 2, KVD = EMBD / HEADS, FF = 16, NLAYER = 1;
        if (EMBD % HEADS !== 0 || EMBD > 256) throw new Error("a script may name up to 255 distinct tokens");

        // The output grows in blocks; the two counts in the header are patched at the very end.
        const blocks = [];
        let cur = Buffer.alloc(1 << 20), fill = 0;
        function put(b) {
            if (fill + b.length > cur.length) { blocks.push(cur.subarray(0, fill)); cur = Buffer.alloc(1 << 20); fill = 0; }
            if (b.length > cur.length) { blocks.push(b); return; }
            b.copy(cur, fill); fill += b.length;
        }
        const out = {
            u32: function (n) { put(u32(n)); },
            u64: function (n) { put(u64(n)); },
            str: function (s) { const b = Buffer.from(String(s), "utf8"); put(u64(b.length)); put(b); }
        };
        let kvCount = 0;
        function kv(key, type, write) { out.str(key); out.u32(type); write(); kvCount++; }

        put(Buffer.from("GGUF", "ascii"));
        out.u32(3); out.u64(0); out.u64(0);
        const ids = [];                                     // ids[i]: the vocabulary id of tokens[i]
        r.restart();
        walkMetadata(r, function (key, type, array, skip) {
            if (key === "general.architecture") { skip(); kv(key, STRING, function () { out.str("llama"); }); return true; }
            if (key === "general.name") { skip(); kv(key, STRING, function () { out.str("SLR template probe"); }); return true; }
            // Everything but the tokenizer is dropped; the chat template is one of its keys.
            if (key.indexOf("tokenizer.") !== 0) return false;
            if (!array) {
                kv(key, type, function () {
                    if (type === STRING) { const b = r.str(); put(u64(b.length)); put(b); } else put(r.bytes(SIZES[type]));
                });
                return true;
            }
            kv(key, ARRAY, function () {
                out.u32(array.elementType); out.u64(array.count);
                if (array.elementType !== STRING) {
                    // A numeric array (the token types) is copied as raw bytes.
                    let left = array.count * SIZES[array.elementType];
                    while (left > 0) { const take = Math.min(left, 65536); put(r.bytes(take)); left -= take; }
                    return;
                }
                for (let j = 0; j < array.count; j++) {
                    const b = r.str();
                    put(u64(b.length)); put(b);
                    if (key === "tokenizer.ggml.tokens") {
                        const at = tokens.indexOf(b.toString("utf8"));
                        if (at !== -1) ids[at] = j;
                    }
                }
            });
            return true;
        });
        tokens.forEach(function (tok, i) { if (ids[i] === undefined) throw new Error("not a single token of this vocabulary: " + tok); });

        kv("llama.embedding_length", UINT32, function () { out.u32(EMBD); });
        kv("llama.block_count", UINT32, function () { out.u32(NLAYER); });
        kv("llama.feed_forward_length", UINT32, function () { out.u32(FF); });
        kv("llama.context_length", UINT32, function () { out.u32(1024); });
        kv("llama.attention.head_count", UINT32, function () { out.u32(HEADS); });
        kv("llama.attention.head_count_kv", UINT32, function () { out.u32(1); });
        kv("llama.attention.layer_norm_rms_epsilon", FLOAT32, function () { put(f32(1e-5)); });
        kv("llama.rope.freq_base", FLOAT32, function () { put(f32(10000)); });
        kv("general.alignment", UINT32, function () { out.u32(32); });
        if (fill) blocks.push(cur.subarray(0, fill));
        const head = Buffer.concat(blocks);
        Buffer.from(u64(kvCount)).copy(head, 16);

        // Tensor names and GGUF dimension order (the input dimension first) are llama.cpp's own.
        const tensors = [["token_embd.weight", [EMBD, vocabulary]], ["output_norm.weight", [EMBD]], ["output.weight", [EMBD, vocabulary]]];
        for (let i = 0; i < NLAYER; i++) {
            tensors.push(["blk." + i + ".attn_norm.weight", [EMBD]], ["blk." + i + ".attn_q.weight", [EMBD, EMBD]],
                ["blk." + i + ".attn_k.weight", [EMBD, KVD]], ["blk." + i + ".attn_v.weight", [EMBD, KVD]],
                ["blk." + i + ".attn_output.weight", [EMBD, EMBD]], ["blk." + i + ".ffn_norm.weight", [EMBD]],
                ["blk." + i + ".ffn_gate.weight", [EMBD, FF]], ["blk." + i + ".ffn_up.weight", [EMBD, FF]],
                ["blk." + i + ".ffn_down.weight", [FF, EMBD]]);
        }
        const dir = [], data = [];
        let offset = 0;
        tensors.forEach(function (t) {
            const name = t[0], dims = t[1];
            const floats = dims.reduce(function (a, b) { return a * b; }, 1);
            dir.push(tensorEntry(name, dims, F32, offset));
            offset += floats * 4;
            const b = Buffer.alloc(floats * 4);
            if (name === "token_embd.weight") {
                // A token the script does not name has the same small constant in every dimension,
                // so after the norm its state is the same for all of them; a script token's own
                // dimension holds a 1 and nothing else does.
                for (let i = 0; i < floats; i++) b.writeFloatLE(0.1, i * 4);
                tokens.forEach(function (tok, i) {
                    const row = ids[i] * EMBD;
                    for (let d = 0; d < EMBD; d++) b.writeFloatLE(d === i ? 1 : 0, (row + d) * 4);
                });
            } else if (/_norm\.weight$/.test(name)) {
                for (let i = 0; i < floats; i++) b.writeFloatLE(1, i * 4);
            } else if (name === "output.weight") {
                // After a token the script does not name, the always-token scores EMBD x 10 and a
                // script pair's token 10 x EMBD / 2 on the one dimension it scores, so the
                // always-token wins; after the pair's own token the pair scores 10 x EMBD / 2
                // against the always-token's 10, so the pair wins.
                if (opts.alwaysToken) {
                    const row = ids[tokens.indexOf(opts.alwaysToken)] * EMBD;
                    for (let i = 0; i < EMBD; i++) b.writeFloatLE(10, (row + i) * 4);
                }
                opts.script.forEach(function (pair) {
                    b.writeFloatLE(5 * EMBD, (ids[tokens.indexOf(pair[1])] * EMBD + tokens.indexOf(pair[0])) * 4);
                });
            }
            data.push(b);
        });
        const dirBuf = Buffer.concat(dir);
        const pad = Buffer.alloc((32 - ((head.length + dirBuf.length) % 32)) % 32);
        const all = Buffer.concat([head, dirBuf, pad].concat(data));
        Buffer.from(u64(tensors.length)).copy(all, 8);
        fs.writeFileSync(opts.out, all);
    } finally {
        fs.closeSync(fd);
    }
}

module.exports = { makeTemplateProbe };

if (require.main === module) {
    try {
        makeTemplateProbe(parseArgs(process.argv.slice(2)));
    } catch (err) {
        console.error("make-template-probe: " + err.message);
        process.exit(1);
    }
}
