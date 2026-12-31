#!/usr/bin/env bash
# Run on the host as the workspace owner. Run outside Pi on Ubuntu 26.04.
set -euo pipefail
case "${1:-}" in
    --check) check=1 ;;
    '') check=0 ;;
    -h|--help) echo "Usage: bash tools/setup_odoo.sh [--check]"; exit 0 ;;
    *) echo "Usage: bash tools/setup_odoo.sh [--check]" >&2; exit 2 ;;
esac
(( $# <= 1 )) || exit 2
here=$(cd -- "$(dirname -- "$0")" && pwd)
checkout=$(realpath -m "${ODOO_SKILLS_DIR:-$HOME/src/odoo/community/skills}/..")
workspace=$(dirname "$checkout")
python=$workspace/.venv/bin/python
config=$workspace/config/odoo.conf
ODOO_CHECK_TOOLS=$(realpath -m "${ODOO_CHECK_TOOLS:-$workspace/.pi-odoo-checks}")
export ODOO_CHECK_TOOLS
build=$ODOO_CHECK_TOOLS/current
tooling=$checkout/addons/web/tooling
export PYTHONDONTWRITEBYTECODE=1
failures=0
missing() { echo "Missing or invalid: $*" >&2; failures=1; }
have() { command -v "$1" >/dev/null; }
node_ready() {
    have node && node -e 'const [m,n]=process.versions.node.split(".").map(Number); process.exit(m>22 || m===22 && n>=20 ? 0 : 1)'
}
pin=530bc2789e2f5df794cc30f6daa50624db65e5c0
agent=$HOME/.pi/agent
export PATH="$agent/bin:$HOME/.local/bin:$PATH"
export UV_PYTHON_INSTALL_DIR="$workspace/.uv-python"
export ODOO_BROWSER_BIN=/snap/chromium/current/usr/lib/chromium-browser/chrome
die() { echo "$*" >&2; exit 1; }

for path in "$workspace/.venv" "$ODOO_CHECK_TOOLS" "$workspace/config" "$UV_PYTHON_INSTALL_DIR"; do
    case "$(realpath -m "$path")/" in
        "$checkout"/*) die "Refusing to install inside Community: $path" ;;
    esac
done

# Never reset or clean an existing checkout.
if [[ -e $checkout ]]; then
    [[ -e $checkout/.git && $(git -C "$checkout" rev-parse HEAD) == "$pin" ]] ||
        die "Expected Community at $pin. Move the other checkout aside first."
elif (( check )); then
    die "Missing Community at $checkout"
fi

packages=(build-essential python3-dev libpq-dev libldap-dev libsasl2-dev libssl-dev file
          git curl ca-certificates ripgrep bubblewrap ffmpeg nodejs npm tmux snapd postgresql-18 postgresql-client-18)
needed=()
for package in "${packages[@]}"; do
    if [[ $(dpkg-query -W -f='${Status}' "$package" 2>/dev/null || true) != 'install ok installed' ]]; then
        needed+=("$package")
    fi
done
if (( ${#needed[@]} )); then
    if (( check )); then
        missing "Ubuntu packages ${needed[*]}"
    else
        sudo apt-get update
        sudo apt-get install -y --no-install-recommends "${needed[@]}"
    fi
fi

if (( ! check )); then
    mkdir -p "$workspace/config" "$HOME/.local/bin" "$HOME/.local/share/Odoo"
    if [[ ! -e $checkout ]]; then
        # Fetch only the requested revision. Publish the checkout after success.
        staging=$(mktemp -d "$workspace/.community.XXXXXXXX")
        trap 'rm -rf -- "$staging"' EXIT
        git init -q "$staging"
        git -C "$staging" remote add origin https://github.com/odoo/odoo.git
        git -C "$staging" fetch --depth=1 origin "$pin"
        git -C "$staging" checkout -q --detach "$pin"
        mv -T "$staging" "$checkout"
        trap - EXIT
    fi
    if [[ ! -e $config ]]; then
        addons=$checkout/addons
        for dir in "$workspace/enterprise" "$HOME/leonixvn/leonix-tutorials/addons"; do
            if [[ -d $dir ]]; then addons+=",$dir"; fi
        done
        (umask 077; sed -e "s|@ADDONS@|$addons|" -e "s|@HOME@|$HOME|" "$here/odoo.conf.in" > "$config")
    fi

    if ! pg_lsclusters --no-header 18 main | rg -q '^18\s+main\s'; then
        sudo pg_createcluster 18 main --port 5432
    fi
    if ! systemctl is-active --quiet postgresql@18-main; then
        sudo systemctl enable --now postgresql
        sudo systemctl start postgresql@18-main
    fi
    if ! psql --cluster 18/main -Xw -U ubuntu -d postgres -c 'SELECT 1' >/dev/null 2>&1; then
        sudo -u postgres createuser --cluster 18/main --createdb ubuntu
    fi
    if ! snap list chromium >/dev/null 2>&1; then
        sudo systemctl enable --now snapd.socket
        sudo snap install chromium
    fi
    if ! have uv; then
        curl -fsSL https://astral.sh/uv/install.sh | UV_UNMANAGED_INSTALL="$HOME/.local/bin" sh
    fi
    if [[ ! -e $workspace/.venv && ! -L $workspace/.venv ]]; then
        uv python install --no-bin 3.13
        uv venv --managed-python --python 3.13 "$workspace/.venv"
    fi
    if [[ ! -x $agent/bin/pi ]]; then
        mkdir -p "$agent/bin"
        curl -fsSL https://pi.dev/install.sh | sh
    fi
fi

for file in odoo-bin requirements.txt addons/populate/requirements.txt ruff.toml addons/web/tooling/_package.json; do
    [[ -r $checkout/$file ]] || missing "$checkout/$file"
done
[[ -f $config && -r $config ]] || missing "readable Odoo configuration at $config"
for command in git uv npm pi bwrap ffmpeg tmux; do have "$command" || missing "$command"; done
/usr/bin/setpriv --no-new-privs --landlock-access fs:write-file,truncate,refer --landlock-rule path-beneath:write-file:/tmp -- true || missing "setpriv with Linux Landlock support"
node_ready || missing "Node.js 22.20 or newer"
snap list chromium >/dev/null 2>&1 || missing "Chromium snap"
pg_lsclusters --no-header 18 main | rg -q '^18\s+main\s+5432\s+online\s+postgres\s+/var/lib/postgresql/18/main\s' ||
    missing "PostgreSQL 18/main on port 5432"
if [[ ! -x $python ]] || ! "$python" -I -B -c '
import os, sys
from pathlib import Path
assert sys.version_info[:2] == (3, 13) and sys.prefix != sys.base_prefix
assert Path(sys.base_prefix).resolve().is_relative_to(Path(os.environ["UV_PYTHON_INSTALL_DIR"]).resolve())
'; then
    die "Expected $python backed by Python 3.13 in $UV_PYTHON_INSTALL_DIR. Existing environments are never replaced."
fi

requirements=(-r "$checkout/requirements.txt" -r "$checkout/addons/populate/requirements.txt" ruff websocket-client watchdog)
python_ready=1
if have uv; then
    if (( check )); then
        # uv resolves entirely from installed packages when the requirements are met.
        if ! plan=$(uv pip install --offline --no-cache --dry-run --python "$python" "${requirements[@]}" 2>&1) ||
           [[ $plan =~ Would\ (install|uninstall|update|reinstall) ]]; then
            printf '%s\n' "$plan" >&2
            missing "Odoo Python requirements"
            python_ready=0
        fi
    else
        uv pip install --python "$python" "${requirements[@]}"
    fi
    uv pip check --no-cache --python "$python" || missing "compatible Python packages"
fi
if [[ ! -x $workspace/.venv/bin/ruff ]]; then
    if (( ! check )) && have uv; then uv pip install --python "$python" --reinstall-package ruff ruff; fi
    [[ -x $workspace/.venv/bin/ruff ]] || missing "Ruff in the Odoo virtualenv"
fi
if (( python_ready )); then
    env -u ODOO_ADDONS_PATH ODOO_RC="$config" PYTHONPATH="$checkout" "$python" -B "$here/check_odoo_runtime.py" || missing "Odoo runtime or PostgreSQL prerequisites"
fi

private_tools_ready() {
    [[ -d $build/.git && -d $build/python/pylint && -d $build/python/pygments ]] &&
        cmp -s "$tooling/_package.json" "$build/package.json" &&
        PYTHONPATH="$build/python" "$python" -B -c 'import pylint, pygments; assert pylint.__version__.split(".")[0] == "4"' &&
        PYTHONPATH="$build/python" "$python" -B -m pylint --version >/dev/null &&
        "$build/node_modules/.bin/eslint" --version >/dev/null &&
        [[ -x $build/node_modules/.bin/lint-staged && -x $build/node_modules/.bin/prettier ]] &&
        (cd "$build" && npm ls --offline --include=dev --depth=0 >/dev/null)
}
config_ready() {
    cmp -s "$tooling/_eslintignore" "$build/.eslintignore" &&
        cmp -s "$tooling/_eslintrc.json" "$build/.eslintrc.json" &&
        cmp -s "$tooling/_jsconfig.json" "$build/jsconfig.json"
}
if ! private_tools_ready; then
    if (( check )); then
        missing "private verifier packages"
    else
        bash "$here/setup_odoo_checks.sh" rebuild
        private_tools_ready || missing "verifier rebuild"
    fi
elif ! config_ready && (( ! check )); then
    bash "$here/setup_odoo_checks.sh" refresh
fi
config_ready || missing "verifier configuration"
# Install the workspace rules, Pi extensions, skills and launcher together.
repo=$(dirname "$here")
if (( ! check )); then
    mkdir -p "$agent/extensions" "$agent/skills"
    install -m 755 "$here/bwrap-pi.sh" "$HOME/.local/bin/bwrap-pi.sh"
    install -m 644 "$repo/AGENTS.md" "$workspace/AGENTS.md"
    cp -R "$repo"/extensions/*.ts "$repo/extensions/odoo_tools" "$agent/extensions/"
    rm -f "$agent/extensions/no-shell-file-edits.ts" "$agent/extensions/odoo-guidelines.ts"
    # Copy skills without writing through links into Community.
    (
        shopt -s globstar dotglob nullglob
        [[ ! -L $agent/skills ]] || { echo "Unexpected skills directory link" >&2; exit 1; }
        for skill in "$repo"/skills/odoo-*; do
            target="$agent/skills/${skill##*/}"
            if [[ -L $target && $(realpath -m "$target") == "$checkout/skills/${skill##*/}" ]]; then
                mkdir -p "$agent/disabled"
                mv --backup=numbered -T "$target" "$agent/disabled/${skill##*/}"
            fi
            for item in "$target" "$target"/**/*; do
                [[ ! -L $item ]] || { echo "Unexpected skill link: $item" >&2; exit 1; }
            done
            cp -RT --remove-destination "$skill" "$target"
        done
    )
    if [[ ! -f $agent/settings.json ]] || ! rg -qF 'github.com/Kilo-Org/kilo-pi-provider' "$agent/settings.json"; then
        "$agent/bin/pi" install git:github.com/Kilo-Org/kilo-pi-provider
    fi

    # Replace the VPS's old Pi block without disturbing unrelated shell settings.
    python3 - "$HOME/.bashrc" "$here/pi.bashrc" <<'PYTHON'
