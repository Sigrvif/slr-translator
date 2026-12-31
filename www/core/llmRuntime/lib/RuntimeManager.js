// www/core/llmRuntime/lib/RuntimeManager.js
"use strict";
const { parseDeviceList, selectBackend } = require("./Backend");
const Offload = require("./Offload");
const ModelArgs = require("./ModelArgs");
const ModelPool = require("./ModelPool");
const EvictionPolicy = require("./EvictionPolicy");
const FrontDoor = require("./FrontDoor");
const ReasoningCaps = require("./ReasoningCaps");
const ThinkingMarker = require("./ThinkingMarker");
const RuntimeInfo = require("./RuntimeInfo");
const Capabilities = require("./Capabilities");
const { parseMemoryBreakdown } = require("./ServerProcess");

const DEFAULT_CONFIG = {
    modelsDir: null,
    // One resident model by default. On a small GPU two
    // resident models compete for the same VRAM and starve each other into CPU offload, so the
    // second model is slower than if it had loaded alone. The front door's pool uses this as
    // its "models kept loaded" bound.
    modelsMax: 1,
    // 0 = never unload. llama.cpp's own default is disabled, and a sleeping model has to be
    // reloaded in full on the next request, so unloading is an explicit opt-in.
    sleepIdleSeconds: 0,
    host: "127.0.0.1",
    // The port to serve on when it is free. 1234 matches the convention most local-inference
    // users already have in their client config. null means "pick a free one", which is what
    // happens if a start explicitly clears it.
    port: 1234,
    // 0 = let llama.cpp choose (one thread per logical core). Setting it explicitly avoids
    // its -1 default, which measured markedly worse than a pinned count on a 6C/12T CPU.
    threads: 0,
    threadsBatch: 0,
    cacheRamMiB: 4096,
    cacheRamAuto: false,    // --cache-ram auto: llama.cpp sizes the prompt cache from the RAM left
    cacheReuseChunk: 256,
    ctxCheckpoints: 16,
    // KV cache quantization shipped default. It is no longer passed through to
    // --cache-type-k/--cache-type-v here; the effective per-model value travels on each model
    // entry and ModelArgs emits it, and StartConfig always supplies one (falling back to
    // q8_0). These fields are a record only.
    // q8_0 roughly halves KV memory with negligible quality loss.
    cacheTypeK: "q8_0",
    cacheTypeV: "q8_0",
    // Unified KV keeps one shared cache for all slots (the default, and what lets an
    // identical system prompt be reused across slots). KV offload keeps that cache in
    // VRAM next to the offloaded layers; both are switchable from the runtime card and are
    // emitted into every model child's arguments.
    kvUnified: true,
    kvOffload: true,
    // The lazy mode for the cold per-layer embeddings (ModelInfo's coldBytes): "auto" streams
    // only the tensors above 4 GiB from the mapped file, which is llama.cpp's own default and
    // the shipped one. "on"/"off" force it either way. StartConfig always supplies a valid
    // value; this default covers a manager started outside the settings path.
    lazyMode: "auto",
    // The automatic MoE placement's cache floor in MiB (Offload.MIN_MOE_CACHE_MIB): the
    // smallest cache the "experts in RAM" tiers keep for the hot experts, so the KV cache
    // cannot eliminate it. The options card can raise it or set 0 (no floor); StartConfig
    // always supplies a valid value, this default covers a manager started outside the
    // settings path.
    moeCacheMinMib: 256,
    // When a squeezed expert-dominated model cannot take tier 2, prefer keeping the KV cache
    // in VRAM with a fit-trimmed layer split (the unplaced layers compute their experts
    // natively on the CPU) over tier 3's KV-cache-in-system-RAM full assignment - measured
    // 2x faster on a Qwen4-35B-A3B + GTX 1080. The options card can opt out; StartConfig
    // always supplies a real boolean.
    moeSqueezedKv: true,
    // The MoE-cache miss share the CPU computes from its own experts instead of uploading to
    // the GPU (--moe-cache-cpu-share). null = the fork's 0 default, no flag sent.
    moeCacheCpuShare: null,
    // How far the loader's own fit may lower the context when it makes room (--fit-ctx).
    // null = llama.cpp's 4096 default, no flag sent.
    fitCtxMin: null,
    // Whether --fit may raise the physical batch of MoE models into leftover device memory
    // (--fit-ubatch on|off). Shipped on; StartConfig always supplies a real boolean.
    fitUbatch: true,
    // Where CPU weights live on Vulkan iGPUs (--cpu-host-buffer auto|on). Shipped auto.
    cpuHostBuffer: "auto",
    // The CPU affinity/scheduling knobs (--cpu-mask/-range and their -batch variants,
    // --cpu-strict, --prio, --poll). null keeps llama.cpp's default, no flag sent; cpuStrict
    // is the explicit opt-in boolean.
    cpuMask: null,
    cpuRange: null,
    cpuMaskBatch: null,
    cpuRangeBatch: null,
    cpuStrict: false,
    cpuPrio: null,
    cpuPoll: null,
    // b13559 server options (disk prompt cache, MoE-cache fit, slot preemption, service
    // socket). null/"" keeps the build's own default - no flag sent; the tri-state fields
    // carry "on"/"off" for their flag pair and null for the default.
    cacheDisk: null,
    cacheDiskMaxSizeMiB: null,
    cacheDiskMinTokens: null,
    moeCacheFit: false,
    preemptPolicy: null,
    preemptRamMiB: null,
    preemptRecompute: null,
    kvUnifiedPreempt: null,
    chatInputSpecial: null,
    serviceSock: null,
    kvOffloadDir: null,
    promptHints: null,
    // Context overflow, load-time and placement behaviour; RoPE/YaRN extension. null/"" =
    // the build's own default, no flag; the tri-states carry "on"/"off".
    contextShift: null,
    warmup: null,
    checkTensors: false,
    repack: null,
    opOffload: null,
    numa: null,
    noHost: false,
    rpcServers: null,
    kvUnifiedPerSlot: null,
    ropeScaling: null,
    ropeScale: null,
    ropeFreqBase: null,
    ropeFreqScale: null,
    yarnOrigCtx: null,
    yarnExtFactor: null,
    yarnAttnFactor: null,
    yarnBetaSlow: null,
    yarnBetaFast: null,
    slotSavePath: null,
    // Server-level arguments each model's own child receives. flash-attn is on in the shipped
    // settings; prompt caching and idle-slot caching are always requested; cacheReuseChunk is
    // the existing reuse setting.
    flashAttn: "on",
    cachePrompt: true,
    cacheIdleSlots: true,
    // Reasoning is a default, not a lock: measured on the pinned build, a request that carries
    // chat_template_kwargs.enable_thinking true still thinks even with --reasoning off. Off matches
    // what the DSLR engine already asks for per request and stops external clients that send no
    // thinking field from inheriting this model family's thinking-on template. The switch only
    // reaches a template that reads it; one that steers thinking with the effort alone is turned
    // off by the front door instead, which sends the template's own "do not think" level.
    reasoning: "off",
    // The server's effort default for a template that reads the effort (--reasoning-effort):
    // "default" keeps the template's own choice and emits no flag. "none" is handled by the front
    // door like the "off" default, with the bar on the thinking-start token, and emits no flag either.
    reasoningEffort: "default",
    // The thinking budget in tokens: -1 unrestricted (no flag), a positive number caps each block
    // through the server's --reasoning-budget, and 0 means no thinking at all - the front door then
    // bars the thinking-start token for every request. The server's own --reasoning-budget 0 (end a
    // block the moment it opens) is deliberately not used: a model that wants to think just opens
    // the next block, and burns hundreds of tokens in empty thinking blocks that way (measured on
    // Inkling 2).
    reasoningBudget: -1,
    // Extra directory the loader should search for GPU backend libraries, for a runtime
    // installed outside the system paths (a ROCm tree in a user folder, say). Prepended to
    // LD_LIBRARY_PATH on Linux and PATH on Windows.
    libDir: null,
    backendPreference: null,
    platformKey: null,
    // How long a model switch waits for the outgoing model's in-flight request(s) to finish
    // before evicting it anyway ("slow rather than crash"), in seconds. The editor option
    // `runtimeWaitIdleSeconds` maps here. 0 disables the wait: the switch evicts at once,
    // truncating the running generation. Generous and bounded: only a wedged/very long request
    // reaches the cap, and the switch then logs a warning and proceeds rather than hanging
    // forever. 30 minutes, because local models on consumer hardware can be slow.
    waitIdleSeconds: 1800
};

// Poll cadence for the wait-for-idle loop. Small enough that a switch proceeds promptly once
// the last stream chunk has been written, cheap enough to run while a request is generating.
const WAIT_FOR_IDLE_POLL_MS = 100;

// The environment for the spawned server when an extra library folder is configured. Returns
// null when there is nothing to add, so the child simply inherits this process's environment.
// The directory is prepended, so it wins over any system copy of the same library.
function buildSpawnEnv(libDir, platform, baseEnv) {
    if (!libDir) return null;
    const env = Object.assign({}, baseEnv || process.env);
    const isWindows = platform === "win32";
    const key = isWindows ? "Path" : "LD_LIBRARY_PATH";
    // The delimiter must come from the platform being described, not from the machine running
    // this code: the two differ, and a wrong one silently produces a single unusable entry.
    const delimiter = isWindows ? ";" : ":";
    // Windows environment blocks are case-insensitive and conventionally use "Path"; fall
    // back to whatever spelling is already present so we extend rather than duplicate it.
    const existingKey = Object.keys(env).find((k) => k.toLowerCase() === key.toLowerCase()) || key;
    const current = env[existingKey] || "";
    env[existingKey] = current ? libDir + delimiter + current : libDir;
    return env;
}

// The value that follows a flag in an argument list, or null. The pool builds each child's
// arguments with only host+port, so the model id (--alias) and the internal port (--port) are
// read back out of that list and the full argument list is rebuilt with the manager's globals.
function argValue(args, flag) {
    for (let i = 0; i < args.length - 1; i++) {
        if (args[i] === flag) return args[i + 1];
    }
    return null;
}

// Whether a probe result already contains a ROCm/HIP device.
function hasRocmDevice(devices) {
    return (devices || []).some((d) => d.kind === "rocm" || d.kind === "hip");
}

