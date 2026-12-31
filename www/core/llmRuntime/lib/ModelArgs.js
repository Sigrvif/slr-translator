// www/core/llmRuntime/lib/ModelArgs.js
//
// One model's resolved settings as the argument list of its own llama-server child. Every
// load-time setting is a real CLI argument here: llama.cpp's router ignores these keys in a model
// preset section (measured), which is why this replaces the preset entirely.
"use strict";

// (push now lives inside buildModelArgs so the capability filter can gate it.)

function buildModelArgs(entry, globals, capabilities) {
    const model = entry || {};
    const g = globals || {};
    // The active payload's flag set (see lib/Capabilities.js). Null, absent, or a set without
    // a flags array filters nothing - the full argv is emitted, which is the behaviour for a
    // payload that knows every flag. A stored setting whose flag the build lacks stays stored:
    // only the argument is dropped, so switching runtime lines never loses the user's values.
    const allowed = capabilities && Array.isArray(capabilities.flags) ? capabilities.flags : null;
    function known(flag) { return !allowed || allowed.indexOf(flag) !== -1; }
    function push(args, flag, value) {
        if (!known(flag)) return;
        if (value === undefined || value === null || value === "") return;
        args.push(flag);
        if (value !== true) args.push(String(value));
    }
    const args = [];
    push(args, "-m", model.modelPath);
    push(args, "--alias", model.id);
    // Extra GGUF shards loaded beside the model file (llama.cpp --shard; --ple is its alias).
    // This is how a cold per-layer-embeddings tensor - the Qwen4 engram - is served from any
    // drive without renaming files in the models folder. StartConfig validated the paths
    // (strictly for the served model), so a comma-separated list is passed through verbatim.
    push(args, "--shard", model.extraShards);
    // LoRA adapters applied on top of the base model at load. StartConfig split the stored
    // list by form: plain paths ride --lora, "path:scale" pairs ride --lora-scaled, each
    // flag present only when its list is non-empty.
    push(args, "--lora", model.loraPlain);
    push(args, "--lora-scaled", model.loraScaledList);
    push(args, "--host", g.host || "127.0.0.1");
    push(args, "--port", g.port);
    // The device the backend selection resolved (e.g. "Vulkan0"). Omitted when none was
    // selected, which is the CPU path; llama.cpp then uses its own default placement.
    push(args, "--device", g.device);
    // The margin fit leaves free on the device. Only meaningful on the GPU path; on the CPU
    // path the flag does nothing, so it is omitted exactly as --device is.
    if (g.device) push(args, "--fit-target", model.fitTarget);
    // How far the loader's own fit may lower the context when it makes room (llama.cpp's
    // --fit-ctx; it bites where the fit adjusts sizes, e.g. a MoE cache sized from free VRAM).
    // Omitted when unset, keeping llama.cpp's 4096 default.
    push(args, "--fit-ctx", g.fitCtxMin);
    // Whether fit may raise the physical batch of MoE models into leftover device memory
    // (--fit-ubatch on|off). Only the engine's real boolean values are forwarded.
    if (g.fitUbatch === true || g.fitUbatch === false) {
        push(args, "--fit-ubatch", g.fitUbatch ? "on" : "off");
    }
    // Where CPU weights are stored on Vulkan iGPUs whose host buffer shares the GTT pool
    // with the device (--cpu-host-buffer auto|on).
    if (g.cpuHostBuffer === "auto" || g.cpuHostBuffer === "on") {
        push(args, "--cpu-host-buffer", g.cpuHostBuffer);
    }
    const always = ["--jinja", "--offline", "--metrics", "--no-webui"];
    for (const flag of always) if (known(flag)) args.push(flag);
    // The server-level reasoning default (--reasoning off/auto/on). A default, not a lock: a
    // request that carries chat_template_kwargs.enable_thinking true still thinks even with
    // --reasoning off. The globals always carry a validated value; nothing emits the flag bare.
    push(args, "--reasoning", g.reasoning);
    // The server's effort default (--reasoning-effort) for a template that reads the effort, and
    // its thinking budget in tokens (--reasoning-budget, a cap on each thinking block). The resting
    // values emit nothing: "default" is the template's own level, and -1 is the server's own
    // unrestricted thinking. So does an effort of "none", which the front door sends per request
    // together with the bar on the thinking-start token, and so does a budget of 0 ("no thinking at
    // all"), which the front door enforces the same way: the server's own --reasoning-budget 0 only
    // ends a block the moment it opens, and the model opens the next one.
    if (g.reasoningEffort && g.reasoningEffort !== "default" && g.reasoningEffort !== "none") {
        push(args, "--reasoning-effort", g.reasoningEffort);
    }
    if (typeof g.reasoningBudget === "number" && isFinite(g.reasoningBudget) && g.reasoningBudget >= 1) {
        push(args, "--reasoning-budget", g.reasoningBudget);
    }
    push(args, "--flash-attn", g.flashAttn);
    push(args, "-c", model.contextSize);
    push(args, "-ngl", model.gpuLayers);
    // llama.cpp reports how many layers it actually put on the GPU ("offloaded N/M layers") and
    // the per-buffer placement only at debug verbosity. The status card's Offload/Draft offload
    // lines are parsed from exactly those lines, and they are the only way to VERIFY a placement
    // choice worked - measured in GiB, not trust. That holds for a manual layer count just as
    // much as for auto (a user who forces -ngl 32 needs to see where the weights actually went),
    // so the report is always requested. The extra lines are load-time only and live in the
    // child's in-memory log buffer.
    push(args, "--verbosity", 4);
    push(args, "--cache-type-k", model.kvTypeK);
    push(args, "--cache-type-v", model.kvTypeV);
    // Resident KV window for the sparse-attention layers of Qwen4 QSA models (--kv-resident).
    if (Number.isInteger(model.kvResident) && model.kvResident > 0) {
        push(args, "--kv-resident", model.kvResident);
    }
    if (Number.isInteger(model.batchSize) && model.batchSize > 0) push(args, "--batch-size", model.batchSize);
    if (Number.isInteger(model.ubatchSize) && model.ubatchSize > 0) push(args, "--ubatch-size", model.ubatchSize);
    push(args, "--load-mode", model.loadMode);
    // The lazy mode for the cold per-layer embeddings (see Offload.lazyExcludedBytes): a
    // server-level setting every child receives. "auto" is llama.cpp's own default, named
    // explicitly so a start always runs with the mode the options card shows.
    push(args, "--lazy-mode", g.lazyMode);
    push(args, "--chat-template-file", model.chatTemplatePath);
    push(args, "--mmproj", model.mmprojPath);
    // The vision projector's own placement: it follows --device by default, and the fork's
    // --no-mmproj-offload keeps a large projector off a card that needs the room. Emitted only
    // for a model that actually carries a projector, and only for the explicit opt-out -
    // "on" is the flag's own default and needs no argument.
    if (model.mmprojPath && model.mmprojOffload === false && known("--no-mmproj-offload")) args.push("--no-mmproj-offload");
    // Vision projector placement override (b13656 --mmproj-device); only for a model that
    // actually carries a projector, like the offload opt-out above.
    if (model.mmprojPath && known("--mmproj-device")) push(args, "--mmproj-device", model.mmprojDevice);
    // Vision image encoding batch size (tokens per encode batch).
    if (model.mmprojPath && Number.isInteger(model.mtmdBatchMaxTokens) && model.mtmdBatchMaxTokens > 0 &&
        known("--mtmd-batch-max-tokens")) {
        push(args, "--mtmd-batch-max-tokens", model.mtmdBatchMaxTokens);
    }
    // Per-model grammar file (GBNF): constrains EVERY completion this child serves - the
    // engine's own per-request settings cannot override it, which the option's description
    // warns about.
    push(args, "--grammar-file", model.grammarFile);
    // Control vectors applied on top of the base model (comma-separated GGUF files).
    push(args, "--control-vector", model.controlVector);
    // Draft thread tuning (the DFlash2/n-gram draft runs inside this child's process):
    // priority -1..3 and the polling switch, exactly like the target's --prio/--poll above.
    if (model.draftPath && known("--spec-draft-prio")) push(args, "--spec-draft-prio", model.specDraftPrio);
    if (model.draftPath && known("--spec-draft-poll")) push(args, "--spec-draft-poll", model.specDraftPoll);
    // Per-image token caps for dynamic-resolution vision models. Only a real positive size is
    // sent; anything else reads the model's own default.
    if (Number.isInteger(model.imageMinTokens) && model.imageMinTokens > 0) push(args, "--image-min-tokens", model.imageMinTokens);
    if (Number.isInteger(model.imageMaxTokens) && model.imageMaxTokens > 0) push(args, "--image-max-tokens", model.imageMaxTokens);
    // The speculative-decoding type. Detection stamps a draft-... type (a paired draft file, or
    // an embedded MTP head); a profile can force one of the fork's n-gram families instead,
    // which draft from the context itself and need no draft file - every draft argument below
    // is then absent, and the family's own tuners are emitted in its place.
    const ngramFamily = typeof model.specType === "string" && model.specType.indexOf("ngram-") === 0
        ? model.specType : null;
    push(args, "--spec-draft-n-max", model.specDraftNMax);
    push(args, "--spec-draft-n-min", model.specDraftNMin);
    // DFlash2 adaptive draft length for a paired draft model (not for an n-gram family or
    // an embedded MTP head, which has no separate draft file).
    if (!ngramFamily && model.draftPath && model.specDraftAdaptive === true && known("--spec-draft-adaptive")) {
        args.push("--spec-draft-adaptive");
    }
    if (ngramFamily) {
        push(args, "--spec-type", model.specType);
        if (ngramFamily === "ngram-simple" || ngramFamily === "ngram-map-k" || ngramFamily === "ngram-map-k4v") {
            // The flags drop the "ngram-" prefix: --spec-ngram-simple-size-m, not
            // --spec-ngram-ngram-simple-size-m.
            const fam = ngramFamily.slice("ngram-".length);
            push(args, "--spec-ngram-" + fam + "-size-m", model.ngramSizeM);
            push(args, "--spec-ngram-" + fam + "-size-n", model.ngramSizeN);
            push(args, "--spec-ngram-" + fam + "-min-hits", model.ngramMinHits);
        } else if (ngramFamily === "ngram-mod") {
            push(args, "--spec-ngram-mod-n-min", model.ngramModMin);
            push(args, "--spec-ngram-mod-n-max", model.ngramModMax);
            push(args, "--spec-ngram-mod-n-match", model.ngramModMatch);
        } else if (ngramFamily === "ngram-cache") {
            push(args, "--lookup-cache-static", model.ngramLookupStatic);
            push(args, "--lookup-cache-dynamic", model.ngramLookupDynamic);
        }
        if (typeof model.specDraftPMin === "number") push(args, "--spec-draft-p-min", model.specDraftPMin);
    } else {
        push(args, "--model-draft", model.draftPath);
        // One draft KV type covers both sides: the draft's cache is small, and a single choice keeps the
        // control honest about how little it is worth.
        push(args, "--spec-draft-type-k", model.draftKvType);
        push(args, "--spec-draft-type-v", model.draftKvType);
        push(args, "--spec-type", model.specType);
        if (typeof model.specDraftPMin === "number") push(args, "--spec-draft-p-min", model.specDraftPMin);
        // Draft-model offload. A draft is a second model inside this child, so its placement needs
        // its own flags; the app emitted none before, leaving it entirely to llama.cpp's default.
        // Gated on the pairing, exactly as the draft's other spec args are: without a draft the
        // engine rejects them. The broad MoE switch drops the finer layer count, mirroring
        // --cpu-moe/--n-cpu-moe (Offload.resolveMoEExclusivity resolves the tuned entry the same way).
        if (model.draftPath) {
            push(args, "--spec-draft-ngl", model.draftGpuLayers);
            if (model.draftCpuMoe === true && known("--spec-draft-cpu-moe")) {
                args.push("--spec-draft-cpu-moe");
            } else {
                push(args, "--spec-draft-n-cpu-moe", model.draftCpuMoeLayers);
            }
            // The draft context's own physical batch. Upstream's default (flag value 0) mirrors the
            // target's --ubatch-size; a smaller value trims the draft's VRAM footprint when it
            // competes with the target for a full card. Like the MoE cache, only a positive size is
            // ever sent - 0 is the upstream default, not a value worth an argument.
            if (Number.isInteger(model.draftUbatchSize) && model.draftUbatchSize > 0) {
                push(args, "--spec-draft-n-ubatch", model.draftUbatchSize);
            }
        }
    }
    if (model.cpuMoe === true && known("--cpu-moe")) args.push("--cpu-moe");
    push(args, "--n-cpu-moe", model.cpuMoeLayers);
    // A VRAM-side cache for the experts kept on the CPU (see --cpu-moe/--n-cpu-moe). Gated on
    // the model actually having experts, because llama.cpp refuses the start otherwise
    // (measured on b12110: "failed to initialize the context: MoE cache requires a MoE model"
    // kills a dense model's server before it listens) - the option is always visible in the
    // panel, so a dense model must silently ignore a stored value exactly like the MoE switches.
    // Upstream's default is 0 = disabled, so only a real positive size is ever sent.
    if (model.expertCount > 0 &&
        (model.moeCacheMib === "auto" || (Number.isInteger(model.moeCacheMib) && model.moeCacheMib > 0))) {
        // "auto" (b13656) sizes the cache from the free VRAM after the fit; a number is sent as-is.
        push(args, "--moe-cache-mib", model.moeCacheMib);
    }
    // The share of MoE-cache misses the CPU computes from its own experts instead of uploading
    // them to the GPU once the cache is full (llama.cpp --moe-cache-cpu-share, 0 to 1). The
    // fork's default is 0, so only a real share is sent.
    if (typeof g.moeCacheCpuShare === "number" && isFinite(g.moeCacheCpuShare) && g.moeCacheCpuShare > 0) {
        push(args, "--moe-cache-cpu-share", g.moeCacheCpuShare);
    }
    // The dense-model counterpart of --n-cpu-moe: the dense FFN weights of the first N layers
    // stay in system RAM. Only a real count is sent; llama.cpp's default is none.
    if (Number.isInteger(model.nCpuFfn) && model.nCpuFfn > 0) {
        push(args, "-ncffn", model.nCpuFfn);
    }
    // Full-size SWA cache instead of the sliding window (a memory-for-context/quality trade
    // that only models with sliding-window attention read).
    if (model.swaFull === true && known("--swa-full")) args.push("--swa-full");
    push(args, "--split-mode", model.splitMode);
    push(args, "--tensor-split", model.tensorSplit);
    push(args, "--main-gpu", model.mainGpu);
    push(args, "--override-tensor", model.overrideTensor);
    if (model.overrideKv) {
        const pairs = [];
        for (const key of Object.keys(model.overrideKv)) pairs.push(key + "=" + model.overrideKv[key]);
        if (pairs.length) push(args, "--override-kv", pairs.join(","));
    }
    push(args, "--threads", g.threads);
    if (g.threadsBatch && g.threadsBatch !== g.threads) push(args, "--threads-batch", g.threadsBatch);
    // The fork's CPU affinity and scheduling knobs (server-level): where the generation and
    // batch threads may run, whether placement is strict, and the thread priority and polling
    // level. Each is omitted when unset, keeping llama.cpp's own defaults; the batch mask and
    // range default to the generation ones inside llama.cpp when not given here.
    push(args, "--cpu-mask", g.cpuMask);
    push(args, "--cpu-range", g.cpuRange);
    push(args, "--cpu-mask-batch", g.cpuMaskBatch);
    push(args, "--cpu-range-batch", g.cpuRangeBatch);
    if (g.cpuStrict === true && known("--cpu-strict")) args.push("--cpu-strict", "1");
    if (Number.isInteger(g.cpuPrio) && g.cpuPrio >= -1 && g.cpuPrio <= 3) push(args, "--prio", g.cpuPrio);
    if (Number.isInteger(g.cpuPoll) && g.cpuPoll >= 0 && g.cpuPoll <= 100) push(args, "--poll", g.cpuPoll);
    // Requests this model handles at once (llama.cpp --parallel). It is a per-model setting that
    // travels on the entry; only a positive integer is emitted. Anything else (empty, 0, negative,
    // non-numeric) leaves llama.cpp's own default.
    if (Number.isInteger(model.parallelSlots) && model.parallelSlots > 0) push(args, "--parallel", model.parallelSlots);
    // "auto" makes llama.cpp size the prompt cache from the RAM left after the model loads.
    push(args, "--cache-ram", g.cacheRamAuto ? "auto" : g.cacheRamMiB);
    // These were server-level arguments the shared router used to receive; a per-model child
    // needs them too or the setting silently stops applying.
    if (g.cacheReuseChunk > 0) push(args, "--cache-reuse", g.cacheReuseChunk);
    push(args, "--cache-prompt", g.cachePrompt);
    push(args, "--cache-idle-slots", g.cacheIdleSlots);
    push(args, "--ctx-checkpoints", g.ctxCheckpoints);
    push(args, "--slot-save-path", g.slotSavePath);
    // b13559 additions. Each is emitted only for a real value (the build default reads as no
    // argument), and the capability filter drops them wholesale on an older payload.
    // The disk prompt cache spills RAM-cache evictions to a directory and loads them back,
    // even after a restart; it requires --cache-ram to be active, which the option's
    // description says (the build refuses the combination without it).
    push(args, "--cache-disk", g.cacheDisk);
    push(args, "--cache-disk-max-size", g.cacheDiskMaxSizeMiB);
    push(args, "--cache-disk-min-tokens", g.cacheDiskMinTokens);
    // Automatic MoE-cache sizing: the flag makes the build pick the unset MoE knobs from the
    // free memory and the CPUs. Only a real opt-in emits it.
    if (g.moeCacheFit === true && known("--moe-cache-fit")) args.push("--moe-cache-fit");
    // Slot preemption for the unified KV cache: the policy travels as its value, the RAM cap
    // as a MiB number (a non-zero value enables parking, -1 removes the cap).
    push(args, "--preempt-policy", g.preemptPolicy);
    push(args, "--preempt-ram", g.preemptRamMiB);
    // The three on/off pairs are gated on the positive flag's name, like the KV pairs above:
    // "on" emits the positive flag, "off" the --no- member, and anything else (the build's
    // own default) nothing at all.
    if (g.preemptRecompute === "on" && known("--preempt-recompute")) args.push("--preempt-recompute");
    if (g.preemptRecompute === "off" && known("--preempt-recompute")) args.push("--no-preempt-recompute");
    if (g.kvUnifiedPreempt === "on" && known("--kv-unified-preempt")) args.push("--kv-unified-preempt");
    if (g.kvUnifiedPreempt === "off" && known("--kv-unified-preempt")) args.push("--no-kv-unified-preempt");
    if (g.chatInputSpecial === "on" && known("--chat-input-special")) args.push("--chat-input-special");
    if (g.chatInputSpecial === "off" && known("--chat-input-special")) args.push("--no-chat-input-special");
    push(args, "--service-sock", g.serviceSock);
    // Sparse-attention KV paged to a host-mapped file (Linux/macOS only, errors on unsupported
    // models) and the tool-choice prompt hints ([on|off], default on). Both b13656 additions,
    // emitted only for a real value and dropped by the capability filter on older payloads.
    push(args, "--kv-offload-dir", g.kvOffloadDir);
    push(args, "--prompt-hints", g.promptHints);
    // Context overflow policy, warmup, tensor checks, weight repacking, op offload, NUMA,
    // host-buffer bypass, RPC workers and the per-slot context limit: load/server-level
    // behaviour the b13656 build exposes. All value-or-nothing like the options above.
    if (g.contextShift === "on" && known("--context-shift")) args.push("--context-shift");
    if (g.contextShift === "off" && known("--context-shift")) args.push("--no-context-shift");
    if (g.warmup === "on" && known("--warmup")) args.push("--warmup");
    if (g.warmup === "off" && known("--warmup")) args.push("--no-warmup");
    if (g.checkTensors === true && known("--check-tensors")) args.push("--check-tensors");
    if (g.repack === "on" && known("--repack")) args.push("--repack");
    if (g.repack === "off" && known("--repack")) args.push("--no-repack");
    if (g.opOffload === "on" && known("--op-offload")) args.push("--op-offload");
    if (g.opOffload === "off" && known("--op-offload")) args.push("--no-op-offload");
    push(args, "--numa", g.numa);
    if (g.noHost === true && known("--no-host")) args.push("--no-host");
    push(args, "--rpc", g.rpcServers);
    push(args, "--kv-unified-per-slot", g.kvUnifiedPerSlot);
    // RoPE / YaRN context extension. Values travel as given; everything unset keeps the
    // model's own metadata.
    push(args, "--rope-scaling", g.ropeScaling);
    push(args, "--rope-scale", g.ropeScale);
    push(args, "--rope-freq-base", g.ropeFreqBase);
    push(args, "--rope-freq-scale", g.ropeFreqScale);
    push(args, "--yarn-orig-ctx", g.yarnOrigCtx);
    push(args, "--yarn-ext-factor", g.yarnExtFactor);
    push(args, "--yarn-attn-factor", g.yarnAttnFactor);
    push(args, "--yarn-beta-slow", g.yarnBetaSlow);
    push(args, "--yarn-beta-fast", g.yarnBetaFast);
    // Per-model default sampling. These become llama-server's defaults for THIS model's
    // requests that do NOT carry their own sampling field; a request's own field overrides
    // them. Every flag is emitted only for a real value (0 and -1 are real values), and the
    // capability filter drops flags the active build does not know.
    push(args, "--samplers", model.samplingSamplers);
    push(args, "--seed", model.samplingSeed);
    if (model.samplingIgnoreEos === true && known("--ignore-eos")) args.push("--ignore-eos");
    push(args, "--temp", model.samplingTemperature);
    push(args, "--top-k", model.samplingTopK);
    push(args, "--top-p", model.samplingTopP);
    push(args, "--min-p", model.samplingMinP);
    push(args, "--top-nsigma", model.samplingTopNSigma);
    push(args, "--xtc-probability", model.samplingXtcProbability);
    push(args, "--xtc-threshold", model.samplingXtcThreshold);
    push(args, "--typical-p", model.samplingTypicalP);
    push(args, "--repeat-last-n", model.samplingRepeatLastN);
    push(args, "--repeat-penalty", model.samplingRepeatPenalty);
    push(args, "--presence-penalty", model.samplingPresencePenalty);
    push(args, "--frequency-penalty", model.samplingFrequencyPenalty);
    if (model.samplingPenalizePrompt === "on" && known("--penalize-prompt")) args.push("--penalize-prompt");
    if (model.samplingPenalizePrompt === "off" && known("--penalize-prompt")) args.push("--no-penalize-prompt");
    push(args, "--dry-multiplier", model.samplingDryMultiplier);
    push(args, "--dry-base", model.samplingDryBase);
    push(args, "--dry-allowed-length", model.samplingDryAllowedLength);
    push(args, "--dry-penalty-last-n", model.samplingDryPenaltyLastN);
    push(args, "--dry-sequence-breaker", model.samplingDrySequenceBreaker);
    push(args, "--adaptive-target", model.samplingAdaptiveTarget);
    push(args, "--adaptive-decay", model.samplingAdaptiveDecay);
    push(args, "--dynatemp-range", model.samplingDynatempRange);
    push(args, "--dynatemp-exp", model.samplingDynatempExp);
    push(args, "--mirostat", model.samplingMirostat);
    push(args, "--mirostat-lr", model.samplingMirostatLr);
    push(args, "--mirostat-ent", model.samplingMirostatEnt);
    // The unified/plain KV pair and the offload pair are gated on the positive flag's name:
    // a build that knows neither member gets neither, so the argv never names an unknown flag.
    if (known("--kv-unified")) args.push(g.kvUnified === false ? "--no-kv-unified" : "--kv-unified");
    // The KV cache's placement. A per-model resolution wins: the "auto" setting is resolved at
    // start, when the manager knows the card and the placement, and is stamped on the entry.
    // Without one, the server-level switch stands, and the engine's own default (offload on)
    // covers everything else - including an unresolved "auto" in the globals.
    const kvOffload = model.kvOffload === undefined ? g.kvOffload !== false : model.kvOffload === true;
    if (known("--kv-offload")) args.push(kvOffload ? "--kv-offload" : "--no-kv-offload");
    return args;
}

module.exports = { buildModelArgs };
