// www/core/llmRuntime/lib/ConsoleApp.js
"use strict";
const RuntimeState = require("./RuntimeState");
const RuntimeCommands = require("./RuntimeCommands");

// Exit codes. 2 is distinct so a caller can tell "someone else is already serving" from a
// genuine failure.
const EXIT_OK = 0;
const EXIT_ERROR = 1;
const EXIT_REFUSED = 2;

// How often the status is redrawn. Matches the editor's own status ticker.
const TICK_MS = 2000;

function parseArgs(argv) {
    const out = { port: null, portProvided: false, stop: false, help: false, unknown: [] };
    const list = Array.isArray(argv) ? argv : [];
    for (let i = 0; i < list.length; i++) {
        const a = list[i];
        if (a === "--stop") out.stop = true;
        else if (a === "--help" || a === "-h") out.help = true;
        else if (a === "--port") { out.port = list[i + 1]; out.portProvided = true; i++; }
        else if (a.indexOf("--port=") === 0) { out.port = a.slice("--port=".length); out.portProvided = true; }
        else out.unknown.push(a);
    }
    return out;
}

// A port is good only when it is a plain decimal integer in range. Returns the canonical decimal
// string so `--port 04321` is forwarded as "4321"; returns false for anything else, including a
// missing/empty value. This is deliberately strict: `--port 0x50`, `--port 1e3`, `--port "+1"`
// and `--port " 1 "` are refused here, before a server is spawned, rather than being forwarded
// raw and turning into a confusing llama-server argument error. Only called when the flag was
// actually provided, so "no flag" and "bad flag" stay distinguishable (see parseArgs).
function validPort(value) {
    if (typeof value !== "string" || !/^[0-9]+$/.test(value)) return false;
    const n = Number(value);
    if (!isFinite(n) || n < 1 || n > 65535) return false;
    return String(n);
}

const HELP = [
    "SLR Runtime - serves the bundled local model without opening SLR Translator.",
    "",
    "Usage:",
    "  node slr-runtime.js [--port <n>]   start and serve (Ctrl+C to stop)",
    "  node slr-runtime.js --stop         stop a runtime left running",
    "  node slr-runtime.js --help         this text",
    "",
    "Options come from the last start recorded by SLR Translator.",
    "While it serves, the console takes commands: type help to see them."
].join("\n");

// The in-session command help. The option vocabulary comes from RuntimeCommands so the help
// and the option registry cannot drift apart.
const COMMANDS_HELP = [
    "Console commands:",
    "  status                 print the full status block now",
    "  settings               show the saved runtime options",
    "  set <option> <value>   change one option (saved at once; a restart applies it)",
    "  unload [model]         free a loaded model's memory (every loaded model when no",
    "                         name is given; a model with a request in flight is left up)",
    "  load [model]           load a model now, ahead of the first request",
    "  restart                reload the model with the saved options",
    "  stop                   stop the runtime",
    "  help                   this text",
    ""
].concat(RuntimeCommands.OPTION_HELP, [
    "",
    "The running server keeps its current settings until restart. Changes are saved to",
    "laststart.json at once, so they are used again by SLR Runtime; a start from SLR",
    "Translator replaces them with the editor's own."
]).join("\n");

// One typed console line -> { name, args }, or null for a blank line. Names are
// case-insensitive and accept a few aliases (show/settings, reload|apply/restart,
// exit|quit/stop, ?/help); anything else is "unknown" so a typo is reported, never run.
function parseCommandLine(line) {
    const text = String(line == null ? "" : line).trim();
    if (!text) return null;
    const parts = text.split(/\s+/);
    const name = parts[0].toLowerCase();
    const args = parts.slice(1);
    if (name === "help" || name === "?") return { name: "help", args: args };
    if (name === "status") return { name: "status", args: args };
    if (name === "settings" || name === "show") return { name: "settings", args: args };
    if (name === "set") return { name: "set", args: args };
    if (name === "unload") return { name: "unload", args: args };
    if (name === "load") return { name: "load", args: args };
    if (name === "restart" || name === "reload" || name === "apply") return { name: "restart", args: args };
    if (name === "stop" || name === "exit" || name === "quit") return { name: "stop", args: args };
    return { name: "unknown", args: parts };
}

