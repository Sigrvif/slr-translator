# The local runtime module

`www/core/llmRuntime/` runs the bundled llama.cpp build (`runtime/<version>/`) as a child process
of the app and manages everything around it: which model runs with which settings, which GPU
backend is used, what the installed runtime and packs contain. Each file in `lib/` starts with a
header comment saying what it is. This page is the background for the parts whose reasoning is
not visible in the code: how thinking is controlled, how drafts are classified, how model files
are read, and how packs are verified.

The files this page talks about:

| File | Role |
|---|---|
| `RuntimeManager.js` | Owns the server processes and their settings; captures each served model's capabilities. |
| `StartConfig.js` | Reads the option form into a start configuration, with validation and fallbacks. |
| `ModelArgs.js` | Turns that configuration into `llama-server` arguments. |
| `FrontDoor.js` | The app's HTTP front door in front of the server; routes requests and normalises reasoning requests. |
| `RouterClient.js` | Talks to the server: health, `/props`, `/models`, `/slots`, `/metrics`, chat, `/apply-template`, `/tokenize`. |
| `ReasoningCaps.js` | What a served model can do about reasoning, and how to ask for it so that it holds. |
| `ThinkingMarker.js` | Finds the token a template puts in front of a thinking block. |
| `Backend.js`, `KernelImageFailure.js` | GPU backend detection, and the failure lines a backend produces when its kernels do not fit the card or the driver. |
| `ModelInfo.js`, `GgufMeta.js` | Read a model file's metadata, tensor names included, and classify drafts. |
| `PackPlan.js`, `Payload.js` | The runtime's layout on disk, pack descriptors and their verification. |

## Thinking switches are the template's business

Whether a model thinks is decided by its **chat template**, and templates differ in what they
read. `llama-server`'s `--reasoning off` only sets `chat_template_kwargs.enable_thinking`, and
that reaches nothing but a template that reads `enable_thinking`. Other templates steer thinking
with a level instead: Inkling 2's template reads `reasoning_effort` alone, defaults it to 0.9, and
has `none` for "do not think" — the engine never turns one into the other (measured on `b12855`:
`enable_thinking: false` renders the same "Thinking effort level: 0.9" as saying nothing, while
`reasoning_effort: "none"` renders "0").

`ReasoningCaps.fromProps` reads the server's own report of the served model (`/props` →
`chat_template_caps`):

- `supports_reasoning_effort`, and the levels the template tells apart
  (`reasoning_effort_levels`; levels that render alike are folded — Inkling lists `max` where its
  template also takes `xhigh`);
- `reasoning_effort_rejected`: the levels that make the template raise. A template's own
  rejection reads "Unknown reasoning_effort: …" with an underscore, so the retry pattern must
  accept both spellings.

`ReasoningCaps.normalizeReasoning(body, caps)` then puts a request in terms the model's template
honours:

- a request that **refuses** reasoning (`reasoning_effort: "none"`, `thinking.type: "disabled"`,
  `enable_thinking: false`) gets the template's "do not think" level where it has one;
- a request that **asks** for reasoning gets `enable_thinking: true`, its level kept when the
  template takes it, and a thinking-token budget (the `thinking` object, Gemini's
  `thinkingConfig`) translated into the matching tier plus `reasoning_budget_tokens`;
- a **silent** request under the runtime's "off" default is completed like a refusal — but only on
  the paths that render a chat template (`/v1/chat/completions`, `/v1/responses`).

### A level is a request; a bar is not

A level only asks the model not to think, and a model may ignore it: one Inkling 2 build kept
thinking at "level 0". llama.cpp's own `--reasoning-budget 0` is no better for such a model: it
forces the end of a thinking block the moment one opens, so the model simply opens the next one —
three tokens per attempt, an empty `reasoning_content`, hundreds of tokens before the answer.

The one switch the model cannot ignore is its thinking-start token being barred. When thinking is
off, the front door adds `logit_bias: {"<token id>": false}` for that token:

- **by id.** A key holding the token's *text* is tokenized as plain text there and bans the wrong
  tokens (measured);
- the token comes from `ThinkingMarker.find`: the server renders the same conversation twice
  (`/apply-template`), without and with the assistant's `reasoning_content`; the marker right in
  front of the reasoning text is the one the model emits to start thinking. It is kept only when
  the rendering without reasoning does not contain it (a template that closes an empty thinking
  block in every turn says nothing) and only when it is a single token (`/tokenize` with
  `parse_special: true`), since barring one piece of a tokenized word would bar that piece
  everywhere. It is anchored on the reasoning text, not on a prefix difference, because the two
  renderings share a marker prefix (`<|content_t`).

The runtime's own reasoning settings (`Reasoning` and the reasoning effort and budget in the
Local Runtime options) travel through `capsFor`: a budget of 0 means no thinking at all.

## Probing a chat template without loading the model

Loading a real model to see what its template does costs the model's whole weight set in memory.
`dev/make-template-probe.js` builds a stand-in instead:

    node dev/make-template-probe.js <source.gguf> <out.gguf> [--always-token TEXT] [--script JSON]

