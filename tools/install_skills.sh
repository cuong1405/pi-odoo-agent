#!/usr/bin/env bash
# Replace only the managed Community links. Never write through a link into a checkout.
set -euo pipefail
root=$(dirname "$(realpath "$0")")/../skills
dest=$HOME/.pi/agent/skills
community=$1/skills
[[ ! -L $dest ]] || { echo "Unmanaged skills directory link: $dest" >&2; exit 1; }
mkdir -p "$dest"
for source in "$root"/odoo-*; do
    name=${source##*/}
    target=$dest/$name
    if [[ -L $target ]]; then
        [[ $(realpath -m "$target") == "$(realpath -m "$community/$name")" ]] || {
            echo "Unmanaged skill link: $target" >&2
            exit 1
        }
        mkdir -p "$HOME/.pi/agent/disabled"
        mv --backup=numbered -T "$target" "$HOME/.pi/agent/disabled/$name"
    fi
    mkdir -p "$target"
    shopt -s globstar dotglob nullglob
    for item in "$target"/**/*; do
        [[ ! -L $item ]] || { echo "Nested skill link: $item" >&2; exit 1; }
    done
    cp -R --remove-destination "$source/." "$target/"
done