// --- Console start path: model list and per-model settings -------------------------------
//
// These mirror the editor's discovery exactly, using the same ModelInfo/ModelAssociations/
// ModelProfiles the editor uses, so a model keeps its settings whether it is served from the
// app or from SLR Runtime. `listModels` wraps the shared registry, so the drafts, MTP heads
// and projectors detected from GGUF content are never offered as servable models;
// `modelAssociations` exposes that same detection for resolving a profile's forced draft or
// projector; `startConfigFor` composes the StartConfig input. Keeping the composition here
// (rather than in the launcher) makes the exact path the console runs unit-testable.

// Every GGUF in the models directory - subfolders included - as a content-classified
// ModelInfo whose id is the file's path relative to the models directory, then paired with
// ModelAssociations. `readInfo` is the same test seam the registry accepts. Never throws: an
// unreadable directory resolves to an empty list (no associations).
function modelAssociations(deps) {
    const ModelInfo = require("./ModelInfo.js");
    const ModelAssociations = require("./ModelAssociations.js");
    const read = deps.readInfo || function (filePath) {
        return ModelInfo.readModelFile({ filePath: filePath, fs: deps.fs });
    };
    const files = ModelInfo.listGgufFiles({ modelsDir: deps.modelsDir, fs: deps.fs });
    const infos = [];
    for (let i = 0; i < files.length; i++) {
        const info = read(files[i].path);
        if (info) {
            info.id = files[i].id;
            infos.push(info);
        }
    }
    return ModelAssociations.associate(infos);
}

// The models the console may serve, built with the shared registry (drafts, MTP heads and
// projectors are hidden there; see ModelRegistry.buildModelEntries).
function listModels(deps) {
    const ModelRegistry = require("./ModelRegistry.js");
    return ModelRegistry.buildModelEntries({
        modelsDir: deps.modelsDir,
        registryPath: deps.registryPath,
        fs: deps.fs,
        onError: deps.onError,
        readInfo: deps.readInfo
    });
}

// Compose the shared StartConfig for a recorded settings object. The per-model profile map
// travels inside the settings (the editor persists it in laststart.json); the draft/projector
// associations are computed from the models directory unless the caller already provided
// them, so a profile that forces a draftId or mmprojId resolves that file's detected spec
// type exactly as the editor's start does.
function startConfigFor(deps) {
    const StartConfig = deps.StartConfig || require("./StartConfig.js");
    const settings = deps.settings || {};
    const profiles = settings.profiles;
    let associations = settings.associations || null;
    if (profiles && !associations) {
        try {
            associations = modelAssociations({
                modelsDir: deps.modelsDir, fs: deps.fs, readInfo: deps.readInfo
            });
        } catch (err) {
            associations = null;
        }
    }
    const entries = deps.entries || listModels(deps);
    return StartConfig.buildStartConfig({
        opts: settings,
        entries: entries,
        modelsDir: deps.modelsDir,
        templatesDir: deps.templatesDir,
        fs: deps.fs,
        defaultPort: deps.defaultPort,
        profiles: profiles,
        associations: associations
    });
}

