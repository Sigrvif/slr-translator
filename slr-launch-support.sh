#!/bin/bash
# slr-launch-support.sh — what the Linux launchers share. Sourced by SLR Translator.sh and
# SLR Runtime.sh; it defines functions and is not run on its own.
#
# A Linux copy can lose its executable bits without losing a byte: extracted on Windows and
# packed again there, copied through a medium that has no permission bits, or unpacked with a
# tool that drops them. Nothing runs then - not the launchers, not nw, not the bundled PHP,
# Ruby and 7za, not the local runtime's server - and no checksum can tell, because every
# content is intact. So each launcher calls slr_repair_executable_bits before it starts
# anything.
#
# A healthy copy pays nothing for it: the programs the app cannot run without are tested with
# -x, and only when one of them is not executable is the copy scanned once. The scan reads the
# first four bytes of every file and makes executable what is a program by its content - an ELF
# binary (7F 45 4C 46) or a script that starts with a shebang (#!) - instead of working from a
# list of names that would have to be kept current. Shared libraries get the bit as well; most
# distributions ship them that way, and it makes no difference to the loader.

# Programs without which the app does not start. A glob is allowed; one that matches nothing is
# no finding (a copy may have no Ruby, no local runtime, no dev/ folder).
slr_exec_probes=(
    "nw"
    "crashpad_handler"
    "php/bin/php"
    "ruby/bin/ruby"
    "node_modules/7zip-bin/linux/x64/7za"
    "runtime/*/linux-x64/llama-server"
    "3rdParty/RgssDecrypter/RPGMakerDecrypter-cli"
    "dev/node-linux"
)

# 0 when every program of slr_exec_probes that exists in the folder is executable.
slr_executable_bits_intact() {
    local probe file
    for probe in "${slr_exec_probes[@]}"; do
        for file in "$1"/$probe; do
            [ -e "$file" ] || continue
            [ -x "$file" ] || return 1
        done
    done
    return 0
}

# slr_repair_executable_bits <app folder>
# Does nothing on a healthy copy. Otherwise makes every program in the folder executable and
# says how many it changed. Returns 1, after saying why, when the folder cannot be written to.
slr_repair_executable_bits() {
    local probe file="" first="" changed=0
    slr_executable_bits_intact "$1" && return 0

    # Repairing is writing: where the first broken program cannot be changed, none can. It is
    # changed here rather than only tested, so it counts.
    for probe in "${slr_exec_probes[@]}"; do
        for file in "$1"/$probe; do
            [ -e "$file" ] && [ ! -x "$file" ] || continue
            if ! chmod +x "$file" 2>/dev/null; then
                echo "SLR Translator: the programs in this folder are not executable, and the folder cannot be written to, so they cannot be made executable here. Copy the folder somewhere you can write to, or make it yours, then start again." >&2
                return 1
            fi
            changed=$((changed + 1))
            break 2
        done
    done

    while IFS= read -r -d '' file; do
        first=""
        IFS= read -r -N 4 first < "$file" 2>/dev/null || true
        case $first in
            $'\x7fELF'*|'#!'*)
                if [ ! -x "$file" ] && chmod +x "$file" 2>/dev/null; then changed=$((changed + 1)); fi
                ;;
        esac
    done < <(find "$1" -name .git -prune -o -type f -print0 2>/dev/null)
    echo "SLR Translator: made $changed file(s) executable again; this copy had lost its executable bits." >&2
    return 0
}
