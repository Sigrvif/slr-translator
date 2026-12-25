// www/core/llmRuntime/tests/ReasoningCaps.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const ReasoningCaps = require("../lib/ReasoningCaps");

const REAL_TEMPLATE = [
    "{%- set resolved_reasoning_effort = reasoning_effort|default('xhigh') %}",
    "{%- if resolved_reasoning_effort not in ('xhigh', 'medium', 'low') %}",
    "    {{- raise_exception('Unexpected reasoning effort') }}",
    "{%- endif %}"
].join("\n");

test("fromProps reads the advertised capabilities", () => {
    const caps = ReasoningCaps.fromProps({ chat_template_caps: {
        supports_reasoning_effort: true, supports_preserve_reasoning: true } });
    assert.strictEqual(caps.supportsEffort, true);
    assert.strictEqual(caps.supportsPreserve, true);
});

test("fromProps treats missing or malformed capability data as no support", () => {
    assert.strictEqual(ReasoningCaps.fromProps({}).supportsEffort, false);
    assert.strictEqual(ReasoningCaps.fromProps(null).supportsEffort, false);
    assert.strictEqual(ReasoningCaps.fromProps({ chat_template_caps: null }).supportsEffort, false);
    assert.strictEqual(ReasoningCaps.fromProps({ chat_template_caps: "nope" }).supportsEffort, false);
});

test("fromProps reads the effort values the template's own validator accepts", () => {
    const caps = ReasoningCaps.fromProps({ chat_template: REAL_TEMPLATE, chat_template_caps: {
        supports_reasoning_effort: true } });
    assert.deepStrictEqual(caps.efforts, ["xhigh", "medium", "low"]);
});

test("fromProps leaves efforts null when the template's values cannot be read", () => {
    const caps = ReasoningCaps.fromProps({ chat_template: "{{ messages }}", chat_template_caps: {
        supports_reasoning_effort: true } });
    assert.strictEqual(caps.efforts, null);
});

test("fromProps returns null efforts when a guard value is not a plain value name", () => {
    for (const template of [
        "{%- if reasoning_effort not in ('xhigh-2', 'medium') %}{%- endif %}",
        "{%- if reasoning_effort not in ('level_2', 'medium') %}{%- endif %}"
    ]) {
        const caps = ReasoningCaps.fromProps({ chat_template: template, chat_template_caps: {
            supports_reasoning_effort: true } });
        assert.strictEqual(caps.efforts, null);
    }
});

// A partial list is worse than no list: the caller would drop a tier the model actually accepts.
// An unquoted entry in the guard cannot be read as a value, so the whole list must yield null.
test("fromProps returns null efforts when any non-empty guard entry is unquoted", () => {
    for (const template of [
        "{%- if reasoning_effort not in ('xhigh', medium) %}{%- endif %}",
        "{%- if reasoning_effort not in (low, 'medium') %}{%- endif %}",
        "{%- if reasoning_effort not in (xhigh, medium) %}{%- endif %}"
    ]) {
        const caps = ReasoningCaps.fromProps({ chat_template: template, chat_template_caps: {
            supports_reasoning_effort: true } });
        assert.strictEqual(caps.efforts, null, template);
    }
    // A purely empty entry (a trailing comma) carries no value and is still readable.
    const trailing = ReasoningCaps.fromProps({
        chat_template: "{%- if reasoning_effort not in ('xhigh', 'medium',) %}{%- endif %}",
        chat_template_caps: { supports_reasoning_effort: true }
    });
    assert.deepStrictEqual(trailing.efforts, ["xhigh", "medium"]);
});

test("a silent body is left alone so the server default applies", () => {
    const body = { messages: [] };
    const r = ReasoningCaps.normalizeReasoning(body, { supportsEffort: true, efforts: ["low"] });
    assert.strictEqual(r.changed, false);
    assert.strictEqual(r.body, body);
    assert.deepStrictEqual(r.body, { messages: [] });
});

