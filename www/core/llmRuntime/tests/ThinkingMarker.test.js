// www/core/llmRuntime/tests/ThinkingMarker.test.js
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const ThinkingMarker = require("../lib/ThinkingMarker");

// What the b12855 build renders for Inkling 2: the same conversation without and with the
// assistant's reasoning (/apply-template, copied from the running server). The two renderings
// share "<|content_t" at the point where they part, so a plain prefix diff would cut a marker in
// half; the reasoning text is the anchor instead.
const A = "<|message_system|><|content_text|>Thinking effort level: 0.9<|end_message|><|message_user|><|content_text|>User message<|end_message|><|message_model|><|content_text|>Assistant message";
const B = "<|message_system|><|content_text|>Thinking effort level: 0.9<|end_message|><|message_user|><|content_text|>User message<|end_message|><|message_model|><|content_thinking|>Reasoning content<|end_message|><|message_model|><|content_text|>Assistant message";

test("the marker in front of the reasoning text is the thinking marker", () => {
    assert.strictEqual(ThinkingMarker.fromRendered(A, B), "<|content_thinking|>");
    // Whitespace may sit between the marker and the text, and a plain word-like tag counts too.
    assert.strictEqual(ThinkingMarker.fromRendered("Q:<think>\n\n</think>Answer", "Q:<think>\nReasoning content\n</think>Answer") === null, true,
        "a marker the plain answer carries too is no signal");
    assert.strictEqual(ThinkingMarker.fromRendered("user<think>Reasoning content</think>answer", "user<think>Reasoning content</think>answer"), null,
        "the reasoning text must be what the second rendering adds");
    assert.strictEqual(ThinkingMarker.fromRendered("user\nanswer", "user\n<thinking>\nReasoning content\n</thinking>answer"), "<thinking>");
    assert.strictEqual(ThinkingMarker.fromRendered("user: Thinking: Reasoning content answer", "user: Thinking: Reasoning content answer"), null);
});

test("nothing is concluded from renderings that do not differ that way", () => {
    for (const [a, b] of [[A, A], [A, ""], [undefined, B], [A, undefined], [A, "no reasoning text at all"],
        ["user<|content_thinking|>", "user<|content_thinking|>Reasoning content"], [A, B.replace("<|content_thinking|>", "")]]) {
        assert.strictEqual(ThinkingMarker.fromRendered(a, b), null, JSON.stringify([a, b]).slice(0, 80));
    }
});

// A child that answers the two renderings and the tokenization.
function child(renderA, renderB, tokens) {
    const calls = [];
    return {
        calls,
        applyTemplate(body) {
            calls.push(body);
            const withReasoning = body.messages.some((m) => m.reasoning_content);
            return Promise.resolve({ prompt: withReasoning ? renderB : renderA });
        },
        tokenize(text) { calls.push({ tokenize: text }); return Promise.resolve(tokens); }
    };
}

test("find asks the child for both renderings and keeps a single-token marker", async () => {
    const c = child(A, B, [200008]);
    const found = await ThinkingMarker.find(c);
    assert.deepStrictEqual(found, { marker: "<|content_thinking|>", token: 200008 });
    assert.strictEqual(c.calls[0].messages[1].reasoning_content, undefined);
    assert.strictEqual(c.calls[1].messages[1].reasoning_content, ThinkingMarker.PLACEHOLDER);
    // Thinking is asked for in both renderings, as the engine's own analysis does.
    assert.deepStrictEqual(c.calls[0].chat_template_kwargs, { enable_thinking: true });
    assert.deepStrictEqual(c.calls[2], { tokenize: "<|content_thinking|>" });
});

test("a marker of several tokens is not kept: barring one piece would bar it everywhere", async () => {
    // "<think>" is three tokens in Inkling 2's vocabulary (measured: 27, 2090, 29).
    assert.deepStrictEqual(await ThinkingMarker.find(child(A, B, [27, 2090, 29])), null);
    assert.deepStrictEqual(await ThinkingMarker.find(child(A, B, [])), null);
    assert.deepStrictEqual(await ThinkingMarker.find(child(A, B, "200008")), null);
});

test("find never rejects and asks nothing of a child without the endpoints", async () => {
    assert.deepStrictEqual(await ThinkingMarker.find(null), null);
    assert.deepStrictEqual(await ThinkingMarker.find({ props() { return Promise.resolve({}); } }), null);
    const failing = { applyTemplate() { return Promise.reject(new Error("404")); }, tokenize() { return Promise.resolve([1]); } };
    assert.deepStrictEqual(await ThinkingMarker.find(failing), null);
    const noPrompt = { applyTemplate() { return Promise.resolve({ error: "no template" }); }, tokenize() { return Promise.resolve([1]); } };
    assert.deepStrictEqual(await ThinkingMarker.find(noPrompt), null);
});
