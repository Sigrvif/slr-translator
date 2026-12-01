// www/core/llmRuntime/lib/KernelImageFailure.js
//
// A GPU backend that cannot run on the installed card, although it loads and lists it. The
// device probe cannot see it, so the start gets all the way to the warm-up run and aborts with
// the server's own line. Two such conditions are known. Both are a property of the installed
// pack together with the machine - nothing the user sets fixes them but changing one of the two.
//
//   "no kernel image is available for execution on the device"
//     The backend holds no code for the card at all. HIP reports the same condition with the
//     same words. Measured: the regular CUDA pack (kernels for sm 70 and newer) on a GeForce
//     GTX 1080 (sm 61), which the CUDA legacy pack is for.
//
//   "the provided PTX was compiled with an unsupported toolchain"
//     The backend holds the card's kernels only as PTX, which the NVIDIA driver translates when
//     the model loads, and this driver's translator is older than the compiler that wrote the
//     PTX. Measured: the CUDA legacy pack as Unsloth ships it (PTX written by CUDA 12.7) on the
//     same GTX 1080 with driver 560.94, where ggml-org's older pack with CUDA 12.4 PTX had
//     worked. The legacy pack SLR Translator ships is compiled ahead of time for this reason
//     (dev/cuda-precompile.py); the line can still come from the regular pack on a card it has
//     no compiled kernels for.
"use strict";

const NO_KERNEL = /no kernel image is available for execution on the device/i;
const OLD_TRANSLATOR = /the provided PTX was compiled with an unsupported toolchain/i;

function text(tailText) { return String(tailText || ""); }

function backendName(backend) {
    if (backend === "cuda") return "CUDA";
    if (backend === "rocm") return "ROCm";
    return String(backend || "GPU").toUpperCase();
}

function isKernelImageFailure(tailText) {
    return NO_KERNEL.test(text(tailText));
}

function isDriverTooOldFailure(tailText) {
    return OLD_TRANSLATOR.test(text(tailText));
}

// The backend cannot run on this machine as installed, for either of the two known reasons.
function isUnusableOnThisMachine(tailText) {
    return isKernelImageFailure(tailText) || isDriverTooOldFailure(tailText);
}

// How to fix the first. A GPU pack is cut per card generation and a user cannot tell from the
// error which one they needed, so the advice names both sides.
function kernelImageAdvice(backend, deviceName) {
    const FIX = {
        cuda: "CUDA packs are built per card generation: install the CUDA legacy pack for GeForce " +
            "GTX 750 / 860 / 9xx / 10xx cards and the Titan X / Titan Xp, or the regular CUDA pack " +
            "for GTX 16xx / RTX 20xx and newer.",
        rocm: "ROCm packs are built per graphics family: install the one for this card's family."
    };
    const card = deviceName ? " (" + deviceName + ")" : "";
    return "The " + backendName(backend) + " backend has no kernels for this GPU" + card + ". " +
        (FIX[backend] || "Install the runtime pack built for this card.") +
        " Until then choose another backend (Vulkan needs no pack) or remove this pack.";
}

// How to fix the second: only the driver can. The figures are NVIDIA's for the first driver
// generation that reads the PTX of the CUDA 12.8 compiler.
function driverTooOldAdvice(backend, deviceName) {
    const card = deviceName ? " (" + deviceName + ")" : "";
    return "The NVIDIA driver on this machine is too old for the " + backendName(backend) + " backend: the kernels it " +
        "holds for this GPU" + card + " are in a form the driver has to translate when the model loads, and this " +
        "driver cannot read the version they were written with. Update the NVIDIA driver (one of the " +
        "CUDA 12.8 generation or newer: 570.65 or later on Windows, 570.26 or later on Linux). " +
        "Until then choose another backend (Vulkan needs no pack).";
}

// Which of the two a log tail shows, or null for neither. When a tail held both lines the one
// that comes last is the one that ended the start.
function reason(tailText) {
    const t = text(tailText);
    const noKernel = t.search(NO_KERNEL);
    const oldTranslator = t.search(OLD_TRANSLATOR);
    if (noKernel === -1 && oldTranslator === -1) return null;
    return oldTranslator > noKernel ? "driver-too-old" : "no-kernel";
}

// `backend` is the backend that failed, `deviceName` the card it was selected for (when the
// runtime knows it) - the card is what tells the user which pack is the right one.
function advice(backend, deviceName, tailText) {
    return reason(tailText) === "driver-too-old"
        ? driverTooOldAdvice(backend, deviceName)
        : kernelImageAdvice(backend, deviceName);
}

// The same in one clause, for the status note and the log.
function problem(backend, deviceName, tailText) {
    const card = deviceName ? " (" + deviceName + ")" : "";
    if (reason(tailText) === "driver-too-old") {
        return "The " + backendName(backend) + " backend cannot run on this NVIDIA driver" + card;
    }
    return "The " + backendName(backend) + " backend has no kernels for this GPU" + card;
}

module.exports = {
    isKernelImageFailure, isDriverTooOldFailure, isUnusableOnThisMachine,
    kernelImageAdvice, driverTooOldAdvice, advice, problem, reason
};
