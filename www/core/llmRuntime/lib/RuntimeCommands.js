// www/core/llmRuntime/lib/RuntimeCommands.js
//
// The console launcher's `set` vocabulary. A pure registry of the runtime options the SLR
// Runtime console can change while it serves: every option knows how to validate a typed
// value, where it is stored in the recorded settings (the per-model profile map when the
// install has one, the legacy top-level keys when it does not), how to read it back for
// display, and how to write it. Nothing here touches a manager or a file - the launcher
// applies the returned settings object and persists it, and StartConfig consumes the same
// keys a start from the editor records.
//
// Every change takes effect on the next start: the running llama-server holds its argv, so
// the console's `restart` command is what applies a change. That is the same model the
// editor uses - options are start-time arguments - just without the editor window.
//
// Runs on the shipped Node 15 engine: no Array.prototype.at/findLast/toSorted, no
// Object.hasOwn, no structuredClone (see dev/check-node15-syntax.js).
"use strict";
const ModelProfiles = require("./ModelProfiles");

// The KV cache types llama-server accepts for --cache-type-k/--cache-type-v. Kept here rather
// than imported from StartConfig for the same reason ModelProfiles keeps its own copy: the
// option vocabulary must validate without loading the runtime. The three lists must agree.
const VALID_KV_TYPES = ["f32", "f16", "bf16", "q8_0", "q5_1", "q5_0", "q4_1", "q4_0", "iq4_nl"];

// A strict whole-number parse: plain decimal digits only. `12.5`, `0x10`, `1e3`, `+5` and
// `-5` all refuse, so a typo can never become a surprising value. Returns the number, or
// null when the text is not a plain non-negative integer.
function parseWhole(value) {
    const text = String(value == null ? "" : value).trim();
    if (!/^[0-9]+$/.test(text)) return null;
    const n = Number(text);
    if (!isFinite(n) || Math.floor(n) !== n) return null;
    return n;
}

// One model id out of a typed name: an exact id (case-insensitive), then the same name
// without its .gguf suffix, then a bare FILE name unique across the folders - a nested model's
// id carries its folder ("Qwen4/model.gguf"), so `set model model.gguf` still resolves when
// only one folder holds that name, and typing the folder path always wins over the guesswork.
// `models` is the servable list as { id, expertCount } summaries. Returns the canonical id,
// or null when nothing (or several) match.
function resolveModelId(models, input) {
    const list = Array.isArray(models) ? models : [];
    const wanted = String(input == null ? "" : input).trim().toLowerCase();
    if (!wanted) return null;
    const stem = wanted.replace(/\.gguf$/i, "");
    for (let i = 0; i < list.length; i++) {
        const id = String(list[i].id || "").toLowerCase();
        if (id === wanted || id.replace(/\.gguf$/i, "") === stem) return list[i].id;
    }
    let hit = null;
    for (let i = 0; i < list.length; i++) {
        const base = String(list[i].id || "").toLowerCase().split("/").pop();
        if (base === wanted || base.replace(/\.gguf$/i, "") === stem) {
            if (hit !== null) return null;
            hit = list[i].id;
        }
    }
    return hit;
}

// The install has per-model profiles only when the recorded settings carry an actual map.
// A pre-profiles recording has no map, and creating one here would switch StartConfig to the
// profile path for every entry - the stored top-level settings would stop being read - so
// the legacy keys are used instead, and profile-only options refuse.
function useProfiles(settings) {
    return !!settings && typeof settings.profiles === "object" &&
        settings.profiles !== null && !Array.isArray(settings.profiles);
}

function hasKey(obj, key) { return Object.prototype.hasOwnProperty.call(obj, key); }

// A copy of the settings without one top-level key (the legacy "clear").
function withoutKey(settings, key) {
    const out = Object.assign({}, settings);
    delete out[key];
    return out;
}

// A copy of the per-model profile map with one model's patch folded in (ModelProfiles
// setProfile clones every entry), then undefined-valued keys pruned: a "clear" arrives as
// undefined and must vanish rather than shadow a resolved default.
function writeProfile(settings, targetId, patch) {
    const nextProfiles = ModelProfiles.setProfile(settings.profiles, targetId, patch);
    const pruned = {};
    const stored = hasKey(nextProfiles, targetId) ? nextProfiles[targetId] : {};
    for (const key of Object.keys(stored)) {
        if (stored[key] !== undefined) pruned[key] = stored[key];
    }
    nextProfiles[targetId] = pruned;
    return Object.assign({}, settings, { profiles: nextProfiles });
}