// Whether the standard HIP SDK location auto-probe can still change this start's outcome.
// Windows only - the SDK's bin folder is never on the PATH there, which is exactly the
// failure it heals. Only when a ROCm pack is installed but produced no device; never when
// the user named an extra library folder themselves (their folder wins, and a wrong one
// must surface as the error instead of being silently replaced); and only when ROCm would
// actually be chosen if it appeared - a strict rocm preference, or automatic mode without
// a CUDA device (CUDA outranks ROCm anyway). A forced CPU leaves ROCm nothing to win.
function rocmAutoProbeApplies({ platform, libDir, installed, devices, preference }) {
    if (platform !== "win32") return false;
    if (libDir) return false;
    if (!installed || installed.indexOf("rocm") === -1) return false;
    if (hasRocmDevice(devices)) return false;
    if (preference === "rocm") return true;
    if (preference) return false;
    return !devices.some((d) => d.kind === "cuda");
}

// The readable failure for a strict backend preference that cannot be used. Two distinct
// causes with different remedies - the pack is not installed at all, or it is installed but
// the loader found no matching device (a driver/runtime problem on the machine) - and both
// name what WAS seen, so a report built from this message is diagnosable without a log file.
function strictBackendError(backend, reason, installedBackends, devices) {
    const installed = (installedBackends || []).join(", ") || "(none)";
    const seen = (devices || []).length
        ? devices.map((d) => d.token + " " + d.name).join("; ")
        : "none";
    if (reason === "not-installed:" + backend) {
        return "The selected backend (" + backend + ") is not installed in this runtime " +
            "(installed: " + installed + "). Install its optional pack, or set the local " +
            "runtime backend back to auto.";
    }
    return "The selected backend (" + backend + ") is installed, but no matching device was " +
        "found (detected: " + seen + "). Check the GPU driver and the backend's own runtime " +
        "(for ROCm, the AMD HIP SDK), or set the local runtime backend back to auto.";
}

// A short diagnostic tail, so a chatty probe cannot blow up the error message.
function capProbeDetail(text) {
    const s = String(text || "").trim();
    return s.length > 4000 ? s.slice(0, 4000) + "\n(...)" : s;
}

// Which HIP SDK generation an installed Windows ROCm pack was built against, from the
// versioned HIP runtime DLL the pack ships (amdhip64_6.dll = HIP 6.x, amdhip64_7.dll =
// HIP 7.x). Null when no ROCm pack fingerprint is present.
function rocmPackGeneration(packFiles) {
    for (const name of packFiles || []) {
        const match = /^amdhip64_(\d+)\.dll$/i.exec(String(name));
        if (match) return Number(match[1]);
    }
    return null;
}

// The "why" behind a refused backend that IS installed: the device probe's own stderr names
// the library that failed to load (a HIP/Vulkan DLL the loader could not resolve), and a
// Windows ROCm pack whose HIP generation cannot work with the machine's SDK at all is named
// as such. Returns "" when there is nothing to add - a not-installed refusal needs no probe
// detail, and a pack without a recognisable generation gets no hint.
function backendFailureDetail(backend, reason, probeStderr, packFiles) {
    if (reason !== "no-device:" + backend) return "";
    const parts = [];
    const stderr = String(probeStderr || "").trim();
    if (stderr) parts.push("The device probe reported on stderr:\n" + capProbeDetail(stderr));
    if (backend === "rocm") {
        const generation = rocmPackGeneration(packFiles);
        if (generation === 7) {
            parts.push("The installed ROCm pack was built for HIP SDK 7.x, which AMD ships " +
                "for Windows 11 only. On Windows 10 use the ROCm 6 pack together with " +
                "HIP SDK 6.4.2.");
        } else if (generation === 6) {
            parts.push("This ROCm pack is built for HIP SDK 6.4.2. Its bin folder " +
                "(C:\\Program Files\\AMD\\ROCm\\6.4\\bin) must be on PATH, or set as the " +
                "extra library folder option, and the app restarted afterwards.");
        }
    }
    return parts.join("\n");
}

class RuntimeManager {
    constructor(deps) {
        this.resolvePayload = deps.resolvePayload;
        this.verifyPayload = deps.verifyPayload || function () { return []; };
        this.listDevices = deps.listDevices;
        // Optional: locates the HIP SDK's bin folder in its standard install locations, for
        // the ROCm auto-probe in start(). Injected like every other seam; absent means
        // "never probe", which keeps unit tests and exotic embedders on the plain path.
        this.standardLibDirs = deps.standardLibDirs || null;
        this.findFreePort = deps.findFreePort;
        this.writeFile = deps.writeFile;
        this.createServer = deps.createServer;
        this.createRouter = deps.createRouter;
        // File size of a model, used to decide whether it can stay entirely on the GPU. Injected
        // so this module stays free of direct filesystem access; null means "unknown", which
        // keeps mmap rather than guessing.
        this.modelBytes = deps.modelBytes || function () { return null; };
        this.waitForHealth = deps.waitForHealth;
        // How long a child may stay alive without becoming healthy before a start gives up on
        // it. Generous by design: a big model read from a cold disk loads for minutes, and the
        // health wait keeps waiting for exactly this long while the child is alive. Injectable
        // so tests can make the cap observable.
        this.healthHardCapMs = Number(deps.healthHardCapMs) > 0 ? Number(deps.healthHardCapMs) : 30 * 60 * 1000;
        this.onStatus = deps.onStatus || function () {};
        // Diagnostic channel (best effort). The wait-for-idle cap warning goes here; production
        // entry points wire it to their own logger, and a missing one is simply silence.
        this.log = deps.log || function () {};
        // The platform the start runs on, injectable so tests on any host can exercise the
        // Windows-specific behaviour (the standard HIP SDK location probe and the env the
        // probe and children are built for). Defaults to the real host platform.
        this._platform = deps.platform || process.platform;
        // Clock seam for the idle-unload policy. Tests inject a controllable clock; production
        // uses the wall clock.
        this._now = deps.now || function () { return Date.now(); };
        this.config = Object.assign({}, DEFAULT_CONFIG, deps.config || {});
        if (!this.config.platformKey) throw new Error("RuntimeManager config needs platformKey");
        // The public front door, the per-model pool, and the child servers the pool spawned.
        // They are all null when stopped or attached. `server` is a small front-door-shaped
        // handle so the console/app teardown paths that reach for manager.server keep working.
        this.frontDoor = null;
        this.pool = null;
        this.children = {};
        this.ports = {};
        // The chat template each running child reports on its own /props. The front door answers
        // /props itself (from the entry), so this cache is what lets it carry the loaded child's
        // template - which only exists once the model is running.
        this._chatTemplates = {};
        // The loaded child's whole /props document, captured when it became healthy (the same
        // read as the template). While a model is loaded this is what /props answers with, so a
        // context llama.cpp adjusted from the requested value is reported truthfully.
        this._childProps = {};
        // Reasoning capabilities derived from each loaded child's own /props at that same
        // capture: which template features the child advertises and which effort values its
        // validator accepts. Per loaded model, cleared wherever the stale /props are cleared,
        // so a reloaded model is judged by its own instance's facts, not a predecessor's.
        this._reasoningCaps = {};
        // Last-known reasoning capabilities per model id. The per-load cache dies with the
        // child; this one survives unloads: the capabilities are a property of the model file
        // (its template), and /v1/models keeps reporting them after a model is evicted.
        this._reasoningCapsLast = {};
        // Last time a request was routed to each loaded model (ms). Drives the idle-unload
        // policy; 0/absent sleepIdleSeconds means the map is never swept.
        this._lastUsed = {};
        // The start's resolvable models, by id. POST /load resolves the entry it must start
        // from here; cleared wherever the children are, so a stopped runtime cannot serve one.
        this._entries = {};
        this._idleTimer = null;
        this._lastChildId = null;
        this._defaultId = "";
        this._selectedDevice = null;
        this._selectedDeviceName = null;
        this._activeServer = null;
        // Incremented by every start and by every teardown; a start checks its token after each
        // await so a stop() landing mid-start cancels it instead of completing to "ready".
        this._startSeq = 0;
        this._doorStarting = false;
        // Settled when the last loaded child exits on its own, or when the runtime is torn down.
        // It backs the compatibility `server.exitPromise` the console/app watch for server death.
        this._exitDeferred = null;
        this.server = null;
        this.client = null;
        this.state = {
            status: "stopped", backend: null, device: null,
            port: null, baseUrl: null, models: [], error: null,
            // Ownership is explicit, not inferred: a manager this window created owns whatever it
            // spawns. attachToRunning overrides these two fields when it adopts an external server.
            attached: false, owner: null
        };
    }

    get status() {
        const out = Object.assign({}, this.state);
        // The pool is the source of truth for what is loaded right now, so a status read after
        // an on-demand load or an eviction reports the real set rather than the start snapshot.
        if (this.pool) out.loadedModels = this.pool.loadedIds();
        // The runtime line the running payload belongs to, and the flags it lacks (a fork mix
        // build vs an upstream cut disagree; see lib/Capabilities.js). Present only from the
        // first start of this process; null before that.
        out.runtimeTag = this._activeRuntime ? this._activeRuntime.tag : null;
        out.runtimeVariant = this._activeRuntime ? this._activeRuntime.variant : null;
        out.unsupportedFlags = Capabilities.unsupportedFlags(this._capabilities);
        return out;
    }

    _set(patch) {
        this.state = Object.assign({}, this.state, patch);
        this.onStatus(Object.assign({}, this.state));
        return this.status;
    }

    // A durable status note (e.g. "GPU backend failed (...); running on CPU."). The previous
    // downgrade set the note only on the start's return value, which the status line never
    // reads - it polls this.state - so the fallback was invisible.
    setNote(note) {
        return this._set({ note: note || null });
    }

    // A start's cancellation check. Anything that stops the runtime (stop, teardown, a new
    // start) bumps _startSeq, so the in-flight start sees the mismatch and aborts.
    _assertLive(token) {
        if (this._startSeq !== token) {
            const err = new Error("runtime start was cancelled");
            err.cancelled = true;
            throw err;
        }
    }

    _newExitDeferred() {
        let resolve;
        const promise = new Promise(function (r) { resolve = r; });
        let settled = false;
        return {
            promise: promise,
            resolve: function (value) {
                if (settled) return;
                settled = true;
                resolve(value);
            }
        };
    }

    _resolveExit(result) {
        if (this._exitDeferred) {
            this._exitDeferred.resolve(result || { code: null, signal: null });
        }
    }

