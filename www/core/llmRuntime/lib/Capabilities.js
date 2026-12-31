// www/core/llmRuntime/lib/Capabilities.js
//
// What the ACTIVE runtime payload's llama-server actually accepts. SLR Translator's local
// runtime works against either llama.cpp line: the Unsloth mix builds the app is shipped with
// (the upstream engine plus that fork's published extras) or a plain ggml-org upstream build.
// The two lines disagree on their flag surface - the fork knows --fit-ubatch, --kv-resident,
// the n-gram spec families and friends; upstream does not, and upstream gains flags the fork
// may lag on. A flag the payload does not know kills every start at argv parse, so ModelArgs
// filters the argv through the set this module resolves, the stored settings survive the
// switch, and the options card says which controls are inert on the active build.
//
// The capability set is resolved from three sources, best first:
//   1. capabilities.json - the file dev/update-llama-runtime.js writes into every payload it
//      cuts (per-platform flag lists measured at cut time). Trusted only when its version
//      matches the payload's tag.
//   2. llama-server --help - run on the host's own platform, where the binary is executable.
//   3. a byte scan of the payload's common library - the same technique the updater uses for
//      the platform it cannot run: a flag's name exists in libllama-common / llama-common
//      exactly when the build knows the flag.
// When every source fails, resolve returns null and ModelArgs emits the full argv unchanged -
// the behaviour before this module existed, correct for a payload that knows everything.
"use strict";

const nodePath = require("path");