function readStoredProfile(settings, targetId) {
    return ModelProfiles.resolveProfile(settings.profiles, targetId);
}

// The resolved view of one model's settings - through the profile defaults when the install
// has the map, through the legacy top-level keys when it does not. What a start would apply.
function effectiveModelSettings(settings, targetId) {
    if (useProfiles(settings)) return readStoredProfile(settings, targetId);
    const s = settings || {};
    return {
        contextLength: s.contextLength,
        kvTypeK: VALID_KV_TYPES.indexOf(s.kvType) === -1 ? "q8_0" : s.kvType,
        kvTypeV: VALID_KV_TYPES.indexOf(s.kvType) === -1 ? "q8_0" : s.kvType,
        gpuLayers: s.gpuLayers === undefined ? "auto" : s.gpuLayers,
        moeCacheMib: s.moeCacheMib,
        expertCount: s.expertCount
    };
}

function normalizeKvOffload(value) {
    if (value === "off" || value === false) return "off";
    if (value === "on" || value === true) return "on";
    return "auto";
}

function normalizeOnOff(value) {
    // The word "off" and the checkbox-era false both mean off; everything else is on.
    return value === false || value === "off" ? "off" : "on";
}

function normalizeLazy(value) {
    return value === "on" || value === "off" ? value : "auto";
}

function normalizeBackend(value) {
    return value === "cpu" || value === "cuda" || value === "rocm" || value === "vulkan" ? value : "auto";
}

// A word-match helper for the enum options: accepts the option's own words, case-insensitively.
function word(value, choices) {
    const text = String(value == null ? "" : value).trim().toLowerCase();
    return choices.indexOf(text) === -1 ? null : text;
}

// One integer spec: a plain number in [min, ∞), or a clear word that means "unset".
function intSpec(input, clearWord, min, what) {
    const text = String(input == null ? "" : input).trim().toLowerCase();
    if (clearWord && text === clearWord) return { value: undefined };
    const n = parseWhole(text);
    if (n === null) {
        return { error: what + " needs a whole number of " + min + " or more" +
            (clearWord ? ', or "' + clearWord + '" to clear it' : "") +
            ' (got "' + String(input == null ? "" : input).trim() + '").' };
    }
    if (n < min) {
        return { error: what + " needs a whole number of " + min + " or more (got " + n + ")." };
    }
    return { value: n };
}