    // Resolve the size-based half of the placement decisions. The tuning pass in the caller
    // cannot know which GPU will be selected, so this runs here, where the device and the
    // models are both known. Three resolutions per entry:
    //   - autoGpuLayers replaces the engine's fit with a size-derived starting layer count when
    //     the files plus KV cache clearly cannot fit the card, and takes the full placement when
    //     the cache lives in system RAM and the weights fit (the fit has been measured
    //     under-placing such starts). Under the "auto" cache setting the estimate always works
    //     with the cache out of VRAM - the layers are never trimmed for the cache. Only "auto"
    //     placements are replaced; an explicit count, "all" or 0 is the user's word.
    //   - autoKvOffload resolves the "auto" cache setting per model: the cache rides in VRAM
    //     when it fits beside the placement, and goes to system RAM when it does not. Explicit
    //     choices pass through untouched.
    //   - resolveLoadMode judges the entry as adjusted (a predicted partial offload lands on
    //     load-mode none exactly like a manual one), against the effective cache placement.
    // What was applied is recorded per model id (mode, and the layers and cache placement when
    // resolved), so the callers can report the real placement rather than the requested one.
    _applyLoadModeForFit(models, selection, device) {
        const list = Array.isArray(models) ? models : [];
        const vramMiB = device ? device.memoryMiB : null;
        const gpuActive = selection.backend !== "cpu" && !!device;
        const bytesOf = (p) => (p ? this.modelBytes(p) : null);
        // The target's own bytes: the registry folds a split model's shards into entry.bytes
        // (see ModelInfo), and every placement estimate must see the whole split rather than
        // only the shard -m points at. The stat is the fallback for entries without the
        // folded fact (synthetic test entries).
        const modelBytesOf = (entry) => {
            const folded = entry && Number(entry.bytes);
            if (isFinite(folded) && folded > 0) return folded;
            return bytesOf(entry && entry.modelPath);
        };
        const lazyMode = this.config.lazyMode === "on" || this.config.lazyMode === "off"
            ? this.config.lazyMode : "auto";
        const moeCacheMinMib = (Number.isInteger(this.config.moeCacheMinMib) && this.config.moeCacheMinMib >= 0)
            ? this.config.moeCacheMinMib : Offload.MIN_MOE_CACHE_MIB;
        const kvAuto = this.config.kvOffload === "auto";
        const kvSetting = kvAuto ? null : this.config.kvOffload !== false;
        const flashAttnOff = this.config.flashAttn === "off" || this.config.flashAttn === false;
        const applied = {};
        const out = list.map((entry) => {
            if (!entry) return entry;
            let resolved = entry;
            // An MoE model gets the experts-on-CPU strategy before the dense layer split: a
            // partial -ngl would put expert tensors on the GPU, which is the one thing an MoE
            // gives up cheaply - --cpu-moe keeps them in system RAM and --moe-cache-mib mirrors
            // the hot ones back into the VRAM that is left. Decided only under the "auto" cache
            // setting and only for auto placements; an explicit count or MoE setting is the
            // user's word. null means the dense logic below applies.
            const moe = Offload.autoMoePlacement(entry, {
                gpuActive: gpuActive, vramMiB: vramMiB,
                modelBytes: modelBytesOf(entry),
                expertBytes: entry.expertBytes,
                draftBytes: bytesOf(entry.draftPath),
                mmprojBytes: bytesOf(entry.mmprojPath),
                flashAttnOff: flashAttnOff,
                kvAuto: kvAuto,
                kvSetting: kvAuto ? undefined : kvSetting,
                minMoeCacheMib: moeCacheMinMib,
                preferSqueezedKv: this.config.moeSqueezedKv !== false
            });
            let predicted;
            if (moe) {
                const dev = device && device.name ? device.name : "the GPU";
                const cache = moe.fields.moeCacheMib;
                this.log(entry.id + ": MoE placement (tier " + moe.tier + "): " + (moe.tier === 2
                    ? "all expert weights in system RAM, every layer on " + dev + ", the KV cache in VRAM, and a " +
                      cache + " MiB MoE GPU cache for the hot experts"
                    : moe.tier === 2.5
                    ? "the experts dominate the model and the KV cache cannot fit beside a full placement: the KV " +
                      "cache stays in VRAM and the layer placement stays with the fit, so the layers that end up " +
                      "off " + dev + " compute their experts natively on the CPU instead of gathering them over the bus"
                    : "the experts-on-CPU start with the KV cache in VRAM does not fit either: the KV cache goes to " +
                      "system RAM, every layer stays on " + dev + ", and the " + cache +
                      " MiB MoE GPU cache fills the remaining VRAM"));
                resolved = Object.assign({}, entry, moe.fields);
                // Tier 2.5 stamps no placement of its own: the KV cache placement is the whole
                // decision, and the layer count stays with the fit.
                applied[entry.id] = Object.assign({ kvOffload: moe.fields.kvOffload },
                    moe.fields.gpuLayers !== undefined
                        ? { gpuLayers: moe.fields.gpuLayers, gpuLayersAuto: true } : {},
                    moe.fields.cpuMoe === true ? { cpuMoe: true } : {},
                    moe.fields.moeCacheMib !== undefined ? { moeCacheMib: moe.fields.moeCacheMib } : {});
            } else {
                predicted = Offload.autoGpuLayers(entry, {
                    gpuActive: gpuActive, vramMiB: vramMiB,
                    modelBytes: modelBytesOf(entry),
                    draftBytes: bytesOf(entry.draftPath),
                    mmprojBytes: bytesOf(entry.mmprojPath),
                    kvOffload: kvAuto ? false : kvSetting, flashAttnOff: flashAttnOff
                });
                if (predicted !== undefined) {
                    this.log(entry.id + ": " + (predicted === entry.blockCount + 1
                        ? "the KV cache lives in system RAM and the whole model fits " +
                            (device && device.name ? device.name : "the selected GPU") + " (" + vramMiB +
                            " MiB); starting with all " + predicted + " GPU layers instead of the automatic fit"
                        : "the model plus its KV cache and companions do not fit " +
                            (device && device.name ? device.name : "the selected GPU") + " (" + vramMiB +
                            " MiB) by file size; starting with " + predicted + " of " + (entry.blockCount + 1) +
                            " GPU layers instead of the automatic fit"));
                    resolved = Object.assign({}, entry, { gpuLayers: predicted });
                }
                // The "auto" cache setting resolves per model now: against the placement this start
                // will use (the predicted count, or the user's own), so the cache goes to system RAM
                // whenever it cannot sit beside the layers.
                if (kvAuto) {
                    const kvDecision = Offload.autoKvOffload(resolved, {
                        gpuActive: gpuActive, vramMiB: vramMiB,
                        modelBytes: modelBytesOf(resolved),
                        draftBytes: bytesOf(resolved.draftPath),
                        mmprojBytes: bytesOf(resolved.mmprojPath),
                        flashAttnOff: flashAttnOff,
                        gpuLayers: resolved.gpuLayers
                    });
                    if (gpuActive) {
                        const kvMiB = Math.round(Offload.kvBytesFor(resolved, flashAttnOff) / 1048576);
                        this.log(entry.id + ": the KV cache (" + kvMiB + " MiB) " + (kvDecision
                            ? "fits beside the model on " + (device && device.name ? device.name : "the GPU") + "; keeping it in VRAM"
                            : "does not fit beside the model on " + (device && device.name ? device.name : "the GPU") + "; keeping it in system RAM so no layer has to make room for it"));
                    }
                    resolved = Object.assign({}, resolved, { kvOffload: kvDecision });
                }
            }
            // The cold per-layer embeddings get one line whenever the model carries them: the
            // RAM they save is the lazy mode's whole point, and where the rows stream from
            // matters (an SSD). lazyMode is stamped for the status card either way.
            if (Number(resolved.coldBytes) > 0) {
                resolved = Object.assign({}, resolved, { lazyMode: lazyMode });
                applied[entry.id] = Object.assign(applied[entry.id] || {}, { lazyMode: lazyMode });
                const excluded = Offload.lazyExcludedBytes(resolved, { lazyMode: lazyMode });
                this.log(entry.id + ": cold storage (" + (resolved.coldBytes / 1073741824).toFixed(1) +
                    " GiB of per-layer embeddings) " + (excluded > 0
                        ? "is streamed from the disk the model lives on (lazy " + lazyMode + ") - an SSD keeps it fast"
                        : "stays resident in system RAM (lazy " + lazyMode + ")"));
            }
            if (resolved.loadMode) {
                // Already decided during tuning: either the user's own choice, or the
                // expert/partial-offload recommendation. Keep whichever it was.
                applied[entry.id] = applied[entry.id] ||
                    { mode: resolved.loadMode, auto: resolved.loadModeAuto === true };
            } else {
                // Every file the start reads - the target, the paired draft, the projector - plus
                // the KV cache it will allocate: the fit heuristic must see the whole load, not
                // just the model file, or a start with a big draft and context reads as "fits".
                const mode = Offload.resolveLoadMode(undefined, resolved, {
                    gpuActive: gpuActive, vramMiB: vramMiB,
                    modelBytes: modelBytesOf(resolved),
                    draftBytes: bytesOf(resolved.draftPath),
                    mmprojBytes: bytesOf(resolved.mmprojPath),
                    kvOffload: kvAuto ? resolved.kvOffload : kvSetting,
                    lazyMode: lazyMode
                });
                // Nothing emitted means llama.cpp's own default, which is mmap. Recording it makes
                // the status line able to say what auto settled on rather than showing nothing.
                applied[entry.id] = Object.assign(applied[entry.id] || {},
                    { mode: mode || "mmap", auto: true });
                if (mode) resolved = Object.assign({}, resolved, { loadMode: mode, loadModeAuto: true });
            }
            if (!moe && predicted !== undefined) {
                applied[entry.id].gpuLayers = predicted;
                applied[entry.id].gpuLayersAuto = true;
            }
            if (!moe && kvAuto) applied[entry.id].kvOffload = resolved.kvOffload;
            return resolved;
        });
        this._pendingLoadModes = applied;
        return out;
    }