test("an explicit refusal stands and is never overridden", () => {
    const off = { messages: [], chat_template_kwargs: { enable_thinking: false } };
    assert.strictEqual(ReasoningCaps.normalizeReasoning(off, { supportsEffort: true }).changed, false);
    const none = { messages: [], reasoning_effort: "none" };
    assert.strictEqual(ReasoningCaps.normalizeReasoning(none, { supportsEffort: true }).changed, false);
    const disabled = { messages: [], thinking: { type: "disabled" } };
    assert.strictEqual(ReasoningCaps.normalizeReasoning(disabled, { supportsEffort: true }).changed, false);
});

test("a refusal wins when a body both asks for and refuses reasoning", () => {
    const mixed = { messages: [], reasoning_effort: "medium", thinking: { type: "disabled" } };
    const r1 = ReasoningCaps.normalizeReasoning(mixed, { supportsEffort: true, efforts: ["medium"] });
    assert.strictEqual(r1.changed, false);
    assert.strictEqual(r1.body, mixed);
    const mixed2 = { messages: [], reasoning_effort: "none", chat_template_kwargs: { enable_thinking: true } };
    const r2 = ReasoningCaps.normalizeReasoning(mixed2, { supportsEffort: true });
    assert.strictEqual(r2.changed, false);
    assert.strictEqual(r2.body, mixed2);
});

test("every shape of 'asks for reasoning' turns reasoning on", () => {
    const caps = { supportsEffort: true, efforts: ["low", "medium", "xhigh"] };
    const bodies = [
        { messages: [], reasoning_effort: "medium" },
        { messages: [], thinking: { type: "enabled" } },
        { messages: [], generationConfig: { thinkingConfig: { thinkingBudget: 1024 } } },
        { messages: [], chat_template_kwargs: { enable_thinking: true } }
    ];
    for (const body of bodies) {
        const r = ReasoningCaps.normalizeReasoning(body, caps);
        assert.strictEqual(r.changed, true);
        assert.strictEqual(r.body.chat_template_kwargs.enable_thinking, true);
    }
});

test("a change never mutates the caller's body or its nested kwargs", () => {
    const body = { messages: [], reasoning_effort: "low", chat_template_kwargs: { temperature: 0.7 } };
    const r = ReasoningCaps.normalizeReasoning(body, { supportsEffort: true, efforts: ["low"] });
    assert.strictEqual(r.changed, true);
    assert.notStrictEqual(r.body, body);
    assert.strictEqual(r.body.chat_template_kwargs.enable_thinking, true);
    assert.strictEqual(body.chat_template_kwargs.enable_thinking, undefined);
    assert.deepStrictEqual(body, { messages: [], reasoning_effort: "low", chat_template_kwargs: { temperature: 0.7 } });
});

test("a level the accepted set lacks maps to the nearest accepted one", () => {
    const caps = { supportsEffort: true, efforts: ["low", "medium", "xhigh"] };
    const kept = ReasoningCaps.normalizeReasoning({ messages: [], reasoning_effort: "medium" }, caps);
    assert.strictEqual(kept.body.reasoning_effort, "medium");
    assert.strictEqual(kept.droppedEffort, false);
    // "high" sits between medium and xhigh; the tie resolves to the LOWER neighbour.
    const rejected = ReasoningCaps.normalizeReasoning({ messages: [], reasoning_effort: "high" }, caps);
    assert.strictEqual(rejected.body.reasoning_effort, "medium");
    assert.strictEqual(rejected.mappedEffort, true);
    assert.strictEqual(rejected.droppedEffort, false);
    assert.strictEqual(rejected.body.chat_template_kwargs.enable_thinking, true);
});

test("an unsupported model gets no tier but still gets the request", () => {
    const r = ReasoningCaps.normalizeReasoning({ messages: [], reasoning_effort: "high" },
        { supportsEffort: false, efforts: null });
    assert.strictEqual(r.body.reasoning_effort, undefined);
    assert.strictEqual(r.droppedEffort, true);
    assert.strictEqual(r.body.chat_template_kwargs.enable_thinking, true);
});

