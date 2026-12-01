// www/core/llmRuntime/lib/ThinkingMarker.js
//
// The token a model's chat template puts in front of a thinking block, so that thinking can be
// barred instead of only asked against. A template can be told "do not think" (ReasoningCaps sends
// its level) and the model may still open a thinking block; a token that is barred cannot be
// produced at all. The marker is found the way the engine's own parser analysis finds it: the
// server renders the same conversation twice, once with and once without the assistant's
// reasoning, and the marker right in front of the reasoning text is the one the model emits to
// start thinking. It is kept only when the rendering without reasoning does not contain it - a
// marker a plain answer carries too (a template that closes an empty thinking block in every
// turn) says nothing - and only when it is a single token, since barring one piece of a tokenized
// word would bar that piece everywhere.
"use strict";

const PLACEHOLDER = "Reasoning content";
// A template marker: a control token such as <|content_thinking|>, or a plain word-like tag.
const MARKER = "(<\\|[^|<>]*\\|>|<[A-Za-z_][A-Za-z0-9_]*>)";
const USER = { role: "user", content: "User message" };
const ASSISTANT = { role: "assistant", content: "Assistant message" };

// The marker that ends right before `text`, whitespace allowed in between.
function markerBefore(text) {
    const m = new RegExp(MARKER + "[ \\t\\r\\n]*$").exec(text);
    return m ? m[1] : null;
}

// The two renderings of one conversation: without and with the assistant's reasoning. Returns the
// thinking marker or null.
function fromRendered(without, withReasoning) {
    if (typeof without !== "string" || typeof withReasoning !== "string") return null;
    const at = withReasoning.indexOf(PLACEHOLDER);
    // The reasoning text must be what the second rendering adds.
    if (at === -1 || without.indexOf(PLACEHOLDER) !== -1) return null;
    const marker = markerBefore(withReasoning.slice(0, at));
    if (!marker) return null;
    // It opens a block: something has to follow the reasoning text.
    if (!withReasoning.slice(at + PLACEHOLDER.length).trim()) return null;
    // A plain answer must not carry the marker.
    if (without.indexOf(marker) !== -1) return null;
    return marker;
}

// Asks the server for the two renderings and for the marker's tokens. `client` is the child's own
// RouterClient. Resolves to { marker, token } for a single-token marker, else to null: never
// rejects, because nothing here may fail or delay a load.
function find(client) {
    if (!client || typeof client.applyTemplate !== "function" || typeof client.tokenize !== "function") {
        return Promise.resolve(null);
    }
    const base = { messages: [USER, ASSISTANT], add_generation_prompt: false,
        chat_template_kwargs: { enable_thinking: true } };
    const withReasoning = Object.assign({}, base, { messages: [USER, Object.assign({}, ASSISTANT,
        { reasoning_content: PLACEHOLDER })] });
    let marker = null;
    return Promise.resolve()
        .then(function () { return client.applyTemplate(base); })
        .then(function (a) { return client.applyTemplate(withReasoning).then(function (b) { return [a, b]; }); })
        .then(function (pair) {
            marker = fromRendered(pair[0] && pair[0].prompt, pair[1] && pair[1].prompt);
            return marker ? client.tokenize(marker) : null;
        })
        .then(function (tokens) {
            if (!marker || !Array.isArray(tokens) || tokens.length !== 1 || typeof tokens[0] !== "number") return null;
            return { marker: marker, token: tokens[0] };
        }, function () { return null; });
}

module.exports = { fromRendered, find, PLACEHOLDER };