// The option registry. Each spec:
//   label    - the name shown in messages
//   scope    - "model" (per model) or "card" (server-wide)
//   parse(input, ctx)  - typed value -> { value } or { error }; `value` undefined means clear
//   raw(settings, targetId)      - the stored value (or undefined)
//   show(value)        - the display form of a stored or parsed value
//   write(settings, targetId, value) - a new settings object with the value applied
// ctx carries { targetId, models } (models as { id, expertCount } summaries).
const SPECS = {
    "context": {
        label: "Context length", scope: "model",
        parse: function (input) { return intSpec(input, "auto", 512, "Context length"); },
        raw: function (settings, targetId) { return effectiveModelSettings(settings, targetId).contextLength; },
        show: function (value) { return value ? value + " tokens" : "the model's own default"; },
        write: function (settings, targetId, value) {
            if (useProfiles(settings)) return writeProfile(settings, targetId, { contextLength: value });
            return value === undefined ? withoutKey(settings, "contextLength")
                : Object.assign({}, settings, { contextLength: value });
        }
    },
    "kv": {
        label: "KV cache type", scope: "model",
        parse: function (input) {
            const text = String(input == null ? "" : input).trim().toLowerCase();
            if (VALID_KV_TYPES.indexOf(text) === -1) {
                return { error: "KV cache type must be one of " + VALID_KV_TYPES.join(", ") +
                    ' (got "' + String(input == null ? "" : input).trim() + '").' };
            }
            return { value: text };
        },
        raw: function (settings, targetId) {
            const m = effectiveModelSettings(settings, targetId);
            return m.kvTypeK === m.kvTypeV ? m.kvTypeK : m.kvTypeK + "/" + m.kvTypeV;
        },
        show: function (value) {
            const text = String(value == null ? "" : value);
            return text.indexOf("/") !== -1 ? text.split("/")[0] + " (K) / " + text.split("/")[1] + " (V)"
                : text + " (K and V)";
        },
        write: function (settings, targetId, value) {
            if (useProfiles(settings)) {
                return writeProfile(settings, targetId, { kvTypeK: value, kvTypeV: value });
            }
            return Object.assign({}, settings, { kvType: value });
        }
    },
    "gpu-layers": {
        label: "GPU layers", scope: "model",
        parse: function (input) { return intSpec(input, "auto", 0, "GPU layers"); },
        raw: function (settings, targetId) { return effectiveModelSettings(settings, targetId).gpuLayers; },
        show: function (value) {
            if (value === undefined || value === null || value === "" || value === "auto") return "auto (the fit decides)";
            return value + " layers";
        },
        write: function (settings, targetId, value) {
            if (useProfiles(settings)) return writeProfile(settings, targetId, { gpuLayers: value });
            return value === undefined ? withoutKey(settings, "gpuLayers")
                : Object.assign({}, settings, { gpuLayers: value });
        }
    },
    "moe-cache": {
        label: "MoE GPU cache", scope: "model",
        parse: function (input) {
            const text = String(input == null ? "" : input).trim().toLowerCase();
            if (text === "off") return { value: undefined };
            const n = parseWhole(text);
            if (n === null) {
                return { error: 'MoE GPU cache needs a whole MiB size, or "off" to disable it (got "' +
                    String(input == null ? "" : input).trim() + '").' };
            }
            if (n < 1) return { error: 'MoE GPU cache needs a size above zero; "off" disables it.' };
            return { value: n };
        },
        raw: function (settings, targetId) { return effectiveModelSettings(settings, targetId).moeCacheMib; },
        show: function (value) { return value ? value + " MiB" : "off"; },
        write: function (settings, targetId, value) {
            if (!useProfiles(settings)) return null; // refused before write (see applyOption)
            return writeProfile(settings, targetId, { moeCacheMib: value });
        }
    },
    "experts": {
        label: "Experts used per token", scope: "model",
        parse: function (input, ctx) {
            const result = intSpec(input, "auto", 1, "Experts used per token");
            if (result.error) return result;
            const n = result.value;
            const models = (ctx && Array.isArray(ctx.models)) ? ctx.models : [];
            for (let i = 0; i < models.length; i++) {
                if (models[i].id === (ctx && ctx.targetId) && models[i].expertCount > 0 && n > models[i].expertCount) {
                    return { error: "This model has only " + models[i].expertCount + " experts, so " + n + " cannot be used." };
                }
            }
            return result;
        },
        raw: function (settings, targetId) { return effectiveModelSettings(settings, targetId).expertCount; },
        show: function (value) { return value ? value + " experts" : "the model's default"; },
        write: function (settings, targetId, value) {
            if (useProfiles(settings)) return writeProfile(settings, targetId, { expertCount: value });
            return value === undefined ? withoutKey(settings, "expertCount")
                : Object.assign({}, settings, { expertCount: value });
        }
    },
    "model": {
        label: "Model to serve", scope: "card",
        parse: function (input, ctx) {
            const models = (ctx && Array.isArray(ctx.models)) ? ctx.models : [];
            const id = resolveModelId(models, input);
            if (id) return { value: id };
            if (!models.length) return { error: "The model folder has no servable GGUF files, so no model can be selected." };
            const names = [];
            for (let i = 0; i < models.length && names.length < 6; i++) names.push(models[i].id);
            const more = models.length > names.length ? " (and " + (models.length - names.length) + " more)" : "";
            return { error: 'No model named "' + String(input == null ? "" : input).trim() +
                '" is in the model folder. Available: ' + names.join(", ") + more + "." };
        },
        raw: function (settings) { return settings ? settings.modelId : undefined; },
        show: function (value) { return value ? value : "(the first available model)"; },
        write: function (settings, targetId, value) { return Object.assign({}, settings, { modelId: value }); }
    },
    "kv-offload": {
        label: "KV cache placement", scope: "card",
        parse: function (input) {
            const w = word(input, ["auto", "on", "off"]);
            return w ? { value: w }
                : { error: 'KV cache placement must be "auto", "on" (VRAM) or "off" (system RAM), not "' +
                    String(input == null ? "" : input).trim() + '".' };
        },
        raw: function (settings) { return normalizeKvOffload(settings ? settings.kvOffload : undefined); },
        show: function (value) { return normalizeKvOffload(value); },
        write: function (settings, targetId, value) {
            return Object.assign({}, settings, { kvOffload: value });
        }
    },
    "lazy": {
        label: "Cold storage streaming", scope: "card",
        parse: function (input) {
            const w = word(input, ["auto", "on", "off"]);
            return w ? { value: w }
                : { error: 'Cold storage streaming must be "auto", "on" or "off", not "' +
                    String(input == null ? "" : input).trim() + '".' };
        },
        raw: function (settings) { return normalizeLazy(settings ? settings.lazyMode : undefined); },
        show: function (value) { return normalizeLazy(value); },
        write: function (settings, targetId, value) {
            return Object.assign({}, settings, { lazyMode: value });
        }
    },
    "moe-cache-min": {
        label: "MoE cache minimum", scope: "card",
        parse: function (input) { return intSpec(input, "default", 0, "MoE cache minimum"); },
        raw: function (settings) {
            const n = settings ? settings.moeCacheMinMib : undefined;
            return typeof n === "number" && n >= 0 ? n : undefined;
        },
        show: function (value) {
            if (value === undefined || value === null) return "the shipped default (256 MiB)";
            return value === 0 ? "none (the KV cache may take all the room)" : value + " MiB";
        },
        write: function (settings, targetId, value) {
            return value === undefined ? withoutKey(settings, "moeCacheMinMib")
                : Object.assign({}, settings, { moeCacheMinMib: value });
        }
    },
    "squeezed-kv": {
        label: "Squeezed KV placement", scope: "card",
        parse: function (input) {
            const w = word(input, ["on", "off"]);
            return w ? { value: w }
                : { error: 'Squeezed KV placement must be "on" or "off", not "' +
                    String(input == null ? "" : input).trim() + '".' };
        },
        raw: function (settings) { return normalizeOnOff(settings ? settings.moeSqueezedKv : undefined); },
        show: function (value) { return normalizeOnOff(value); },
        write: function (settings, targetId, value) {
            return Object.assign({}, settings, { moeSqueezedKv: value === "on" });
        }
    },
    "threads": {
        label: "CPU threads", scope: "card",
        parse: function (input) { return intSpec(input, "auto", 1, "CPU threads"); },
        raw: function (settings) {
            const n = settings ? settings.threads : undefined;
            return typeof n === "number" && n > 0 ? n : undefined;
        },
        show: function (value) { return value === undefined || value === null ? "auto (all cores)" : value + " threads"; },
        write: function (settings, targetId, value) {
            return value === undefined ? withoutKey(settings, "threads")
                : Object.assign({}, settings, { threads: value });
        }
    },
    "fit-margin": {
        label: "VRAM fit margin", scope: "card",
        parse: function (input) { return intSpec(input, "default", 0, "VRAM fit margin"); },
        raw: function (settings) {
            const n = settings ? settings.fitTarget : undefined;
            return typeof n === "number" && n >= 0 ? n : undefined;
        },
        show: function (value) {
            return value === undefined || value === null ? "the shipped default" : value + " MiB";
        },
        write: function (settings, targetId, value) {
            return value === undefined ? withoutKey(settings, "fitTarget")
                : Object.assign({}, settings, { fitTarget: value });
        }
    },
    "backend": {
        label: "GPU backend", scope: "card",
        parse: function (input) {
            const w = word(input, ["auto", "cpu", "cuda", "rocm", "vulkan"]);
            return w ? { value: w }
                : { error: 'GPU backend must be one of auto, cpu, cuda, rocm, vulkan (got "' +
                    String(input == null ? "" : input).trim() + '").' };
        },
        raw: function (settings) { return normalizeBackend(settings ? settings.backend : undefined); },
        show: function (value) { return normalizeBackend(value); },
        write: function (settings, targetId, value) {
            return Object.assign({}, settings, { backend: value });
        }
    }
};

