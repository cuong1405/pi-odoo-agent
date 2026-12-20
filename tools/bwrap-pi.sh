#!/usr/bin/env bash
# Extra project mounts are opt-in. Forward all other arguments to Pi.
set -euo pipefail
(( EUID != 0 )) || { echo "Run as ubuntu, not root." >&2; exit 1; }
workspace=${ODOO_BASE:-$HOME/src/odoo}
pi=${PI_BIN:-$HOME/.pi/agent/bin/pi}
[[ -x $pi ]] || { echo "Missing Pi at $pi" >&2; exit 1; }

mounts=(
    --unshare-all --share-net --die-with-parent --new-session --hostname dev-sandbox
    --dev /dev --proc /proc --tmpfs /tmp
    --symlink usr/bin /bin --symlink usr/sbin /sbin
    --symlink usr/lib /lib --symlink usr/lib64 /lib64
    --symlink ../run/systemd/resolve/stub-resolv.conf /etc/resolv.conf
    --chdir "$workspace"
)
for dir in /usr /run/systemd/resolve /etc/{hosts,ssl,passwd,alternatives} /snap/chromium; do
    mounts+=(--ro-bind "$dir" "$dir")
done
for dir in /snap/bin /etc/fonts "$HOME/.fonts" "$HOME/.local/share/fonts" "$HOME/.local/share/pi-node" "$HOME/.local/bin/uv"; do
    mounts+=(--ro-bind-try "$dir" "$dir")
done
for dir in "$HOME/.pi" "$workspace" "$HOME/.local/share/Odoo" /var/run/postgresql; do
    mounts+=(--bind "$dir" "$dir")
done
args=()
while (( $# )); do
    if [[ $1 == --add-dir ]]; then
        dir=$(cd "${2:?--add-dir needs a directory}" && pwd -P)
        mounts+=(--bind "$dir" "$dir")
        shift 2
    else
        args+=("$1")
        shift
    fi
done
mounts+=(--ro-bind "$workspace/community" "$workspace/community")
exec bwrap "${mounts[@]}" -- /bin/bash -ec '
    for dir in "$HOME/.ssh" "$HOME/.gnupg"; do
        if [[ -e $dir ]]; then echo "Unexpected sandbox mount: $dir" >&2; exit 1; fi
    done
    exec "$@"
' bash "$pi" "${args[@]}"