test("advertised support with unreadable values sends the tier and defers to the retry", () => {
    const r = ReasoningCaps.normalizeReasoning({ messages: [], reasoning_effort: "high" },
        { supportsEffort: true, efforts: null });
    assert.strictEqual(r.body.reasoning_effort, "high");
    assert.strictEqual(r.droppedEffort, false);
});

test("normalizeReasoning never throws on a non-object body", () => {
    for (const bad of [null, undefined, "x", 42, []]) {
        const r = ReasoningCaps.normalizeReasoning(bad, { supportsEffort: true });
        assert.strictEqual(r.changed, false);
    }
});

// ---------------------------------------------------------------------------
// Effort-steered templates. Measured on the b12855 build with Inkling 2: the template never reads
// enable_thinking, it reads reasoning_effort and defaults it to 0.9, and it has a level "none"
// that renders "Thinking effort level: 0". The server's own --reasoning off therefore cannot reach
// it, and the front door has to speak the template's language instead.
// ---------------------------------------------------------------------------
// What /props prints for that model (copied from the running server).
const INKLING_PROPS = {
    chat_template_caps: {
        supports_reasoning_effort: true, supports_preserve_reasoning: true,
        reasoning_effort_levels: ["none", "minimal", "low", "medium", "high", "max"],
        reasoning_effort_rejected: []
    },
    // The Inkling 2 validator compares against a dict, not the tuple the text reader knows.
    chat_template: '{%- set effort_map = {"none": 0.0, "low": 0.2} -%}{%- if key not in effort_map -%}{{- raise_exception("Unknown reasoning_effort: " ~ eff) -}}{%- endif -%}'
};

test("fromProps takes the effort levels from the server's own list", () => {
    const caps = ReasoningCaps.fromProps(INKLING_PROPS);
    assert.deepStrictEqual(caps.efforts, ["none", "minimal", "low", "medium", "high", "max"]);
    assert.deepStrictEqual(caps.rejected, [], "an empty rejected list is a real answer, not unknown");
    assert.strictEqual(caps.off, true, "the template has a level that means do not think");
    assert.strictEqual(caps.supportsEffort, true);
});

test("fromProps falls back to the template text when the server prints no lists", () => {
    const caps = ReasoningCaps.fromProps({ chat_template: REAL_TEMPLATE, chat_template_caps: {
        supports_reasoning_effort: true } });
    assert.deepStrictEqual(caps.efforts, ["xhigh", "medium", "low"]);
    assert.strictEqual(caps.rejected, null, "nothing is known about refusals");
    assert.strictEqual(caps.off, false, "no level means do not think here");
    // The text is only read when the server's list is missing or malformed.
    const malformed = ReasoningCaps.fromProps({ chat_template: REAL_TEMPLATE, chat_template_caps: {
        supports_reasoning_effort: true, reasoning_effort_levels: ["low", 7] } });
    assert.deepStrictEqual(malformed.efforts, ["xhigh", "medium", "low"]);
    // And never without advertised support.
    const unsupported = ReasoningCaps.fromProps({ chat_template: REAL_TEMPLATE, chat_template_caps: {
        supports_reasoning_effort: false, reasoning_effort_levels: ["none"] } });
    assert.strictEqual(unsupported.efforts, null);
    assert.strictEqual(unsupported.rejected, null);
    assert.strictEqual(unsupported.off, false);
});

