"use strict";
/* game.js collect/encryptStaging against synthetic game folders built from
   crypt.js itself. Covers the three things real games need: payload formats
   (PNG/JPEG/WebP — a .png_ may hold a WebP or JPEG), MZ's "_"-suffixed
   extension variants, and games whose System.json key no longer matches
   their files (the key is derived from the images instead). */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const crypt = require("../lib/crypt.js");
const game = require("../lib/game.js");

const KEY = "7ebae07ded9f0ff00aff4d71dcadf31d";
const WRONG_KEY = "0123456789abcdef0123456789abcdef";

function pngPayload(tag) {
    return Buffer.concat([crypt.PNG_HEADER, Buffer.from("png " + tag, "utf8")]);
}
function jpegPayload(tag) {
    const buf = Buffer.alloc(48);
    Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10]).copy(buf, 0);
    Buffer.from("JFIF\0", "ascii").copy(buf, 6);
    buf[11] = 1; buf[12] = 1;
    Buffer.from("jpeg " + tag, "utf8").copy(buf, 18);
    return buf;
}
function webpPayload(tag) {
    const buf = Buffer.alloc(48);
    Buffer.from("RIFF", "ascii").copy(buf, 0);
    buf.writeUInt32LE(40, 4);
    Buffer.from("WEBP", "ascii").copy(buf, 8);
    Buffer.from("VP8X", "ascii").copy(buf, 12);
    Buffer.from("webp " + tag, "utf8").copy(buf, 16);
    return buf;
}

// Builds a game folder with encrypted and plain images. `files` maps staged
// source names ("img/pictures/x.png_") to { enc: payload | null, plain: bytes }.
function makeGame(dir, opts) {
    const contentRoot = path.join(dir, opts.mv ? "www" : "");
    fs.mkdirSync(path.join(contentRoot, "data"), { recursive: true });
    fs.mkdirSync(path.join(contentRoot, "js"), { recursive: true });
    fs.writeFileSync(path.join(contentRoot, "data", "System.json"), JSON.stringify({
        hasEncryptedImages: true, hasEncryptedAudio: true,
        encryptionKey: opts.systemKey === undefined ? KEY : opts.systemKey,
    }));
    // engine markers, exactly what detectGame looks for
    fs.writeFileSync(path.join(contentRoot, "js", opts.mv ? "rpg_core.js" : "rmmz_core.js"), "// marker");
    const originals = {};
    for (const rel of Object.keys(opts.files)) {
        const spec = opts.files[rel];
        const abs = path.join(contentRoot, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        if (spec.enc) {
            fs.writeFileSync(abs, crypt.encrypt(spec.enc, opts.fileKey || KEY));
            originals[rel] = { plain: spec.enc, encrypted: true };
        } else {
            fs.writeFileSync(abs, spec.plain);
            originals[rel] = { plain: spec.plain, encrypted: false };
        }
    }
    return { dir, originals };
}

function collectOpts() {
    const messages = [];
    return {
        messages,
        logger: (m) => messages.push(m),
        progress: () => {},
    };
}

test("collect stages encrypted payloads under their own format and re-encrypts byte-identically", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sep-game-"));
    const staging = path.join(path.dirname(root), path.basename(root) + "_sep");
    const target = fs.mkdtempSync(path.join(os.tmpdir(), "sep-target-"));
    try {
        const built = makeGame(root, {
            files: {
                "img/pictures/a.png_": { enc: pngPayload("a") },
                "img/pictures/b.png_": { enc: webpPayload("b") },
                "img/pictures/c.jpg_": { enc: jpegPayload("c") },
                "img/pictures/plain.png": { plain: pngPayload("plain") },
            },
        });
        const result = await game.collect(built.dir, staging, collectOpts());
        assert.equal(result.counts.encrypted, 3);
        assert.equal(result.counts.plain, 1);

        const stagedPng = fs.readFileSync(path.join(staging, "img/pictures/a.png"));
        const stagedWebp = fs.readFileSync(path.join(staging, "img/pictures/b.webp"));
        const stagedJpg = fs.readFileSync(path.join(staging, "img/pictures/c.jpg"));
        assert.deepEqual(stagedPng, built.originals["img/pictures/a.png_"].plain);
        assert.deepEqual(stagedWebp, built.originals["img/pictures/b.png_"].plain);
        assert.deepEqual(stagedJpg, built.originals["img/pictures/c.jpg_"].plain);

        const manifest = JSON.parse(fs.readFileSync(path.join(staging, "sep_manifest.json"), "utf8"));
        assert.equal(manifest.encryptionKey, KEY);
        assert.deepEqual(manifest.files["img/pictures/a.png"],
            { encrypted: true, encExt: ".png_", origPath: "img/pictures/a.png_", origFormat: "png" });
        assert.deepEqual(manifest.files["img/pictures/b.webp"],
            { encrypted: true, encExt: ".png_", origPath: "img/pictures/b.png_", origFormat: "webp" });
        assert.deepEqual(manifest.files["img/pictures/c.jpg"],
            { encrypted: true, encExt: ".jpg_", origPath: "img/pictures/c.jpg_", origFormat: "jpeg" });
        assert.deepEqual(manifest.files["img/pictures/plain.png"],
            { encrypted: false, video: false });

        // encryptStaging writes the payload bytes back encrypted — exactly the
        // original files' bytes, since the payload was never re-encoded.
        const enc = await game.encryptStaging(staging, target, collectOpts());
        assert.equal(enc.counts.encrypted, 3);
        assert.deepEqual(fs.readFileSync(path.join(target, "img/pictures/a.png_")),
            fs.readFileSync(path.join(root, "img/pictures/a.png_")));
        assert.deepEqual(fs.readFileSync(path.join(target, "img/pictures/b.png_")),
            fs.readFileSync(path.join(root, "img/pictures/b.png_")));
        assert.deepEqual(fs.readFileSync(path.join(target, "img/pictures/c.jpg_")),
            fs.readFileSync(path.join(root, "img/pictures/c.jpg_")));
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(staging, { recursive: true, force: true });
        fs.rmSync(target, { recursive: true, force: true });
    }
});

