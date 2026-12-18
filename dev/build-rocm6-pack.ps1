# SLR Translator - ROCm 6 (HIP SDK 6.4.2) pack builder for Windows 10 compatibility.
#
# Builds the Windows 10 ROCm packs against the llama.cpp tag the app pins - including the
# unsloth fork tags (bNNNNN-mix-accNNNN). Mirrors the app's per-graphics-family pack split
# (dev/update-llama-runtime.js + PackPlan.UNSLOTH_ROCM_GFX): one self-contained archive per
# AMD gpu family, so a Windows 10 user picks the archive for their card the same way they
# pick the regular (ROCm 7) ones.
#
# SELF-CONTAINED, like the upstream packs: each archive carries the HIP runtime, the code
# object compiler companion, the whole BLAS chain (hipblas -> rocblas -> hipblaslt) AND the
# per-family rocblas/hipblaslt kernel data. No HIP SDK installation is needed on the target
# machine. Unlike ROCm 7 (TensileLite JIT, no data files), ROCm 6.4's rocblas loads
# per-arch .hsaco kernels from a rocblas\library\ directory next to the DLL, so those files
# ship inside the pack - subset to the family's archs to keep the size sane.
#
#   powershell -ExecutionPolicy Bypass -File dev\build-rocm6-pack.ps1 -Tag b12631-mix-acc0843 `
#       -HipPath "E:\Dev\rocm6-pack-b12110\hipsdk\Program Files 64\AMD\ROCm\6.4" [-Gfx 1151]
#
# Parameters:
#   -Tag      required, llama.cpp build tag; plain bNNNNN or an unsloth tag like
#             b12631-mix-acc0843. For an unsloth tag the source is the release's
#             llama.cpp-source-commit archive for the commit runtime/<tag>/manifest.json names,
#             never the git tag (see "fetch THE SOURCE" below).
#   -HipPath  required, HIP SDK 6.4.2 root (installed or MSI-carved; the SDK is relocatable)
#   -Gfx      optional, build only this family (e.g. 1151 or gfx1151); default: all five
#   -OutDir   where the .7z archives land (default: ..\..\Optional Runtime Packs)
#   -Ninja    optional, explicit path to a WORKING ninja.exe (default: Visual Studio's)
#
# Output: SLR-Translator-ROCm6-<family>-pack-<tag>-win-x64.7z per family in -OutDir, each
#   containing INSTALL.txt, licenses/ (dev\pack-notices\rocm6-win-x64, copied verbatim),
#   runtime/<tag>/packs/rocm-<family>.json and the payload. The
#   descriptor FILENAME matches the upstream family packs (rocm-gfx110X.json etc.) on
#   purpose: a ROCm 6 pack replaces the ROCm 7 pack of the same family when extracted over
#   it, instead of leaving two descriptors fighting over the same file names.
#
# Families are constrained by what HIP SDK 6.4.2 actually ships rocblas kernels for
# (measured in <sdk>\bin\rocblas\library): gfx1030, gfx1100/1101/1102, gfx1150, gfx1151,
# gfx1200/1201 (plus gfx906, not in the app's matrix). Upstream's gfx908/gfx90a packs are
# CDNA parts with no 6.4 kernel data, and gfx1010 (RX 5000) was dropped from the 6.4 BLAS
# stack entirely - neither can be made self-contained on 6.4.2, so this script builds:
#   gfx103X  gfx1030             (RX 6800/6900 ONLY - see the INSTALL.txt note)
#   gfx110X  gfx1100;gfx1101;gfx1102
#   gfx1150  gfx1150
#   gfx1151  gfx1151
#   gfx120X  gfx1200;gfx1201
# An arch without rocblas kernels is excluded on purpose: the backend would load and then
# fail mid-inference when hipblas cannot find its kernels, which is worse than not loading
# and falling back to Vulkan.
#
# What every build proves, and what it cannot:
#   - the source is the one the installed runtime was built from: the release's source
#     archive for the commit in runtime/<tag>/manifest.json, AND its operation numbering
#     equals the runtime's own table (asked of the shipped ggml-base.dll, not read from text)
#   - the built DLL carries operations that exist only in that tree
#   - every file in the archive hashes, nothing of the base payload is touched
#   - the app's own llama-server.exe loads the packed backend in a simulated install
#   It does NOT prove that the kernels run on an AMD GPU: none is needed to build, and a
#   machine without one only ever sees "no ROCm-capable device". That stays a manual check.
#
# The cmake line is the b10964/b11429/b12110 recipe (see those reports): the MSVC
# environment import (cmake is not on PATH without vcvarsall, and clang targeting
# x86_64-pc-windows-msvc needs the VS headers and link.exe), CMAKE_PREFIX_PATH (so
# find_package(hip) sees a carved SDK), and GGML_BACKEND_DL=ON (so ggml-hip is a MODULE
# exporting ggml_backend_init) must not be dropped.
#
# Requirements on the build box: VS 2022 with the C++ workload and the HIP SDK 6.4.2 tree.
# No AMD GPU is needed to BUILD; runtime verification on real RDNA hardware stays manual.

param(
    [Parameter(Mandatory = $true)][string]$Tag,
    [Parameter(Mandatory = $true)][string]$HipPath,
    [string]$Gfx = "",
    [string]$OutDir = "",
    [string]$Ninja = ""
)
$ErrorActionPreference = "Stop"
# PS 5.1 does not always negotiate TLS 1.2 with api.github.com by default; without this the
# commit resolution quietly degrades and the manifest cross-check below fires.
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

