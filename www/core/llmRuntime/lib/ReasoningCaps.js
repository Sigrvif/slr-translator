// www/core/llmRuntime/lib/ReasoningCaps.js
//
// What a served model can do about reasoning, and how to ask for reasoning in the shape that model
// accepts - and how to make "do not think" hold. Pure: everything comes from the model's own /props
// document — the capability flags it advertises and the effort values its own template validates
// against - plus the token its template puts in front of a thinking block (ThinkingMarker). Nothing
// here knows a model family; a family name is never consulted.
//
// A level is a request to the model and the model may ignore it. The one switch the model cannot
// ignore is its thinking-start token being barred (the server's logit_bias, false = banned): the
// block can then never open. Every decision below that means "no thinking" adds that bar when the
// token is known.
"use strict";

// The tier a thinking-token budget stands for. The translation engine turns its "Reasoning Effort"
// choice into one of these budgets for the thinking-object and Gemini formats, so this is the
// inverse: a request that arrives as a budget alone is read as asking for that tier. Largest
// first, so the first tier that fits is the highest one the budget covers.
const TIER_BUDGETS = [["max", 65536], ["high", 16384], ["medium", 4096], ["low", 1024], ["minimal", 256]];
// The tiers in their natural order, for mapping a requested level onto what a template accepts.
const TIER_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"];

// The template validator is plain Jinja. Read the literal list it compares the effort variable
// against, and only when the shape is unambiguous; anything else yields null, which the caller treats
// as "supported, accepted values unknown" and covers with its retry.
function parseEfforts(template) {
    if (typeof template !== "string" || !template) return null;
    const guard = /reasoning_effort\s+not\s+in\s*\(([^)]*)\)/.exec(template);
    if (!guard) return null;
    const out = [];
    const parts = guard[1].split(",");
    for (const part of parts) {
        // An empty entry (a trailing comma, or the whitespace around the list) is not a value and
        // carries no information; skip it. Any other entry that has no quoted match cannot be read
        // as a value, so the list is not unambiguous and the whole thing yields null rather than a
        // partial one: a partial list would drop a tier the model actually accepts locally.
        if (!part.trim()) continue;
        const raw = /['"]([^'"]*)['"]/.exec(part);
        if (!raw) return null;
        // A quoted entry that is not a plain value name means the list cannot be read reliably.
        // Yield null for the whole list rather than a partial one, so the caller does not drop a
        // tier the model actually accepts on the strength of a guess.
        if (!/^[a-z_]+$/i.test(raw[1])) return null;
        out.push(raw[1]);
    }
    return out.length ? out : null;
}

// A list of non-empty strings as the server prints it, or null when it is not one.
function stringList(value) {
    if (!Array.isArray(value)) return null;
    const out = [];
    for (let i = 0; i < value.length; i++) {
        if (typeof value[i] !== "string" || value[i] === "") return null;
        out.push(value[i]);
    }
    return out;
}