    // The globals every model child is started with. threads/threadsBatch are omitted when 0
    // ("let llama.cpp choose"), exactly as the old server args did: ModelArgs emits `--threads 0`
    // for a zero, and 0 is not the same as unset on the pinned engine.
    _globals(port, deviceToken) {
        const c = this.config;
        return {
            host: c.host,
            port: port,
            // The backend selection's device, so a configured GPU (or an explicit backend) reaches
            // each child exactly as it reached the old router. Omitted on the CPU path.
            device: deviceToken || undefined,
            threads: c.threads > 0 ? c.threads : undefined,
            threadsBatch: c.threadsBatch > 0 ? c.threadsBatch : undefined,
            cacheRamMiB: c.cacheRamMiB,
            cacheRamAuto: c.cacheRamAuto === true,
            ctxCheckpoints: c.ctxCheckpoints,
            // Server-level args the old router got and every child still needs.
            flashAttn: c.flashAttn,
            cacheReuseChunk: c.cacheReuseChunk,
            cachePrompt: c.cachePrompt,
            cacheIdleSlots: c.cacheIdleSlots,
            reasoning: c.reasoning,
            // Validated by StartConfig (a listed level; an integer of -1 or more), and the
            // manager's defaults are valid too, so each child always receives a real value.
            reasoningEffort: c.reasoningEffort,
            reasoningBudget: c.reasoningBudget,
            kvUnified: c.kvUnified,
            kvOffload: c.kvOffload,
            // The lazy mode for the cold per-layer embeddings: every child's --lazy-mode.
            lazyMode: c.lazyMode === "on" || c.lazyMode === "off" ? c.lazyMode : "auto",
            slotSavePath: c.slotSavePath,
            // The fork's extra server-level knobs. Only real values are folded - a null
            // reaches ModelArgs and is omitted, which is llama.cpp's own default for each.
            moeCacheCpuShare: typeof c.moeCacheCpuShare === "number" && c.moeCacheCpuShare > 0 ? c.moeCacheCpuShare : null,
            fitCtxMin: Number.isInteger(c.fitCtxMin) ? c.fitCtxMin : null,
            fitUbatch: c.fitUbatch !== false,
            cpuHostBuffer: c.cpuHostBuffer === "on" ? "on" : "auto",
            cpuMask: typeof c.cpuMask === "string" && c.cpuMask !== "" ? c.cpuMask : null,
            cpuRange: typeof c.cpuRange === "string" && c.cpuRange !== "" ? c.cpuRange : null,
            cpuMaskBatch: typeof c.cpuMaskBatch === "string" && c.cpuMaskBatch !== "" ? c.cpuMaskBatch : null,
            cpuRangeBatch: typeof c.cpuRangeBatch === "string" && c.cpuRangeBatch !== "" ? c.cpuRangeBatch : null,
            cpuStrict: c.cpuStrict === true,
            cpuPrio: Number.isInteger(c.cpuPrio) && c.cpuPrio >= -1 && c.cpuPrio <= 3 ? c.cpuPrio : null,
            cpuPoll: Number.isInteger(c.cpuPoll) && c.cpuPoll >= 0 && c.cpuPoll <= 100 ? c.cpuPoll : null,
            // b13559 server options, folded with the same "null = build default" convention.
            cacheDisk: typeof c.cacheDisk === "string" && c.cacheDisk.trim() !== "" ? c.cacheDisk.trim() : null,
            cacheDiskMaxSizeMiB: Number.isInteger(c.cacheDiskMaxSizeMiB) ? c.cacheDiskMaxSizeMiB : null,
            cacheDiskMinTokens: Number.isInteger(c.cacheDiskMinTokens) && c.cacheDiskMinTokens >= 0 ? c.cacheDiskMinTokens : null,
            moeCacheFit: c.moeCacheFit === true,
            preemptPolicy: c.preemptPolicy === "fcfs" ? "fcfs" : null,
            preemptRamMiB: Number.isInteger(c.preemptRamMiB) && (c.preemptRamMiB > 0 || c.preemptRamMiB === -1) ? c.preemptRamMiB : null,
            preemptRecompute: c.preemptRecompute === "on" || c.preemptRecompute === "off" ? c.preemptRecompute : null,
            kvUnifiedPreempt: c.kvUnifiedPreempt === "on" || c.kvUnifiedPreempt === "off" ? c.kvUnifiedPreempt : null,
            chatInputSpecial: c.chatInputSpecial === "on" || c.chatInputSpecial === "off" ? c.chatInputSpecial : null,
            serviceSock: typeof c.serviceSock === "string" && c.serviceSock.trim() !== "" ? c.serviceSock.trim() : null,
            kvOffloadDir: typeof c.kvOffloadDir === "string" && c.kvOffloadDir.trim() !== "" ? c.kvOffloadDir.trim() : null,
            promptHints: c.promptHints === "on" || c.promptHints === "off" ? c.promptHints : null,
            contextShift: c.contextShift === "on" || c.contextShift === "off" ? c.contextShift : null,
            warmup: c.warmup === "on" || c.warmup === "off" ? c.warmup : null,
            checkTensors: c.checkTensors === true,
            repack: c.repack === "on" || c.repack === "off" ? c.repack : null,
            opOffload: c.opOffload === "on" || c.opOffload === "off" ? c.opOffload : null,
            numa: c.numa === "distribute" || c.numa === "isolate" || c.numa === "numactl" ? c.numa : null,
            noHost: c.noHost === true,
            rpcServers: typeof c.rpcServers === "string" && c.rpcServers.trim() !== "" ? c.rpcServers.trim() : null,
            kvUnifiedPerSlot: Number.isInteger(c.kvUnifiedPerSlot) && c.kvUnifiedPerSlot > 0 ? c.kvUnifiedPerSlot : null,
            ropeScaling: c.ropeScaling === "none" || c.ropeScaling === "linear" || c.ropeScaling === "yarn" ? c.ropeScaling : null,
            ropeScale: typeof c.ropeScale === "number" && isFinite(c.ropeScale) && c.ropeScale > 0 ? c.ropeScale : null,
            ropeFreqBase: typeof c.ropeFreqBase === "number" && isFinite(c.ropeFreqBase) && c.ropeFreqBase > 0 ? c.ropeFreqBase : null,
            ropeFreqScale: typeof c.ropeFreqScale === "number" && isFinite(c.ropeFreqScale) && c.ropeFreqScale > 0 ? c.ropeFreqScale : null,
            yarnOrigCtx: Number.isInteger(c.yarnOrigCtx) && c.yarnOrigCtx > 0 ? c.yarnOrigCtx : null,
            yarnExtFactor: typeof c.yarnExtFactor === "number" && isFinite(c.yarnExtFactor) ? c.yarnExtFactor : null,
            yarnAttnFactor: typeof c.yarnAttnFactor === "number" && isFinite(c.yarnAttnFactor) ? c.yarnAttnFactor : null,
            yarnBetaSlow: typeof c.yarnBetaSlow === "number" && isFinite(c.yarnBetaSlow) ? c.yarnBetaSlow : null,
            yarnBetaFast: typeof c.yarnBetaFast === "number" && isFinite(c.yarnBetaFast) ? c.yarnBetaFast : null,
        };
    }

    _modelBuffers() {
        // The child whose model is currently served (the selected default while it is loaded,
        // else the most recently loaded one), not merely the last one spawned. With several
        // resident models the placement report must describe the instance the status line names.
        if (!this.pool) return null;
        const loaded = this.pool.loadedIds();
        if (!loaded.length) return null;
        let id = this._defaultId;
        if (!id || loaded.indexOf(id) === -1) id = loaded[loaded.length - 1];
        const record = this.children && this.children[id];
        return record && record.server ? record.server.modelBuffers : null;
    }

    // The engine's fit decision for the same child the placement report reads (raw lines; see
    // ServerProcess.newFitReport).
    _fitReport() {
        if (!this.pool) return null;
        const loaded = this.pool.loadedIds();
        if (!loaded.length) return null;
        let id = this._defaultId;
        if (!id || loaded.indexOf(id) === -1) id = loaded[loaded.length - 1];
        const record = this.children && this.children[id];
        return record && record.server ? record.server.fitReport : null;
    }

    // --- Idle unload (`unload after idle`, spec §3.3 as our policy) -------------------------
    //
    // This is deliberately the front door's own policy rather than a llama.cpp argument: each
    // model is a plain per-model server, and the old router's `--sleep-idle-seconds` (which the
    // preset parser never actually applied) is not passed to children. A loaded model's last
    // routed use is recorded; when it has been idle longer than the configured seconds the child
    // is stopped and the next request starts it again. 0/absent means never.

    _idleMs() {
        const s = Number(this.config.sleepIdleSeconds);
        return (isFinite(s) && s > 0) ? s * 1000 : 0;
    }

    _touchUse(id) {
        if (id) this._lastUsed[id] = this._now();
    }

    _startIdleTimer() {
        this._stopIdleTimer();
        const idleMs = this._idleMs();
        if (!idleMs) return;
        const self = this;
        // Checking several times per idle window keeps the actual unload close to the configured
        // value without polling hard; the cap keeps a long (minutes) window cheap.
        const period = Math.max(100, Math.min(idleMs, 1000));
        this._idleTimer = setInterval(function () { self._sweepIdle(); }, period);
        if (this._idleTimer && typeof this._idleTimer.unref === "function") this._idleTimer.unref();
    }

    _stopIdleTimer() {
        if (this._idleTimer) { clearInterval(this._idleTimer); this._idleTimer = null; }
    }

    // Stop every loaded child idle beyond the configured seconds. Returns a promise that settles
    // after the stops have been queued through the pool, so a caller (a test, or teardown) can
    // observe the result. Never throws.
    //
    // A candidate is only stopped when its own /slots says it is not working: `_touchUse` fires
    // when a request is *routed*, so a generation that runs longer than the idle window would
    // otherwise be killed mid-stream. A child whose /slots cannot be read is treated as working
    // for this tick (conservative), so an in-flight response is never truncated.
    _sweepIdle() {
        const idleMs = this._idleMs();
        const pool = this.pool;
        if (!idleMs || !pool || this.state.status !== "ready") return Promise.resolve();
        const loaded = pool.loadedIds();
        const now = this._now();
        // Forget tracking for models that are no longer loaded (evicted, stopped, failed).
        for (const id in this._lastUsed) {
            if (loaded.indexOf(id) === -1) delete this._lastUsed[id];
        }
        const self = this;
        const checks = [];
        for (let i = 0; i < loaded.length; i++) {
            const id = loaded[i];
            const last = this._lastUsed[id];
            if (last === undefined) { this._lastUsed[id] = now; continue; }
            if (now - last >= idleMs) checks.push(self._idleStopIfFree(id));
        }
        return Promise.all(checks);
    }

