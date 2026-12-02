# Making a release

A release is two archives — Windows and Linux — built from the two app trees, plus the optional
GPU packs, but only when the bundled llama.cpp build changed. An app-only release is about
0.9 GB of upload; with the packs it is about 4 GB.

## 1. Before packing

- **Both app copies agree.** Same `version` in `package.json`, and `www/` identical. The pack
  script checks both and refuses to pack otherwise.
- **Module stamps.** A module whose behaviour the release changed carries the release version in
  its `package.json` as `"version": "<version> (Last Related Change)"`.
- **Tests** are green, as far as they can be — see [Testing](../README.md#testing).
- **The user documentation** (`www/docs/`) is updated for every user-visible change, in both
  copies.
- **`THIRD-PARTY-NOTICES.html`** is what `node dev/generate-third-party-notices.js` prints today.
  Regenerate and compare it whenever a bundled component changed.
- **No model** sits in either copy's `data/llama/models`.
- For a release with a new runtime: the packs are cut, their checksum file is written, and the
  review steps of [Updating the runtime](runtime-update.md#every-bump-what-to-review-by-hand) are
  done.

## 2. Pack

**Pack on Linux (or under WSL).** About 190 files of the Linux copy carry the executable bit —
`nw`, the PHP and Ruby interpreters, the RGSS decrypter, the runtime's server, the launcher
scripts themselves — and a Windows filesystem cannot store it. The Linux launchers do repair a
copy that lost them (`slr-launch-support.sh`; the FAQ's "On Linux, nothing starts"): started once
with `bash "SLR Translator.sh"`, they make every program in the folder executable again, by
content. That still takes a terminal and an explanation, because the launcher itself arrives
without the bit — so an archive packed on Windows is a fallback, not the way. The Windows
archive is fine from either system.

Run `dev/pack-release.sh` from either app copy (it needs bash and `7za`). It:

1. reads the version from `package.json` and requires the other copy to agree;
2. checks that `www/` is identical in both copies (ignoring `node_modules`, `cache` folders and
   the local-only `mosaicRemover` addon);
3. packs both copies with 7za and writes, into the workspace root:
   - `SLR.Translator.v<version>.7z` — Windows
   - `SLR.Translator.Linux.v<version>.7z` — Linux
   - `SLR.Translator.v<version>.sha256` — the hashes of both, under these names

These are the names the archives are published under.

What never ships (the `NEVER_SHIP` list in the script): `.git`, `vendor-source/`,
`data/config.json`, the contents of `data/logs`, `data/llama/models` and `data/llama/slots`,
`data/llama/laststart.json` (the runtime's remembered start settings), `data/profile`,
`data/adp.txt`, `www/php/cache/*` (staging caches made by running the app in a copy), the
`mosaicRemover` addon, and the mac and ARM64 copies of the bundled 7-Zip binary
(`node_modules/7zip-bin/mac/*`, `node_modules/7zip-bin/linux/arm64/*`) — the app never runs
them on the platforms the archives target, and a recent 7-Zip encodes them with an ARM64 filter
that the 7-Zip 16.02 many distributions ship cannot decode: their extraction then ends in
"Unsupported Method" (measured on the v3.084 and v3.085 Linux archives, whose only casualty was
that ARM64 binary). The empty `data/logs` and `data/llama/{models,slots}` folders themselves
do ship: the app does not recreate `data/logs`, and logging silently stops without it. So does
`AGENTS.local.md`, when present — machine-specific notes, never part of a release.

Two things about 7za:

- At `-mx=9` it peaks near 8 GB of memory for one app tree. Give the run a cap
  (`ulimit -v 14000000`), never run two at once, and start it as a background job that is polled:
  a run interrupted in the foreground leaves no archive behind.
- `-xr!` patterns without a leading `*` are matched against bare names only. A path-qualified
  exclusion needs the `*` prefix.

## 3. Git

Commit on `master`, tag the release commit `v<version>`, push both. The repository is the Linux
app copy; the Windows copy stays outside git.

## 4. The GitHub release

`gh` (the GitHub CLI), logged in, does all of it. Run it from inside the Linux app copy — it
wants a git repository.

1. **Create a draft.**

       gh release create v<version> --draft --target master \
           --title "SLR Translator <version> — <one line>" --notes-file "<notes file>"

2. **Upload.** One asset at a time:
   - always: the two archives, `SLR.Translator.v<version>.sha256`, and the packs' checksum file
     `SLR-Translator-Runtime-Packs-<build>.sha256` (a few KB);
   - only when the bundled build changed: every pack archive. GitHub has no server-side asset
     copy, and re-uploading about 3.2 GB of packs for a small change is not worth it, so an
     app-only release's notes point at the last release that carries them.
   - Each asset must be 2 GB or smaller.
3. **Verify before publishing.** Download the draft's assets back (`gh release download
   v<version> --dir <folder>`) and compare every one with the local file: the two archives through
   the published checksum file, the checksum files byte for byte.
4. **Publish.**

       gh release edit v<version> --draft=false --latest

### Uploading on a poor link

An upload of several hundred MB can die with `HTTP 408 Upload body timed out due to inactivity`;
on a bad link the rate can differ by three orders of magnitude between attempts. Do not babysit
it by hand:

- loop over the assets; skip the ones the release already holds with the right size, upload the
  rest with `--clobber`, and repeat until a pass has nothing left;
- never run two uploads of the same asset at once — the second one ends with
  `HTTP 422 ReleaseAsset.name already exists`, and an upload left running from an earlier attempt
  can still land later;
- the small assets first, so a draft is complete enough to verify even when the link is bad.

## The release page

Follow the shape of an earlier one (`gh release view v3.083`):

1. **Title**: `SLR Translator <version> — <one line>`.
2. One sentence on what the release is about.
3. **Downloads**: the two archives with "Windows" / "Linux (full offline application)", and a
   pointer to the checksum file.
4. **Optional GPU runtime packs**: what each archive is for, in the user's terms (which card, which
   operating system), the build they are cut from, that each has an `INSTALL.txt`, and one sentence
   on what they contain and under which terms. For an app-only release, one paragraph saying the
   packs are unchanged and linking the release that has them.
5. **Changes relative to <previous>**: one bullet per user-visible change, in plain words — what
   was wrong, what happens now. Internal work that a user cannot see stays out.
6. What was **not tested on real hardware**, said plainly.
7. The closing one-line description of the app.

Keep the notes file in the workspace root as `SLR Translator v<version> release notes.md`, next to
the archives.