test("a refusal is sent as the template's own do-not-think level when it has one", () => {
    const caps = ReasoningCaps.fromProps(INKLING_PROPS);
    // What the translation engine sends for "Reasoning Format: None" on the bundled runtime.
    const body = { messages: [], chat_template_kwargs: { enable_thinking: false } };
    const r = ReasoningCaps.normalizeReasoning(body, caps);
    assert.strictEqual(r.changed, true);
    assert.strictEqual(r.body.reasoning_effort, "none");
    assert.strictEqual(r.body.chat_template_kwargs.enable_thinking, false, "the switch stays off");
    assert.strictEqual(body.reasoning_effort, undefined, "the caller's body is not mutated");
    // The other refusal shapes get the same level.
    for (const shape of [
        { messages: [], thinking: { type: "disabled" } },
        { messages: [], generationConfig: { thinkingConfig: { thinkingBudget: 0 } }, thinking: { type: "disabled" } }
    ]) {
        const out = ReasoningCaps.normalizeReasoning(shape, caps);
        assert.strictEqual(out.body.reasoning_effort, "none");
    }
    // Already there: nothing to change, and the original buffer is forwarded.
    const none = { messages: [], reasoning_effort: "none" };
    const kept = ReasoningCaps.normalizeReasoning(none, caps);
    assert.strictEqual(kept.changed, false);
    assert.strictEqual(kept.body, none);
    // The refusal still wins over an effort already in the body, now in the template's terms:
    // a template that reads only the effort would otherwise follow that effort.
    const mixed = { messages: [], reasoning_effort: "high", chat_template_kwargs: { enable_thinking: false } };
    const out = ReasoningCaps.normalizeReasoning(mixed, caps);
    assert.strictEqual(out.body.reasoning_effort, "none");
    assert.strictEqual(out.droppedEffort, false, "this is a refusal honoured, not a tier dropped");
});

test("a refusal is left alone for a template without a do-not-think level", () => {
    const caps = ReasoningCaps.fromProps({ chat_template: REAL_TEMPLATE, chat_template_caps: {
        supports_reasoning_effort: true } });
    for (const shape of [
        { messages: [], chat_template_kwargs: { enable_thinking: false } },
        { messages: [], thinking: { type: "disabled" } },
        { messages: [], reasoning_effort: "high", thinking: { type: "disabled" } }
    ]) {
        const r = ReasoningCaps.normalizeReasoning(shape, caps);
        assert.strictEqual(r.changed, false, JSON.stringify(shape));
        assert.strictEqual(r.body, shape);
    }
    // Nor for a model whose capabilities were never read.
    const unknown = ReasoningCaps.normalizeReasoning({ messages: [], chat_template_kwargs: { enable_thinking: false } },
        { supportsEffort: false, supportsPreserve: false, efforts: null, rejected: null, off: false, defaultOff: true });
    assert.strictEqual(unknown.changed, false);
});

test("a silent request gets the do-not-think level only under the runtime's off default", () => {
    const caps = ReasoningCaps.fromProps(INKLING_PROPS);
    const silent = { messages: [] };
    const off = ReasoningCaps.normalizeReasoning(silent, Object.assign({ defaultOff: true }, caps));
    assert.strictEqual(off.changed, true);
    assert.deepStrictEqual(off.body, { messages: [], reasoning_effort: "none" });
    // Auto or On: the template's own default stands, byte for byte.
    const auto = ReasoningCaps.normalizeReasoning(silent, Object.assign({ defaultOff: false }, caps));
    assert.strictEqual(auto.changed, false);
    assert.strictEqual(auto.body, silent);
    // Off, but the template has no level for it: the server's own switch is all there is.
    const noLevel = ReasoningCaps.normalizeReasoning(silent, { supportsEffort: true, efforts: ["low"], rejected: null, off: false, defaultOff: true });
    assert.strictEqual(noLevel.changed, false);
    // Unknown model: nothing is invented.
    const unknown = ReasoningCaps.normalizeReasoning(silent, { supportsEffort: false, efforts: null, rejected: null, off: false, defaultOff: true });
    assert.strictEqual(unknown.changed, false);
});