test("a System.json key that matches no image is replaced by the derived key", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sep-game-"));
    const staging = path.join(path.dirname(root), path.basename(root) + "_sep");
    try {
        // Yorna-style: the shipped key is stale; a WebP payload file sorts
        // first, a PNG payload file provides the derivation.
        const built = makeGame(root, {
            systemKey: WRONG_KEY,
            files: {
                "img/pictures/aaa.png_": { enc: webpPayload("first") },
                "img/pictures/bbb.png_": { enc: pngPayload("second") },
                "img/pictures/ccc.png_": { enc: jpegPayload("third") },
            },
        });
        const opts = collectOpts();
        const result = await game.collect(built.dir, staging, opts);
        assert.equal(result.counts.encrypted, 3);
        assert.equal(result.counts.skipped, 0);
        assert.equal(result.manifest.encryptionKey, KEY);
        assert.ok(opts.messages.some((m) => /System.json key does not match/.test(m)));
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(staging, { recursive: true, force: true });
    }
});

test("a single encrypted image with a wrong System.json key still collects", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sep-game-"));
    const staging = path.join(path.dirname(root), path.basename(root) + "_sep");
    try {
        const built = makeGame(root, {
            systemKey: WRONG_KEY,
            files: { "img/pictures/only.png_": { enc: pngPayload("solo") } },
        });
        const result = await game.collect(built.dir, staging, collectOpts());
        assert.equal(result.counts.encrypted, 1);
        assert.equal(result.manifest.encryptionKey, KEY);
        assert.deepEqual(fs.readFileSync(path.join(staging, "img/pictures/only.png")),
            built.originals["img/pictures/only.png_"].plain);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(staging, { recursive: true, force: true });
    }
});

test("MV games stage .rpgmvp payloads of any format", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sep-game-"));
    const staging = path.join(path.dirname(root), path.basename(root) + "_sep");
    try {
        const built = makeGame(root, {
            mv: true,
            files: {
                "img/pictures/cg.rpgmvp": { enc: jpegPayload("cg") },
                "img/animations/anim.rpgmvp": { enc: pngPayload("anim") },
            },
        });
        const result = await game.collect(built.dir, staging, collectOpts());
        assert.equal(result.counts.encrypted, 2);
        assert.equal(result.manifest.engine, "mv");
        // an MV game's content lives under www/, and collect mirrors that
        assert.ok(fs.existsSync(path.join(staging, "www/img/pictures/cg.jpg")));
        assert.ok(fs.existsSync(path.join(staging, "www/img/animations/anim.png")));
        const manifest = JSON.parse(fs.readFileSync(path.join(staging, "sep_manifest.json"), "utf8"));
        assert.equal(manifest.files["www/img/pictures/cg.jpg"].origFormat, "jpeg");
        assert.equal(manifest.files["www/img/pictures/cg.jpg"].encExt, ".rpgmvp");
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(staging, { recursive: true, force: true });
    }
});

test("scanImages lists MZ's .jpg_/.webp_ variants as encrypted", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sep-scan-"));
    try {
        for (const rel of ["img/a.png_", "img/b.jpg_", "img/c.webp_", "img/d.webp", "img/e.png"]) {
            fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
            fs.writeFileSync(path.join(root, rel), "x");
        }
        const scan = await game.scanImages(root);
        assert.deepEqual(scan.encrypted, ["img/a.png_", "img/b.jpg_", "img/c.webp_"]);
        assert.deepEqual(scan.plain, ["img/e.png", "img/d.webp"].sort());
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("encryptStaging rejects a staged file that is no longer an image", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sep-game-"));
    const staging = path.join(path.dirname(root), path.basename(root) + "_sep");
    try {
        const built = makeGame(root, { files: { "img/pictures/a.png_": { enc: pngPayload("a") } } });
        await game.collect(built.dir, staging, collectOpts());
        fs.writeFileSync(path.join(staging, "img/pictures/a.png"), "edited into text, not an image");
        const opts = collectOpts();
        const result = await game.encryptStaging(staging, root, opts);
        assert.equal(result.counts.encrypted, 0);
        assert.equal(result.counts.skipped, 1);
        assert.ok(opts.messages.some((m) => /not a PNG\/JPEG\/WebP file/.test(m)));
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(staging, { recursive: true, force: true });
    }
});
