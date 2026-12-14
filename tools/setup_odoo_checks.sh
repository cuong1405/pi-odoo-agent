#!/usr/bin/env bash
set -euo pipefail
exec bash "$(dirname "$0")/../extensions/odoo_tools/setup_checks.sh" "$@"
