"use strict";
/* update-llama-runtime.js: how the CUDA tools for the legacy pack are found and where the
   compiled kernels are cached. The lookup has to work on a machine that keeps its tools
   nowhere special (a CUDA toolkit on the PATH) as well as on one that keeps them beside the
   app copies, and an explicit path always wins. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { cudaTool, cudaToolsDir, findOnPath, kernelCache } = require("../update-llama-runtime.js");

// Runs `body` with --root <root> on the command line and the given environment entries,
// restoring both afterwards.
function withArgs(root, env, body) {
    const argv = process.argv;
    process.argv = argv.concat(["--root", root]);
    const saved = {};
    for (const name of Object.keys(env)) {
        saved[name] = process.env[name];
        if (env[name] === undefined) delete process.env[name];
        else process.env[name] = env[name];
    }
    try {
        return body();
    } finally {
        process.argv = argv;
        for (const name of Object.keys(saved)) {
            if (saved[name] === undefined) delete process.env[name];
            else process.env[name] = saved[name];
        }
    }
}

function touch(file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "");
    return file;
}

function workspace() {
    return fs.mkdtempSync(path.join(os.tmpdir(), "slr-cuda-tools-"));
}

test("findOnPath takes the first directory on the PATH that holds the tool", () => {
    const root = workspace();
    try {
        const early = path.join(root, "early");
        const late = path.join(root, "late");
        const tool = touch(path.join(late, "ptxas"));
        const missing = path.join(root, "missing");
        const PATH = [missing, "", early, late].join(path.delimiter);
        assert.equal(findOnPath("ptxas", { PATH }), tool);
        assert.equal(findOnPath("cuobjdump", { PATH }), null);
        assert.equal(findOnPath("ptxas", {}), null);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("the tool is found in the workspace's bin/cuda-tools when it is kept there", () => {
    const root = workspace();
    try {
        const kept = touch(path.join(root, "bin", "cuda-tools", "bin", "ptxas"));
        withArgs(root, { SLR_PTXAS: undefined, PATH: "" }, () => {
            assert.equal(cudaToolsDir(), path.join(root, "bin", "cuda-tools"));
            assert.equal(cudaTool("ptxas"), kept);
            assert.equal(cudaTool("cuobjdump"), null);
        });
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("a toolkit on the PATH is found when nothing else names the tool", () => {
    const root = workspace();
    try {
        const toolkit = path.join(root, "toolkit", "bin");
        const onPath = touch(path.join(toolkit, "ptxas"));
        const found = withArgs(root, { SLR_PTXAS: undefined, PATH: toolkit }, () => cudaTool("ptxas"));
        // the file name is the same everywhere but Windows; the platform's extension is appended there
        if (process.platform === "win32") assert.equal(found && found.replace(/\.exe$/i, ""), onPath);
        else assert.equal(found, onPath);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("an explicit path wins: --ptxas, then SLR_PTXAS, then the kept copy, then the PATH", () => {
    const root = workspace();
    try {
        const kept = touch(path.join(root, "bin", "cuda-tools", "bin", "ptxas"));
        const toolkit = path.join(root, "toolkit", "bin");
        const onPath = touch(path.join(toolkit, "ptxas"));
        const explicit = touch(path.join(root, "elsewhere", "ptxas"));
        const byEnv = touch(path.join(root, "by-env", "ptxas"));
        // the environment is an explicit path too: it outranks the kept copy and the PATH
        assert.equal(withArgs(root, { SLR_PTXAS: byEnv, PATH: toolkit }, () => cudaTool("ptxas")), byEnv);
        // the kept copy outranks the PATH
        assert.equal(withArgs(root, { SLR_PTXAS: undefined, PATH: toolkit }, () => cudaTool("ptxas")), kept);
        // nothing kept: the PATH
        assert.equal(withArgs(path.join(root, "empty"), { SLR_PTXAS: undefined, PATH: toolkit }, () => cudaTool("ptxas")), onPath);
        assert.equal(withArgs(path.join(root, "empty"), { SLR_PTXAS: undefined, PATH: "" }, () => cudaTool("ptxas")), null);
        // an explicit path that does not exist is not silently replaced by another one
        assert.equal(withArgs(root, { SLR_PTXAS: path.join(root, "nope", "ptxas"), PATH: toolkit }, () => cudaTool("ptxas")), null);
        // --ptxas on the command line outranks the environment
        process.argv = process.argv.concat(["--ptxas", explicit]);
        try {
            assert.equal(withArgs(root, { SLR_PTXAS: byEnv, PATH: toolkit }, () => cudaTool("ptxas")), explicit);
        } finally {
            process.argv = process.argv.slice(0, -2);
        }
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("the kernel cache is created in the workspace's bin/cuda-tools, or skipped when it cannot be", () => {
    const root = workspace();
    try {
        const cache = withArgs(root, {}, () => kernelCache());
        assert.equal(cache, path.join(root, "bin", "cuda-tools", "cache"));
        assert.ok(fs.statSync(cache).isDirectory());
        // bin/cuda-tools occupied by a file: no cache, and no error
        const blocked = path.join(root, "blocked", "bin", "cuda-tools");
        touch(blocked);
        assert.equal(withArgs(path.join(root, "blocked"), {}, () => kernelCache()), null);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