// The complete flag surface ModelArgs.buildModelArgs can emit, aliases and pair members
// included. This is the app-side twin of the updater's MODEL_ARGS_FLAGS list (which is seeded
// from here, so the two cannot drift): a flag missing from this list would be silently dropped
// by the filter once the probe fails to find it, so a meta-test parses ModelArgs.js and asserts
// every flag literal it can emit appears here (see tests/Capabilities.test.js).
const KNOWN_FLAGS = [
    // identity / network
    "-m", "--alias", "--host", "--port",
    // placement
    "--device", "--fit-target", "--fit-ctx", "--fit-ubatch", "--cpu-host-buffer",
    "-ngl", "--n-cpu-moe", "--cpu-moe", "--moe-cache-mib", "--moe-cache-cpu-share", "-ncffn",
    // server behaviour
    "--jinja", "--offline", "--metrics", "--no-webui", "--verbosity",
    "--reasoning", "--reasoning-effort", "--reasoning-budget",
    // attention / context / cache
    "--flash-attn", "-c", "--cache-type-k", "--cache-type-v", "--kv-resident",
    "--kv-unified", "--no-kv-unified", "--kv-offload", "--no-kv-offload",
    "--swa-full", "--batch-size", "--ubatch-size", "--parallel",
    "--cache-ram", "--cache-reuse", "--cache-prompt", "--cache-idle-slots",
    "--ctx-checkpoints", "--slot-save-path",
    // model files
    "--shard", "--lora", "--lora-scaled", "--chat-template-file", "--mmproj", "--no-mmproj-offload",
    "--image-min-tokens", "--image-max-tokens",
    // load
    "--load-mode", "--lazy-mode",
    // speculative decoding (draft pair)
    "--model-draft", "--spec-type", "--spec-draft-type-k", "--spec-draft-type-v",
    "--spec-draft-n-max", "--spec-draft-n-min", "--spec-draft-p-min", "--spec-draft-ngl",
    "--spec-draft-cpu-moe", "--spec-draft-n-cpu-moe", "--spec-draft-n-ubatch",
    "--spec-draft-adaptive",
    // speculative decoding (fork n-gram families)
    "--spec-ngram-simple-size-m", "--spec-ngram-simple-size-n", "--spec-ngram-simple-min-hits",
    "--spec-ngram-map-k-size-m", "--spec-ngram-map-k-size-n", "--spec-ngram-map-k-min-hits",
    "--spec-ngram-map-k4v-size-m", "--spec-ngram-map-k4v-size-n", "--spec-ngram-map-k4v-min-hits",
    "--spec-ngram-mod-n-min", "--spec-ngram-mod-n-max", "--spec-ngram-mod-n-match",
    "--lookup-cache-static", "--lookup-cache-dynamic",
    // splitting / overrides
    "--split-mode", "--tensor-split", "--main-gpu", "--override-tensor", "--override-kv",
    // threads / CPU affinity (fork scheduling knobs included)
    "--threads", "--threads-batch",
    "--cpu-mask", "--cpu-range", "--cpu-mask-batch", "--cpu-range-batch",
    "--cpu-strict", "--prio", "--poll",
    // b13559 additions (disk prompt cache, MoE-cache fit, slot preemption, service socket).
    // Engine options exist for them; on an older payload the capability filter drops their
    // arguments and the stored settings survive the switch.
    "--cache-disk", "--cache-disk-max-size", "--cache-disk-min-tokens",
    "--moe-cache-fit",
    "--preempt-policy", "--preempt-ram",
    "--preempt-recompute", "--no-preempt-recompute",
    "--kv-unified-preempt", "--no-kv-unified-preempt",
    "--chat-input-special", "--no-chat-input-special",
    "--service-sock",
    // b13656 additions (sparse-attention KV in a host-mapped file; tool-choice prompt hints).
    "--kv-offload-dir", "--prompt-hints",
    // Context overflow, load-time and placement behaviour; RoPE/YaRN context extension.
    "--context-shift", "--no-context-shift",
    "--warmup", "--no-warmup", "--check-tensors",
    "--repack", "--no-repack", "--op-offload", "--no-op-offload",
    "--numa", "--no-host", "--rpc", "--kv-unified-per-slot",
    "--rope-scaling", "--rope-scale", "--rope-freq-base", "--rope-freq-scale",
    "--yarn-orig-ctx", "--yarn-ext-factor", "--yarn-attn-factor",
    "--yarn-beta-slow", "--yarn-beta-fast",
    // Vision projector placement and batch; draft thread tuning; per-model grammar.
    "--mmproj-device", "--mtmd-batch-max-tokens",
    "--spec-draft-prio", "--spec-draft-poll",
    "--control-vector", "--grammar-file",
    // Server-level sampling defaults (applied to requests that omit their own sampling fields).
    "--samplers", "--seed", "--ignore-eos", "--temp",
    "--top-k", "--top-p", "--min-p", "--top-nsigma",
    "--xtc-probability", "--xtc-threshold", "--typical-p",
    "--repeat-last-n", "--repeat-penalty", "--presence-penalty", "--frequency-penalty",
    "--penalize-prompt", "--no-penalize-prompt",
    "--dry-multiplier", "--dry-base", "--dry-allowed-length", "--dry-penalty-last-n",
    "--dry-sequence-breaker", "--adaptive-target", "--adaptive-decay",
    "--dynatemp-range", "--dynatemp-exp",
    "--mirostat", "--mirostat-lr", "--mirostat-ent"
];

// Which llama.cpp line a runtime tag belongs to. The Unsloth mix releases are named
// bNNNNN-mix-<sha>; a plain upstream cut is bNNNNN (or a vX.Y.Z marker).
function variantOf(tag) {
    return /-mix-/.test(String(tag || "")) ? "unsloth" : "ggml";
}

function capabilitiesFile(root) {
    return nodePath.join(root, "capabilities.json");
}

// Source 1: the file the updater writes. Returns null for a missing, corrupt or foreign-tag
// file - a payload cut by hand or by an older updater simply has no file, and a file left
// over from another tag must not describe this payload.
function fromFile({ root, tag, platformKey, fs }) {
    let data;
    try {
        data = JSON.parse(fs.readFileSync(capabilitiesFile(root), "utf8"));
    } catch (err) {
        return null;
    }
    if (!data || typeof data !== "object" || data.version !== tag) return null;
    const perPlatform = data.platforms && data.platforms[platformKey];
    const flags = (perPlatform && Array.isArray(perPlatform.flags)) ? perPlatform.flags
        : (Array.isArray(data.flags) ? data.flags : null);
    if (!flags) return null;
    return {
        tag: data.version,
        remote: data.remote || variantOf(tag),
        commit: data.commit || null,
        source: (perPlatform && perPlatform.source) || "capabilities.json",
        flags: flags.slice()
    };
}

