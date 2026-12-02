"use strict";
/* The app's own 7-Zip, vendored in 3rdParty/7zip: both platforms' standalone console builds
   are present in both app copies with their verbatim license files, the Linux build is the
   version the README records and round-trips an archive at the .slrproj settings, and the
   resolution sites really prefer it over the old npm 7zip-bin fallback (whose wrapper,
   7zip-min, is gone from the dependencies). Runs from either app copy. */
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync, spawnSync } = require("child_process");

const { sevenZip } = require("../update-llama-runtime.js");

const HERE = path.resolve(__dirname, "..");
const APP_ROOT = path.resolve(HERE, "..");
// The dev root is the directory holding both app copies: APP_ROOT itself when this test
// runs from an app copy's dev/, one level up when it runs from a copy of dev/ kept elsewhere.
const ROOT = fs.existsSync(path.join(APP_ROOT, "SLR Translator Linux")) ? APP_ROOT : path.dirname(APP_ROOT);
const COPIES = [path.join(ROOT, "SLR Translator Linux"), path.join(ROOT, "SLR Translator")];

const FILES = [
    "3rdParty/7zip/linux-x64/7zzs",
    "3rdParty/7zip/win-x64/7za.exe",
    "3rdParty/7zip/License.txt",
    "3rdParty/7zip/License-Windows.txt",
    "3rdParty/7zip/README.md",
];

for (const copy of COPIES) {
    test(`both platforms' builds and their licenses are vendored in ${path.basename(copy)}`, () => {
        for (const rel of FILES) {
            assert.ok(fs.existsSync(path.join(copy, rel)), rel + " exists");
        }
    });
}

const LINUX_7Z = path.join(COPIES[0], "3rdParty", "7zip", "linux-x64", "7zzs");
const onLinux = { skip: process.platform !== "linux" || !fs.existsSync(LINUX_7Z) };

test("the vendored Linux build is 7-Zip 25.01 and round-trips at the .slrproj settings", onLinux, () => {
    // the version banner goes to stderr; combine everything the two invocations print
    const r1 = spawnSync(LINUX_7Z, []);
    const r2 = spawnSync(LINUX_7Z, ["i"]);
    const banner = String(r1.stdout) + String(r1.stderr) + String(r2.stdout) + String(r2.stderr);
    assert.match(banner, /7-Zip \([az]\) 25\.01/, "the README's version is what the binary reports");

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slr-7zip-"));
    try {
        const content = JSON.stringify({ rows: "x".repeat(200000) });
        fs.writeFileSync(path.join(dir, "project.json"), content);
        const archive = path.join(dir, "p.7z");
        execFileSync(LINUX_7Z, ["a", "-t7z", "-ms=on", "-mx=5", archive, "*"], { cwd: dir, stdio: "ignore" });
        execFileSync(LINUX_7Z, ["t", archive], { cwd: dir, stdio: "ignore" });
        fs.rmSync(path.join(dir, "project.json"));
        execFileSync(LINUX_7Z, ["x", archive, "-o" + path.join(dir, "out"), "-y"], { cwd: dir, stdio: "ignore" });
        assert.equal(fs.readFileSync(path.join(dir, "out", "project.json"), "utf8"), content);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("the vendored Windows build is a Windows console executable", () => {
    const head = fs.readFileSync(path.join(COPIES[0], "3rdParty", "7zip", "win-x64", "7za.exe")).subarray(0, 2);
    assert.equal(head.toString("ascii"), "MZ");
});

test("the resolution sites prefer the vendored build, and 7zip-min is gone", () => {
    const common = fs.readFileSync(path.join(COPIES[0], "www", "js", "common.js"), "utf8");
    const body = common.slice(common.indexOf("common.get7zipBin"));
    const vendored = body.indexOf('3rdParty", "7zip');
    const fallback = body.indexOf("7zip-bin");
    assert.ok(vendored !== -1 && fallback !== -1 && vendored < fallback, "get7zipBin tries 3rdParty/7zip before 7zip-bin");

    for (const rel of ["main.js", "www/js/Logger.js", "www/js/ui.js", "www/core/SEP/SEP.js", "www/core/rmrgss/rmrgss.js"]) {
        const text = fs.readFileSync(path.join(COPIES[0], rel), "utf8");
        assert.ok(!text.includes("7zip-min"), rel + " no longer uses 7zip-min");
    }
    // the commented-out block in rmmv.js still names it; that is dead code, not a use
    for (const copy of COPIES) {
        const pkg = JSON.parse(fs.readFileSync(path.join(copy, "package.json"), "utf8"));
        assert.ok(pkg.dependencies["7zip-min"] === undefined, path.basename(copy) + ": 7zip-min is not a dependency");
    }
});

test("the runtime updater's 7za resolution prefers this app copy's vendored build", onLinux, () => {
    // resolves in THIS app copy (the one the test file runs from), not in the workspace root
    // (bin/cuda-tools lives there; 3rdParty does not)
    const expected = path.resolve(__dirname, "..", "..", "3rdParty", "7zip", "linux-x64", "7zzs");
    assert.equal(sevenZip(), expected);
});
