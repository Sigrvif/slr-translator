"use strict";
// www/core/llmRuntime/tests/KernelImageFailure.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const K = require("../lib/KernelImageFailure");
const AllocFallback = require("../lib/AllocFallback");

// The line a GTX 1080 produced with a CUDA pack that holds kernels for sm 70 and newer only.
const REAL = "0.09.154.104 E CUDA error: no kernel image is available for execution on the device";
// The line the same card produced with the PTX-only legacy pack on driver 560.94: the kernels
// were there, as PTX written by CUDA 12.7, and the driver's translator could not read them.
const DRIVER = "0.09.568.625 E CUDA error: the provided PTX was compiled with an unsupported toolchain.";

test("recognises the server's own line for a backend without kernels for the card", () => {
    assert.strictEqual(K.isKernelImageFailure(REAL), true);
    assert.strictEqual(K.isKernelImageFailure("E HIP error: no kernel image is available for execution on the device"), true);
    for (const other of ["", null, undefined, "CUDA error: out of memory", "failed to allocate a CUDA buffer",
        "unknown model architecture: 'inkling2_loop'", "no kernel image"]) {
        assert.strictEqual(K.isKernelImageFailure(other), false, String(other));
    }
});

test("it is not mistaken for a memory failure, so the wrong retry never fires", () => {
    // The out-of-memory retry lowers the GPU layer count - pointless here, the backend
    // cannot run a single kernel on this card.
    assert.strictEqual(AllocFallback.isAllocFailure(REAL), false);
});

test("recognises a driver that cannot translate the kernels the backend holds", () => {
    assert.strictEqual(K.isDriverTooOldFailure(DRIVER), true);
    assert.strictEqual(K.isKernelImageFailure(DRIVER), false);
    assert.strictEqual(K.isUnusableOnThisMachine(DRIVER), true);
    assert.strictEqual(K.isUnusableOnThisMachine(REAL), true);
    assert.strictEqual(K.isUnusableOnThisMachine("CUDA error: out of memory"), false);
    assert.strictEqual(K.isUnusableOnThisMachine(""), false);
    assert.strictEqual(K.reason(DRIVER), "driver-too-old");
    assert.strictEqual(K.reason(REAL), "no-kernel");
    assert.strictEqual(K.reason("E unknown model architecture: 'inkling2_loop'"), null);
    // The retry for a memory failure lowers the GPU layer count - pointless here.
    assert.strictEqual(AllocFallback.isAllocFailure(DRIVER), false);
});

test("advice for an old driver names the driver to update, not a pack to install", () => {
    const a = K.advice("cuda", "NVIDIA GeForce GTX 1080", DRIVER);
    assert.match(a, /The NVIDIA driver on this machine is too old for the CUDA backend/);
    assert.match(a, /NVIDIA GeForce GTX 1080/);
    assert.match(a, /Update the NVIDIA driver/);
    assert.match(a, /570\.65 or later on Windows, 570\.26 or later on Linux/);
    assert.doesNotMatch(a, /legacy pack/);
    assert.match(K.problem("cuda", "NVIDIA GeForce GTX 1080", DRIVER),
        /^The CUDA backend cannot run on this NVIDIA driver \(NVIDIA GeForce GTX 1080\)$/);
    // Without a card name it is still a sentence.
    assert.match(K.driverTooOldAdvice("cuda", null), /kernels it holds for this GPU are in a form/);
});

test("when a tail holds both lines, the last one is what ended the start", () => {
    assert.strictEqual(K.reason(REAL + "\n" + DRIVER), "driver-too-old");
    assert.strictEqual(K.reason(DRIVER + "\n" + REAL), "no-kernel");
    assert.match(K.advice("cuda", null, DRIVER + "\n" + REAL), /has no kernels for this GPU\. /);
    assert.match(K.advice("cuda", null, REAL + "\n" + DRIVER), /driver on this machine is too old/);
});

test("advice names the backend, the card and the pack to install", () => {
    const cuda = K.kernelImageAdvice("cuda", "NVIDIA GeForce GTX 1080");
    assert.match(cuda, /CUDA backend has no kernels for this GPU \(NVIDIA GeForce GTX 1080\)/);
    assert.match(cuda, /CUDA legacy pack/);
    assert.match(cuda, /GTX 16xx \/ RTX 20xx and newer/);
    const rocm = K.kernelImageAdvice("rocm", null);
    assert.match(rocm, /ROCm backend has no kernels for this GPU\. /);
    assert.match(rocm, /per graphics family/);
    // An unknown backend still gets a usable sentence.
    assert.match(K.kernelImageAdvice(undefined, undefined), /GPU backend has no kernels for this GPU\. Install the runtime pack/);
});
