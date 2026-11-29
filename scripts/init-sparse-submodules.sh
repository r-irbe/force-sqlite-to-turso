#!/bin/sh
set -eu
export LC_ALL=C

action=${1-init}
case "$action" in
    init|sync|check|audit|bump) ;;
    *) printf '%s\n' 'usage: init-sparse-submodules.sh [init|sync|check|audit|bump SHA]' >&2; exit 2 ;;
esac

fail() { printf '%s\n' "$1" >&2; exit 1; }

test "${SPARSE_CONSUMER_REPOSITORY-r-irbe/force-sqlite-to-turso}" = r-irbe/force-sqlite-to-turso ||
    fail 'Private lifecycle-guard contracts require the r-irbe/force-sqlite-to-turso PR destination.'
cd "$(git rev-parse --show-toplevel)"
module=vendor/lifecycle-guard
test ! -L vendor && test ! -L "$module" && test ! -L "$module/.git" ||
    fail 'Unexpected symlink in lifecycle-guard submodule path.'
link=$(git ls-files --stage -- "$module")
pin=$(git rev-parse --verify ":$module")
test "$(printf '%s\n' "$link" | cut -d ' ' -f 1)" = 160000 || fail 'Missing lifecycle-guard gitlink.'
url=$(git config --file .gitmodules --get-all submodule.lifecycle-guard.url)
test "$url" = https://github.com/r-irbe/lifecycle-guard.git || fail 'Unexpected lifecycle-guard owner URL.'
scratch=$(mktemp -d)
trap 'rm -f "$scratch/helper.py" "$scratch/clone.log" "$scratch/owner-tree" "$scratch/index"; rmdir "$scratch"' EXIT

if { test "$action" = init || test "$action" = sync; } && test ! -e "$module/.git"; then
    gitdir=$(git rev-parse --path-format=absolute --git-path modules/lifecycle-guard)
    test ! -e "$gitdir" && test ! -L "$gitdir" || fail 'Inspect the existing lifecycle-guard Git directory before bootstrapping.'
    git submodule init -- "$module"
    mkdir -p "$(dirname "$gitdir")"
    if ! git clone --filter=blob:none --no-checkout --separate-git-dir "$gitdir" -- "$url" "$module" 2>"$scratch/clone.log"; then
        cat "$scratch/clone.log" >&2
        exit 1
    fi
    if grep -q 'filtering not recognized' "$scratch/clone.log"; then
        git -C "$module" config --local sparseSubmodules.filterRejected true
        fail 'Lifecycle-guard transport rejected the partial-clone filter.'
    fi
fi

test -f "$module/.git" || fail 'Initialize the lifecycle-guard submodule first.'
test "$(git -C "$module" rev-parse --show-toplevel)" = "$(pwd)/$module" || fail 'Unexpected lifecycle-guard worktree.'
case "$action" in
    init|sync)
        git -C "$module" show "$pin:scripts/sparse_submodule.py" >"$scratch/helper.py"
        python3 "$scratch/helper.py" "$action"
        ;;
    check|audit)
        git --no-lazy-fetch -C "$module" show "$pin:scripts/sparse_submodule.py" >"$scratch/helper.py"
        python3 "$scratch/helper.py" "$action"
        ;;
    bump)
        test "$#" -eq 2 || fail 'Usage: init-sparse-submodules.sh bump SHA'
        git --no-lazy-fetch -C "$module" show "$pin:scripts/sparse_submodule.py" >"$scratch/helper.py"
        python3 "$scratch/helper.py" bump lifecycle-guard "$2"
        pin=$(git rev-parse --verify ":$module")
        ;;
esac

git --no-lazy-fetch -C "$module" ls-tree -r "$pin" -- schemas vectors >"$scratch/owner-tree"
git ls-files --stage >"$scratch/index"
duplicates=$(awk 'FNR == NR { if ($2 == "blob") blobs[$3] = 1; next } $2 in blobs' "$scratch/owner-tree" "$scratch/index")
test -z "$duplicates" || fail "Tracked copies of the pinned contract assets were found: $duplicates"