function fromProps(props) {
    const p = (props && typeof props === "object") ? props : {};
    const caps = (p.chat_template_caps && typeof p.chat_template_caps === "object") ? p.chat_template_caps : {};
    const supportsEffort = caps.supports_reasoning_effort === true;
    // The server's own answer comes first. It renders the template once per level and lists the
    // ones that change the prompt; levels that render alike are aliases and only the highest of
    // them is listed, so this is what the template tells apart, not all it accepts. The rejected
    // list names the levels that make the template raise, and an empty one is a real answer (the
    // server only fills it once it found levels). A build that prints neither is answered from the
    // template text instead.
    const levels = supportsEffort ? stringList(caps.reasoning_effort_levels) : null;
    const rejected = supportsEffort ? stringList(caps.reasoning_effort_rejected) : null;
    const efforts = supportsEffort ? (levels || parseEfforts(p.chat_template)) : null;
    // Qwen-style templates have no effort logic at all: they switch thinking with a
    // chat_template_kwargs.enable_thinking variable instead. A template that reads that
    // variable has a disable switch the runtime can drive - independently of any effort
    // levels. (Measured: a request carrying chat_template_kwargs.enable_thinking flips
    // these templates even under --reasoning off.)
    const enableThinking = typeof p.chat_template === "string" &&
        p.chat_template.indexOf("enable_thinking") !== -1;
    return {
        supportsEffort: supportsEffort,
        supportsPreserve: caps.supports_preserve_reasoning === true,
        efforts: efforts,
        // Levels the template refuses; null when the server does not say.
        rejected: rejected,
        // The template has a level that means "do not think". A template can read the effort and
        // ignore the plain on/off switch altogether, and then this level is the only way to ask it
        // to stop thinking.
        off: efforts !== null && efforts.indexOf("none") !== -1,
        // Whether the runtime can make "no thinking" hold for this model by a channel it
        // drives: the template's own "none" level, the Qwen-style enable_thinking switch,
        // or (added later, withThinkingToken) barring its thinking-start token.
        canDisable: (efforts !== null && efforts.indexOf("none") !== -1) || enableThinking,
        // The token that opens a thinking block in this model (ThinkingMarker), once it is known;
        // barring it is what makes "no thinking" hold whatever the model makes of the level.
        enableThinking: enableThinking,
        thinkingMarker: null,
        thinkingToken: null
    };
}

// The same capabilities with the model's thinking-start token.
function withThinkingToken(caps, found) {
    if (!caps || !found || typeof found.token !== "number") return caps;
    return Object.assign({}, caps, { thinkingMarker: found.marker || null, thinkingToken: found.token,
        canDisable: true });
}

// Whether a thinking block can be barred outright for this model.
function canBar(caps) {
    return !!caps && typeof caps.thinkingToken === "number";
}

// Bar the model's thinking-start token for this request. The server takes logit_bias as an object
// from token id to bias, with false meaning banned (measured on the b12855 build); a key that is
// the token's text is tokenized as plain text there and bans the wrong tokens, so the id is sent.
// Whatever the caller asked for other tokens is kept.
function barThinking(body, caps) {
    const token = caps.thinkingToken;
    if (body.logit_bias && typeof body.logit_bias === "object" && !Array.isArray(body.logit_bias)) {
        const bias = Object.assign({}, body.logit_bias);
        bias[String(token)] = false;
        body.logit_bias = bias;
        return;
    }
    if (Array.isArray(body.logit_bias)) {
        body.logit_bias = body.logit_bias.concat([[token, false]]);
        return;
    }
    const bias = {};
    bias[String(token)] = false;
    body.logit_bias = bias;
}

// Does this request ask for reasoning at all?
function asksForReasoning(body) {
    if (typeof body.reasoning_effort === "string" && body.reasoning_effort !== "" &&
        body.reasoning_effort !== "none") return true;
    if (body.thinking && typeof body.thinking === "object" && body.thinking.type === "enabled") return true;
    if (body.generationConfig && typeof body.generationConfig === "object" &&
        body.generationConfig.thinkingConfig && typeof body.generationConfig.thinkingConfig === "object") return true;
    if (body.chat_template_kwargs && typeof body.chat_template_kwargs === "object" &&
        body.chat_template_kwargs.enable_thinking === true) return true;
    return false;
}

// Does this request explicitly refuse reasoning? A refusal always wins: a caller must never be given
// reasoning it tried to prevent.
function refusesReasoning(body) {
    if (body.reasoning_effort === "none") return true;
    if (body.thinking && typeof body.thinking === "object" && body.thinking.type === "disabled") return true;
    if (body.chat_template_kwargs && typeof body.chat_template_kwargs === "object" &&
        body.chat_template_kwargs.enable_thinking === false) return true;
    return false;
}