from pathlib import Path
import sys

rc, template = map(Path, sys.argv[1:])
lines = rc.read_text().splitlines() if rc.exists() else []
block = template.read_text()
managed = set(block.splitlines()) - {""}
keep = [line for line in lines if line not in managed and not line.startswith(("alias pi-new=", "alias pi-continue="))]
content = "\n".join(keep).rstrip() + "\n\n" + block
if not rc.exists() or rc.read_text() != content:
    rc.write_text(content)
PYTHON
fi
[[ -x $agent/bin/pi ]] || missing "managed Pi"
if [[ ! -x $HOME/.local/bin/bwrap-pi.sh ]] || ! cmp -s "$here/bwrap-pi.sh" "$HOME/.local/bin/bwrap-pi.sh"; then
    missing "Pi sandbox launcher"
fi
rg -qF 'github.com/Kilo-Org/kilo-pi-provider' "$agent/settings.json" 2>/dev/null || missing "Kilo Pi provider"
while IFS= read -r line; do
    [[ -z $line ]] || rg -qxF "$line" "$HOME/.bashrc" 2>/dev/null || missing "Bash setting $line"
done < "$here/pi.bashrc"
cmp -s "$repo/AGENTS.md" "$workspace/AGENTS.md" || missing "workspace rules"
for file in "$repo"/extensions/*.ts "$repo"/extensions/odoo_tools/*.{ts,py,json}; do
    [[ -f $file ]] || continue
    cmp -s "$file" "$agent/${file#"$repo/"}" || missing "Pi file ${file##*/}"
done
for skill in "$repo"/skills/odoo-*; do
    target="$agent/skills/${skill##*/}"
    [[ -d $target && ! -L $target ]] && diff -qr --no-dereference "$skill" "$target" >/dev/null || missing "Pi skill ${skill##*/}"
done
if (( failures )); then
    echo "Resolve the reported issues on the host." >&2
    exit 1
fi
echo "Pi and Odoo are ready. Open a new shell and run pi-new."
