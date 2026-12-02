# 7zip — the app's own 7-Zip

The standalone console builds the app runs for everything it archives: project files
(`.slrproj`), log rotation, addon installation and the export zips. Resolved by
`common.get7zipBin()` (`www/js/common.js`); the npm `7zip-bin` copy is only the fallback for a
tree without this folder.

| File | What it is |
|---|---|
| `linux-x64/7zzs` | 7-Zip 25.01 for Linux, `7zzs` = the console build, statically linked (runs on any glibc). |
| `win-x64/7za.exe` | 7-Zip 25.01, the standalone console build for Windows x64 (needs no DLLs). |
| `License.txt` | The official license text of the Linux distribution (LGPL-2.1 main license; BSD-3-clause and BSD-2-clause for parts; unRAR restriction for its RAR decoder — reproduced verbatim). |
| `License-Windows.txt` | The official license text of the Windows "extra" distribution (LGPL-2.1 + BSD for `7za.exe`, no unRAR-restricted code). |

Both binaries are unmodified official builds. The CLI is the same 7-Zip console language the
app has always used (`a`/`x`/`t`, `-t7z -ms=on -mx=5`, `-bsp1` progress), so nothing about the
archive formats changes — project files written by the old bundled 16.02 stay readable
everywhere, and archives written by these builds are plain LZMA2 that old 7-Zip versions read.

## Provenance

- `https://www.7-zip.org/a/7z2501-linux-x64.tar.xz` → `7zzs`, `License.txt`
- `https://www.7-zip.org/a/7z2501-extra.7z` → `x64/7za.exe`, `License.txt` (shipped here as
  `License-Windows.txt`)

To update: download the new version's two packages, replace the binaries, refresh the license
files from the same packages, and bump the versions in this README. The npm `7zip-bin`
dependency stays only as the fallback resolver; it is not required by the app anymore
(`7zip-min` was removed from the dependencies — nothing requires it).