test("a thinking-token budget stands for its effort tier and reaches the server as its own cap", () => {
    const caps = ReasoningCaps.fromProps(INKLING_PROPS);
    const r = ReasoningCaps.normalizeReasoning({ messages: [], thinking: { type: "enabled", budget_tokens: 1024 } }, caps);
    assert.strictEqual(r.body.reasoning_effort, "low", "1024 tokens is the low tier");
    assert.strictEqual(r.body.reasoning_budget_tokens, 1024);
    assert.strictEqual(r.body.chat_template_kwargs.enable_thinking, true);
    const gemini = ReasoningCaps.normalizeReasoning({ messages: [], generationConfig: { thinkingConfig: { thinkingBudget: 16384 } } }, caps);
    assert.strictEqual(gemini.body.reasoning_effort, "high");
    assert.strictEqual(gemini.body.reasoning_budget_tokens, 16384);
    // A level the request names itself is not replaced by the tier.
    const explicit = ReasoningCaps.normalizeReasoning({ messages: [], reasoning_effort: "max", thinking: { type: "enabled", budget_tokens: 1024 } }, caps);
    assert.strictEqual(explicit.body.reasoning_effort, "max");
    assert.strictEqual(explicit.body.reasoning_budget_tokens, 1024);
    // A template without levels gets the budget and the switch, never a tier.
    const plain = ReasoningCaps.normalizeReasoning({ messages: [], thinking: { type: "enabled", budget_tokens: 1024 } },
        { supportsEffort: false, efforts: null, rejected: null, off: false });
    assert.strictEqual(plain.body.reasoning_effort, undefined);
    assert.strictEqual(plain.body.reasoning_budget_tokens, 1024);
    assert.strictEqual(plain.body.chat_template_kwargs.enable_thinking, true);
});

test("the server's rejected list decides a level exactly", () => {
    // xhigh renders like max on Inkling 2, so the server lists only max; the template still takes xhigh.
    const inkling = ReasoningCaps.fromProps(INKLING_PROPS);
    const alias = ReasoningCaps.normalizeReasoning({ messages: [], reasoning_effort: "xhigh" }, inkling);
    assert.strictEqual(alias.body.reasoning_effort, "xhigh", "an alias is not refused, so it is sent");
    assert.strictEqual(alias.droppedEffort, false);
    // A level the template raises on is mapped to the closest accepted one before it can
    // fail the request (max is nearest medium here).
    const refused = ReasoningCaps.normalizeReasoning({ messages: [], reasoning_effort: "max" },
        { supportsEffort: true, efforts: ["low", "medium"], rejected: ["max"], off: false });
    assert.strictEqual(refused.body.reasoning_effort, "medium");
    assert.strictEqual(refused.mappedEffort, true);
    assert.strictEqual(refused.droppedEffort, false);
    assert.strictEqual(refused.body.chat_template_kwargs.enable_thinking, true);
});

test("the budget tiers are the translation engine's own table, read backwards", () => {
    assert.strictEqual(ReasoningCaps.tierForBudget(1), "minimal");
    assert.strictEqual(ReasoningCaps.tierForBudget(256), "minimal");
    assert.strictEqual(ReasoningCaps.tierForBudget(1024), "low");
    assert.strictEqual(ReasoningCaps.tierForBudget(4095), "low");
    assert.strictEqual(ReasoningCaps.tierForBudget(4096), "medium");
    assert.strictEqual(ReasoningCaps.tierForBudget(16384), "high");
    assert.strictEqual(ReasoningCaps.tierForBudget(65536), "max");
    assert.strictEqual(ReasoningCaps.tierForBudget(99999999), "max");
});

// ---------------------------------------------------------------------------
// The bar. A level is a request to the model; barring the token that opens a thinking block is
// not. The server takes logit_bias as an object from token id to bias with false meaning banned
// (measured on the b12855 build: the id form changes what the model emits, the token's text as key
// does not, because the server tokenizes that as plain text).
// ---------------------------------------------------------------------------
const INKLING_BAR = Object.assign({}, ReasoningCaps.fromProps(INKLING_PROPS), { thinkingMarker: "<|content_thinking|>", thinkingToken: 200008 });

