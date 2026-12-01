#!/usr/bin/env bash
#
# dev/pack-release.sh — build the two SLR Translator release archives.
#
# Runs from either app tree on the dev pod (the sibling tree is found by
# name). Steps:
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
# unfinished local project; data/adp.txt is a local scratch file.
# NOTE: 7za matches -xr! patterns without a leading '*' against bare
# names only — path-qualified exclusions need the '*' prefix (verified).
NEVER_SHIP=(
    -xr!.git -xr!vendor-source
    -xr!*data/config.json
    -xr!*data/logs/* -xr!*data/llama/models/* -xr!*data/llama/slots/*
    -xr!*data/llama/laststart.json
    -xr!*data/profile
    -xr!*data/adp.txt
    -xr!*www/php/cache/*
    -xr!mosaicRemover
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
    7za a -t7z -mx=9 "$arch" "$src" "${NEVER_SHIP[@]}" >/dev/null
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