// Apply one typed option change to the recorded settings. Returns
//   { ok: true, settings, message }         - changed (settings is the new object to keep)
//   { ok: true, unchanged: true, message }  - already that value (settings is the input)
//   { ok: false, error }                    - refused; nothing was touched
// The input settings object is never mutated, and a refused change returns it untouched.
function applyOption(settings, option, value, ctx) {
    const spec = hasKey(SPECS, option) ? SPECS[option] : null;
    if (!spec) {
        return { ok: false, error: 'Unknown option "' + String(option == null ? "" : option) +
            '". Type help for the option list.' };
    }
    if (option === "moe-cache" && !useProfiles(settings)) {
        return { ok: false, error: "The MoE GPU cache is a per-model setting, and this install has never saved " +
            "per-model settings. Start the runtime once from SLR Translator to create them, then set it here." };
    }
    const targetId = ctx && ctx.targetId ? ctx.targetId : null;
    const parsed = spec.parse(value, ctx || {});
    if (parsed.error) return { ok: false, error: parsed.error };
    const before = spec.raw(settings, targetId);
    const after = spec.show(parsed.value);
    const where = spec.scope === "model" && targetId ? " for " + targetId : "";
    if (spec.show(before) === after) {
        return { ok: true, unchanged: true, settings: settings,
            message: spec.label + where + " is already " + after + "." };
    }
    const next = spec.write(settings, targetId, parsed.value);
    if (!next) return { ok: false, error: spec.label + " cannot be applied." };
    return { ok: true, settings: next,
        message: spec.label + where + ": " + after + " (was " + spec.show(before) + "). Restart to apply." };
}

