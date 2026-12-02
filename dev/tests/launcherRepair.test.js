"use strict";
/* The Linux launchers' self-repair. A Linux copy that lost its executable bits - extracted or
   packed on Windows, for one - must start again after a single `bash "SLR Translator.sh"`,
   without anyone hunting down every program by hand. The repair decides by content: ELF
   binaries and shebang scripts become executable, nothing else does, and a healthy copy is not
   touched at all. Runs the real support script and the real launchers on a small synthetic
   copy; needs bash, so it runs on Linux only. */
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const HERE = path.resolve(__dirname, "..", "..");
const LINUX = fs.existsSync(path.join(HERE, "slr-launch-support.sh")) ? HERE : path.join(HERE, "..", "SLR Translator Linux");
const SUPPORT = path.join(LINUX, "slr-launch-support.sh");
const ON_LINUX = { skip: process.platform === "win32" || !fs.existsSync(SUPPORT) };

const ELF = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]), Buffer.alloc(64, 0x90)]);
const SHEBANG = (body) => Buffer.from("#!/bin/sh\n" + body + "\n");
// An icon: NULs first, and the ELF bytes only further in
const ICON = Buffer.from([0, 0, 1, 0, 1, 0, 0, 0, 0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0]);

// The programs of a copy, by name, and files that must stay as they are.
const PROGRAMS = [
    "nw", "crashpad_handler", "php/bin/php", "ruby/bin/ruby", "ruby/bin/gem",
    "node_modules/7zip-bin/linux/x64/7za", "runtime/b1/linux-x64/llama-server",
    "runtime/b1/linux-x64/libggml-cpu.so", "3rdParty/RgssDecrypter/RPGMakerDecrypter-cli",
    "dev/node-linux", "SLR Translator.sh", "tiny-bang", "dir with space/file.sh",
];
const NOT_PROGRAMS = ["readme.txt", "www/index.html", "www/app.js", "img/icon.ico", "data/model.gguf", "one-char", "empty"];

function put(root, rel, data, mode) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    fs.chmodSync(file, mode === undefined ? 0o644 : mode);
    return file;
}

// A small copy with every executable bit removed, as an extraction on Windows leaves it.
function brokenCopy() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "slr-repair-"));
    for (const rel of PROGRAMS) {
        put(root, rel, /\.(sh|gem|linux)$/.test(rel) || rel === "tiny-bang" ? SHEBANG("echo " + rel) : ELF);
    }
    put(root, "readme.txt", "text, with a #! in the middle of a line\n");
    put(root, "www/index.html", "<html></html>");
    put(root, "www/app.js", "console.log('#!/usr/bin/env node');\n");
    put(root, "img/icon.ico", ICON);
    put(root, "data/model.gguf", Buffer.concat([Buffer.from("GGUF"), Buffer.alloc(4096)]));
    put(root, "one-char", "#");
    put(root, "empty", "");
    // a repository folder is never touched, whatever it holds
    put(root, ".git/hooks/x", ELF);
    // a link takes the mode of what it points at
    fs.symlinkSync("gem", path.join(root, "ruby", "bin", "link-to-gem"));
    fs.copyFileSync(SUPPORT, path.join(root, "slr-launch-support.sh"));
    fs.chmodSync(path.join(root, "slr-launch-support.sh"), 0o644);
    return root;
}

function repair(root, env) {
    return spawnSync("bash", ["-c", '. "$1"; slr_repair_executable_bits "$2"', "bash", SUPPORT, root],
        { encoding: "utf8", env: Object.assign({}, process.env, env || {}) });
}

const mode = (root, rel) => fs.statSync(path.join(root, rel)).mode & 0o777;
const ctimes = (root) => {
    const out = {};
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.isFile()) out[path.relative(root, full)] = fs.statSync(full).ctimeMs;
        }
    };
    walk(root);
    return out;
};

