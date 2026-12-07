#!/usr/bin/env bash
#
# dev/pack-release.sh — build the two SLR Translator release archives.
#
# Runs from either app copy (the sibling copy is found by name). Pack on Linux or under
# WSL: the Linux archive has to carry its executables' permission bits, which a Windows
# filesystem cannot store - the Linux launchers repair a copy that lost them, but the
# launcher itself then has to be started through bash (dev/docs/releases.md). Steps:
#   1. read the version from package.json and require both trees to agree
#   2. sync-check the shared source (www/, excluding node_modules)
#   3. pack both trees with 7za, excluding .git and vendor-source
#
# The archives land next to the app trees, under the names they are published
# under (dots, as on the release page):
#   "SLR.Translator.v<version>.7z" and "SLR.Translator.Linux.v<version>.7z"
# followed by their checksums in "SLR.Translator.v<version>.sha256".
#
# Note: THIRD-PARTY-NOTICES.html is not re-generated here — run
# `node dev/generate-third-party-notices.js` first if bundled components
# changed.

set -euo pipefail

HERE="$(cd "$(dirname "$0")/.." && pwd)"
OTHER="$(dirname "$HERE")/$( [ "$(basename "$HERE")" = "SLR Translator Linux" ] && echo "SLR Translator" || echo "SLR Translator Linux" )"
OUT="$(dirname "$HERE")"

version_of() { sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$1" | head -1; }

V="$(version_of "$HERE/package.json")"
if [ -z "$V" ]; then
    echo "ERROR: cannot read version from $HERE/package.json" >&2
    exit 1
fi
V2="$(version_of "$OTHER/package.json")"
if [ "$V" != "$V2" ]; then
    echo "ERROR: version mismatch between the trees: '$V' vs '$V2'" >&2
    exit 1
fi
for f in "$HERE/package.json" "$OTHER/package.json"; do
    [ -f "$f" ] || { echo "ERROR: missing $f" >&2; exit 1; }
done

echo "== v$V: sync check (www/, excluding node_modules) =="
SYNC="$(mktemp)"
trap 'rm -f "$SYNC"' EXIT
# mosaicRemover is a local-only unfinished project (see NEVER_SHIP below);
# www/php/cache holds the staging caches of whatever ran in a tree.
if ! diff -rq --exclude=node_modules --exclude=mosaicRemover --exclude=cache "$HERE/www" "$OTHER/www" >"$SYNC" 2>&1; then
    echo "ERROR: www/ differs between the trees — fix the sync before packing:" >&2
    cat "$SYNC" >&2
    exit 1
fi
echo "   clean"

# Runtime state and local-only content NEVER ship. The empty data/logs
# and data/llama/{models,slots} DIRECTORIES must ship (the app does NOT
# recreate data/logs by itself — without it logging silently stops), so
# only their CONTENTS are excluded ('/*' suffix keeps the dir entry);
# data/profile is excluded entirely (the app creates it); data/config.json
# is the user's live configuration; data/llama/laststart.json is the local
# runtime's remembered start settings; www/php/cache holds staging caches
# made by running the app in a tree; www/addons/mosaicRemover is an
# unfinished local project; data/adp.txt is a local scratch file;
# AGENTS.local.md holds notes for the machine a tree sits on. The mac and
# ARM64 copies of the bundled 7-Zip binary never run on the platforms the
# archives target, and a recent 7-Zip encodes them with an ARM64 filter that
# the 7-Zip 16.02 many distributions ship cannot decode ("Unsupported
# Method") — measured on the v3.084/v3.085 Linux archives.
# NOTE: 7za matches -xr! patterns without a leading '*' against bare
# names only — path-qualified exclusions need the '*' prefix (verified).
NEVER_SHIP=(
    -xr!.git -xr!vendor-source -xr!AGENTS.local.md
    -xr!*data/config.json
    -xr!*data/logs/* -xr!*data/llama/models/* -xr!*data/llama/slots/*
    -xr!*data/llama/laststart.json
    -xr!*data/profile
    -xr!*data/adp.txt
    -xr!*www/php/cache/*
    -xr!mosaicRemover
    -xr!*node_modules/7zip-bin/mac
    -xr!*node_modules/7zip-bin/linux/arm64
)

ARCHIVES=()
pack() { # pack <src-dir>
    local src="$1" name arch
    case "$(basename "$src")" in
        *" Linux") name="SLR.Translator.Linux.v$V.7z" ;;
        *)         name="SLR.Translator.v$V.7z" ;;
    esac
    arch="$OUT/$name"
    rm -f "$arch"
    # -snl keeps the runtime payload's symbolic links as links: without it the archives
    # grow (every lib*.so stored several times over) and the payload tree extracts heavier.
    7za a -t7z -mx=9 -snl "$arch" "$src" "${NEVER_SHIP[@]}" >/dev/null
    ARCHIVES+=("$name")
    printf '   %s  (%s bytes)\n' "$name" "$(stat -c%s "$arch")"
}

echo "== packing =="
pack "$OTHER"
pack "$HERE"
# The checksums of the two, under their published names, for the release page.
( cd "$OUT" && sha256sum "${ARCHIVES[@]}" > "SLR.Translator.v$V.sha256" )
echo "   SLR.Translator.v$V.sha256"
echo "done."
