#!/usr/bin/env bash
# Never install hooks, package files or dependencies into a source tree.
set -euo pipefail
case ${1:-rebuild} in
    refresh|rebuild) ;;
    *) echo "Usage: bash tools/setup_odoo_checks.sh [refresh|rebuild]" >&2; exit 2 ;;
esac
checkout=$(realpath -m "${ODOO_SKILLS_DIR:-$HOME/src/odoo/community/skills}/..")
python="$checkout/../.venv/bin/python"
dest=$(realpath -m "${ODOO_CHECK_TOOLS:-$checkout/../.pi-odoo-checks}")
[[ $dest/ != "$checkout"/* ]] || { echo "Keep verifier tools outside Community." >&2; exit 1; }
mkdir -p "$dest"
dest=$(realpath "$dest")
if [[ ${1:-rebuild} == refresh ]]; then
    current=$(realpath -e "$dest/current")
    [[ $current == "$dest"/build.* && -d $current/.git && -d $current/node_modules ]] || exit 1
    cmp -s "$checkout/addons/web/tooling/_package.json" "$current/package.json" || {
        echo "Package changed. Use rebuild." >&2
        exit 1
    }
    cd "$current"
    cp -R "$checkout/addons/web/tooling" addons/web/
    bash -e addons/web/tooling/refresh.sh <<< n
    exit
fi
build=$(mktemp -d "$dest/build.XXXXXXXX")
git init -q "$build"
mkdir -p "$build/addons/web"
cp -R "$checkout/addons/web/tooling" "$build/addons/web/"
(
    cd "$build"
    # Upstream prompts for an Enterprise install and replaces core.hooksPath.
    # Keep its config, package and hook private to this disposable Git repository.
    export npm_config_audit=false npm_config_fund=false npm_config_ignore_scripts=true npm_config_include=dev
    bash -e addons/web/tooling/enable.sh <<< n
    node_modules/.bin/eslint --version
    uv pip install --python "$python" --target "$build/python" 'pylint>=4,<5' pygments
    PYTHONPATH="$build/python" "$python" -B -m pylint --version
)
ln -s "$build" "$build/link"
mv -Tf "$build/link" "$dest/current"
echo "Odoo verification tools ready in $dest/current"