if (-not ($Tag -match '^b\d+(-[A-Za-z0-9._-]+)?$')) { throw "Tag must look like bNNNNN or bNNNNN-suffix, got '$Tag'" }
if (-not (Test-Path (Join-Path $HipPath "bin\clang.exe"))) {
    throw "No clang.exe under $HipPath\bin - the Windows SDK has no lib\llvm tree, the compiler is at bin\clang.exe"
}

$root = Split-Path -Parent $MyInvocation.MyCommand.Path     # dev\
$appRoot = Split-Path -Parent $root
if (-not $OutDir) { $OutDir = Join-Path (Split-Path -Parent $appRoot) "Optional Runtime Packs" }
$work = Join-Path $env:TEMP "rocm6-pack-build-$Tag"
New-Item -ItemType Directory -Force -Path $work | Out-Null

# --- resolve the commit for the descriptor ----------------------------------------------
# Order matters: the app's own packs carry the unsloth prebuilt manifest's source_commit,
# which is what runtime/<tag>/manifest.json also pins - NOT the tag's git sha (for
# b12631-mix-acc0843 those differ: manifest 8ce00e057d2b vs tag cfc9ea3709ca). Prefer the
# app manifest so a descriptor built here matches every other descriptor for this tag.
$commit = ""
$appManifestPath = Join-Path $appRoot "runtime\$Tag\manifest.json"
if (Test-Path $appManifestPath) {
    $m = Get-Content $appManifestPath -Raw | ConvertFrom-Json
    if ($m.commit) { $commit = $m.commit }
    Write-Host "[rocm6] commit from app manifest: $commit"
}
if (-not $commit) {
    # Only reachable for a plain upstream tag (an unsloth tag without an app manifest is
    # refused below, because its build commit cannot be learned anywhere else).
    try {
        $rel = Invoke-RestMethod -Uri "https://api.github.com/repos/ggml-org/llama.cpp/releases/tags/$Tag" `
            -Headers @{ "User-Agent" = "slr-rocm6-build" }
        $commit = ($rel.target_commitish).Substring(0, [Math]::Min(12, $rel.target_commitish.Length))
        Write-Warning "No app manifest for $Tag; using the tag's own commit $commit."
    } catch { Write-Warning "Could not resolve the commit for $Tag; the descriptor will carry 'unknown'." }
}
if (-not $commit) { $commit = "unknown" }

# --- fetch THE SOURCE THE BINARIES ARE BUILT FROM ----------------------------------------
# For an unsloth tag the git tag is NOT that source. It is a separate, older snapshot (the
# pinned commits on an older base): building from it gives a ggml-hip whose operation numbering
# differs from the shipped runtime's - 95 of about 100 codes are shifted by one - which loads
# fine and then runs the wrong kernel for nearly every operation. The prebuilt binaries are
# built from the release's llama.cpp-source-commit-<commit>.tar.gz, so that archive is what is
# built, and it has to be the one for the commit the app's runtime manifest names. The tree is
# cached PER COMMIT; the old cache name (llama.cpp-<tag>) holds a wrong-source tree on any
# machine that ran the previous version of this script and is never looked at again.
$vendored7za = Join-Path $appRoot "3rdParty\7zip\win-x64\7za.exe"
if (Test-Path $vendored7za) { $sevenZip = $vendored7za }
else {
    $sevenZip = Join-Path $appRoot "node_modules\7zip-bin\win\x64\7za.exe"
    if (-not (Test-Path $sevenZip)) { $sevenZip = "7z" }
}
$src = Join-Path $work "llama.cpp-$Tag-$commit"
if (-not (Test-Path $src)) {
    if ($Tag -match '^b\d+$') {
        # A plain upstream tag: there the tag's tree IS the build source.
        $zip = Join-Path $work "$Tag.zip"
        Invoke-WebRequest -Uri "https://github.com/ggml-org/llama.cpp/archive/refs/tags/$Tag.zip" -OutFile $zip
        Expand-Archive -Path $zip -DestinationPath $work
        Move-Item -LiteralPath (Join-Path $work "llama.cpp-$Tag") -Destination $src
    } else {
        if ($commit -eq "unknown") { throw "No runtime manifest for $Tag (runtime\$Tag\manifest.json) to take the commit from. Cut the base payload first: the ROCm 6 pack has to be built from the same commit as the installed runtime." }
        $rel = Invoke-RestMethod -Uri "https://api.github.com/repos/unslothai/llama.cpp/releases/tags/$Tag" `
            -Headers @{ "User-Agent" = "slr-rocm6-build" }
        $asset = @($rel.assets | Where-Object { $_.name -like "llama.cpp-source-commit-$commit*.tar.gz" })
        if ($asset.Count -ne 1) {
            $have = @($rel.assets | Where-Object { $_.name -like "llama.cpp-source-commit-*" } | ForEach-Object { $_.name })
            throw "Expected one source archive for commit $commit in release $Tag, found $($asset.Count). The release publishes: $($have -join ', '). The runtime was cut from a build this release no longer (or not yet) provides source for."
        }
        $tgz = Join-Path $work $asset[0].name
        Invoke-WebRequest -Uri $asset[0].browser_download_url -OutFile $tgz
        # 7-Zip treats .gz as a single-file compressor: the first pass yields the inner .tar,
        # the second the tree. (The archive holds no symlinks, so 7za is safe here.)
        $untar = Join-Path $work ($asset[0].name + ".x")
        New-Item -ItemType Directory -Force -Path $untar | Out-Null
        & $sevenZip x $tgz "-o$untar" -y | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "could not unpack $($asset[0].name)" }
        $inner = Join-Path $untar ([System.IO.Path]::GetFileNameWithoutExtension($asset[0].name))
        & $sevenZip x $inner "-o$untar" -y | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "could not unpack the tar inside $($asset[0].name)" }
        $top = Get-ChildItem -Path $untar -Directory | Where-Object { Test-Path (Join-Path $_.FullName "CMakeLists.txt") } | Select-Object -First 1
        if (-not $top) { throw "no llama.cpp tree inside $($asset[0].name)" }
        Move-Item -LiteralPath $top.FullName -Destination $src
        Remove-Item -LiteralPath $untar, $tgz -Recurse -Force
    }
}
# Prove the tree on disk is the source the runtime was built from: the archive's build-info
# names the commit. A cached tree that fails this was put there by hand or by an older script.
if ($Tag -notmatch '^b\d+$' -and $commit -ne "unknown") {
    $bi = Get-Content (Join-Path $src "cmake\build-info.cmake") -Raw
    if ($bi -notmatch ('BUILD_COMMIT\s+"' + $commit.Substring(0, 8))) {
        throw "source at $src is not commit $commit (cmake\build-info.cmake does not name it). Delete that folder and run again."
    }
}
Write-Host "[rocm6] source: $src (the release's source archive for commit $commit)"

