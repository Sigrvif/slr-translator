"use strict";
/* update-llama-runtime.js: what depends on the host the updater runs on. The verification runs
   the payload of the host's own operating system and reads the other one as strings, so every
   file name and interpreter name has to be chosen for the platform in question rather than for
   the one the updater was written on. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
    MODEL_ARGS_FLAGS, hostPlatformKey, serverBinary, commonLibrary, commonLibraryFile,
    executableName, python, bundledSevenZip,
} = require("../update-llama-runtime.js");

function workspace() {
    return fs.mkdtempSync(path.join(os.tmpdir(), "slr-host-"));
}

function write(file, text) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
}

test("the payload that is run is the one of the host's own operating system", () => {
    assert.equal(hostPlatformKey("win32"), "win-x64");
    assert.equal(hostPlatformKey("linux"), "linux-x64");
    assert.equal(hostPlatformKey("darwin"), null);
    // without an argument it answers for this host
    const expected = process.platform === "win32" ? "win-x64" : process.platform === "linux" ? "linux-x64" : null;
    assert.equal(hostPlatformKey(), expected);
});

test("file names follow the payload's platform", () => {
    assert.equal(serverBinary("win-x64"), "llama-server.exe");
    assert.equal(serverBinary("linux-x64"), "llama-server");
    assert.equal(commonLibrary("win-x64"), "llama-common.dll");
    assert.equal(commonLibrary("linux-x64"), "libllama-common.so");
});

test("an executable carries its extension where its host needs one", () => {
    assert.equal(executableName("ptxas", "win32"), "ptxas.exe");
    assert.equal(executableName("ptxas", "linux"), "ptxas");
    assert.equal(executableName("ptxas"), process.platform === "win32" ? "ptxas.exe" : "ptxas");
});

test("Python is called by the name its host knows, unless SLR_PYTHON says otherwise", () => {
    assert.equal(python({}, "win32"), "python");
    assert.equal(python({}, "linux"), "python3");
    assert.equal(python({ SLR_PYTHON: "/opt/py/bin/python3.14" }, "win32"), "/opt/py/bin/python3.14");
    assert.equal(python({ SLR_PYTHON: "/opt/py/bin/python3.14" }), "/opt/py/bin/python3.14");
});

test("the bundled 7za is looked up where 7zip-bin keeps it", () => {
    const modules = path.join(path.sep, "app", "node_modules");
    assert.equal(bundledSevenZip(modules, "win32", "x64"), path.join(modules, "7zip-bin", "win", "x64", "7za.exe"));
    assert.equal(bundledSevenZip(modules, "linux", "x64"), path.join(modules, "7zip-bin", "linux", "x64", "7za"));
    assert.equal(bundledSevenZip(modules, "darwin", "arm64"), path.join(modules, "7zip-bin", "mac", "arm64", "7za"));
});

test("the Linux payload's common library is read from the versioned file, links or no links", () => {
    const dir = workspace();
    try {
        // as the release ships it: a link to a link to the file
        write(path.join(dir, "libllama-common.so.1.1.0"), "the file");
        fs.symlinkSync("libllama-common.so.1.1.0", path.join(dir, "libllama-common.so.1"));
        fs.symlinkSync("libllama-common.so.1", path.join(dir, "libllama-common.so"));
        assert.equal(commonLibraryFile(dir, "linux-x64"), path.join(dir, "libllama-common.so.1.1.0"));
        // as a host that cannot make links stores it: a copy under every name
        for (const name of ["libllama-common.so.1", "libllama-common.so"]) {
            fs.rmSync(path.join(dir, name));
            write(path.join(dir, name), "the file");
        }
        assert.equal(commonLibraryFile(dir, "linux-x64"), path.join(dir, "libllama-common.so.1.1.0"));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("the Windows payload's common library is its DLL; nothing found is null", () => {
    const dir = workspace();
    try {
        assert.equal(commonLibraryFile(dir, "linux-x64"), null);
        assert.equal(commonLibraryFile(dir, "win-x64"), null);
        write(path.join(dir, "llama-common.dll"), "dll");
        assert.equal(commonLibraryFile(dir, "win-x64"), path.join(dir, "llama-common.dll"));
        assert.equal(commonLibraryFile(path.join(dir, "no-such-folder"), "linux-x64"), null);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

// The option-name check, done the way a host performs it on the payload it cannot run: the
// names are looked for as strings in the common library. Against the payloads installed beside
// the tests, when they are; a fresh checkout has none and skips. The tests run from either app
// copy: a payload is looked for in its own copy, this one or the sibling.
function appTree(name) {
    const here = path.join(__dirname, "..", "..");
    return path.basename(here) === name ? here : path.join(here, "..", name);
}

function installed(platformKey) {
    const runtimeRoot = path.join(appTree(platformKey === "win-x64" ? "SLR Translator" : "SLR Translator Linux"), "runtime");
    let tag;
    try {
        tag = fs.readdirSync(runtimeRoot).filter((n) => /^b\d+(?:-mix-[a-f0-9]+)?$/.test(n)).sort().pop();
    } catch (err) {
        return null;
    }
    return tag ? path.join(runtimeRoot, tag, platformKey) : null;
}

for (const platformKey of ["linux-x64", "win-x64"]) {
    const dir = installed(platformKey);
    test(`every option the app can pass is found in the installed ${platformKey} common library, read as strings`,
        { skip: !dir || !fs.existsSync(dir) }, () => {
            const libFile = commonLibraryFile(dir, platformKey);
            assert.ok(libFile, "the common library is there");
            const lib = fs.readFileSync(libFile);
            const missing = MODEL_ARGS_FLAGS.filter((f) => lib.indexOf(Buffer.from(f.replace(/^-+/, ""), "ascii")) === -1);
            assert.deepEqual(missing, [], `${path.basename(libFile)} lacks: ${missing.join(", ")}`);
        });
}
