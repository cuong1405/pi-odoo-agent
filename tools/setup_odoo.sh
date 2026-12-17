#!/usr/bin/env bash
# Run on the host as the workspace owner. Only the OS package manager uses sudo.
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
logs=$(realpath -m "${ODOO_LOG_DIR:-$workspace/log}")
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
browser_ready() {
    local browser
    if [[ -n ${ODOO_BROWSER_BIN:-} ]]; then
        [[ -x $ODOO_BROWSER_BIN && -f $ODOO_BROWSER_BIN ]]
        return
    fi
    [[ -x /snap/chromium/current/usr/lib/chromium-browser/chrome ]] && return 0
    for browser in google-chrome chromium chromium-browser google-chrome-stable; do
        if have "$browser" && "$browser" --version >/dev/null 2>&1; then return 0; fi
    done
    return 1
}

for file in odoo-bin requirements.txt addons/populate/requirements.txt ruff.toml addons/web/tooling/_package.json; do
    [[ -r $checkout/$file ]] || missing "$checkout/$file"
done
[[ -f $config && -r $config ]] || missing "readable Odoo configuration at $config"
(( failures == 0 )) || exit 1
for path in "$workspace/.venv" "$logs" "$ODOO_CHECK_TOOLS"; do
    case "$(realpath -m "$path")/" in
        "$checkout"/*) echo "Refusing to install inside Community: $path" >&2; exit 1 ;;
    esac
done

# Ubuntu VPS bootstrap. Other systems can use the same venv and verifier steps.
ubuntu_packages() {
    local package
    local -a needed=() packages=(build-essential python3-dev libpq-dev libldap-dev libsasl2-dev libssl-dev file)
    have git || packages+=(git)
    have bwrap || packages+=(bubblewrap)
    have ffmpeg || packages+=(ffmpeg)
    have npm || packages+=(npm)
    have uv || packages+=(python3-venv)
    if ! browser_ready && [[ -z ${ODOO_BROWSER_BIN:-} ]]; then packages+=(snapd); fi
    if ! have psql || ! have pg_dump; then packages+=(postgresql-client); fi
    for package in "${packages[@]}"; do
        if [[ $(dpkg-query -W -f='${Status}' "$package" 2>/dev/null || true) != 'install ok installed' ]]; then
            needed+=("$package")
        fi
    done
    if (( ${#needed[@]} )); then
        if (( check )); then missing "Ubuntu packages ${needed[*]}"; return; fi
        echo "Installing Ubuntu packages: ${needed[*]}"
        sudo apt-get update
        sudo apt-get install -y --no-install-recommends "${needed[@]}"
    fi
}
ubuntu=0
if have apt-get && grep -qx 'ID=ubuntu' /etc/os-release; then
    ubuntu=1
    if (( ! check )); then export PATH="$HOME/.local/bin:$PATH"; fi
    ubuntu_packages
fi
if (( ! check )); then
    if (( ubuntu )); then
        if ! browser_ready && [[ -z ${ODOO_BROWSER_BIN:-} ]]; then sudo snap install chromium; fi
        if ! have uv; then
            python3 -m venv "$HOME/.local/share/pi-setup/uv"
            "$HOME/.local/share/pi-setup/uv/bin/python" -m pip install uv
            mkdir -p "$HOME/.local/bin"
            ln -s "$HOME/.local/share/pi-setup/uv/bin/uv" "$HOME/.local/bin/uv"
        fi
        if ! node_ready; then
            npm install --global --prefix "$HOME/.local" node@24
            hash -r
            npm install --global --prefix "$HOME/.local" npm@11
            hash -r
        fi
        if ! have pi; then
            npm install --ignore-scripts --global --prefix "$HOME/.local" @earendil-works/pi-coding-agent
        fi
    fi
    if [[ ! -e $workspace/.venv && ! -L $workspace/.venv ]] && have uv; then
        uv venv --python 3.12 "$workspace/.venv"
    fi
    mkdir -p "$logs"
fi

for command in git uv npm pi bwrap ffmpeg; do have "$command" || missing "$command"; done
node_ready || missing "Node.js 22.20 or newer"
browser_ready || missing "Chrome/Chromium executable (check ODOO_BROWSER_BIN)"
[[ -d $logs && -w $logs ]] || missing "writable log directory $logs"
if [[ ! -x $python ]] || ! "$python" -I -B -c 'import sys; sys.exit(not ((3,12) <= sys.version_info[:2] <= (3,14) and sys.prefix != sys.base_prefix))'; then
    missing "Odoo virtualenv with Python 3.12–3.14 at $python (existing environments are never replaced)"
    exit 1
fi

requirements=(-r "$checkout/requirements.txt" -r "$checkout/addons/populate/requirements.txt" ruff websocket-client watchdog)
python_ready=1
if have uv; then
    if (( check )); then
        # uv resolves entirely from installed packages when the requirements are met.
        if ! plan=$(uv pip install --offline --no-cache --dry-run --python "$python" "${requirements[@]}" 2>&1) ||
           grep -Eq 'Would (install|uninstall|update|reinstall)' <<< "$plan"; then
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
if (( failures )); then
    echo "Resolve the reported issues and rerun bash tools/setup_odoo.sh on the host." >&2
    exit 1
fi
echo "Odoo dependencies are ready. Ensure /home/ubuntu/.local/bin is on PATH when starting Pi."