    // Whether a child's own /slots reports any slot mid-work. The real server answers an array
    // of slot objects; anything else (or no array) counts as "not known to be busy".
    _slotsBusy(slots) {
        if (!Array.isArray(slots)) return false;
        for (let i = 0; i < slots.length; i++) {
            const slot = slots[i];
            if (slot && slot.is_processing === true) return true;
        }
        return false;
    }

    // Stop one idle candidate only if its child is not generating. Probing is bounded by the
    // caller's cadence; a failed probe refreshes last-used so the next tick re-checks rather
    // than risking a mid-stream kill.
    _idleStopIfFree(id) {
        const self = this;
        if (!this.pool || this.pool.loadedIds().indexOf(id) === -1) return Promise.resolve();
        // The front door's in-flight count is authoritative: a model with a request being
        // proxied right now is working, whatever its /slots says. Refresh and skip this tick.
        const active = (this.frontDoor && typeof this.frontDoor.activeRequests === "function")
            ? this.frontDoor.activeRequests(id) : 0;
        if (active > 0) { self._touchUse(id); return Promise.resolve(); }
        const childPort = this.ports ? this.ports[id] : undefined;
        const client = childPort === undefined ? null
            : this.createRouter("http://" + this.config.host + ":" + childPort);
        const probe = (client && typeof client.slots === "function")
            ? Promise.resolve().then(function () { return client.slots(); })
            : Promise.reject(new Error("no /slots probe"));
        return probe.then(function (slots) {
            if (self._slotsBusy(slots)) {
                // Still generating: not idle. Refresh so the next tick re-checks after it ends.
                self._touchUse(id);
                return;
            }
            // Re-check under the settled probe: a request may have routed here meanwhile.
            if (!self.pool || self.pool.loadedIds().indexOf(id) === -1) return;
            const last = self._lastUsed[id];
            if (last !== undefined && self._now() - last < self._idleMs()) return;
            delete self._lastUsed[id];
            return Promise.resolve(self.pool.stop(id)).catch(function () { /* best effort */ });
        }, function () {
            // /slots unreachable: be conservative and never stop on this tick.
            self._touchUse(id);
        });
    }

    // The model id whose child is on `port`. The pool hands healthWait the internal port it
    // allocated, and spawnChild has already recorded which id owns it. A port is reused after
    // its previous model is evicted (the shipped "models kept loaded" of 1 makes that the normal
    // case), so the mapping for a dead child must be ignored: otherwise healthWait for the new
    // child would race the evicted child's already-resolved exitPromise and report "llama-server
    // exited before becoming healthy" on a perfectly good load.
    _idForPort(port) {
        const wanted = Number(port);
        for (const id in this.ports) {
            if (Number(this.ports[id]) !== wanted) continue;
            const record = this.children && this.children[id];
            const child = record && record.server && record.server.child;
            if (child && child.pid) return id;
        }
        return null;
    }

    // The tail of a child's stderr, kept so a failed load can report the loader's own message
    // through the front door instead of only "health timeout".
    _stderrTail(id) {
        const record = this.children && this.children[id];
        return record && record.stderrTail ? String(record.stderrTail.text || "").trim() : "";
    }

    _waitForIdleTimeoutMs() {
        // An explicit millisecond cap (tests and advanced callers) wins over the option's
        // seconds. 0 is meaningful here: it disables the wait. Anything else that is not a
        // non-negative number falls through to the option.
        const rawMs = this.config.waitForIdleTimeoutMs;
        if (rawMs !== undefined && rawMs !== null) {
            const ms = Number(rawMs);
            if (isFinite(ms) && ms >= 0) return ms;
        }
        // `runtimeWaitIdleSeconds`: empty or invalid uses the shipped 30 minutes; 0 disables the
        // wait. Only a non-negative number is accepted.
        const rawSeconds = this.config.waitIdleSeconds;
        const seconds = (rawSeconds === "" || rawSeconds === null || rawSeconds === undefined)
            ? NaN : Number(rawSeconds);
        if (isFinite(seconds) && seconds >= 0) return seconds * 1000;
        return 30 * 60 * 1000;
    }

    // Wait until no request is being proxied to `id`. The front door's per-model count is
    // authoritative, so this polls it until it reaches 0. The wait is bounded by the configured
    // cap: on a cap hit it logs a warning and resolves anyway, so the pool evicts and the switch
    // completes rather than hanging on a wedged request. It never rejects - the pool's start
    // must always be allowed to proceed.
    _waitForIdle(id) {
        const self = this;
        if (!this.frontDoor || typeof this.frontDoor.activeRequests !== "function") return Promise.resolve();
        if (this.frontDoor.activeRequests(id) === 0) return Promise.resolve();
        const timeoutMs = this._waitForIdleTimeoutMs();
        // 0 disables the wait: the switch evicts at once, truncating any running generation.
        if (timeoutMs <= 0) return Promise.resolve();
        return new Promise(function (resolve) {
            const started = Date.now();
            function tick() {
                const active = (self.frontDoor && typeof self.frontDoor.activeRequests === "function")
                    ? self.frontDoor.activeRequests(id) : 0;
                if (active === 0) { resolve(); return; }
                if (Date.now() - started >= timeoutMs) {
                    self.log("waitForIdle timeout for " + id + ": " + active +
                        " request(s) still in flight after " + timeoutMs + " ms; evicting anyway");
                    resolve();
                    return;
                }
                const timer = setTimeout(tick, WAIT_FOR_IDLE_POLL_MS);
                if (timer && typeof timer.unref === "function") timer.unref();
            }
            const timer = setTimeout(tick, WAIT_FOR_IDLE_POLL_MS);
            if (timer && typeof timer.unref === "function") timer.unref();
        });
    }

    // --- Explicit unload and load (the tool-call harness use case) --------------------------
    //
    // An API caller on the same machine can free a loaded model's RAM and VRAM without
    // switching models and without stopping the runtime: POST /unload stops the child (the
    // next request for the model starts it again, in full), and POST /load starts a model
    // ahead of the first request so a harness can prewarm it after its tool call ends.
    // This is the idle-unload sweep's stop on demand: the pool removes the model, the
    // child's exit drops its port mapping and cached documents, and the door stays up.

    // Wait for the stopped child's exit to actually land. pool.stop only queues the kill;
    // the API answer means "the memory is free" only once the process is gone. Bounded, so
    // a wedged kill cannot hang the caller forever - and the pool has already removed the
    // model either way, so the runtime's own state is correct regardless.
    _awaitChildExit(id, capMs) {
        const record = this.children && this.children[id];
        if (!record || !record.server || !record.server.exitPromise) return Promise.resolve();
        return new Promise(function (resolve) {
            let settled = false;
            const done = function () { if (!settled) { settled = true; resolve(); } };
            const timer = setTimeout(done, capMs || 15000);
            if (timer && typeof timer.unref === "function") timer.unref();
            Promise.resolve(record.server.exitPromise).then(function () { clearTimeout(timer); done(); },
                function () { clearTimeout(timer); done(); });
        });
    }

    // Stop `id`'s child, or every loaded child when `id` is absent. A model with a request
    // in flight is reported busy instead of stopped: the caller wants memory now, but a
    // generation it does not know about is not ours to truncate - the busy list is the
    // signal to retry once that request has ended. Unloading an unloaded model is a
    // success with nothing to do, so a retry after a race is harmless.
    async unloadModel(id) {
        if (this.state.status !== "ready" || !this.pool) {
            throw new Error("The runtime is not serving, so there is no model to unload.");
        }
        const wanted = (id === undefined || id === null || id === "") ? null : String(id);
        if (wanted !== null && (!this._entries || !this._entries[wanted])) {
            throw new Error("unknown model: " + wanted);
        }
        const pool = this.pool;
        const targets = wanted ? [wanted] : pool.loadedIds().slice();
        const result = { unloaded: [], busy: [] };
        for (let i = 0; i < targets.length; i++) {
            const target = targets[i];
            if (pool.loadedIds().indexOf(target) === -1) continue;
            const active = (this.frontDoor && typeof this.frontDoor.activeRequests === "function")
                ? this.frontDoor.activeRequests(target) : 0;
            if (active > 0) { result.busy.push(target); continue; }
            await pool.stop(target);
            await this._awaitChildExit(target);
            result.unloaded.push(target);
        }
        return result;
    }

    // Start `id`'s child now, ahead of the first request. Already-loaded is a success (the
    // pool refreshes its recency, which also shields the model from eviction). A cold load
    // resolves when the child reports healthy - minutes for a large model, so the request
    // stays open that long by design.
    async loadModel(id) {
        if (this.state.status !== "ready" || !this.pool) {
            throw new Error("The runtime is not serving, so there is no model to load.");
        }
        const wanted = String(id === undefined || id === null ? "" : id);
        const entry = this._entries ? this._entries[wanted] : null;
        if (!entry) throw new Error("unknown model: " + wanted);
        const already = this.pool.loadedIds().indexOf(wanted) !== -1;
        try {
            await this.pool.ensure(wanted, entry);
        } catch (err) {
            // Surface the failed child's own stderr, in full - the same account a request
            // that triggers the load receives (see ensureModel's wiring).
            const tail = this._stderrTail(wanted);
            const wrapped = new Error(tail || (err && err.message) || "failed to load");
            wrapped.cause = err;
            wrapped.stderrTail = tail;
            throw wrapped;
        }
        // A load the caller asked for counts as a use, exactly like the start preload: the
        // idle sweep must not stop a freshly loaded model on its first tick.
        this._touchUse(wanted);
        return { loaded: wanted, alreadyLoaded: already };
    }