// Source 2: run llama-server --help and keep the known flags it mentions. The help lists
// aliases mid-line ("-lv, --verbosity, ..."), so a plain substring is the honest test - the
// same judgement the updater's drift check makes. Only ever called for a payload this host
// can execute.
function fromHelp({ dir, serverBinary, platformKey, childProcess }) {
    let out;
    try {
        // The child's working directory IS `dir`, so the binary must be addressed absolutely
        // - a relative path would be resolved against the new cwd and fail with ENOENT.
        const absDir = nodePath.resolve(dir);
        const env = Object.assign({}, process.env);
        if (platformKey !== "win-x64") env.LD_LIBRARY_PATH = absDir; // a Windows payload's DLLs sit beside its exe
        const res = childProcess.spawnSync(nodePath.join(absDir, serverBinary), ["--help"],
            { cwd: absDir, env, encoding: "utf8", timeout: 30000 });
        out = (res.stdout || "") + (res.stderr || "");
    } catch (err) {
        return null;
    }
    if (!out || out.length < 64) return null;
    return {
        source: "llama-server --help",
        flags: KNOWN_FLAGS.filter(function (f) { return out.indexOf(f) !== -1; })
    };
}

// Source 3: the option names live as strings in the build's libraries, so a payload this
// host cannot run (a Windows dir read from Linux, say) can still be scanned. Mirrors the
// updater's commonLibraryFile: prefer the most-versioned libllama-common.so name, the plain
// llama-common.dll on Windows. Since the server was restructured (measured on b13559) the
// names can instead live in the server implementation library (llama-server-impl), so both
// are scanned and a flag counts when either holds it. Each dashless flag name is matched
// NUL-framed ("\0name\0"),
// the way a C string sits in the binary: a plain substring would let short names ("-m", "-c",
// "-ngl") match inside unrelated words and wrongly report a flag the build lacks as present -
// and a wrongly present flag is the one direction that breaks starts.
function commonLibraryFile(dir, platformKey, fs) {
    if (platformKey === "win-x64") {
        const dll = nodePath.join(dir, "llama-common.dll");
        try { return fs.existsSync(dll) ? dll : null; } catch (err) { return null; }
    }
    let names;
    try {
        names = fs.readdirSync(dir).filter(function (n) { return /^libllama-common\.so(\.\d+)*$/.test(n); });
    } catch (err) {
        return null;
    }
    names.sort(function (a, b) { return b.length - a.length; });
    return names.length ? nodePath.join(dir, names[0]) : null;
}

// The server implementation library (llama-server-impl.dll / libllama-server-impl.so), whose
// strings carry the option names since the b13559-era server restructure; the most-versioned
// name on Linux. Null when the payload predates the split.
function serverImplLibrary(dir, platformKey, fs) {
    if (platformKey === "win-x64") {
        const dll = nodePath.join(dir, "llama-server-impl.dll");
        try { return fs.existsSync(dll) ? dll : null; } catch (err) { return null; }
    }
    let names;
    try {
        names = fs.readdirSync(dir).filter(function (n) { return /^libllama-server-impl\.so(\.\d+)*$/.test(n); });
    } catch (err) {
        return null;
    }
    names.sort(function (a, b) { return b.length - a.length; });
    return names.length ? nodePath.join(dir, names[0]) : null;
}

