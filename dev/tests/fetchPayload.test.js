"use strict";
/* fetch-llama-runtime.js: how a kept file is put into the payload. A Linux release ships its
   shared libraries as links (libx.so -> libx.so.1 -> libx.so.1.1.0) and the payload keeps them
   as links, so the loader finds the SONAME it asks for. Where a host cannot make links the
   payload must still get the right bytes under every name - including when the extractor left
   "stub" files holding a link's text in the link's place. */
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { storeEntry, entryKind } = require("../fetch-llama-runtime.js");

const sha256 = (text) => crypto.createHash("sha256").update(text).digest("hex");

function workspace() {
    return fs.mkdtempSync(path.join(os.tmpdir(), "slr-fetch-"));
}

// A Linux release's layout for one library: the file, a versioned link to it, and the
// unversioned link to that.
function release(root) {
    const src = path.join(root, "extracted");
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, "libx.so.1.1.0"), "the library's bytes");
    fs.symlinkSync("libx.so.1.1.0", path.join(src, "libx.so.1"));
    fs.symlinkSync("libx.so.1", path.join(src, "libx.so"));
    const out = path.join(root, "payload");
    fs.mkdirSync(out); // the payload folder exists before entries are stored into it
    return { src, out };
}

test("a link stays a link with its text, and is hashed by what it points at", () => {
    const root = workspace();
    try {
        const { src, out } = release(root);
        const hashes = {};
        storeEntry(path.join(src, "libx.so"), out, hashes);
        assert.equal(fs.readlinkSync(path.join(out, "libx.so")), "libx.so.1");
        assert.equal(hashes["libx.so"], sha256("the library's bytes"));
        assert.deepEqual(entryKind(path.join(src, "libx.so")), { target: "libx.so.1" });
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("a stub an extractor left in a link's place is read as the link it stands for", () => {
    const root = workspace();
    try {
        const { src, out } = release(root);
        // what 7za makes of libx.so when it cannot make links: a file holding the link's text
        fs.rmSync(path.join(src, "libx.so"));
        fs.writeFileSync(path.join(src, "libx.so"), "libx.so.1\n");
        assert.deepEqual(entryKind(path.join(src, "libx.so")), { target: "libx.so.1" });
        // the cut stores every file of the release, the file and its links alike
        const hashes = {};
        for (const name of ["libx.so.1.1.0", "libx.so.1", "libx.so"]) storeEntry(path.join(src, name), out, hashes);
        assert.equal(fs.readlinkSync(path.join(out, "libx.so")), "libx.so.1");
        assert.equal(fs.readFileSync(path.join(out, "libx.so"), "utf8"), "the library's bytes");
        assert.equal(hashes["libx.so"], sha256("the library's bytes"));
        assert.deepEqual(Object.keys(hashes).sort(), ["libx.so", "libx.so.1", "libx.so.1.1.0"]);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("a small file that is not a stub is stored as it is", () => {
    const root = workspace();
    try {
        const src = path.join(root, "extracted");
        const out = path.join(root, "payload");
        fs.mkdirSync(src, { recursive: true });
        fs.mkdirSync(out);
        fs.writeFileSync(path.join(src, "libx.so.1.1.0"), "the library's bytes");
        const cases = {
            "a sentence.txt": "see libx.so.1 for details",
            "a name with no such sibling.txt": "libnothing.so.9",
            "several lines.txt": "libx.so.1\nlibx.so.1.1.0\n",
            "empty.txt": "",
            "past the stub size.txt": "x".repeat(2048),
        };
        const hashes = {};
        for (const [name, text] of Object.entries(cases)) {
            fs.writeFileSync(path.join(src, name), text);
            storeEntry(path.join(src, name), out, hashes);
            assert.equal(fs.readFileSync(path.join(out, name), "utf8"), text, name);
            assert.equal(hashes[name], sha256(text), name);
            assert.ok(!fs.lstatSync(path.join(out, name)).isSymbolicLink(), name);
        }
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("where a link cannot be made, the target's bytes go under the link's name", () => {
    const root = workspace();
    const realSymlinkSync = fs.symlinkSync;
    try {
        const { src, out } = release(root);
        // a filesystem or privilege that refuses to make links
        fs.symlinkSync = () => { const err = new Error("EPERM: operation not permitted, symlink"); err.code = "EPERM"; throw err; };
        const hashes = {};
        storeEntry(path.join(src, "libx.so"), out, hashes);
        assert.ok(fs.lstatSync(path.join(out, "libx.so")).isFile());
        assert.equal(fs.readFileSync(path.join(out, "libx.so"), "utf8"), "the library's bytes");
        assert.equal(hashes["libx.so"], sha256("the library's bytes"));
    } finally {
        fs.symlinkSync = realSymlinkSync;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("the executable bit is carried over from the source", { skip: process.platform === "win32" }, () => {
    const root = workspace();
    try {
        const src = path.join(root, "extracted");
        const out = path.join(root, "payload");
        fs.mkdirSync(src, { recursive: true });
        fs.mkdirSync(out);
        for (const [name, mode] of [["llama-server", 0o755], ["libx.so.1.1.0", 0o644]]) {
            fs.writeFileSync(path.join(src, name), name);
            fs.chmodSync(path.join(src, name), mode);
            storeEntry(path.join(src, name), out, {});
            assert.equal(fs.statSync(path.join(out, name)).mode & 0o777, mode, name);
        }
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
