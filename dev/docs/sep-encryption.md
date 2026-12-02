# SEP and RPG Maker image encryption

SEP (`www/core/SEP`) translates the text inside pictures: a new project OCRs every image, the
export erases the original text, draws the translation and writes the image back. For RPG Maker
MV and MZ games it also collects the pictures — decrypting them — and re-encrypts them on export.
The user-facing workflow is documented in the app's own documentation
(`www/docs/pages/sep.html`); this page is the background for the code. Three files:

- `lib/crypt.js` — the encryption itself, as plain functions on buffers;
- `lib/game.js` — recognising a game folder, finding its key, collecting and re-encrypting;
- `SEP.js` — the pipeline around them: OCR, staging, export.

Tests: `www/core/SEP/tests/`.

## The MV/MZ scheme

An encrypted picture is a 16-byte fake header followed by the image with its **first 16 bytes
XORed** with the game's 16-byte key (`System.json` → `encryptionKey`, 32 hex characters). The
header is `RPGMV\0\0\0` + version + remain:

    52 50 47 4d 56 00 00 00 00 03 01 00 00 00 00 00

MV names such files `.rpgmvp`. MZ appends `_` to the original extension and fetches `url + "_"`,
so `.png_`, `.jpg_` and `.webp_` all occur.

**The scheme does not care about the image format.** The editor encrypts `.png` and `.jpg` alike,
and games in the wild ship WebP payloads under a `.png` name: the runtimes hand the decrypted
bytes to the browser as a blob (MV's `Decrypter.createBlobUrl`, MZ's `new Blob([arrayBuffer])`)
and the browser takes the format from the bytes. So SEP must not assume a payload format:
`crypt.sniffImage` recognises PNG, JPEG and WebP, `crypt.decrypt` returns `{ data, format }`, and
anything else is refused with "wrong key or unsupported image payload". Measured on four games
that a PNG-only version skipped entirely: Lust Crest Abyss (7180 of its 8002 pictures are WebP),
Tower of Ardia and [Poison] Imperial Knights (JPEG beside PNG), Yorna (JPEG beside PNG, and a
stale key — below).

## Finding the key (`resolveKey` in `game.js`)

1. **`System.json`.** Its key is used when it decrypts one of the first encrypted pictures.
2. **Derivation.** Otherwise a candidate is derived per picture: the first 16 encrypted bytes
   XOR the PNG header — the key that would make *that* picture a PNG. For a PNG payload it is
   the game's key; for a JPEG or WebP payload it is a key that fits that one file and nothing
   else.
3. **Confirmation.** A candidate is trusted when another picture confirms it (`candidateStrength`):
   - **2** — a PNG payload comes out as the exact 16-byte PNG header, or a WebP payload's RIFF
     size field equals the file's own length minus 8;
   - **1** — it decrypts to a known image format at all;
   - **0** — no match.

   Strength 1 is not enough, and this is the subtle part: decrypting a PNG-payload picture with
   a wrong candidate yields `payload XOR payload XOR PNG header` — a valid image head for
   **every** candidate (a WebP-derived wrong key once passed exactly that check). Only the true
   key produces the exact PNG header. A JPEG head carries no length, so a JPEG picture alone can
   never confirm a candidate.
4. **Choice.** The first candidate confirmed at strength 2; else the first accepted at strength 1;
   else the first derived one, logged as unverified (corrupt files are then skipped one by one).

A game whose `System.json` key matches none of its pictures is not rare — Yorna ships one — and
the fallback handles it. What it cannot handle is a game with a stale key whose encrypted
pictures are *all* JPEG.

## From the game folder to the staging folder

`detectGame(dir)` classifies a folder as `generic` (plain pictures), `mv`, `mz`, `rgss`,
`rgss-packed` or `sep-staging`. `collect(gameRoot, stagingDir, opts)` then copies every supported
image into a staging folder named `<game>_sep` beside the game, keeping the folder structure, and
records what it did in `sep_manifest.json` (version 1): `engine`, `gameRoot`, `encryptionKey`,
`videoEncryptionKey`, and one entry per staged file — `{ encrypted, encExt, origPath, origFormat,
video }`.

- An encrypted picture is staged decrypted under its **payload's** extension (`x.png_` holding
  JPEG becomes `x.jpg`), with `origFormat` recorded for the export.
- Plain pictures are copied unchanged.
- Encrypted videos (`.rwebm`) are staged as decrypted `.webm`.
- RGSS archives (`.rgssad`, `.rgss2a`, `.rgss3a`) are extracted first with the bundled decrypter
  (`3rdParty/RgssDecrypter`) into a temporary folder. They cannot be re-packed on export; the
  export then writes the decrypted folder structure.
- A minimal manifest is written before the first file, so an interrupted first collection still
  leaves a recognisable staging folder.
- Refreshing never deletes from the staging folder: re-collected files overwrite, the manifest is
  rebuilt from the run, and pictures the user deleted there stay deleted.

The staging folder is the recommended way to work on a game: collect, delete every picture
without text by hand, then start the project on what remains.

## Export and re-encryption

- **Project export** (`renderExport` in `SEP.js`): every picture is rendered — text erased,
  translation drawn — and **re-encoded into its payload's format** before anything is written
  back: JPEG at the quality estimated from its own quantization tables with its EXIF preserved,
  WebP through the browser's encoder, PNG otherwise. It is then re-encrypted into `origPath` under
  the recorded key, and a viewable copy in the same format is written under `decrypted/`, mirroring
  the game's structure.
- **"Encrypt only"** (`encryptStaging` in `game.js`): re-encrypts the pictures still present in a
  staging folder into a folder of the user's choice — for pictures edited by hand in an image
  editor, without a project. A staged file that is no longer a PNG, JPEG or WebP is skipped with a
  message; a deleted one is counted as missing.
- **A plain picture folder** (no game) is exported in the pictures' original formats; no
  encryption is involved.

Because the encryption covers 16 bytes and nothing else, a picture that is collected and
re-encrypted without being re-encoded reproduces the original file byte for byte. That is what
`www/core/SEP/tests/game.test.js` checks against synthetic games.

## Encrypted videos (`.rwebm`)

Third-party video player plugins XOR the first `min(length, 1024)` bytes of an otherwise plain
WebM file with a repeating ASCII key that ships inside the game's own JavaScript. There is no key
in `System.json`: `crypt.VIDEO_XOR_KEYS` lists the keys seen in the wild, and `resolveVideoKey`
tries each against an actual file — the result must start with the WebM magic (`1A 45 DF A3`).
When none matches, the videos are copied unmodified and cannot be re-encrypted; that is logged.
Videos are never OCR'd; translating them is manual work followed by "Encrypt only".