test("withThinkingToken adds the marker and never mutates the caps", () => {
    const caps = ReasoningCaps.fromProps(INKLING_PROPS);
    assert.strictEqual(caps.thinkingToken, null);
    const barred = ReasoningCaps.withThinkingToken(caps, { marker: "<|content_thinking|>", token: 200008 });
    assert.strictEqual(barred.thinkingToken, 200008);
    assert.strictEqual(barred.thinkingMarker, "<|content_thinking|>");
    assert.strictEqual(caps.thinkingToken, null, "the original caps stay as they were");
    assert.strictEqual(barred.off, true, "the other facts travel along");
    assert.strictEqual(ReasoningCaps.withThinkingToken(caps, null), caps);
    assert.strictEqual(ReasoningCaps.withThinkingToken(caps, { marker: "x", token: "7" }), caps, "a token must be a number");
});

test("a refusal bars the thinking-start token next to the do-not-think level", () => {
    const r = ReasoningCaps.normalizeReasoning({ messages: [], chat_template_kwargs: { enable_thinking: false } }, INKLING_BAR);
    assert.strictEqual(r.changed, true);
    assert.deepStrictEqual(r.body.reasoning_effort, "none");
    assert.deepStrictEqual(r.body.logit_bias, { "200008": false });
    assert.strictEqual(r.body.chat_template_kwargs.enable_thinking, false);
    // A refusal already in the template's terms still gets the bar.
    const none = ReasoningCaps.normalizeReasoning({ messages: [], reasoning_effort: "none" }, INKLING_BAR);
    assert.strictEqual(none.changed, true);
    assert.deepStrictEqual(none.body.logit_bias, { "200008": false });
    // What the caller asked for other tokens is kept.
    const merged = ReasoningCaps.normalizeReasoning({ messages: [], thinking: { type: "disabled" }, logit_bias: { "5": -2 } }, INKLING_BAR);
    assert.deepStrictEqual(merged.body.logit_bias, { "5": -2, "200008": false });
    const paired = ReasoningCaps.normalizeReasoning({ messages: [], thinking: { type: "disabled" }, logit_bias: [[5, -2]] }, INKLING_BAR);
    assert.deepStrictEqual(paired.body.logit_bias, [[5, -2], [200008, false]]);
});

test("a silent chat request under the off default is barred too", () => {
    const r = ReasoningCaps.normalizeReasoning({ messages: [] }, Object.assign({ defaultOff: true }, INKLING_BAR));
    assert.deepStrictEqual(r.body, { messages: [], reasoning_effort: "none", logit_bias: { "200008": false } });
    // Without the token the level is all there is.
    const noToken = ReasoningCaps.normalizeReasoning({ messages: [] },
        Object.assign({ defaultOff: true }, ReasoningCaps.fromProps(INKLING_PROPS)));
    assert.deepStrictEqual(noToken.body, { messages: [], reasoning_effort: "none" });
});

test("a runtime budget of 0 bars thinking whatever the request asks", () => {
    const caps = Object.assign({ barThinking: true }, INKLING_BAR);
    const asked = ReasoningCaps.normalizeReasoning({ messages: [], reasoning_effort: "low" }, caps);
    assert.strictEqual(asked.body.reasoning_effort, "low", "the level is left alone; it simply cannot be used");
    assert.deepStrictEqual(asked.body.logit_bias, { "200008": false });
    assert.strictEqual(asked.body.chat_template_kwargs.enable_thinking, true);
    // A request that brings its own budget says how much thinking it wants, and gets it.
    const own = ReasoningCaps.normalizeReasoning({ messages: [], thinking: { type: "enabled", budget_tokens: 512 } }, caps);
    assert.strictEqual(own.body.logit_bias, undefined);
    assert.strictEqual(own.body.reasoning_budget_tokens, 512);
    // Silent and not under off: the bar alone.
    const silent = ReasoningCaps.normalizeReasoning({ messages: [] }, Object.assign({ barThinking: true, defaultOff: false }, INKLING_BAR));
    assert.deepStrictEqual(silent.body, { messages: [], reasoning_effort: "none", logit_bias: { "200008": false } });
});