function buildRunner(deps) {
    const fs = deps.fs;
    const out = deps.out || function (s) { process.stdout.write(s + "\n"); };
    const stateFile = RuntimeState.statePath(deps.dataDir);
    // A record with no PID can never be refused, so the next start would load a second copy of
    // the model. Fall back to our own PID rather than writing an unusable record.
    const pid = deps.pid || process.pid;

    // Defaulted here so the module works uninjected, and so the tests only override what they
    // exercise. `kill` is injected so a test never signals a real process.
    const kill = deps.kill || process.kill;
    const liveCheck = deps.isRuntimeLive || function (state) {
        return RuntimeState.isRuntimeLive(state, {
            http: deps.http,
            verifyProcess: function () { return RuntimeState.isProcessAlive(state.pid, kill); }
        });
    };
    const stopRecorded = deps.stopRecorded || function (state) {
        if (deps.stopByPid) return deps.stopByPid(state.pid);
        kill(state.pid, "SIGTERM");
    };
    // Stops one pid through the platform-aware injected killer (taskkill tree on win32,
    // SIGTERM elsewhere); used for a server whose launcher is already gone.
    const stopByPid = deps.stopByPid || function (target) {
        kill(target, "SIGTERM");
    };

    function clearStale(state) {
        if (!state) return false;
        if (RuntimeState.isProcessAlive(state.pid, kill)) return false;
        RuntimeState.clearState({ path: stateFile, fs: fs });
        out("A previous runtime (pid " + state.pid + ") is no longer running; clearing its stale record.");
        return true;
    }

    // Fold a console restart's new facts into the ownership record: the served model, the
    // address and the loaded children's pids. The launcher pid and startedAt stay (this is
    // the same console session). Best effort: the record exists so a dead-launcher --stop
    // can find the children; a failure to refresh never affects serving.
    function refreshRecord(next) {
        if (!next) return;
        try {
            const state = RuntimeState.readState({ path: stateFile, fs: fs });
            if (!state) return;
            RuntimeState.writeState({
                path: stateFile, fs: fs,
                state: Object.assign({}, state, {
                    modelId: next.modelId || state.modelId,
                    baseUrl: next.baseUrl || state.baseUrl,
                    port: next.port != null ? next.port : state.port,
                    serverPid: next.serverPid != null ? next.serverPid : state.serverPid,
                    serverPids: Array.isArray(next.serverPids) ? next.serverPids : state.serverPids
                })
            });
        } catch (err) { /* the record is best effort */ }
    }

    // Change-driven console output. The full status block prints only when it differs
    // from the last printed one (always on the first call), so an idle runtime does not
    // re-print the same block every tick. The optional injected `activityLine(modelId)`
    // reports the live state as an object:
    //   {kind:"line", text}      - work in progress: print when the text changes
    //   {kind:"idle", metrics}   - nothing running: end a generation burst once (one blank
    //                              separator line, then the metrics summary once)
    //   {kind:"unknown", ...}    - probe could not tell (e.g. /slots timing out while a
    //                              model loads): change NOTHING, so a stable line is not
    //                              forgotten and re-printed
    let lastStatus = null;
    let lastActivity = null;
    let lastSummary = null;
    // `force` is the explicit `status` command: the block prints even when it matches the
    // last printed one (the user asked, so suppression would look like the command failed).
    async function printStatus(modelId, force) {
        try {
            const text = await deps.describeStatus();
            if (text && (force || text !== lastStatus)) {
                lastStatus = text;
                out(text);
            }
        } catch (err) { /* status is informational */ }
        if (typeof deps.activityLine !== "function") return;
        let result;
        try {
            result = await deps.activityLine(modelId || null);
        } catch (err) { /* activity is informational */ return; }
        if (!result || result.kind === "unknown") return;
        if (result.kind === "line") {
            if (result.text && result.text !== lastActivity) {
                lastActivity = result.text;
                out(result.text);
            }
            return;
        }
        if (result.kind === "idle") {
            if (lastActivity !== null) {
                if (lastActivity.indexOf("Generating:") !== -1) out("");
                lastActivity = null;
            }
            if (result.metrics && result.metrics !== lastSummary) {
                lastSummary = result.metrics;
                out(result.metrics);
            }
        }
    }

    // A PID that exists is not proof it is our runtime: it can be recycled, or the state file can
    // be hand-edited. Because stopping means signalling that PID, confirm the record actually
    // answers as the SLR runtime first. An unconfirmed process is left alone (refused) rather
    // than killed.
    async function recordIsLive(state) {
        if (!state || !state.baseUrl) return false;
        try {
            return !!(await liveCheck(state));
        } catch (err) {
            return false;
        }
    }

    async function runStop() {
        const state = RuntimeState.readState({ path: stateFile, fs: fs });
        if (!state || !RuntimeState.isProcessAlive(state.pid, kill)) {
            // A closed console window can leave the launcher dead while the servers it spawned
            // live on holding their ports (empirically the Windows case: the GUI-subsystem
            // launcher dies with its cmd window, the spawned llama-servers do not). The record's
            // server pids are then the only handles --stop has, so stop every one of them here
            // instead of just reporting nothing running. serverPids is the current list; a record
            // written before it existed carries only serverPid, and both are accepted. Same rule
            // as below: what could not be stopped is never cleared.
            const recorded = [];
            if (state && Array.isArray(state.serverPids)) {
                for (let i = 0; i < state.serverPids.length; i++) {
                    if (recorded.indexOf(state.serverPids[i]) === -1) recorded.push(state.serverPids[i]);
                }
            }
            if (state && state.serverPid != null && recorded.indexOf(state.serverPid) === -1) {
                recorded.push(state.serverPid);
            }
            const alive = [];
            for (let i = 0; i < recorded.length; i++) {
                if (RuntimeState.isProcessAlive(recorded[i], kill)) alive.push(recorded[i]);
            }
            if (alive.length) {
                const failed = [];
                for (let i = 0; i < alive.length; i++) {
                    try {
                        await stopByPid(alive[i]);
                    } catch (err) {
                        failed.push({ pid: alive[i], message: (err && err.message) || String(err) });
                    }
                }
                if (failed.length) {
                    for (let i = 0; i < failed.length; i++) {
                        out("Could not stop the runtime left running (pid " + failed[i].pid + "): " +
                            failed[i].message);
                    }
                    return EXIT_ERROR;
                }
                RuntimeState.clearState({ path: stateFile, fs: fs });
                out(alive.length === 1
                    ? "Stopped the runtime left running (pid " + alive[0] + ")."
                    : "Stopped the runtime left running (pids " + alive.join(", ") + ").");
                return EXIT_OK;
            }
            RuntimeState.clearState({ path: stateFile, fs: fs });
            out("No runtime is running.");
            return EXIT_OK;
        }
        if (!(await recordIsLive(state))) {
            out("A process (pid " + state.pid + ") is running on port " + state.port +
                ", but it could not be confirmed as the SLR runtime.");
            out("Leaving it alone; close the process manually if it is yours.");
            return EXIT_ERROR;
        }
        try {
            await stopRecorded(state);
        } catch (err) {
            out("Could not stop the runtime on port " + state.port + ": " + ((err && err.message) || err));
            return EXIT_ERROR;
        }
        RuntimeState.clearState({ path: stateFile, fs: fs });
        out("Stopped the runtime on port " + state.port + ".");
        return EXIT_OK;
    }

    async function runStart(args) {
        const recorded = deps.readStartState();
        if (!recorded || !recorded.settings || !recorded.settings.modelId) {
            out("No runtime settings have been recorded yet.");
            out("Start the runtime once from SLR Translator, then run this again.");
            return EXIT_ERROR;
        }
        const previous = RuntimeState.readState({ path: stateFile, fs: fs });
        clearStale(previous);
        // A record whose process is still alive is a refusal, not a second start.
        const alive = previous && RuntimeState.isProcessAlive(previous.pid, kill);
        if (alive && await liveCheck(previous)) {
            // A hand-edited record can lack a port: name the baseUrl (or admit the port is
            // unknown) rather than printing "port null".
            const where = previous.port != null ? "port " + previous.port
                : (previous.baseUrl || "(unknown port)");
            out("A runtime is already serving on " + where + " (" + previous.baseUrl + ").");
            out("Use it directly, or stop it first with --stop.");
            return EXIT_REFUSED;
        }
        const settings = Object.assign({}, recorded.settings);
        if (args.port !== null) settings.port = args.port;
        let state;
        try {
            state = await deps.startLocal(settings);
        } catch (err) {
            out("Could not start the runtime: " + ((err && err.message) || err));
            return EXIT_ERROR;
        }
        // Every loaded child pid, so a --stop that finds this launcher already dead can stop all
        // of them, not just the one the compatibility `server` handle names. serverPid is kept
        // for anything that still reads the single-pid form.
        const serverPids = Array.isArray(state.serverPids) ? state.serverPids.slice()
            : (state.serverPid != null ? [state.serverPid] : []);
        RuntimeState.writeState({
            path: stateFile, fs: fs,
            state: {
                pid: pid, serverPid: state.serverPid || null, serverPids: serverPids,
                port: state.port || settings.port || null,
                baseUrl: state.baseUrl || null, modelId: state.modelId || settings.modelId,
                startedAt: deps.now().toISOString()
            }
        });
        out("Serving " + (state.baseUrl || "the local runtime") + " - v1/chat/completions is ready.");
        out("Press Ctrl+C to stop.");
        // The model id the start resolved to: the activity line asks the router about it.
        // `let` because a console `restart` can serve a different model; the ticker then
        // asks the activity probe about the new one.
        let modelId = state.modelId || settings.modelId || null;
        // Print once up front so a caller (or a test with an already-resolved waitForExit) sees
        // the status even if no tick ever fires.
        await printStatus(modelId);
        const timer = setInterval(function () { printStatus(modelId); }, TICK_MS);

        // --- The console command loop ---------------------------------------------
        //
        // Typed lines are handled one at a time, in order, through a promise chain: a
        // restart takes a model reload's worth of seconds, and a `set` typed behind it
        // must wait for the restart to finish rather than interleave with it. Handlers
        // the launcher did not provide answer with a plain "not available" so the loop
        // works (and reports honestly) even in a stripped-down embedding.
        let busy = Promise.resolve();
        function enqueue(handler) {
            // The second arm keeps the chain alive after a failed handler, so one broken
            // command cannot swallow every later one.
            busy = busy.then(handler, handler);
        }
        // What `unload` did, in the result's own terms: what was freed, and what stayed up
        // because a request was still in flight for it.
        function describeUnloadResult(result) {
            const r = result || {};
            const unloaded = (r.unloaded || []).join(", ");
            const busyIds = (r.busy || []).join(", ");
            if (!unloaded && !busyIds) return "Nothing was loaded, so there was nothing to unload.";
            if (unloaded && busyIds) return "Unloaded: " + unloaded + ". Left up (a request is in flight): " + busyIds + ".";
            if (unloaded) return "Unloaded: " + unloaded + ".";
            return "Nothing was unloaded - a request is in flight for: " + busyIds + ".";
        }
        async function runCommand(cmd) {
            if (cmd.name === "help") { out(COMMANDS_HELP); return; }
            if (cmd.name === "status") { await printStatus(modelId, true); return; }
            if (cmd.name === "settings") {
                if (typeof deps.settings !== "function") { out("The settings are not available in this runtime."); return; }
                try { out(String(await deps.settings())); }
                catch (err) { out("Could not show the settings: " + ((err && err.message) || err)); }
                return;
            }
            if (cmd.name === "set") {
                if (cmd.args.length < 2) {
                    out('set needs an option and a value - for example: set context 32768');
                    return;
                }
                if (typeof deps.setOption !== "function") { out("Changing options is not available in this runtime."); return; }
                try { out(String(await deps.setOption(cmd.args[0], cmd.args.slice(1).join(" ")))); }
                catch (err) { out("The change failed: " + ((err && err.message) || err)); }
                return;
            }
            if (cmd.name === "unload") {
                if (typeof deps.unload !== "function") { out("Unloading from the console is not available in this runtime."); return; }
                try {
                    const result = await deps.unload(cmd.args[0] || null);
                    out(describeUnloadResult(result));
                    await printStatus(modelId, true);
                } catch (err) { out("The unload failed: " + ((err && err.message) || err)); }
                return;
            }
            if (cmd.name === "load") {
                if (typeof deps.load !== "function") { out("Loading from the console is not available in this runtime."); return; }
                out(cmd.args[0] ? ("Loading " + cmd.args[0] + " - a large model can take a while...")
                                : "Loading - a large model can take a while...");
                try {
                    const result = await deps.load(cmd.args[0] || null);
                    out(result && result.alreadyLoaded ? (result.loaded + " was already loaded.")
                                                       : ("Loaded " + ((result && result.loaded) || "") + "."));
                    await printStatus(modelId, true);
                } catch (err) { out("The load failed: " + ((err && err.message) || err)); }
                return;
            }
            if (cmd.name === "restart") {
                if (typeof deps.restart !== "function") { out("Restarting is not available in this runtime."); return; }
                out("Restarting with the saved settings - the model reloads...");
                let next = null;
                try { next = await deps.restart(); }
                catch (err) {
                    out("The restart failed: " + ((err && err.message) || err));
                    out("The saved settings stay as they are; type restart to try again, or stop to shut down.");
                    return;
                }
                // The activity line follows the model now being served, and the ownership
                // record carries the new children's pids, so a dead-launcher --stop can
                // still stop them (same reason the start path refreshes serverPids).
                modelId = (deps.currentModelId && deps.currentModelId()) || (next && next.modelId) || modelId;
                refreshRecord(next);
                out("The runtime is serving again" + (next && next.baseUrl ? " on " + next.baseUrl : "") + ".");
                await printStatus(modelId, true);
                return;
            }
            if (cmd.name === "stop") {
                if (typeof deps.stop !== "function") { out("Stopping from the console is not available here; use Ctrl+C."); return; }
                out("Stopping the runtime...");
                try { await deps.stop(); } catch (err) { /* the stop proceeds regardless */ }
                return;
            }
            out('Unknown command: ' + cmd.args[0] + ' - type help for the commands.');
        }
        function handleLine(line) {
            const cmd = parseCommandLine(line);
            if (!cmd) return;
            enqueue(function () { return runCommand(cmd); });
        }
        // Lines from the console: only a readable stdin is wired, so an embedding without
        // one (and the tests that pass none) simply has no commands.
        let commandsAttached = false;
        const stdin = deps.stdin;
        if (stdin && typeof stdin.on === "function") {
            let buffer = "";
            try {
                if (typeof stdin.setEncoding === "function") stdin.setEncoding("utf8");
                stdin.on("data", function (chunk) {
                    buffer += String(chunk);
                    let idx = buffer.indexOf("\n");
                    while (idx !== -1) {
                        const line = buffer.slice(0, idx);
                        buffer = buffer.slice(idx + 1);
                        handleLine(line.replace(/\r$/, ""));
                        idx = buffer.indexOf("\n");
                    }
                });
                // A closed console (the pty died) must not take the runtime down with it.
                stdin.on("error", function () { /* input is gone; commands are unavailable */ });
                commandsAttached = true;
            } catch (err) { /* no usable input stream: commands are unavailable */ }
        }
        if (commandsAttached) {
            out("Type help to see the console commands - set changes options, restart applies them.");
        }
        // Teardown is unconditional: whatever ends the wait (signal, normal exit, or a rejected
        // promise) the child is stopped and the record removed, or the next start would take the
        // stale path and load a duplicate model.
        let exitCode = EXIT_OK;
        // A caller may resolve the wait with the server's exit result when the server died on
        // its own (a signal resolves it with no reason); a rejection is the caller's own
        // unexpected failure. Either way the teardown below runs exactly once - this only
        // decides the message and the exit code.
        let exitReason = null;
        try {
            exitReason = await deps.waitForExit();
        } catch (err) {
            out("The runtime stopped unexpectedly: " + ((err && err.message) || err));
            exitCode = EXIT_ERROR;
        }
        if (exitReason) {
            const detail = exitReason.code != null ? "code " + exitReason.code
                : (exitReason.signal != null ? "signal " + exitReason.signal : "an unknown reason");
            out("llama-server exited unexpectedly (" + detail + "); stopping.");
            exitCode = EXIT_ERROR;
        }
        clearInterval(timer);
        try {
            await deps.stopLocal();
        } catch (err) { /* shutting down anyway */ }
        RuntimeState.clearState({ path: stateFile, fs: fs });
        out("Stopped.");
        return exitCode;
    }

    async function run(argv) {
        const args = parseArgs(argv);
        if (args.help) { out(HELP); return EXIT_OK; }
        // A typo like `--stpo` must not silently start a server.
        if (args.unknown.length) {
            out("Unknown option: " + args.unknown[0]);
            out("Run with --help for usage.");
            return EXIT_ERROR;
        }
        let port = null;
        if (args.portProvided) {
            port = validPort(args.port);
            if (port === false) {
                out("--port needs a whole number between 1 and 65535 (got: " +
                    (args.port === undefined || args.port === "" ? "<missing>" : args.port) + ").");
                return EXIT_ERROR;
            }
        }
        args.port = port;
        if (args.stop) return runStop();
        return runStart(args);
    }

    return { run, stateFile };
}

module.exports = {
    buildRunner, parseArgs, validPort, parseCommandLine, modelAssociations, listModels, startConfigFor,
    EXIT_OK, EXIT_ERROR, EXIT_REFUSED, TICK_MS, HELP, COMMANDS_HELP
};