    // What an unload would free, per loaded model: the engine's own memory breakdown, parsed
    // (see parseMemoryBreakdown). The numbers come from the load's winning placement, and the
    // KV cache is allocated in full up front, so the load-time figure is what the child holds
    // steady until it stops. An unloaded model frees nothing; a named unknown id throws (the
    // door's route validation answers 404 before this runs). Absent `id` reports every loaded
    // model; a named loaded-one answers with only that entry, `loaded: false` when it is down.
    memoryFor(id) {
        const wanted = (id === undefined || id === null || id === "") ? null : String(id);
        if (wanted !== null && (!this._entries || !this._entries[wanted])) {
            throw new Error("unknown model: " + wanted);
        }
        const loadedIds = this.pool ? this.pool.loadedIds() : [];
        const ids = wanted ? [wanted] : loadedIds.slice();
        const models = [];
        let totalVram = 0;
        let totalRam = 0;
        for (let i = 0; i < ids.length; i++) {
            const target = ids[i];
            if (loadedIds.indexOf(target) === -1) {
                models.push({ id: target, loaded: false });
                continue;
            }
            const record = this.children ? this.children[target] : null;
            const lines = (record && record.server && record.server.fitReport &&
                record.server.fitReport.breakdown) || [];
            const parsed = parseMemoryBreakdown(lines);
            let vramSelf = 0;
            for (let d = 0; d < parsed.devices.length; d++) vramSelf += parsed.devices[d].selfMiB;
            const ramSelf = parsed.host ? parsed.host.selfMiB : 0;
            totalVram += vramSelf;
            totalRam += ramSelf;
            models.push(Object.assign({ id: target, loaded: true, vramMiB: vramSelf, ramMiB: ramSelf },
                (parsed.devices.length || parsed.host) ? { breakdown: parsed } : {}));
        }
        return { models: models, totalVramMiB: totalVram, totalRamMiB: totalRam,
            basis: "engine memory breakdown at load" };
    }