// The thinking-token budget a request carries, in tokens; 0 when it carries none. Only the two
// formats that express reasoning as a budget have one: the OpenAI-compatible thinking object and
// Gemini's thinkingConfig.
function budgetOf(body) {
    if (body.thinking && typeof body.thinking === "object" && typeof body.thinking.budget_tokens === "number" &&
        isFinite(body.thinking.budget_tokens) && body.thinking.budget_tokens > 0) {
        return Math.trunc(body.thinking.budget_tokens);
    }
    const gen = body.generationConfig;
    const cfg = gen && typeof gen === "object" ? gen.thinkingConfig : null;
    if (cfg && typeof cfg === "object" && typeof cfg.thinkingBudget === "number" &&
        isFinite(cfg.thinkingBudget) && cfg.thinkingBudget > 0) {
        return Math.trunc(cfg.thinkingBudget);
    }
    return 0;
}

function tierForBudget(budget) {
    for (let i = 0; i < TIER_BUDGETS.length; i++) {
        if (budget >= TIER_BUDGETS[i][1]) return TIER_BUDGETS[i][0];
    }
    return "minimal";
}

// Whether to hand this effort level to the model. Never without advertised support. With the
// server's rejected list the test is exact: a level it does not name either is listed, is an alias
// of a listed one, or is unknown to the template - and an unknown one is what the caller's bounded
// retry recovers from. Without that list (an older build) the distinguished levels are all that is
// known, so anything outside them is dropped; with nothing known at all the level is sent and the
// retry decides.
function acceptsEffort(level, caps) {
    if (caps.supportsEffort !== true) return false;
    if (Array.isArray(caps.rejected)) return caps.rejected.indexOf(level) === -1;
    if (Array.isArray(caps.efforts)) return caps.efforts.indexOf(level) !== -1;
    return true;
}

// The closest level the template actually accepts, for a requested level it refuses: nearest in
// tier order, and when two are equally near, the LOWER one (less thinking is the safer default for
// an effort the model would have spent more on). A level outside the tier order entirely maps to
// the template's lowest listed level - the conservative end. Null when the accepted set is unknown.
function nearestEffort(level, caps) {
    const levels = Array.isArray(caps && caps.efforts) ? caps.efforts : null;
    if (!levels || !levels.length) return null;
    const asked = TIER_ORDER.indexOf(level);
    let best = null;
    let bestDist = Infinity;
    for (const candidate of levels) {
        const ci = TIER_ORDER.indexOf(candidate);
        const dist = (asked === -1 || ci === -1) ? Infinity : Math.abs(ci - asked);
        if (dist < bestDist || (dist === bestDist && best !== null &&
            ci > -1 && TIER_ORDER.indexOf(best) > -1 && ci < TIER_ORDER.indexOf(best))) {
            best = candidate;
            bestDist = dist;
        }
    }
    return best;
}

