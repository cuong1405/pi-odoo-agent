#!/usr/bin/env bash
# Existing Pi/Odoo workspace only. Never provision the host or touch addon code.
set -euo pipefail
cd "$(dirname "$(realpath "$0")")/.."
agent="$HOME/.pi/agent"
workspace="$HOME/src/odoo"
[[ -s "$agent/gemini-web.key" && -d "$workspace/community" && -d "$agent/extensions" ]] || {
    echo 'Missing gateway key, Odoo checkout or Pi extensions directory.' >&2
    exit 1
}
for skill in skills/odoo-*; do
    target="$agent/$skill"
    [[ ! -L "$target" ]] || { echo "Refusing linked skill $target" >&2; exit 1; }
done
python3 tools/configure_gemini_web.py
install -m644 AGENTS.md "$workspace/AGENTS.md"
install -m644 extensions/*.ts "$agent/extensions/"
mkdir -p "$agent/extensions/odoo_tools"
install -m644 extensions/odoo_tools/*.{ts,json,py} "$agent/extensions/odoo_tools/"
for skill in skills/odoo-*; do
    mkdir -p "$agent/$skill"
    install -m644 "$skill"/* "$agent/$skill/"
done
if [[ -f "$agent/extensions/auto-recover.ts" ]]; then
    mkdir -p "$agent/disabled"
    mv -b "$agent/extensions/auto-recover.ts" "$agent/disabled/"
fi
echo 'Gemini Web installed. Run /reload in Pi.'