    async start(models, opts) {
        if (this.state.status === "starting" || this.state.status === "ready") {
            throw new Error(`Runtime is already ${this.state.status}`);
        }
        const token = ++this._startSeq;
        let attemptedBackend = null;
        // A restart starts from a clean policy state: no timer from a previous run, no stale
        // use times or cached child documents.
        this._stopIdleTimer();
        this._lastUsed = {};
            this._childProps = {};
            this._reasoningCaps = {};
            this._entries = {};
            this._set({ status: "starting", error: null, note: null });
        let door = null;
        let pool = null;
        try {
            const payload = this.resolvePayload(this.config);
            // What this payload's llama-server accepts (lib/Capabilities.js). Resolved once per
            // start: it feeds ModelArgs' argv filter, the pool's children and the status/engine
            // reporting. A null set filters nothing - the legacy full-argv behaviour.
            this._capabilities = this.resolveCapabilities
                ? this.resolveCapabilities(payload)
                : null;
            this._activeRuntime = {
                tag: (payload.manifest && payload.manifest.version) || null,
                variant: Capabilities.variantOf((payload.manifest && payload.manifest.version) || "")
            };
            const bad = this.verifyPayload(payload);
            if (bad.length) throw new Error(`Runtime payload is corrupted: ${bad.join(", ")}`);
            // Two packs claiming the same file (two ROCm graphics families, or a ROCm 6 and a
            // ROCm 7 pack) verify against whichever one is on disk, so the start is not
            // refused - but the merged runtime mixes two backends' libraries and cannot be
            // trusted. Name the descriptors so the log alone says what to delete.
            const contested = (payload.packs && payload.packs.conflicts) || [];
            if (contested.length) {
                const descriptors = {};
                for (const c of contested) for (const d of c.descriptors) if (d) descriptors[d] = true;
                this.log("WARNING: several backend packs are installed and claim the same files (" +
                    Object.keys(descriptors).join(", ") + "): keep only the one for your GPU and " +
                    "delete the other's descriptor and files. Contested: " +
                    contested.map(function (c) { return c.file; }).join(", "));
            }
            const installed = payload.manifest.platforms[this.config.platformKey].backends;
            const packFileNames = (payload.packs && payload.packs.files)
                ? Object.keys(payload.packs.files) : null;
            const preference = (opts && opts.forceCpu) ? "cpu" : this.config.backendPreference;
            // The library folder the probe and the server children run with: the user's extra
            // folder when set, possibly widened by the standard HIP SDK location probe below.
            let effectiveLibDir = this.config.libDir || null;
            // The device probe must run with the same library search path as the spawned
            // server children, or a backend whose libraries live in that folder stays
            // invisible to the selection even though the model server itself would have
            // loaded it fine.
            const envFor = (libDir) => buildSpawnEnv(libDir, this._platform) || undefined;
            // The probe returns { stdout, stderr } in production: the device list prints on
            // stdout, but a backend DLL that fails to load reports on stderr, which is the
            // single most useful line when a pack is installed yet finds no device. A plain
            // string (tests, older callers) is accepted and treated as stdout-only.
            let probe = await this.listDevices(payload.serverBinary, envFor(effectiveLibDir));
            let rawDevices = typeof probe === "string" ? probe : String((probe && probe.stdout) || "");
            let probeStderr = typeof probe === "string" ? "" : String((probe && probe.stderr) || "");
            let devices = parseDeviceList(rawDevices);
            this._assertLive(token);
            // The Windows HIP SDK never adds its bin folder to the PATH, so a correctly
            // installed ROCm pack still finds no device when this process lacks the folder.
            // Probe the standard install location once and adopt it for this start - the
            // probe AND the server children - when it holds a usable SDK, instead of failing
            // (explicit rocm) or silently staying on a lower-priority backend (auto). The
            // adoption is always logged, so a "Backend: rocm" can be traced to the folder
            // that made it possible.
            let autoLibDir = null;
            if (rocmAutoProbeApplies({
                platform: this._platform, libDir: this.config.libDir,
                installed, devices, preference
            })) {
                const candidates = this.standardLibDirs
                    ? this.standardLibDirs({ packGeneration: rocmPackGeneration(packFileNames) })
                    : [];
                if (candidates.length) {
                    autoLibDir = candidates[0];
                    this.log("no ROCm device detected; retrying the device probe with the HIP SDK found at " + autoLibDir);
                    effectiveLibDir = autoLibDir;
                    this._assertLive(token);
                    probe = await this.listDevices(payload.serverBinary, envFor(effectiveLibDir));
                    rawDevices = typeof probe === "string" ? probe : String((probe && probe.stdout) || "");
                    probeStderr = typeof probe === "string" ? "" : String((probe && probe.stderr) || "");
                    devices = parseDeviceList(rawDevices);
                } else {
                    this.log("no ROCm device detected, and no usable HIP SDK in the standard install location");
                }
            }
            // One backend can be left out of the automatic order for this start (see
            // opts.skipBackend): a backend that cannot run on the installed card - no kernels
            // for it, or only ones this driver cannot translate (KernelImageFailure) - has
            // already been tried and cannot work, so the next one is the only sensible choice.
            const skipBackend = (opts && opts.skipBackend) && !preference ? String(opts.skipBackend) : null;
            if (skipBackend) this.log("leaving the " + skipBackend + " backend out for this start (it could not run on this GPU)");
            const selection = selectBackend({
                installedBackends: installed,
                devices,
                preference: preference,
                exclude: skipBackend ? [skipBackend] : []
            });
            // Detection used to be invisible: when it found nothing, the start went to CPU and
            // nothing recorded why. Log what was seen and why the choice was made, so a
            // "Backend: cpu" on a machine with a working GPU can be diagnosed from the log.
            this.log("devices: " + (devices.length
                ? devices.map(function (d) { return d.token + " " + d.name + " " + d.memoryMiB + " MiB"; }).join("; ")
                : "(none detected)") +
                " -> backend " + selection.backend + " (" + selection.reason + ")" +
                (opts && opts.forceCpu ? " [CPU forced]" : "") +
                (autoLibDir ? " [HIP SDK: " + autoLibDir + "]" : ""));
            // When the device probe printed something that parsed to nothing, the format has
            // drifted (or the output went to stderr): show the raw text, or the "none detected"
            // line above would hide the actual output from whoever is diagnosing the machine.
            if (!devices.length && rawDevices.trim()) {
                this.log("--list-devices output could not be parsed:\n" + rawDevices.trim());
            }
            // Backend load failures travel on the probe's stderr even when OTHER backends
            // listed fine. With nothing detected, stderr is where the reason lives; surface
            // it so automatic mode's CPU fallback is explainable too.
            if (!devices.length && probeStderr.trim()) {
                this.log("the device probe reported on stderr:\n" + probeStderr.trim());
            }
            // A specific backend was picked and cannot be used: the start ends here with the
            // reason instead of silently running on another backend. Only automatic mode
            // (no preference) falls through the priority order.
            if (!selection.backend) {
                let message = strictBackendError(preference, selection.reason, installed, devices);
                const detail = backendFailureDetail(preference, selection.reason, probeStderr, packFileNames);
                if (detail) message += "\n" + detail;
                if (autoLibDir) {
                    message += "\nThe HIP SDK found at " + autoLibDir + " was probed as well, " +
                        "but still produced no ROCm device.";
                }
                this.log("the requested backend is not usable: " + message);
                throw new Error(message);
            }
            attemptedBackend = selection.backend;
            const device = (devices || []).find((d) => d.token === selection.device) || null;
            // The public port is used exactly or the start fails: scanning forward would
            // publish an address the user did not configure. The same exact-or-fail rule the
            // single router used applies to the front door.
            const port = await this.findFreePort({
                preferred: this.config.port,
                start: 8730, end: 8830, host: this.config.host
            });
            this._assertLive(token);
            // The effective entries (StartConfig already applied every model's profile and the
            // runtime tuning). The size-based load-mode recommendation is resolved here because
            // only now is the selected device known.
            const resolvedModels = this._applyLoadModeForFit(models, selection, device);
            this._selectedDevice = selection.device || null;
            // The card's own name, for the status and for advice that depends on which card
            // it is (see KernelImageFailure).
            this._selectedDeviceName = device ? device.name : null;

            const entryById = {};
            const ids = [];
            for (let i = 0; i < resolvedModels.length; i++) {
                const entry = resolvedModels[i];
                if (entry && entry.id) { entryById[entry.id] = entry; ids.push(entry.id); }
            }
            this._entries = entryById;
            this._defaultId = (opts && opts.defaultId) ? String(opts.defaultId) : (ids[0] || "");

            const self = this;
            const host = this.config.host;
            // The children run with the same library folder the (possibly retried) device
            // probe saw: the user's extra folder, or the standard HIP SDK location the
            // auto-probe adopted.
            const spawnEnv = buildSpawnEnv(effectiveLibDir, this._platform);
            const ports = this.ports = {};
            const children = this.children = {};
            const exitDeferred = this._exitDeferred = this._newExitDeferred();

            pool = ModelPool.createModelPool({
                host: host,
                // The active payload's flag set, so the pool's own argv build (ModelPool
                // startNow) filters exactly like the manager's spawnChild does.
                capabilities: this._capabilities || null,
                maxLoaded: function () { return self.config.modelsMax; },
                planStart: EvictionPolicy.planStart,
                // A switch never aborts the outgoing model's in-flight generation: the pool
                // waits for it to drain, bounded by waitForIdleTimeoutMs, before evicting.
                waitForIdle: function (id) { return self._waitForIdle(id); },
                // Production wiring: Ports.resolvePort for a free internal port.
                freePort: function () {
                    return self.findFreePort({ start: 8730, end: 8830, host: host });
                },
                // Production wiring: RouterClient.waitForHealth against the child's own port. The
                // pool passes the id it just spawned; the port lookup is only a fallback.
                healthWait: function (childPort, childId) {
                    const id = childId || self._idForPort(childPort);
                    const record = id ? self.children[id] : null;
                    const client = self.createRouter("http://" + host + ":" + childPort);
                    // A large model can take several minutes to load from a cold disk: the
                    // engine's fit alone runs for seconds, then every tensor is read. The
                    // health timeout is therefore a chunk budget, not the whole budget - as
                    // long as the child process is still alive it is still loading, so keep
                    // waiting. A single 120 s wait killed healthy slow loads, and the start
                    // then fell back to CPU: "Backend: cpu" on machines with a working GPU,
                    // plus the whole model read from disk twice. A child that exits still
                    // fails the load at once (the exited race below, with its exit reason),
                    // and the hard cap stops a wedged child from hanging the start forever.
                    const CHUNK_MS = 120000;
                    const HARD_CAP_MS = self.healthHardCapMs;
                    const startedAt = Date.now();
                    const alive = function () {
                        return !((record && record.server && record.server.running === false));
                    };
                    let firstError = null;
                    const ready = (async function () {
                        for (;;) {
                            if (Date.now() - startedAt > HARD_CAP_MS) {
                                throw new Error("llama-server did not become healthy within " +
                                    Math.round((Date.now() - startedAt) / 1000) + " s (last: " +
                                    (firstError ? firstError.message : "waiting") + ")");
                            }
                            try {
                                return await self.waitForHealth(client, { timeoutMs: CHUNK_MS });
                            } catch (err) {
                                if (!firstError) firstError = err;
                                if (!alive()) throw err;
                                // Still running: it is loading. Wait another chunk.
                            }
                        }
                    })();
                    // A child that exits before becoming healthy fails the load at once instead
                    // of waiting out the health timeout; a short pause lets its final stderr
                    // flush so the tail is in hand when the error is built. The child's own
                    // stderr travels with the error IN FULL (message + err.stderrTail) - a
                    // trimmed version of the server's account of its own death hides exactly
                    // the line that names the cause, so a failed start shows WHY it died.
                    const exited = (record && record.server && record.server.exitPromise)
                        ? record.server.exitPromise.then(function (result) {
                            return new Promise(function (resolve) { setTimeout(resolve, 150); }).then(function () {
                                const tail = record && record.stderrTail ? String(record.stderrTail.text || "").trim() : "";
                                const err = new Error("llama-server exited before becoming healthy" +
                                    (result && result.code != null ? " (exit code " + result.code + ")" : "") +
                                    (result && result.signal ? " (signal " + result.signal + ")" : "") +
                                    (tail ? "\n" + tail : ""));
                                err.stderrTail = tail;
                                throw err;
                            });
                        })
                        : new Promise(function () {});
                    return Promise.race([ready, exited]).then(function (res) {
                        // Best effort: capture the running child's own /props so a /props read
                        // through the front door can answer with the instance's real document
                        // (and its chat template). Never fail a load over this - an older build
                        // without --jinja may not expose it.
                        if (id && typeof client.props === "function") {
                            return Promise.resolve().then(function () { return client.props(); })
                                .then(function (props) {
                                    if (props && typeof props === "object" && !Array.isArray(props)) {
                                        self._childProps[id] = props;
                                        // Reasoning capabilities are a per-model fact read from
                                        // the child itself, at the same capture as the template:
                                        // which template features it advertises, and which effort
                                        // values its own validator accepts.
                                        self._reasoningCaps[id] = ReasoningCaps.fromProps(props);
                                        self._reasoningCapsLast[id] = self._reasoningCaps[id];
                                        // The token that opens a thinking block, so that "no thinking"
                                        // can be barred rather than only asked. Read from the child
                                        // after it is up, in the background: it is two small requests
                                        // to the chat template, and a load never waits for it nor
                                        // fails over it. Until it arrives, "off" is a request.
                                        ThinkingMarker.find(client).then(function (found) {
                                            if (!found) return;
                                            // The model may have been stopped or reloaded meanwhile;
                                            // a marker found for one load dresses that load's caps only.
                                            if (self._childProps[id] !== props) return;
                                            self._reasoningCaps[id] = ReasoningCaps.withThinkingToken(self._reasoningCaps[id], found);
                                            self._reasoningCapsLast[id] = self._reasoningCaps[id];
                                            self.log(id + ": thinking is opened with the token " + found.marker +
                                                " (id " + found.token + "); while thinking is off it is barred");
                                        }, function () { /* no marker: off stays a request to the model */ });
                                    }
                                    if (props && typeof props.chat_template === "string") {
                                        self._chatTemplates[id] = props.chat_template;
                                    }
                                    return res;
                                }, function () { return res; });
                        }
                        return res;
                    });
                },
                spawnChild: function (poolArgs) {
                    // The pool emitted { host, port }; read the model id and the internal port
                    // back out and rebuild the full argv with the manager's globals.
                    const id = argValue(poolArgs, "--alias");
                    const childPort = Number(argValue(poolArgs, "--port"));
                    const entry = entryById[id];
                    const args = ModelArgs.buildModelArgs(entry, self._globals(childPort, self._selectedDevice),
                        self._capabilities);
                    // A previous attempt for this id (normally a failed load) may still leave a
                    // record with its stderr tail. The fresh child must not inherit it, and the
                    // old child's cached /props must not be served for the new instance; its
                    // reasoning capabilities must die with them, or the new instance would be
                    // judged by its predecessor's facts.
                    delete children[id];
                    delete self._chatTemplates[id];
                    delete self._childProps[id];
                    delete self._reasoningCaps[id];
                    // Keep the tail of the child's own stderr. A load failure reports this
                    // VERBATIM to the client ("<id> failed to load: <this>"), and the
                    // start-retry parser reads the fit's decision lines out of it - those print
                    // EARLY in the load (before the multi-KB metadata dump), so the window must
                    // span from them to the child's death (a real failed start measured
                    // ~19 KB; large MoE dumps run bigger, hence the 256 KiB bound). stderr
                    // only; stdout is not an error channel.
                    const stderrTail = { text: "" };
                    const server = self.createServer({
                        serverBinary: payload.serverBinary, args: args, cwd: payload.dir, env: spawnEnv,
                        onLog: function (stream, text) {
                            if (stream !== "stderr") return;
                            stderrTail.text = (stderrTail.text + String(text || "")).slice(-262144);
                        }
                    });
                    server.start();
                    ports[id] = childPort;
                    children[id] = { server: server, args: args, port: childPort, stderrTail: stderrTail };
                    self._lastChildId = id;
                    // The child the compatibility `server` handle reports: its pid is the pid the
                    // console records for orphan recovery.
                    self._activeServer = server;
                    const adapter = {
                        pid: server && server.child ? server.child.pid : null,
                        server: server,
                        onExit: null,
                        killed: false,
                        kill: function (opts) {
                            adapter.killed = true;
                            if (self._activeServer === server) self._activeServer = null;
                            try {
                                const stopping = server.stop(opts);
                                if (stopping && typeof stopping.catch === "function") stopping.catch(function () {});
                            } catch (err) { /* best effort */ }
                        },
                        killSync: function () {
                            adapter.killed = true;
                            if (self._activeServer === server) self._activeServer = null;
                            try { if (server && typeof server.killNow === "function") server.killNow(); }
                            catch (err) { /* best effort */ }
                        }
                    };
                    // A real child's own exit must reach the pool (removing it from `loaded`) and
                    // settle the compatibility exitPromise once nothing is loaded and nothing is
                    // starting, which is the "the server died" signal the console watches.
                    if (server.exitPromise && typeof server.exitPromise.then === "function") {
                        server.exitPromise.then(function (result) {
                            if (adapter.onExit) adapter.onExit();
                            if (self._activeServer === server) self._activeServer = null;
                            // Drop the dead child's port mapping so a later child that reuses the
                            // port is the one _idForPort resolves.
                            if (self.ports[id] === childPort) delete self.ports[id];
                            // The dead child's cached documents are no longer valid. A newer child
                            // that already replaced this id keeps its own cache.
                            if (!self.children[id] || self.children[id].server === server) {
                                delete self._chatTemplates[id];
                                delete self._childProps[id];
                                delete self._reasoningCaps[id];
                                delete self._lastUsed[id];
                            }
                            // A deliberately killed child (the pool evicted it or cleaned up a
                            // failed load) must never settle the compatibility exitPromise: the
                            // runtime is not dead, and the console watching that promise would
                            // otherwise stop the whole runtime and make the failure unretryable.
                            if (!adapter.killed && self.state.status === "ready" && self.pool &&
                                self.pool.loadedIds().length === 0 && !self.pool.busy()) {
                                self._resolveExit(result);
                            }
                        }, function () { /* an exit error is not a start failure */ });
                    }
                    return adapter;
                }
            });

            door = FrontDoor.createFrontDoor({
                host: host,
                port: port,
                getModels: function () { return ids.slice(); },
                ensureModel: function (id) {
                    // Every request routed to a loaded model is its last use; the idle-unload
                    // sweep stops a child that has gone longer than sleepIdleSeconds without one.
                    self._touchUse(id);
                    return pool.ensure(id, entryById[id]).catch(function (err) {
                        // Surface the failed child's own stderr, in full. The front door turns
                        // this into "<id> failed to load: <message>", and the retained tail is
                        // the server's own account of why it died - cutting it to an excerpt
                        // hides the line that names the cause.
                        const tail = self._stderrTail(id);
                        const wrapped = new Error(tail ||
                            (err && err.message) || "failed to load");
                        wrapped.cause = err;
                        wrapped.stderrTail = tail;
                        throw wrapped;
                    });
                },
                // The control routes (POST /unload and /load): the same stop the idle sweep
                // makes, on demand, and a start ahead of the first request. Absent `id`
                // unloads every loaded model.
                unloadModel: function (id) { return self.unloadModel(id); },
                loadModel: function (id) { return self.loadModel(id); },
                // GET /memory: what an unload would free, per loaded model. A status read -
                // never starts or stops anything.
                memoryFor: function (id) { return self.memoryFor(id); },
                // Read-only: must never start a model as a side effect of a status read.
                loadedPort: function (id) {
                    if (pool.loadedIds().indexOf(id) === -1) return null;
                    return ports[id] === undefined ? null : ports[id];
                },
                defaultId: function () { return self._defaultId; },
                // Per-model reasoning capabilities derived from each loaded child's own /props.
                // The front door reads these to decide how a request asking for reasoning is
                // honoured; the safe default (no effort support) applies to anything unknown.
                capsFor: function (id) { return self.capsFor(id); },
                getProps: function (id) {
                    // While the model is loaded, answer with its own /props, captured from its
                    // port when it became healthy: llama.cpp may adjust n_ctx from the value we
                    // requested, and clients must be told the real one. Only an unloaded model
                    // (or a child that never exposed /props) falls back to the configured entry.
                    if (pool.loadedIds().indexOf(id) !== -1 && self._childProps[id]) {
                        return self._childProps[id];
                    }
                    const props = RuntimeInfo.buildProps(entryById[id], { totalSlots: 1 });
                    // The loaded child's own template, captured when it became healthy, so
                    // readTemplate can read it through the front door's /props.
                    const template = self._chatTemplates[id];
                    if (typeof template === "string" && template) props.chat_template = template;
                    return props;
                },
                getModelsList: function () {
                    return RuntimeInfo.buildModelsList(resolvedModels, pool.loadedIds(),
                        self._reasoningCapsLast);
                }
            });

            // Publish the handles BEFORE the awaits. A stop() arriving while the door is starting
            // or a model is loading can then tear them down; because the front door may still be
            // in listen(), its stop is deferred to the start routine's cancellation path.
            this.pool = pool;
            this.frontDoor = door;
            this.server = this._makeServerHandle(exitDeferred);
            this._doorStarting = true;
            try {
                await door.start();
            } finally {
                this._doorStarting = false;
            }
            this._assertLive(token);

            // Preload the selected (default) model, exactly as the old router loaded a model at
            // start. A request for another model evicts it under `models kept loaded`. A failure
            // here (health timeout, child exit) rejects the start and the catch below tears the
            // door and any child down, so a failed start leaves nothing running. A stop() landing
            // mid-load cancels the pool child and the token check below aborts the start.
            const defaultEntryId = entryById[this._defaultId] ? this._defaultId : (ids[0] || null);
            if (defaultEntryId) {
                await pool.ensure(defaultEntryId, entryById[defaultEntryId]);
                // The preloaded model counts as just used, so idle unload does not stop it the
                // moment the sweep first runs.
                this._touchUse(defaultEntryId);
            }
            this._assertLive(token);

            const baseUrl = `http://${this.config.host}:${port}`;
            this.client = this.createRouter(baseUrl);
            // Arm the idle-unload policy for this run (a no-op when sleepIdleSeconds is 0).
            this._startIdleTimer();
            return this._set({
                status: "ready", backend: selection.backend, device: selection.device,
                // Why this backend was chosen ("device-available:vulkan", "cpu-fallback", ...).
                // describeStatus's callers could never explain a "Backend: cpu" before, because
                // the reason was computed and then dropped.
                backendReason: selection.reason,
                port, baseUrl, models: ids, error: null,
                // A successful start is always owned by this window. Setting ownership here (as
                // well as in stop and the error path) means a previous attach cannot leak its
                // attached/owner flags into an owned run through Object.assign's merge.
                attached: false, owner: null,
                // Which load modes were chosen for this start, so the caller can report them.
                loadModes: this._pendingLoadModes || {},
                // Size of the selected card, so the caller can sanity-check any placement it
                // reads back from the server's log against what can physically fit.
                deviceMemoryMiB: device ? device.memoryMiB : null,
                deviceName: device ? device.name : null,
                // The front door is up, with the selected model preloaded. Other models load on
                // demand and are evicted by `models kept loaded`.
                frontDoor: true,
                loadedModels: pool.loadedIds()
            });
        } catch (err) {
            // A failed start is a diagnostic event in its own right: log it even though the
            // error also travels to the caller, so the console carries the failure even when
            // nobody is watching the status field. A deliberate stop landing mid-start is not
            // a failure and must not read as one.
            if (!err || !err.cancelled) {
                this.log("start failed: " + String((err && err.message) || err));
            }
            // Idempotent cleanup: a concurrent stop() may already have torn these down.
            this._stopIdleTimer();
            if (pool) { try { pool.stopAll(); } catch (e) { /* best effort */ } }
            if (door) {
                try { await door.stop(); } catch (e) { /* best effort */ }
            }
            if (this.pool === pool) this.pool = null;
            if (this.frontDoor === door) this.frontDoor = null;
            this._activeServer = null;
            this.server = null;
            this.client = null;
            this.children = {};
            this.ports = {};
            this._chatTemplates = {};
            this._childProps = {};
            this._reasoningCaps = {};
            this._lastUsed = {};
            this._entries = {};
            this._lastChildId = null;
            this._defaultId = "";
            this._resolveExit();
            // Only report the error if this start is still the current one; a stop() that
            // cancelled it already reported "stopped".
            if (this._startSeq === token) {
                this._set({
                    status: "error", error: String((err && err.message) || err), backend: attemptedBackend,
                    // The card and backend that were tried, so a caller can tell the user which
                    // pack to install when the failure was "no kernels for this GPU".
                    deviceName: this._selectedDeviceName,
                    attached: false, owner: null
                });
            }
            throw err;
        }
    }

