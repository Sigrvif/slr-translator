# pack-notices

License notices that ship inside the optional runtime packs (`Optional Runtime Packs`).

A pack redistributes binaries that belong to other parties: the llama.cpp backend library
and, for ROCm, AMD's ROCm libraries and their kernel data. Every one of those licenses makes
"include the copyright and permission notice with copies" a condition of redistribution, and
comgr (Apache-2.0) requires a copy of the license itself. So a pack archive carries a
`licenses/` folder, copied verbatim from one of the folders here.

## Layout

One folder per pack kind. Every binary a pack redistributes must be named in that folder's
`THIRD-PARTY-NOTICES.txt`.

| Folder | Used by | Covers |
|---|---|---|
| `rocm6-win-x64/` | `dev/build-rocm6-pack.ps1` | the Windows 10 ROCm 6 packs |
| `unsloth-rocm-win-x64/` | `dev/update-llama-runtime.js` | ROCm family packs cut from the Unsloth release, Windows |

`update-llama-runtime.js` looks for `<remote>-<backend>-<platformKey>` and logs a note when
it builds a GPU pack that has no folder. Add a folder only once every component of that pack
kind has a sourced license text; never add one just to silence that note.

## Rules

- License files are verbatim copies of the upstream text, taken from the component's own
  repository. The `SOURCES` block of each index records repository, path and commit. Never
  edit, rewrap or merge them.
- `THIRD-PARTY-NOTICES.txt` is the only hand-written file in a set.
- Refresh a set when the pack's content changes. List the pack's top-level libraries from its
  descriptor (`files` keys without a slash) and add any new component before shipping.

## Open items (read before shipping)

- **Linux ROCm family packs ship without a set. Decided on 30 November 2026; not an open item.**
  Unsloth's own ROCm archives carry no notice at all, on either platform: the `gfx110X` assets
  of `b12855-mix-86f7dbf` hold no licence, notice, `.txt`, `.md` or `.json` entry anywhere, and
  no licence text inside their libraries. The project follows that example for these packs, by
  the owner's decision, so `update-llama-runtime.js` printing its NOTE for them is expected.
  For the record, what they bundle besides the AMD set: `libhsa-runtime64` and AMD's
  `librocm_sysdeps_*` libraries (bzip2, libdrm, elfutils, liblzma, libnuma, zlib, zstd), plus
  TensileLite and Origami; elfutils and libnuma are LGPL.
- **`origami.dll` and `libtensilelite-host.dll`** (Windows ROCm packs) have no license text
  that could be sourced from AMD's public repositories. The index says so.
- **CUDA packs have no set.** NVIDIA's CUDA Toolkit EULA is a different regime: the runtime
  libraries may be redistributed only as incorporated in an application with material
  additional functionality, and not as a stand-alone product (sections 1.1.2 and 1.2). That
  should be reviewed against the packs being separate downloads before a set is written.