test("without the token a zero budget falls back to the server's own immediate end on a request that asks", () => {
    const caps = Object.assign({ barThinking: true }, ReasoningCaps.fromProps(INKLING_PROPS));
    const asked = ReasoningCaps.normalizeReasoning({ messages: [], reasoning_effort: "low" }, caps);
    assert.strictEqual(asked.body.reasoning_budget_tokens, 0);
    assert.strictEqual(asked.body.logit_bias, undefined);
    // A silent request under a budget of 0 is still put in the template's terms.
    const silent = ReasoningCaps.normalizeReasoning({ messages: [] }, Object.assign({ barThinking: true, defaultOff: false }, caps));
    assert.deepStrictEqual(silent.body, { messages: [], reasoning_effort: "none" });
});

test("withoutDefaultOff also drops the zero budget, and nothing else", () => {
    const caps = Object.assign({ defaultOff: true, barThinking: true }, INKLING_BAR);
    const rest = ReasoningCaps.withoutDefaultOff(caps);
    assert.strictEqual(rest.defaultOff, undefined);
    assert.strictEqual(rest.barThinking, undefined);
    assert.strictEqual(rest.thinkingToken, 200008);
    assert.strictEqual(rest.off, true);
    // A refusal is still completed there: it says what it wants.
    const refused = ReasoningCaps.normalizeReasoning({ messages: [], chat_template_kwargs: { enable_thinking: false } }, rest);
    assert.deepStrictEqual(refused.body.logit_bias, { "200008": false });
});

test("nearestEffort maps a refused level onto the closest accepted one", () => {
    const caps = { efforts: ["low", "high"] };
    assert.strictEqual(ReasoningCaps.nearestEffort("medium", caps), "low");
    assert.strictEqual(ReasoningCaps.nearestEffort("minimal", caps), "low");
    assert.strictEqual(ReasoningCaps.nearestEffort("max", caps), "high");
    assert.strictEqual(ReasoningCaps.nearestEffort("high", caps), "high");
    assert.strictEqual(ReasoningCaps.nearestEffort("medium", { efforts: ["minimal", "low", "high"] }), "low");
    assert.strictEqual(ReasoningCaps.nearestEffort("xhigh", { efforts: ["high", "max"] }), "high");
    assert.strictEqual(ReasoningCaps.nearestEffort("nonsense", caps), null);
    assert.strictEqual(ReasoningCaps.nearestEffort("medium", { efforts: [] }), null);
});

test("a refused effort level is mapped instead of dropped", () => {
    const caps = ReasoningCaps.fromProps({
        chat_template_caps: { supports_reasoning_effort: true,
            reasoning_effort_levels: ["low", "high"], reasoning_effort_rejected: ["minimal", "medium"] }
    });
    const out = ReasoningCaps.normalizeReasoning({ messages: [], reasoning_effort: "medium" }, caps);
    assert.strictEqual(out.changed, true);
    assert.strictEqual(out.body.reasoning_effort, "low");
    assert.strictEqual(out.mappedEffort, true);
    assert.strictEqual(out.droppedEffort, false);
    // A level with no tier at all and no rejected list is accepted by absence (the bounded
    // retry answers from the template's own error).
    const out2 = ReasoningCaps.normalizeReasoning({ messages: [], reasoning_effort: "gibberish" }, caps);
    assert.strictEqual(out2.body.reasoning_effort, "gibberish");
    assert.strictEqual(out2.droppedEffort, false);
    // The true drop: an accepted set that is known AND lacks any mappable tier.
    const noRejected = ReasoningCaps.fromProps({
        chat_template_caps: { supports_reasoning_effort: true, reasoning_effort_levels: ["low", "high"] }
    });
    const out3 = ReasoningCaps.normalizeReasoning({ messages: [], reasoning_effort: "gibberish" }, noRejected);
    assert.strictEqual(out3.body.reasoning_effort, undefined);
    assert.strictEqual(out3.droppedEffort, true);
});

