// www/core/llmRuntime/lib/RuntimeInfo.js
//
// The two answers llama.cpp's router gets wrong: the model's real context window, and which models
// exist. /props must never report n_ctx 0 (clients then assume ~4096), and /v1/models must carry
// meta.n_ctx per model. Pure functions over the effective entries.
"use strict";

function effectiveContext(entry) {
    const configured = Number(entry && entry.contextSize);
    // A configured context below 512 is treated as unset: 512 is the shipped minimum, so any
    // smaller value (or 0/NaN) means "not really configured" and the trained context is used.
    if (isFinite(configured) && configured >= 512) return configured;
    const trained = Number(entry && entry.contextLengthTrain);
    return (isFinite(trained) && trained > 0) ? trained : 0;
}

function buildProps(entry, globals) {
    const e = entry || {};
    const g = globals || {};
    return {
        default_generation_settings: { n_ctx: effectiveContext(e) },
        model_path: e.modelPath || "none",
        model_alias: e.id || "",
        total_slots: (g.totalSlots === undefined ? 1 : g.totalSlots),
        build_info: g.buildInfo || "slrcpp"
    };
}

function buildModelsList(entries, loadedIds) {
    const loaded = loadedIds || [];
    const data = [];
    for (const e of (entries || [])) {
        if (!e || !e.id) continue;
        const ctx = effectiveContext(e);
        // The GGUF's own vision metadata misses a paired projector: StartConfig may resolve
        // an mmprojPath onto the entry even when hasVision is false (or drop it for off).
        const hasProjector = typeof e.mmprojPath === "string" && e.mmprojPath.length > 0;
        data.push({
            id: e.id,
            object: "model",
            owned_by: "slrcpp",
            created: e.created || 0,
            // The capacities third-party readers look for, under the generic names the
            // ecosystem already reads (OpenRouter-ish; the pinned engine's own /v1/models
            // carries none of them - checked, so this is additive, not upstream mirroring).
            // All three are the runtime's effective context: it is what requests actually
            // run against, and llama.cpp clamps generation to the context, so "output up to
            // the context" is the honest bound for an engine whose GGUFs disclose no separate
            // output cap. Additive by construction: SLR Translator and the harness read
            // status/architecture/meta, which stay as they are, and a generic client ignores
            // the fields it does not know.
            context_length: ctx,
            context_window: ctx,
            max_output_tokens: ctx,
            status: { value: loaded.indexOf(e.id) === -1 ? "unloaded" : "loaded" },
            architecture: { input_modalities: (e.hasVision || hasProjector) ? ["text", "image"] : ["text"], output_modalities: ["text"] },
            meta: {
                n_ctx: ctx,
                n_ctx_train: e.contextLengthTrain || 0,
                n_params: e.nParams || 0,
                size: e.bytes || 0,
                ftype: e.ftype || "",
                arch: e.arch || ""
            }
        });
    }
    return { object: "list", data: data };
}

module.exports = { effectiveContext, buildProps, buildModelsList };
