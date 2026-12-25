"use strict";
const fs = require("node:fs");
const test = require("node:test");
const assert = require("node:assert/strict");
const RuntimeInfo = require("../lib/RuntimeInfo");
const StartConfig = require("../lib/StartConfig");

const A = { id: "a.gguf", modelPath: "/m/a.gguf", contextSize: 32768, contextLengthTrain: 131072,
    nParams: 2516756480, bytes: 2674565120, ftype: "Q8_0", hasVision: false, arch: "llama" };
const B = { id: "b.gguf", modelPath: "/m/b.gguf", contextSize: 8192, contextLengthTrain: 262144 };

test("props reports the configured context, not zero", () => {
    const p = RuntimeInfo.buildProps(A, { totalSlots: 1 });
    assert.strictEqual(p.default_generation_settings.n_ctx, 32768);
    assert.strictEqual(p.model_path, "/m/a.gguf");
    assert.strictEqual(p.model_alias, "a.gguf");
});
test("props falls back to the trained context when nothing is configured", () => {
    assert.strictEqual(RuntimeInfo.buildProps({ id: "x.gguf", modelPath: "/m/x.gguf", contextLengthTrain: 262144 }, {}).default_generation_settings.n_ctx, 262144);
});
test("the models list carries meta.n_ctx and the loaded flag for every model", () => {
    const body = RuntimeInfo.buildModelsList([A, B], ["b.gguf"]);
    const byId = {};
    for (const m of body.data) byId[m.id] = m;
    assert.strictEqual(byId["a.gguf"].meta.n_ctx, 32768);
    assert.strictEqual(byId["a.gguf"].meta.n_ctx_train, 131072);
    assert.strictEqual(byId["a.gguf"].status.value, "unloaded");
    assert.strictEqual(byId["b.gguf"].status.value, "loaded");
    assert.strictEqual(byId["b.gguf"].object, "model");
    assert.deepStrictEqual(byId["a.gguf"].architecture.input_modalities, ["text"]);
});

// The generic capacity names third-party readers look for (context_length / context_window /
// max_output_tokens), all = the effective context: unloaded entries carry the numbers too,
// and the trained context stands in when nothing is configured.
test("the models list serves the generic context and output capacities", () => {
    const body = RuntimeInfo.buildModelsList([A, B], []);
    const byId = {};
    for (const m of body.data) byId[m.id] = m;
    assert.strictEqual(byId["a.gguf"].context_length, 32768);
    assert.strictEqual(byId["a.gguf"].context_window, 32768);
    assert.strictEqual(byId["a.gguf"].max_output_tokens, 32768);
    assert.strictEqual(byId["b.gguf"].context_length, 8192);
    assert.strictEqual(byId["b.gguf"].max_output_tokens, 8192);
    // Nothing configured: the trained context is the honest effective value.
    const bare = RuntimeInfo.buildModelsList([{ id: "x.gguf", modelPath: "/m/x.gguf", contextLengthTrain: 262144 }], []);
    assert.strictEqual(bare.data[0].context_length, 262144);
    assert.strictEqual(bare.data[0].max_output_tokens, 262144);
});
test("a vision model advertises the image modality", () => {
    const body = RuntimeInfo.buildModelsList([Object.assign({}, A, { hasVision: true })], []);
    assert.deepStrictEqual(body.data[0].architecture.input_modalities, ["text", "image"]);
});
test("an effective projector advertises the image modality even when hasVision is false", () => {
    const paired = Object.assign({}, A, { mmprojPath: "/m/mmproj-a.gguf" });
    const body = RuntimeInfo.buildModelsList([paired], []);
    assert.deepStrictEqual(body.data[0].architecture.input_modalities, ["text", "image"]);
});
test("a model with no effective projector stays text-only", () => {
    const absent = RuntimeInfo.buildModelsList([A], []);
    assert.deepStrictEqual(absent.data[0].architecture.input_modalities, ["text"]);
    const empty = RuntimeInfo.buildModelsList([Object.assign({}, A, { mmprojPath: "" })], []);
    assert.deepStrictEqual(empty.data[0].architecture.input_modalities, ["text"]);
});

function profileModel(profile) {
    const cfg = StartConfig.buildStartConfig({
        opts: {},
        entries: [Object.assign({}, A, { mmprojPath: "/m/detected.mmproj" })],
        modelsDir: "/m",
        fs: fs,
        profiles: { "a.gguf": profile }
    });
    return RuntimeInfo.buildModelsList(cfg.tunedModels, []).data[0];
}

test("a profile's mmprojMode off removes the image modality", () => {
    assert.deepStrictEqual(profileModel({ mmprojMode: "off" }).architecture.input_modalities, ["text"]);
});
test("a profile's forced mmprojId advertises the image modality", () => {
    assert.deepStrictEqual(profileModel({ mmprojId: "chosen.mmproj" }).architecture.input_modalities, ["text", "image"]);
    // The default "auto" keeps the detected projector.
    assert.deepStrictEqual(profileModel({}).architecture.input_modalities, ["text", "image"]);
});

test("the models list reports reasoning levels per model, kept after unload", () => {
    const entries = [
        { id: "a.gguf", contextLengthTrain: 262144, hasVision: false },
        { id: "b.gguf", contextLengthTrain: 40960 }
    ];
    const reasoning = {
        "a.gguf": { supportsEffort: true, efforts: ["low", "high"], rejected: ["minimal", "medium"],
            off: false, thinkingToken: 78001, canDisable: true },
        // A Qwen-style template: no effort levels, but disable-capable via the switch.
        "b.gguf": { supportsEffort: false, efforts: null, rejected: null, off: false,
            enableThinking: true, canDisable: true }
    };
    const list = RuntimeInfo.buildModelsList(entries, [], reasoning);
    const a = list.data[0];
    assert.deepStrictEqual(a.reasoning_effort_levels, ["low", "high"]);
    assert.deepStrictEqual(a.reasoning_effort_rejected, ["minimal", "medium"]);
    assert.strictEqual(a.reasoning.supports_reasoning_effort, true);
    assert.strictEqual(a.reasoning.can_disable_thinking, true);
    // The Qwen-style model: no effort levels, but disable-capable via the switch.
    const b = list.data[1];
    assert.strictEqual(b.reasoning_effort_levels, null);
    assert.strictEqual(b.reasoning.supports_reasoning_effort, false);
    assert.strictEqual(b.reasoning.can_disable_thinking, true);
    // No reasoning map at all: the fields still exist (additive by construction).
    const bareList = RuntimeInfo.buildModelsList(entries, []);
    const bare = bareList.data[0];
    assert.strictEqual(bare.reasoning_effort_levels, null);
    assert.ok("reasoning" in bare);
});