// --- Qwen-style enable_thinking templates ---------------------------------------------------
// Qwen-family templates have no effort logic: they switch thinking with the
// chat_template_kwargs.enable_thinking variable and their default rendering opens an empty
// thinking block (no bar-able single start token was reported for them before). The runtime
// now detects the switch from the template text, reports disable-capability, and DRIVES the
// switch: a refusal (or the runtime's default-off) sends chat_template_kwargs.
// enable_thinking: false, so "no thinking" holds on Qwen models too.
const QWEN_PROPS = {
    chat_template: "{%- if add_generation_prompt %}{%- set enable_thinking = enable_thinking | default(true) %}"
        + "{%- if enable_thinking %}<think>\n\n</think>\n{%- endif %}{%- endif %}",
    chat_template_caps: { supports_reasoning_effort: false }
};

test("a Qwen-style template reports disable-capability without effort levels", () => {
    const caps = ReasoningCaps.fromProps(QWEN_PROPS);
    assert.strictEqual(caps.supportsEffort, false);
    assert.strictEqual(caps.efforts, null);
    assert.strictEqual(caps.off, false);
    assert.strictEqual(caps.enableThinking, true);
    assert.strictEqual(caps.canDisable, true);
});

test("a refusal disables Qwen thinking via the enable_thinking switch", () => {
    const caps = ReasoningCaps.fromProps(QWEN_PROPS);
    const out = ReasoningCaps.normalizeReasoning({ messages: [], reasoning_effort: "none" }, caps);
    assert.strictEqual(out.changed, true);
    const kw = out.body.chat_template_kwargs;
    assert.ok(kw && kw.enable_thinking === false, "the switch must be driven to false");
    // A caller that refused via the switch itself gets the same shape, without a spurious
    // change (the body is already in the right form).
    const already = ReasoningCaps.normalizeReasoning(
        { messages: [], chat_template_kwargs: { enable_thinking: false } }, caps);
    assert.strictEqual(already.changed, false);
});

test("the runtime default-off drives the Qwen switch for a silent request", () => {
    const caps = ReasoningCaps.fromProps(QWEN_PROPS);
    const out = ReasoningCaps.normalizeReasoning({ messages: [] },
        Object.assign({ defaultOff: true }, caps));
    assert.strictEqual(out.changed, true);
    assert.strictEqual(out.body.chat_template_kwargs.enable_thinking, false);
});

test("an explicit ask turns Qwen thinking on via the switch", () => {
    const caps = ReasoningCaps.fromProps(QWEN_PROPS);
    const out = ReasoningCaps.normalizeReasoning(
        { messages: [], thinking: { type: "enabled", budget_tokens: 4096 } }, caps);
    assert.strictEqual(out.changed, true);
    assert.strictEqual(out.body.chat_template_kwargs.enable_thinking, true);
    // No effort logic in the template, so the tier-mapped effort must NOT be invented here.
    assert.strictEqual("reasoning_effort" in out.body, false);
});

test("an effort-AND-switch template (Spark style) keeps both channels consistent", () => {
    const caps = ReasoningCaps.fromProps({
        chat_template: "{%- set enable_thinking = enable_thinking | default(true) %}"
            + "{%- if resolved_reasoning_effort not in ('high', 'low') %}{{ raise_exception('nope') }}{%- endif %}",
        chat_template_caps: { supports_reasoning_effort: true,
            reasoning_effort_levels: ["low", "high"], reasoning_effort_rejected: ["minimal", "medium"] }
    });
    assert.strictEqual(caps.enableThinking, true);
    assert.strictEqual(caps.canDisable, true);
    // Refusal: the none level cannot exist here, so the switch is the enforcement channel.
    const out = ReasoningCaps.normalizeReasoning({ messages: [], reasoning_effort: "none" }, caps);
    assert.strictEqual(out.body.chat_template_kwargs.enable_thinking, false);
    assert.strictEqual(out.body.reasoning_effort, "none");
});