    // The compatibility `server` handle: the console/app read `child` (for the pid to record) and
    // watch `exitPromise` for a server death. `child` is the currently loaded model child, and
    // `exitPromise` settles when the last loaded child exits or the runtime is torn down.
    _makeServerHandle(exitDeferred) {
        const self = this;
        return {
            opts: {},
            get child() { return self._activeServer ? self._activeServer.child : null; },
            get modelBuffers() { return self._modelBuffers(); },
            get fitReport() { return self._fitReport(); },
            get exitPromise() { return exitDeferred.promise; },
            // stop({ timeoutMs }) is honoured: the grace reaches every child's own stop (see
            // ModelPool.killChild), so a caller that budgets a short shutdown gets it.
            stop: function (opts) { return self._teardown(opts); }
        };
    }

    // Stop the front door and every model child. Ownership rules are unchanged: an attached
    // runtime has neither a door nor a pool here, so nothing it does not own is ever stopped.
    // Also cancels any in-flight start via the sequence bump. `opts` (optional `{ timeoutMs }`)
    // is the stop grace handed to every child, so `server.stop({ timeoutMs })` is honoured.
    async _teardown(opts) {
        this._startSeq++;
        this._stopIdleTimer();
        const pool = this.pool;
        if (pool) {
            this.pool = null;
            try { pool.stopAll(opts); } catch (err) { /* best effort */ }
        }
        const door = this.frontDoor;
        if (door && !this._doorStarting) {
            // Only close a door whose listen() has settled: closing mid-listen would leave the
            // start promise pending forever. A door still starting is closed by the start's
            // cancellation path after listen() completes.
            this.frontDoor = null;
            try { await door.stop(); } catch (err) { /* best effort */ }
        }
        this._activeServer = null;
        this.children = {};
        this.ports = {};
        this._chatTemplates = {};
        this._childProps = {};
        this._reasoningCaps = {};
        this._lastUsed = {};
        this._entries = {};
        this._lastChildId = null;
        this._defaultId = "";
        this.server = null;
        this.client = null;
        this._resolveExit();
    }

    // Synchronous child kill for process-exit paths that cannot await the door. The async
    // pool stop is still issued (it does the bookkeeping), but the sync pass is what can
    // actually complete during exit, so no llama-server - loaded or mid-load - outlives it.
    stopAllChildren() {
        if (this.pool) {
            try { this.pool.stopAll(); } catch (err) { /* best effort */ }
            try { if (typeof this.pool.stopAllSync === "function") this.pool.stopAllSync(); } catch (err) { /* best effort */ }
        }
    }

    // What the loaded child for this model can do about reasoning, derived from the child's own
    // /props when it became healthy. A model that is not loaded, or whose /props never arrived,
    // reports no effort support: the safe direction, because the request is then honoured through
    // the chat-template channel every supporting template reads. Never throws, never undefined.
    // The configured server default travels with it: the front door needs to know that the default
    // is "off" to complete it for a template the server's own switch (--reasoning off) cannot reach.
    capsFor(id) {
        const caps = id ? this._reasoningCaps[id] : null;
        const known = caps || { supportsEffort: false, supportsPreserve: false, efforts: null, rejected: null, off: false,
            enableThinking: false, canDisable: false, thinkingMarker: null, thinkingToken: null };
        // The "off" default, or an effort default of "none", which means the same thing to the front
        // door; and "no thinking at all" when the budget is 0.
        const defaultOff = this.config.reasoning === "off" || this.config.reasoningEffort === "none";
        const barThinking = this.config.reasoningBudget === 0;
        if (!defaultOff && !barThinking) return known;
        return Object.assign({ defaultOff: defaultOff, barThinking: barThinking }, known);
    }

    // The pids of every currently loaded model child, in pool (LRU) order. The console records
    // them so a --stop that finds the launcher already dead can stop all of them, not just the
    // one the compatibility `server` handle reports. Empty when nothing is loaded or stopped.
    loadedChildPids() {
        const ids = this.pool ? this.pool.loadedIds() : [];
        const out = [];
        for (let i = 0; i < ids.length; i++) {
            const record = this.children && this.children[ids[i]];
            const child = record && record.server && record.server.child;
            const pid = child && child.pid;
            if (typeof pid === "number" && pid > 0) out.push(pid);
        }
        return out;
    }

    async stop() {
        await this._teardown();
        return this._set({
            status: "stopped", backend: null, device: null,
            port: null, baseUrl: null, models: [], error: null,
            // Stopping is a full ownership reset, so a later start cannot inherit an old attach.
            attached: false, owner: null,
            frontDoor: false, loadedModels: []
        });
    }
}

module.exports = { RuntimeManager, DEFAULT_CONFIG, buildSpawnEnv, argValue };