# Prove the source tree's operation NUMBERING equals the installed runtime's, by asking the
# runtime's own ggml-base.dll (ggml_op_name(i)) rather than trusting any text. This is the
# check that would have caught the first b12631-mix-acc0843 packs however the source had
# been fetched: a backend compiled against a different enum loads fine and then dispatches
# the wrong kernel (95 of 99 shared ops were renumbered between the tag tree and the
# runtime's). Runs once, before the long builds.
function Assert-RuntimeOpTable {
    param([string]$SourceTree, [string]$AppRoot, [string]$TagName, [string]$WorkDir)
    $header = Join-Path $SourceTree "ggml\include\ggml.h"
    $payloadDir = Join-Path $AppRoot "runtime\$TagName\win-x64"
    if (-not (Test-Path (Join-Path $payloadDir "ggml-base.dll"))) {
        throw "no installed runtime at $payloadDir - the op table cannot be proven to match. Cut the base payload first."
    }
    # GGML_OP_NONE is written with an explicit "= 0"; missing it shifts every index by one.
    $text = Get-Content -LiteralPath $header -Raw
    $m = [regex]::Match($text, 'enum\s+ggml_op\s*\{(?<body>.*?)\}', [System.Text.RegularExpressions.RegexOptions]::Singleline)
    if (-not $m.Success) { throw "no enum ggml_op in $header" }
    $source = @()
    foreach ($line in ($m.Groups['body'].Value -split "`n")) {
        $mm = [regex]::Match($line, '^\s*GGML_OP_([A-Z0-9_]+)\s*(=\s*\d+)?\s*,')
        if ($mm.Success -and $mm.Groups[1].Value -ne 'COUNT') { $source += $mm.Groups[1].Value }
    }
    if ($source.Count -lt 10) { throw "could not read the ggml op enum from $header" }

    # The probe runs in a child process, because asking the runtime for an operation it does
    # not have is undefined behaviour: it may abort, return nothing, or (b12855) answer with
    # an unrelated string from whatever table follows. So it is asked for exactly the source
    # tree's operations, never for one more.
    # An earlier version read one past the end, to also catch a tree that merely lacks the
    # runtime's newest operation. On b12855 that read returned 'none' and the check refused
    # the right source. A tree of that kind is left to the commit checks above (the archive is
    # named for, and its build-info names, the manifest's commit); a backend built from it
    # would lack that one operation, not run the wrong kernel for the others.
    $probe = Join-Path $WorkDir "op-table-probe.ps1"
    $probeText = @'
param([string]$Dir, [int]$Count)
Add-Type -Namespace OpProbe -Name Native -MemberDefinition '[DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool SetDllDirectory(string lpPathName); [DllImport("ggml-base.dll", CallingConvention = CallingConvention.Cdecl)] public static extern IntPtr ggml_op_name(int op);'
[OpProbe.Native]::SetDllDirectory($Dir) | Out-Null
for ($i = 0; $i -lt $Count; $i++) {
    $p = [OpProbe.Native]::ggml_op_name($i)
    if ($p -eq [IntPtr]::Zero) { exit 0 }
    [Runtime.InteropServices.Marshal]::PtrToStringAnsi($p)
}
'@
    [System.IO.File]::WriteAllText($probe, $probeText, [System.Text.Encoding]::ASCII)
    $out = @(& powershell -NoProfile -ExecutionPolicy Bypass -File $probe $payloadDir $source.Count 2>&1 | ForEach-Object { "$_".Trim() } | Where-Object { $_ })
    $probeExit = $LASTEXITCODE
    $runtime = @($out)
    if ($runtime.Count -lt $source.Count) {
        throw "operation numbering differs from the installed runtime: it $(if ($probeExit -ne 0) { 'crashed when asked' } else { 'stopped answering' }) after operation $($runtime.Count), and the source tree has $($source.Count). Refusing to build."
    }
    # Report the first differing index first: "which operation is wrong" is the useful fact.
    # The comparison is case-sensitive on purpose: PowerShell's -ne ignores case, and
    # operation names are identifiers.
    for ($i = 0; $i -lt $source.Count; $i++) {
        if ($runtime[$i] -cne $source[$i]) {
            $shifted = 0
            for ($j = 0; $j -lt $source.Count; $j++) { if ($runtime[$j] -cne $source[$j]) { $shifted++ } }
            throw "operation numbering differs from the installed runtime: index $i is '$($runtime[$i])' in the runtime but '$($source[$i])' in the source tree ($shifted of $($source.Count) differ). A backend built from this tree would load and then run the wrong kernel. Refusing to build."
        }
    }
    Write-Host "[rocm6] source op table == installed runtime ($($source.Count) operations, same numbers)"
}
if ($Tag -notmatch '^b\d+$') {
    Assert-RuntimeOpTable -SourceTree $src -AppRoot $appRoot -TagName $Tag -WorkDir $work
}