// The saved options as the console's `settings` command shows them. The per-model block
// describes the model a start would serve (targetId as StartConfig resolves it); the card
// block describes the server-wide settings. Values read the same keys a start reads.
function describeSettings(settings, targetId) {
    const s = settings || {};
    const line = function (label, value) { return "  " + label + ": " + value; };
    const lines = ["Saved runtime options (a start applies these; restart to apply a change):"];
    lines.push(line("model", s.modelId ? s.modelId : "(the first available model)"));
    if (targetId) {
        const m = effectiveModelSettings(s, targetId);
        lines.push("Per model - " + targetId + ":");
        lines.push(line("context", SPECS["context"].show(m.contextLength)));
        lines.push(line("kv cache", SPECS["kv"].show(SPECS["kv"].raw(s, targetId))));
        lines.push(line("gpu layers", SPECS["gpu-layers"].show(m.gpuLayers)));
        if (useProfiles(s)) lines.push(line("moe cache", SPECS["moe-cache"].show(m.moeCacheMib)));
        lines.push(line("experts", SPECS["experts"].show(m.expertCount)));
    }
    lines.push("Card and server:");
    lines.push(line("kv placement", SPECS["kv-offload"].show(SPECS["kv-offload"].raw(s))));
    lines.push(line("cold storage streaming", SPECS["lazy"].show(SPECS["lazy"].raw(s))));
    lines.push(line("moe cache minimum", SPECS["moe-cache-min"].show(SPECS["moe-cache-min"].raw(s))));
    lines.push(line("squeezed kv", SPECS["squeezed-kv"].show(SPECS["squeezed-kv"].raw(s))));
    lines.push(line("threads", SPECS["threads"].show(SPECS["threads"].raw(s))));
    lines.push(line("fit margin", SPECS["fit-margin"].show(SPECS["fit-margin"].raw(s))));
    lines.push(line("backend", SPECS["backend"].show(SPECS["backend"].raw(s))));
    return lines.join("\n");
}

// The `set` option list for the console's help text.
const OPTION_HELP = [
    "Options for set (context, kv, gpu-layers, moe-cache and experts are per model;",
    "the rest apply to the server):",
    "  set context <tokens | auto>          context length, 512 or more (auto = the model's own)",
    "  set kv <" + VALID_KV_TYPES.join("|") + ">",
    "                                       the KV cache type, applied to K and V",
    "  set gpu-layers <count | auto>        layers kept on the GPU (auto = the fit decides)",
    "  set moe-cache <MiB | off>            GPU cache for the CPU-kept MoE experts",
    "  set experts <count | auto>           experts used per token (MoE models)",
    "  set model <file.gguf>                the model to serve",
    "  set kv-offload <auto|on|off>         where the KV cache lives (on = VRAM, off = RAM)",
    "  set lazy <auto|on|off>               cold per-layer embeddings (the Qwen4 engram) streaming",
    "  set moe-cache-min <MiB | default>    the automatic fit's MoE cache floor (0 = none)",
    "  set squeezed-kv <on|off>             prefer the KV cache when the placement is squeezed",
    "  set threads <count | auto>           CPU threads",
    "  set fit-margin <MiB | default>       VRAM headroom the automatic fit leaves",
    "  set backend <auto|cpu|cuda|rocm|vulkan>",
    "                                       the GPU backend to use"
];

module.exports = {
    VALID_KV_TYPES,
    parseWhole,
    resolveModelId,
    applyOption,
    describeSettings,
    OPTION_HELP,
    // Exposed for the tests' benefit; callers go through applyOption.
    SPECS
};