test("every program is made executable and nothing else is, repository folders included",
    ON_LINUX, () => {
        const root = brokenCopy();
        try {
            assert.ok(PROGRAMS.every((rel) => mode(root, rel) === 0o644), "starts without any executable bit");
            const run = repair(root);
            assert.equal(run.status, 0, run.stderr);
            for (const rel of PROGRAMS) assert.equal(mode(root, rel) & 0o111, 0o111, rel + " must be executable");
            for (const rel of NOT_PROGRAMS) assert.equal(mode(root, rel) & 0o111, 0, rel + " must not be executable");
            assert.equal(mode(root, ".git/hooks/x") & 0o111, 0, ".git is not touched");
            assert.ok(fs.lstatSync(path.join(root, "ruby", "bin", "link-to-gem")).isSymbolicLink(), "a link stays a link");
            // the support file has a shebang itself, so it is one of them
            assert.match(run.stderr, new RegExp(`made ${PROGRAMS.length + 1} file\\(s\\) executable again`));
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

test("a healthy copy is left alone: nothing is read for content, nothing is changed", ON_LINUX, () => {
    const root = brokenCopy();
    try {
        assert.equal(repair(root).status, 0);
        const before = ctimes(root);
        const again = repair(root);
        assert.equal(again.status, 0);
        assert.equal(again.stderr, "", "nothing to report");
        assert.deepEqual(ctimes(root), before, "no file was changed");
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("one program that lost its bit again is enough to look, and only that one changes", ON_LINUX, () => {
    const root = brokenCopy();
    try {
        assert.equal(repair(root).status, 0);
        fs.chmodSync(path.join(root, "php", "bin", "php"), 0o644);
        const before = ctimes(root);
        const run = repair(root);
        assert.equal(run.status, 0, run.stderr);
        assert.equal(mode(root, "php/bin/php") & 0o111, 0o111);
        assert.match(run.stderr, /made 1 file\(s\) executable again/);
        const after = ctimes(root);
        delete before["php/bin/php"];
        delete after["php/bin/php"];
        assert.deepEqual(after, before);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("where nothing can be made executable, it says so instead of scanning", ON_LINUX, () => {
    const root = brokenCopy();
    const tools = fs.mkdtempSync(path.join(os.tmpdir(), "slr-repair-tools-"));
    try {
        // a chmod that refuses, as a folder without write permission would
        put(tools, "chmod", SHEBANG("echo 'chmod: changing permissions: Operation not permitted' >&2; exit 1"), 0o755);
        const run = repair(root, { PATH: tools + path.delimiter + process.env.PATH });
        assert.equal(run.status, 1);
        assert.match(run.stderr, /cannot be made executable here/);
        for (const rel of PROGRAMS) assert.equal(mode(root, rel) & 0o111, 0, rel + " is still as it was");
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(tools, { recursive: true, force: true });
    }
});

test("the app launcher repairs the copy, then starts nw with its arguments", ON_LINUX, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "slr-repair-app-"));
    try {
        put(root, "SLR Translator.sh", fs.readFileSync(path.join(LINUX, "SLR Translator.sh")));
        put(root, "slr-launch-support.sh", fs.readFileSync(SUPPORT));
        put(root, "nw", SHEBANG('echo "FAKE-NW $*"'));
        put(root, "php/bin/php", ELF);
        const run = spawnSync("bash", [path.join(root, "SLR Translator.sh"), "--version", "with space"],
            { encoding: "utf8", cwd: os.tmpdir() });
        assert.equal(run.status, 0, run.stderr);
        assert.equal(run.stdout.trim(), "FAKE-NW --version with space");
        // the launcher and the support file (shebang), nw and the PHP binary
        assert.match(run.stderr, /made 4 file\(s\) executable again/);
        assert.equal(mode(root, "SLR Translator.sh") & 0o111, 0o111, "the launcher itself can be started directly next time");
        assert.equal(mode(root, "nw") & 0o111, 0o111);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("the runtime launcher repairs the copy, then starts the console runtime", ON_LINUX, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "slr-repair-runtime-"));
    try {
        put(root, "SLR Runtime.sh", fs.readFileSync(path.join(LINUX, "SLR Runtime.sh")));
        put(root, "slr-launch-support.sh", fs.readFileSync(SUPPORT));
        put(root, "dev/node-linux", SHEBANG('echo "FAKE-NODE $*"'));
        const run = spawnSync("bash", [path.join(root, "SLR Runtime.sh"), "--port", "1234"],
            { encoding: "utf8", cwd: os.tmpdir(), env: Object.assign({}, process.env, { SLR_RUNTIME_IN_TERMINAL: "1" }) });
        assert.equal(run.status, 0, run.stderr);
        assert.equal(run.stdout.trim(), "FAKE-NODE " + path.join(root, "dev", "slr-runtime.js") + " --port 1234");
        assert.match(run.stderr, /executable again/);
        assert.equal(mode(root, "dev/node-linux") & 0o111, 0o111);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