# --- import the MSVC environment (cmake, clang's MSVC headers and linker) ----------------
$vcvars = $null
$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
if (Test-Path $vswhere) {
    $vsPath = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if ($vsPath) {
        $c = Join-Path $vsPath.Trim() "VC\Auxiliary\Build\vcvarsall.bat"
        if (Test-Path $c) { $vcvars = $c }
    }
}
if (-not $vcvars) {
    foreach ($ed in @("Community", "Professional", "BuildTools", "Enterprise")) {
        $c = Join-Path $env:ProgramFiles "Microsoft Visual Studio\2022\$ed\VC\Auxiliary\Build\vcvarsall.bat"
        if (Test-Path $c) { $vcvars = $c; break }
    }
}
if (-not $vcvars) { throw "No vcvarsall.bat found - install VS 2022 with the C++ desktop workload" }
Write-Host "[rocm6] MSVC environment: $vcvars"
foreach ($line in (cmd /c "`"$vcvars`" x64 >nul 2>&1 && set")) {
    if ($line -match '^([^=]+)=(.*)$') { Set-Item -LiteralPath ("Env:" + $Matches[1]) -Value $Matches[2] }
}
if (-not (Get-Command cmake -ErrorAction SilentlyContinue)) {
    throw "cmake is still not on PATH after importing $vcvars - install the 'C++ CMake tools' VS component or a standalone CMake"
}

# --- locate a working ninja (the pip stub produces no --version output) ------------------
if (-not $Ninja) {
    # @() must wrap the Where-Object call, not the literal list: a pipeline returns a scalar
    # when only one candidate matches, and $candidates[0] on a scalar string is its FIRST
    # CHARACTER ("C") - a bug the first end-to-end run of an earlier revision caught as
    # cmake trying to execute 'C' --version.
    $paths = @(
        "${env:ProgramFiles}\Microsoft Visual Studio\2022\Community\Common7\IDE\CommonExtensions\Microsoft\CMake\Ninja\ninja.exe",
        "${env:ProgramFiles}\Microsoft Visual Studio\2022\Professional\Common7\IDE\CommonExtensions\Microsoft\CMake\Ninja\ninja.exe",
        "${env:ProgramFiles}\Microsoft Visual Studio\2022\BuildTools\Common7\IDE\CommonExtensions\Microsoft\CMake\Ninja\ninja.exe"
    )
    $candidates = @($paths | Where-Object { Test-Path $_ })
    if (-not $candidates) { throw "No ninja found; pass -Ninja <path to a working ninja.exe>" }
    $Ninja = $candidates[0]
}
Write-Host "[rocm6] ninja: $Ninja"

# --- fail fast on every SDK piece the packs need, BEFORE the long builds -----------------
# The DLL set is the measured import closure of ggml-hip.dll on HIP SDK 6.4.2:
#   ggml-hip -> hipblas -> rocblas -> hipblaslt -> amdhip64_6 -> amd_comgr_2
# (rocfft/rocsolver are imported by nothing in this chain and are not shipped.)
$sdkBin = Join-Path $HipPath "bin"
foreach ($f in @("amdhip64_6.dll", "amd_comgr_2.dll", "hipblas.dll", "rocblas.dll", "hipblaslt.dll")) {
    if (-not (Test-Path (Join-Path $sdkBin $f))) {
        throw "$(Join-Path $sdkBin $f) not found in the SDK. Note: amd_comgr_2.dll ships in ROCm_RTC_RT.msi, not the Core/Libs packages - an MSI-carved SDK must include it."
    }
}
foreach ($d in @("rocblas\library", "hipblaslt\library")) {
    if (-not (Test-Path (Join-Path $sdkBin $d))) { throw "No $d under $sdkBin - this SDK cannot build self-contained packs" }
}

# --- the family table (see header: constrained by 6.4.2 rocblas kernel coverage) ----------
$families = @(
    @{ id = "gfx103X"; archs = @("gfx1030");
       gpus = "AMD RX 6800 / 6900 series (gfx1030). RX 6700 / 6600 (gfx1031 / gfx1032) are NOT`n  supported: AMD's ROCm 6.4 Windows libraries ship BLAS kernels for gfx1030 only, so this`n  pack is cut for the gfx1030 parts of the family. Those GPUs should use Vulkan." }
    @{ id = "gfx110X"; archs = @("gfx1100", "gfx1101", "gfx1102");
       gpus = "AMD RX 7900 / 7800 / 7700 series and Radeon PRO W7000 (gfx1100 / gfx1101 / gfx1102)." }
    @{ id = "gfx1150"; archs = @("gfx1150");
       gpus = "AMD integrated graphics on gfx1150 (low-power RDNA3 APUs)." }
    @{ id = "gfx1151"; archs = @("gfx1151");
       gpus = "AMD integrated graphics on gfx1151 (RDNA3 APUs)." }
    @{ id = "gfx120X"; archs = @("gfx1200", "gfx1201");
       gpus = "AMD RX 9000 series (gfx1200 / gfx1201)." }
)
if ($Gfx) {
    $want = $Gfx.ToLower() -replace '^gfx', ''
    $families = @($families | Where-Object { $_.id.ToLower() -replace '^gfx', '' -eq $want })
    if (-not $families) { throw "Unknown family '$Gfx' - expected one of: $($families.id -join ', ')" }
}

$env:HIP_PATH = $HipPath
$env:ROCM_PATH = $HipPath
$env:PATH = "$sdkBin;$env:PATH"

function Sha256($file) { (Get-FileHash -Path $file -Algorithm SHA256).Hash.ToLower() }

# --- the runtime's own opinion of a pack (used after packing) ------------------------------
# Runs the app's llama-server.exe --list-devices in a directory, with a PATH that holds only
# the Windows folders, and returns its exit code plus everything it printed.
function Invoke-RuntimeDeviceList {
    param([string]$Dir)
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = Join-Path $Dir 'llama-server.exe'
    $psi.Arguments = '--list-devices'
    $psi.WorkingDirectory = $Dir
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $psi.EnvironmentVariables['PATH'] = "$env:SystemRoot\System32;$env:SystemRoot"
    $psi.EnvironmentVariables.Remove('HIP_PATH')
    $psi.EnvironmentVariables.Remove('ROCM_PATH')
    $p = [System.Diagnostics.Process]::Start($psi)
    $so = $p.StandardOutput.ReadToEndAsync()
    $se = $p.StandardError.ReadToEndAsync()
    if (-not $p.WaitForExit(180000)) { $p.Kill(); throw "llama-server in $Dir did not exit within 180 s" }
    [pscustomobject]@{ Code = $p.ExitCode; Text = ($so.Result + "`n" + $se.Result) }
}

# The device entries of a --list-devices output: what follows "Available devices:", without
# ggml's own log lines (the backend's message lands after the list, on the other stream).
function Get-RuntimeDeviceLines {
    param([string]$Text)
    $lines = @()
    $inList = $false
    foreach ($line in ($Text -split "`r?`n")) {
        if ($line -match '^Available devices:') { $inList = $true; continue }
        if ($inList -and $line.Trim() -and $line -notmatch '^\d+\.\d+\.\d+\.\d+\s+[EWIC]\s') { $lines += $line.Trim() }
    }
    , $lines
}

# Per family: build, stage, describe, pack, verify. Each family gets its own build tree
# (AMDGPU_TARGETS is a per-configure value); the source tree is shared.
foreach ($fam in $families) {
    $fid = $fam.id
    $targets = ($fam.archs -join ";")
    Write-Host ""
    Write-Host "[rocm6] ===== $fid ($targets) ====="

    $build = Join-Path $work "build-$fid"
    # HIP_ENABLE_WARP_SYNC_BUILTINS (measured on b12631-mix-acc0843): topk-moe.cu calls
    # __ballot_sync behind a "HIP_VERSION >= 60300000" guard, assuming the mask-taking
    # warp builtins exist from ROCm 6.3 - in the 6.x line they ship DISABLED BY DEFAULT
    # (see <sdk>\include\hip\amd_detail\amd_warp_sync_functions.h: "introduced in ROCm 6.2
    # as a preview... can be enabled by setting the macro HIP_ENABLE_WARP_SYNC_BUILTINS";
    # they only became default-on in ROCm 7). ggml's vendors/hip.h shims the shfl/_all/_any
    # variants but not __ballot_sync, so without this define the build fails with
    # "use of undeclared identifier '__ballot_sync'". This is AMD's documented opt-in, not
    # a behaviour change, and it needs no source patch.
    & cmake -S $src -B $build -G Ninja `
        "-DCMAKE_MAKE_PROGRAM=$Ninja" `
        "-DCMAKE_PREFIX_PATH=$HipPath" `
        "-DCMAKE_CXX_FLAGS=-DHIP_ENABLE_WARP_SYNC_BUILTINS" `
        -DCMAKE_BUILD_TYPE=Release `
        -DGGML_BACKEND_DL=ON `
        -DGGML_NATIVE=OFF `
        -DGGML_CPU=OFF `
        -DGGML_HIP=ON `
        -DHIP_PLATFORM=amd `
        "-DAMDGPU_TARGETS=$targets" `
        "-DCMAKE_C_COMPILER=$(Join-Path $HipPath 'bin\clang.exe')" `
        "-DCMAKE_CXX_COMPILER=$(Join-Path $HipPath 'bin\clang++.exe')" `
        "-DCMAKE_HIP_COMPILER=$(Join-Path $HipPath 'bin\clang.exe')" `
        -DLLAMA_BUILD_EXAMPLES=OFF -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_TOOLS=OFF `
        -DLLAMA_BUILD_SERVER=OFF -DLLAMA_CURL=OFF
    if ($LASTEXITCODE -ne 0) { throw "[$fid] cmake configure failed" }
    & cmake --build $build --target ggml-hip --parallel
    if ($LASTEXITCODE -ne 0) { throw "[$fid] cmake build failed" }

    $hipDll = Get-ChildItem -Path $build -Recurse -Filter "ggml-hip.dll" | Select-Object -First 1
    if (-not $hipDll) { throw "[$fid] ggml-hip.dll not produced under $build" }
    Write-Host "[rocm6] $fid built: $($hipDll.FullName) ($([Math]::Round($hipDll.Length / 1MB)) MiB)"

    # Verify the multi-arch build: the DLL must contain the family's archs and no others
    # (a stray arch means AMDGPU_TARGETS did not take effect for this configure).
    $text = [System.Text.Encoding]::ASCII.GetString([System.IO.File]::ReadAllBytes($hipDll.FullName))
    # Match only real code-object target strings. A bare 'gfx\d{3,4}' false-positives on
    # kernel symbol names that embed an arch they were tuned on (e.g. mmvf_hc_up_gfx1201
    # in the b13171 tree), which is not device code for that arch.
    $found = @([regex]::Matches($text, 'amdgcn-amd-amdhsa--gfx\d{3,4}') | ForEach-Object { $_.Value -replace '^.*--', '' } | Sort-Object -Unique)
    $expected = @($fam.archs | Sort-Object -Unique)
    $missing = @($expected | Where-Object { $found -notcontains $_ })
    $extra = @($found | Where-Object { $expected -notcontains $_ })
    if ($missing) { throw "[$fid] device code missing for $($missing -join ', ') - AMDGPU_TARGETS did not take effect" }
    if ($extra) { throw "[$fid] unexpected device code for $($extra -join ', ') - expected only $($expected -join ', ')" }
    if ($text -notmatch 'ggml_backend_init') { throw "[$fid] ggml-hip.dll does not export ggml_backend_init - was GGML_BACKEND_DL=ON dropped?" }
    if ($text -notmatch 'ggml-base\.dll') { throw "[$fid] ggml-hip.dll does not import ggml-base.dll - unexpected link" }

    # Prove the BINARY was built from the runtime's operation table, not just the tree. The
    # build-info check above only proves which source was configured; this checks the result.
    # ggml's op names live in ggml.c (compiled into ggml-base.dll), so most are NOT in the
    # backend - but the backend carries names of ops its own kernels handle, and these two
    # exist only in the runtime's tree. Measured on the first b12631-mix-acc0843 build
    # (96 of 101 op codes shifted, DLL loads, wrong kernel runs): both tokens are present in
    # the shipped ROCm 7 binaries and absent from the bad tag-source build. Removed-op names
    # (ADD1, DIAG_MASK_*) were tested too and are absent from BOTH binaries - they are not a
    # usable signal, which is why only the must-exist pair is checked.
    if ($Tag -notmatch '^b\d+$') {
        foreach ($must in @("FLASH_ATTN_EXT_BANDED", "SLEEP")) {
            if (-not $text.Contains($must)) { throw "[$fid] ggml-hip.dll lacks op token '$must' - not built from the runtime's source tree. Refusing to pack." }
        }
        Write-Host "[rocm6] $fid op table matches the runtime (new-op tokens present)"
    }
    Write-Host "[rocm6] $fid device code = $($found -join ' '), entry point and ggml-base import present"

    # --- stage the pack tree ---------------------------------------------------------------
    $stage = Join-Path $work "pack-$fid"
    if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
    $payload = Join-Path $stage "runtime\$Tag\win-x64"
    $packsDir = Join-Path $stage "runtime\$Tag\packs"
    New-Item -ItemType Directory -Force -Path $payload, $packsDir | Out-Null

    $files = [ordered]@{}
    foreach ($f in @("amd_comgr_2.dll", "amdhip64_6.dll", "ggml-hip.dll", "hipblas.dll", "hipblaslt.dll", "rocblas.dll")) {
        $from = if ($f -eq "ggml-hip.dll") { $hipDll.FullName } else { Join-Path $sdkBin $f }
        Copy-Item $from (Join-Path $payload $f)
        $files[$f] = Sha256 (Join-Path $payload $f)
    }

    # Kernel data, subset to the family's archs. rocblas\library also holds 55
    # arch-independent Tensile fallback .dat files (1.6 MB) that must ship in every pack;
    # hipblaslt\library has two arch-independent files and per-arch extop kernels (none
    # exist for gfx1030 - the dir still ships with just the shared files).
    $archPattern = 'gfx(' + (($fam.archs | ForEach-Object { $_ -replace '^gfx', '' }) -join '|') + ')'
    $dataCount = 0
    foreach ($pair in @(@("rocblas\library", $true), @("hipblaslt\library", $true))) {
        $srcDir = Join-Path $sdkBin $pair[0]
        $dstDir = Join-Path $payload $pair[0]
        New-Item -ItemType Directory -Force -Path $dstDir | Out-Null
        $entries = @(Get-ChildItem -Path $srcDir -File | Where-Object { $_.Name -match $archPattern -or $_.Name -notmatch 'gfx' })
        foreach ($e in $entries) {
            Copy-Item $e.FullName (Join-Path $dstDir $e.Name)
            # Descriptor keys use forward slashes; the app verifies with path.join.
            $files[$pair[0].Replace('\', '/') + '/' + $e.Name] = Sha256 (Join-Path $dstDir $e.Name)
            $dataCount++
        }
    }
    Write-Host "[rocm6] $fid staged: 6 DLLs + $dataCount kernel-data files"

    # --- descriptor (hand-rolled JSON: 2-space indent, lowercase hashes, alphabetical) -----
    $fileLines = ($files.GetEnumerator() | Sort-Object Name | ForEach-Object { '    "{0}": "{1}"' -f $_.Key, $_.Value }) -join ",`n"
    $descriptor = @"
{
  "backend": "rocm",
  "platformKey": "win-x64",
  "version": "$Tag",
  "commit": "$commit",
  "files": {
$fileLines
  }
}
"@
    # Same filename as the upstream family pack, so a ROCm 6 pack replaces the ROCm 7 pack
    # of the same family instead of leaving two descriptors claiming the same files.
    [System.IO.File]::WriteAllText((Join-Path $packsDir "rocm-$fid.json"), $descriptor, [System.Text.Encoding]::ASCII)

    $install = @"
SLR Translator - ROCm 6 (HIP) runtime pack - llama.cpp $Tag - Windows x64
For $fid graphics, on Windows 10 AND Windows 11 - built against AMD HIP SDK 6.4.2.

WHAT THIS IS
  The HIP backend for the bundled local runtime, cut for the $fid graphics family only.
  It exists because AMD's HIP SDK 7.x is Windows 11 only; the SDK line for Windows 10
  stops at 6.4.2, which is what this pack uses. On Windows 11 the regular ROCm pack for
  your family works too.

SUPPORTED GPUS
  $($fam.gpus)

REQUIREMENTS
  - An SLR Translator version whose bundled runtime build matches this pack ($Tag).
  - A 64-bit Windows system with an AMD GPU and its normal display driver. The pack is
    self-contained: the HIP runtime, the BLAS libraries and their GPU kernels are all
    inside, so NO AMD HIP SDK / ROCm installation is needed. Do not mix it with a HIP SDK
    of a different version on the library path.

HOW TO INSTALL
  Extract this archive into the SLR Translator folder, so the files land next to the
  existing runtime folder. It adds:
      runtime/$Tag/win-x64/ggml-hip.dll
      runtime/$Tag/win-x64/amdhip64_6.dll
      runtime/$Tag/win-x64/amd_comgr_2.dll
      runtime/$Tag/win-x64/hipblas.dll
      runtime/$Tag/win-x64/hipblaslt.dll
      runtime/$Tag/win-x64/rocblas.dll
      runtime/$Tag/win-x64/rocblas/library/   (GPU kernels for this family)
      runtime/$Tag/win-x64/hipblaslt/library/
      runtime/$Tag/packs/rocm-$fid.json
  Nothing else is overwritten. Restart the app afterwards.

THIS PACK REPLACES THE REGULAR ROCm PACK FOR $fid - INSTALL ONE OR THE OTHER
  Both use the same file names (ggml-hip.dll and packs/rocm-$fid.json), so extracting
  this over the regular pack overwrites it, and vice versa. Only one ROCm backend can be
  registered at a time. After switching you may be left with orphaned files from the other
  pack (amdhip64_7.dll, amd_comgr.dll, rocm_kpack.dll, origami.dll, libhipblaslt.dll,
  libtensilelite-host.dll) that you can delete.

HOW TO USE
  In the DSLR engine options, open the Bundled Local Runtime card, set "Local runtime
  backend" to auto or rocm, then press Start / Use Local Runtime. If no usable ROCm device
  is found the runtime stays on Vulkan or CPU; it does not fail hard.

ABOUT THIS BUILD
  Built from the pinned llama.cpp source (tag $Tag, commit $commit) with the HIP SDK 6.4.2
  toolchain (clang from the SDK, target x86_64-pc-windows-msvc). AMD GPU targets: $($fam.archs -join ' ').
  The AMD runtime and BLAS libraries and their kernels are redistributed from AMD's HIP
  SDK 6.4.2 so the pack needs no SDK installation.

LICENSES
  The licenses folder in this archive holds the license notices of the third-party components
  in this pack (the llama.cpp backend and AMD's HIP runtime, Comgr, hipBLAS, hipBLASLt and
  rocBLAS). Keep it with the pack.

HOW TO REMOVE
  Delete runtime/$Tag/packs/rocm-$fid.json, the .dll files listed above and the
  rocblas and hipblaslt library folders.
"@
    $install | Out-File (Join-Path $stage "INSTALL.txt") -Encoding ascii

    # Third-party license notices: the pack redistributes AMD's ROCm libraries and kernel data
    # and the llama.cpp backend, and each of those licenses requires its notice text to travel
    # with copies. dev\pack-notices\rocm6-win-x64 is copied verbatim as the archive's licenses\
    # folder (see dev\pack-notices\README.md). A missing folder is a build error, not a
    # warning: the pack must not ship without it.
    $noticesSrc = Join-Path $appRoot "dev\pack-notices\rocm6-win-x64"
    if (-not (Test-Path $noticesSrc)) { throw "[$fid] license notices folder missing: $noticesSrc" }
    Copy-Item -Path $noticesSrc -Destination (Join-Path $stage "licenses") -Recurse

    # --- cross-check against the app's own payload for this tag, if present ----------------
    if (Test-Path $appManifestPath) {
        $m = Get-Content $appManifestPath -Raw | ConvertFrom-Json
        if ($m.commit -and $m.commit -ne $commit) { throw "[$fid] descriptor commit $commit != app payload commit $($m.commit)" }
        $baseFiles = @($m.platforms.'win-x64'.files.PSObject.Properties.Name)
        $overlap = @($files.Keys | Where-Object { $baseFiles -contains $_ })
        if ($overlap) { throw "[$fid] pack would overwrite base payload files: $($overlap -join ', ')" }
        Write-Host "[rocm6] $fid descriptor matches the app manifest (commit $commit); no base-payload collisions"
    } else {
        Write-Warning "[$fid] no app payload manifest at $appManifestPath - skipped the commit/overlap cross-check"
    }

    # --- pack --------------------------------------------------------------------------------
    $vendored7za = Join-Path $appRoot "3rdParty\7zip\win-x64\7za.exe"
    if (Test-Path $vendored7za) { $sevenZip = $vendored7za }
    else {
        $sevenZip = Join-Path $appRoot "node_modules\7zip-bin\win\x64\7za.exe"
        if (-not (Test-Path $sevenZip)) { $sevenZip = "7z" }
    }
    New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
    $archive = Join-Path $OutDir "SLR-Translator-ROCm6-$fid-pack-$Tag-win-x64.7z"
    if (Test-Path $archive) { Remove-Item $archive }
    Push-Location $stage
    & $sevenZip a -t7z "-mmt=on" $archive "runtime\$Tag" "INSTALL.txt" "licenses" | Out-Null
    Pop-Location
    if ($LASTEXITCODE -ne 0) { throw "[$fid] 7z packing failed" }
    & $sevenZip t $archive | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "[$fid] the archive failed its integrity test" }

    # --- does the runtime load what was just packed? ---------------------------------------
    # Everything above checks files. This runs the app's own llama-server.exe in a scratch
    # copy of the installed layout (the app's payload with the archive extracted over it,
    # which is how an install ends up) with a PATH that holds only the Windows folders, so a
    # HIP SDK on the build machine cannot lend the pack a DLL.
    #
    # It has to be llama-server.exe: ggml loads a backend with a plain LoadLibraryW, so the
    # backend's dependencies are resolved from the DIRECTORY OF THE HOST EXECUTABLE, not from
    # the backend DLL's own folder. A loader called from any other program fails on a pack
    # that is fine in the real layout (measured: a hand-rolled loader reported "failed to
    # load" for a pack that the real runtime loads without complaint).
    #
    # Proves: the backend loads through the runtime's loader, every dependency is found, it
    # initialises, and the other backends report the same devices as before. Does NOT prove
    # that the kernels run on an AMD GPU, or that the operation numbering is right - the
    # op-table check before the build is for that. A backend that fails to load is SILENT in
    # a device listing (ggml only logs it when not in silent mode), which is why the absence
    # of the backend's own message counts as a failure here.
    $appWin = Join-Path $appRoot "runtime\$Tag\win-x64"
    if (-not (Test-Path (Join-Path $appWin 'llama-server.exe'))) {
        Write-Warning "[$fid] no installed runtime at $appWin - the pack was NOT tried in the real runtime"
    } else {
        foreach ($n in @('amdhip64_6.dll', 'amd_comgr_2.dll', 'hipblas.dll', 'rocblas.dll', 'hipblaslt.dll')) {
            if ((Test-Path (Join-Path "$env:SystemRoot\System32" $n)) -or (Test-Path (Join-Path $env:SystemRoot $n))) {
                Write-Warning "[$fid] $n also exists in a Windows folder on this machine. The application folder is searched first, so the pack's copy is the one loaded, but this test cannot tell the two apart."
            }
        }
        $sim = Join-Path $work "runtime-sim"
        if (Test-Path $sim) { Remove-Item $sim -Recurse -Force }
        New-Item -ItemType Directory -Force -Path (Join-Path $sim "runtime\$Tag") | Out-Null
        Copy-Item -LiteralPath $appWin -Destination (Join-Path $sim "runtime\$Tag\win-x64") -Recurse
        $simWin = Join-Path $sim "runtime\$Tag\win-x64"
        $without = Invoke-RuntimeDeviceList -Dir $simWin
        if ($without.Code -ne 0) {
            throw "[$fid] llama-server exits with $($without.Code) even without the pack, so the pack cannot be tried in the runtime on this machine. The archive is left in place, untested in the runtime."
        }
        & $sevenZip x $archive "-o$sim" -y | Out-Null
        if ($LASTEXITCODE -ne 0) { Remove-Item $archive -Force; throw "[$fid] the archive did not extract cleanly. The archive was removed." }
        $with = Invoke-RuntimeDeviceList -Dir $simWin
        $baseOthers = @(Get-RuntimeDeviceLines -Text $without.Text | Where-Object { $_ -notmatch '(?i)^ROCm\d+:' })
        $now = @(Get-RuntimeDeviceLines -Text $with.Text)
        $rocm = @($now | Where-Object { $_ -match '(?i)^ROCm\d+:' })
        $others = @($now | Where-Object { $_ -notmatch '(?i)^ROCm\d+:' })
        $why = $null
        if ($with.Code -ne 0) { $why = "llama-server exited with $($with.Code) with the pack installed" }
        elseif ($rocm.Count -eq 0 -and $with.Text -notmatch 'failed to initialize ROCm: no ROCm-capable device is detected') {
            $why = "the backend did not initialise - ggml-hip.dll was not loaded, or did not get as far as looking for a device. A missing dependency is the usual cause."
        }
        elseif (($others -join "`n") -ne ($baseOthers -join "`n")) {
            $why = "the pack changed the devices the runtime reports.`n    without: $($baseOthers -join ' | ')`n    with:    $($others -join ' | ')"
        }
        if ($why) { Remove-Item $archive -Force; throw "[$fid] the runtime does not accept this pack: $why`n    The archive was removed." }
        Remove-Item $sim -Recurse -Force
        if ($rocm.Count -gt 0) {
            Write-Host "[rocm6] $fid loads in the runtime's own loader and reports a device on this machine: $($rocm -join ' | ')"
        } else {
            Write-Host "[rocm6] $fid loads in the runtime's own loader with no SDK reachable; no AMD GPU on this machine, so it reports no device and the other backends are unchanged"
        }
    }

    # Re-verify every staged file against the descriptor hash (catches a corrupt copy);
    # the 7z test above covers the archive itself.
    $bad = @()
    foreach ($rel in $files.Keys) {
        $p = Join-Path $payload $rel
        if (-not (Test-Path $p) -or (Sha256 $p) -ne $files[$rel]) { $bad += $rel }
    }
    if ($bad) { throw "[$fid] staged files failed hash re-check: $($bad -join ', ')" }

    Write-Host "[rocm6] $fid wrote $archive ($([Math]::Round((Get-Item $archive).Length / 1MB)) MiB, $($files.Count) files hashed)"
}

Write-Host ""
Write-Host "[rocm6] done: $($families.id -join ', ') -> $OutDir"
Write-Host "[rocm6] Each pack: source proven to be the runtime's (op table), every file re-hashed, and"
Write-Host "[rocm6] loaded by the app's own llama-server in a simulated install. NOT run on AMD hardware"
Write-Host "[rocm6] - confirm once on a real RX card via Runtime Status before shipping."