// Returns { body, changed, droppedEffort }. The body is only ever replaced when something must change;
// otherwise the original object is returned untouched.
function normalizeReasoning(body, caps) {
    const out = { body: body, changed: false, droppedEffort: false };
    if (!body || typeof body !== "object" || Array.isArray(body)) return out;
    const c = caps || {};
    // Puts the request in terms that mean "no thinking": the template's "do not think" level where
    // it has one, and the bar on its thinking-start token where that is known. Either may be
    // missing; the level is only sent when the server lists it, because an effort the template does
    // not know can be refused by the template itself.
    function without(next) {
        let changed = false;
        if (c.off === true && next.reasoning_effort !== "none") {
            next.reasoning_effort = "none";
            changed = true;
        }
        // The Qwen-style switch: the template's own enable_thinking variable, driven to
        // false. Only set when it is not already false - a caller that refused with
        // chat_template_kwargs has done this itself, and rewriting it would count as a
        // change and replace a body that is already in the right shape.
        if (c.enableThinking === true) {
            const kwargs = Object.assign({}, next.chat_template_kwargs || {});
            if (kwargs.enable_thinking !== false) {
                kwargs.enable_thinking = false;
                next.chat_template_kwargs = kwargs;
                changed = true;
            }
        }
        if (canBar(c)) {
            barThinking(next, c);
            changed = true;
        }
        if (changed) {
            out.body = next;
            out.changed = true;
        }
    }
    // A refusal always wins, whether or not the body also asks. A template that steers thinking
    // with the effort ignores the on/off switch, and an effort already in the body would then be
    // the one thing it does read, so the level replaces such an effort.
    if (refusesReasoning(body)) {
        without(Object.assign({}, body));
        return out;
    }
    if (!asksForReasoning(body)) {
        // Nothing is asked. The runtime's own default is "off", and the server's switch for that
        // cannot reach a template that reads only the effort, so under that default a silent
        // request is put in the template's terms instead. A runtime budget of 0 means no thinking
        // whatever the default says.
        if (c.defaultOff === true || c.barThinking === true) without(Object.assign({}, body));
        return out;
    }
    const next = Object.assign({}, body);
    // The one channel every reasoning-capable template reads, and the channel the server honours as a
    // per-request override of its own default.
    const kwargs = Object.assign({}, next.chat_template_kwargs || {});
    kwargs.enable_thinking = true;
    next.chat_template_kwargs = kwargs;
    if (typeof next.reasoning_effort === "string" && next.reasoning_effort !== "") {
        if (!acceptsEffort(next.reasoning_effort, c)) {
            // A level the template refuses is not simply deleted: the closest accepted level is
            // sent instead, so a harness that asks for "medium" on a model that only distinguishes
            // "low"/"high" still gets what the model can do rather than its unasked default. Only
            // when nothing is known about the accepted set is the level dropped - the bounded
            // retry then answers from the template's own error.
            const mapped = nearestEffort(next.reasoning_effort, c);
            if (mapped && mapped !== next.reasoning_effort) {
                next.reasoning_effort = mapped;
                out.mappedEffort = true;
            } else {
                delete next.reasoning_effort;
                out.droppedEffort = true;
            }
        }
    } else {
        // Asked without a level. A template that reads the effort would otherwise run at its own
        // default, however modest the request was, so the tier the budget stands for is sent as
        // the level - when the template takes it.
        const asked = budgetOf(body);
        if (asked > 0) {
            const tier = tierForBudget(asked);
            if (acceptsEffort(tier, c)) next.reasoning_effort = tier;
        }
    }
    // The server can cap thinking itself, in tokens, and does so exactly for the thinking section
    // its parser knows for the template; it ignores the field when the template has none.
    const budget = budgetOf(body);
    if (budget > 0 && typeof next.reasoning_budget_tokens !== "number") next.reasoning_budget_tokens = budget;
    // A runtime budget of 0 means no thinking at all, whatever this request asks. A request that
    // brings its own budget is the exception: it says how much thinking it wants. The bar is the
    // way to do it; only when the thinking-start token is not known does the server's own "end the
    // block the moment it opens" stand in (a model that wants to think just opens the next block).
    if (c.barThinking === true && !(typeof next.reasoning_budget_tokens === "number" && next.reasoning_budget_tokens > 0)) {
        if (canBar(c)) barThinking(next, c);
        else next.reasoning_budget_tokens = 0;
    }
    out.body = next;
    out.changed = true;
    return out;
}

// The same capabilities without the runtime's own defaults (the "off" default and the "no thinking
// at all" budget): for a request path that renders no chat template, where they have nothing to
// complete and a silent body must stay as it was.
function withoutDefaultOff(caps) {
    if (!caps || (caps.defaultOff !== true && caps.barThinking !== true)) return caps;
    const rest = Object.assign({}, caps);
    delete rest.defaultOff;
    delete rest.barThinking;
    return rest;
}

module.exports = { fromProps, withThinkingToken, normalizeReasoning, withoutDefaultOff, asksForReasoning,
    refusesReasoning, parseEfforts, tierForBudget, nearestEffort, TIER_ORDER };
