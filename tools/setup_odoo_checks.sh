#!/usr/bin/env bash
# Run outside Pi. Never install hooks, package files or dependencies into a source tree.
set -euo pipefail
checkout=$(realpath "${ODOO_SKILLS_DIR:-$HOME/src/odoo/odoo/skills}/..")
python="$checkout/../.venv/bin/python"
dest="${ODOO_CHECK_TOOLS:-$checkout/../.pi-odoo-checks}"
mkdir -p "$dest"
dest=$(realpath "$dest")
build=$(mktemp -d "$dest/build.XXXXXXXX")
git init -q "$build"
mkdir -p "$build/addons/web"
cp -R "$checkout/addons/web/tooling" "$build/addons/web/"
(
    cd "$build"
    # Upstream prompts for an Enterprise install and replaces core.hooksPath.
    # Keep its config, package and hook private to this disposable Git repository.
    export npm_config_audit=false npm_config_fund=false npm_config_ignore_scripts=true
    bash -e addons/web/tooling/enable.sh <<< n
    node_modules/.bin/eslint --version
    uv pip install --python "$python" --target "$build/python" 'pylint>=4,<5' pygments
    PYTHONPATH="$build/python" "$python" -B -m pylint --version
)
ln -s "$build" "$build/link"
mv -Tf "$build/link" "$dest/current"
echo "Odoo verification tools ready in $dest/current"
