"use strict";
/* crypt.js: RPG Maker MV/MZ image encryption with format-agnostic payloads.
   The editor encrypts .png as well as .jpg, and games in the wild also ship
   WebP payloads under .png_/.rpgmvp names — decrypt() sniffs the payload
   format instead of demanding a PNG, and reports which one it saw. */
const test = require("node:test");
const assert = require("node:assert/strict");

const crypt = require("../lib/crypt.js");

const KEY = "00112233445566778899aabbccddeeff";
const PNG_PAYLOAD = Buffer.concat([
    crypt.PNG_HEADER,
    Buffer.from("rest of a PNG file would follow here", "utf8"),
]);

function jpegPayload(len) {
    const buf = Buffer.alloc(len);
    Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10]).copy(buf, 0);
    Buffer.from("JFIF\0", "ascii").copy(buf, 6);
    buf[11] = 1; buf[12] = 1;
    for (let i = 18; i < len; i++) buf[i] = i & 0xFF;
    return buf;
}

function webpPayload(len) {
    const buf = Buffer.alloc(len);
    Buffer.from("RIFF", "ascii").copy(buf, 0);
    buf.writeUInt32LE(len - 8, 4);
    Buffer.from("WEBP", "ascii").copy(buf, 8);
    Buffer.from("VP8X", "ascii").copy(buf, 12);
    for (let i = 16; i < len; i++) buf[i] = (i * 7) & 0xFF;
    return buf;
}

test("png payload roundtrips and is reported as png", () => {
    const enc = crypt.encrypt(PNG_PAYLOAD, KEY);
    assert.equal(crypt.isEncrypted(enc), true);
    const dec = crypt.decrypt(enc, KEY);
    assert.equal(dec.format, "png");
    assert.deepEqual(dec.data, PNG_PAYLOAD);
});

test("jpeg payload roundtrips and is reported as jpeg", () => {
    const payload = jpegPayload(64);
    const dec = crypt.decrypt(crypt.encrypt(payload, KEY), KEY);
    assert.equal(dec.format, "jpeg");
    assert.deepEqual(dec.data, payload);
});

test("webp payload roundtrips and is reported as webp", () => {
    const payload = webpPayload(64);
    const dec = crypt.decrypt(crypt.encrypt(payload, KEY), KEY);
    assert.equal(dec.format, "webp");
    assert.deepEqual(dec.data, payload);
});

test("a wrong key fails with the payload message", () => {
    const enc = crypt.encrypt(PNG_PAYLOAD, KEY);
    assert.throws(() => crypt.decrypt(enc, "ffffffffffffffffffffffffffffffff"),
        /wrong key or unsupported image payload/);
});

test("a file without the RPG Maker header is rejected", () => {
    assert.throws(() => crypt.decrypt(PNG_PAYLOAD, KEY), /bad header/);
    assert.throws(() => crypt.decrypt(Buffer.alloc(10), KEY), /too short/);
});

test("sniffImage knows the three payload formats and nothing else", () => {
    assert.equal(crypt.sniffImage(PNG_PAYLOAD), "png");
    assert.equal(crypt.sniffImage(jpegPayload(32)), "jpeg");
    assert.equal(crypt.sniffImage(webpPayload(32)), "webp");
    assert.equal(crypt.sniffImage(Buffer.from("GIF89a whatever", "ascii")), null);
    assert.equal(crypt.sniffImage(Buffer.alloc(8)), null);
    assert.equal(crypt.sniffImage(null), null);
});

test("extFor maps the payload format to its staged extension", () => {
    assert.equal(crypt.extFor("png"), ".png");
    assert.equal(crypt.extFor("jpeg"), ".jpg");
    assert.equal(crypt.extFor("webp"), ".webp");
});

test("deriveKey recovers the key from an encrypted PNG payload", () => {
    const enc = crypt.encrypt(PNG_PAYLOAD, KEY);
    assert.equal(crypt.deriveKey(enc), KEY);
});

test("encrypted videos roundtrip through their prefix XOR", () => {
    const webm = Buffer.concat([crypt.EBML_MAGIC, Buffer.alloc(2048, 7)]);
    const enc = crypt.encryptVideo(webm, "RMMVSecure123!@");
    assert.notDeepEqual(enc, webm);
    const dec = crypt.decryptVideo(enc, "RMMVSecure123!@");
    assert.deepEqual(dec, webm);
    assert.throws(() => crypt.decryptVideo(enc, "wrongkey"), /wrong key/);
});