// A boundary-checked search for the flag's stem in the binary: the stem must be preceded by
// a NUL, a dash or an underscore (start of the C string, or the tail of "--fit-ubatch" that
// the linker merged into "fit-ubatch"), and followed by a NUL (the string terminator). A
// plain substring would let short names ("-m", "-c") match inside unrelated words ("time",
// "cache") and wrongly report a flag the build lacks as present - and a wrongly present flag
// is the one direction that breaks starts.
function stemInBinary(lib, stem) {
    const needle = Buffer.from(stem, "ascii");
    let at = lib.indexOf(needle);
    while (at !== -1) {
        const before = at > 0 ? lib[at - 1] : 0;
        const after = at + needle.length < lib.length ? lib[at + needle.length] : 0;
        if ((before === 0 || before === 0x2d || before === 0x5f) && after === 0) return true;
        at = lib.indexOf(needle, at + 1);
    }
    return false;
}

function fromLibrary({ dir, platformKey, fs }) {
    const libFiles = [commonLibraryFile(dir, platformKey, fs), serverImplLibrary(dir, platformKey, fs)]
        .filter(function (f) { return f; });
    if (!libFiles.length) return null;
    let libs;
    try {
        libs = libFiles.map(function (f) { return fs.readFileSync(f); });
    } catch (err) {
        return null;
    }
    return {
        source: "library scan",
        flags: KNOWN_FLAGS.filter(function (f) {
            const stem = f.replace(/^-+/, "");
            // The flag name sits in the binary as a C string in ONE of two spellings: the
            // help-text form ("fit-ubatch", dashes) or the C-identifier form ("fit_ubatch",
            // underscores). Boundary-checked either way (see stemInBinary).
            return libs.some(function (lib) {
                return stemInBinary(lib, stem) || stemInBinary(lib, stem.replace(/-/g, "_"));
            });
        })
    };
}

// The full resolution, best source first. `payload` is Payload.resolvePayload's result
// ({ root, dir, manifest, ... }); `hostPlatform` is the platform this process can execute
// (process.platform - win32/linux - or the platformKey form; both are accepted). Returns null
// when nothing could be read: ModelArgs then emits everything (legacy behaviour).
function resolveCapabilities({ payload, platformKey, fs, childProcess, hostPlatform }) {
    if (!payload || !payload.root || !payload.manifest) return null;
    const tag = payload.manifest.version;
    if (!tag) return null;
    const viaFile = fromFile({ root: payload.root, tag: tag, platformKey: platformKey, fs: fs });
    if (viaFile) return viaFile;
    // Accept process.platform ("win32"/"linux") as well as the platformKey form.
    const hostKey = hostPlatform === "win32" || hostPlatform === "win-x64" ? "win-x64"
        : hostPlatform === "linux" || hostPlatform === "linux-x64" ? "linux-x64" : null;
    const serverBinary = platformKey === "win-x64" ? "llama-server.exe" : "llama-server";
    if (hostKey && platformKey === hostKey) {
        const viaHelp = fromHelp({ dir: payload.dir, serverBinary: serverBinary, platformKey: platformKey, childProcess: childProcess });
        if (viaHelp) {
            return { tag: tag, remote: variantOf(tag), commit: payload.manifest.commit || null,
                source: viaHelp.source, flags: viaHelp.flags };
        }
    }
    const viaLib = fromLibrary({ dir: payload.dir, platformKey: platformKey, fs: fs });
    if (viaLib) {
        return { tag: tag, remote: variantOf(tag), commit: payload.manifest.commit || null,
            source: viaLib.source, flags: viaLib.flags };
    }
    return null;
}

// The flags of KNOWN_FLAGS the capability set does NOT contain - the controls the active
// build silently ignores. Empty when everything is known (or when nothing is: a null set
// filters nothing, so it reports nothing either).
function unsupportedFlags(capabilities) {
    if (!capabilities || !Array.isArray(capabilities.flags)) return [];
    const have = {};
    for (const f of capabilities.flags) have[f] = true;
    return KNOWN_FLAGS.filter(function (f) { return !have[f]; });
}

module.exports = {
    KNOWN_FLAGS,
    variantOf,
    capabilitiesFile,
    fromFile,
    fromHelp,
    fromLibrary,
    commonLibraryFile,
    serverImplLibrary,
    resolveCapabilities,
    unsupportedFlags
};