It copies the source's tokenizer and chat template (the `tokenizer.*` metadata, read in a stream;
the tensor data is never touched) into a one-block llama-architecture model of about 25 MB whose
attention and feed-forward weights are zero and whose embeddings make its output depend on the
previous token alone. `llama-server` runs it on CPU in a second, so `/props`, `/apply-template`
and the chat path can be measured for any template.

What it showed for Inkling 2: the prompt ends with the user turn's `<|end_message|>` (the model
emits `<|message_model|>` itself), and its thinking section is parsed into `reasoning_content`
even under `--reasoning off`.

## Draft flavour is the engine's call

A DFlash draft is a DSpark draft when it holds the tensor `markov_w1.weight`, in either drafter
layout — `src/models/dflash.cpp` in the engine's source decides exactly that, and should be read
again when a release adds a layout or a DFlash variant. `ModelInfo` mirrors the rule through
`GgufMeta.readTensorNames`; the metadata keys are only the fallback for a file whose tensor
directory cannot be read.

It matters in both directions: the server refuses `--spec-type draft-dspark` for a draft without
that tensor, while `draft-dflash` runs every draft of the DFlash family.

## Reading a GGUF file past the metadata

`GgufMeta` reads metadata and tensor names without loading a model. The layout, for anything
that walks further:

- every string — a key, a string value, an element of a string array — is a u64 length followed
  by that many bytes;
- the tensor directory begins right behind the last metadata value, with no field and no padding
  in between (`general.alignment` pads the tensor data, not the directory): per tensor a name,
  `n_dims`, that many u64 dimensions, a u32 type and a u64 offset;
- about 12 MiB of tokenizer arrays stand in front of the directory of a 200k-token model, which
  is why only draft files pay for reading it.

## Packs on disk

A pack is installed by extracting it into the app folder: the backend's libraries land next to
the runtime and a descriptor is registered in `runtime/<version>/packs/`. The app picks it up at
the next start, lists installed backends in **Runtime Status**, and verifies them like the rest of
the runtime. An incomplete pack is reported and the base runtime still starts.

- A pack built for a different runtime version is not found: a base and its packs must come from
  the same build (see [Updating the runtime](runtime-update.md)).
- All ROCm family packs install the same backend library. When two are installed, `Payload.readPacks`
  settles each contested file by the bytes on disk and reports it, and `RuntimeManager` warns.
- On `auto`, a backend that cannot start on this machine — the pack is missing, no matching
  device, or a kernel failure the driver reports — is skipped in favour of the next one. A named
  backend is strict: the start fails and says what is missing.


## Reasoning capability reporting and level mapping (v3.100)

`lib/ReasoningCaps.js` reads the served model's own reasoning capabilities from its /props
document: `chat_template_caps.supports_reasoning_effort`, the server-rendered
`reasoning_effort_levels` / `reasoning_effort_rejected` lists, and - as the fallback for older
builds - the levels parsed from the template's own effort validator (`parseEfforts`). These
are reported per model on `/v1/models` (`reasoning_effort_levels`,
`reasoning_effort_rejected`, `reasoning`) and survive unloads
(`RuntimeManager._reasoningCapsLast`), because they are a property of the model file.

A request that names an effort the template refuses is mapped onto the closest accepted level
(`nearestEffort`, tier order minimal < low < medium < high < xhigh < max, ties resolve to the
lower one) instead of being dropped; only a level with no tier information at all is dropped
to the bounded retry. Refusals always win, and "no thinking" is additionally enforced by
barring the template's thinking-start token (`ThinkingMarker`).


## Qwen-style disable capability (v3.102)

Templates that switch thinking with a `chat_template_kwargs.enable_thinking` variable
(Qwen family) and carry no effort logic now set `enableThinking: true` / `canDisable: true`
in the capability object (`fromProps` detects the variable in the template text), and
`without()` drives `chat_template_kwargs.enable_thinking: false` on every refusal path -
explicit `reasoning_effort: "none"`, the runtime's default-off for silent requests, and a
zero thinking budget. `RuntimeInfo` reports `can_disable_thinking` from the unified
`canDisable` field (template level, enable_thinking switch, or thinking-start token).


## Per-model sampling defaults (v3.103)

The per-model panel exposes llama-server's default sampling flags (temperature, top-k/p,
min-p, top-n-sigma, typical-p, XTC, repeat/presence/frequency penalties, DRY, adaptive-p,
dynamic temperature, mirostat, seed, samplers order, ignore-eos, penalize-prompt) as per-model
fields in `ModelProfiles` (`sampling*`). `StartConfig.applyProfile` copies them onto the
model entry and `ModelArgs` emits them on that model's child server; a request's own sampling
fields override them per request. SLR Translator's own translation requests carry their own
sampling values, so these defaults exist for third-party OpenAI-compatible clients (harnesses)
that omit fields. Empty/off means no flag and the llama-server default. They persist in the
profile map (recorded in `laststart.json` for replay).
