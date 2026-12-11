#!/usr/bin/env bash
set -Eeuo pipefail
[[ "$EUID" == 0 ]] || { echo 'Запустите от root на проблемной ноде' >&2; exit 1; }
helper="$(dirname "${BASH_SOURCE[0]}")/scripts/repair_node_auth.py"
if [[ -f "$helper" ]]; then
    exec python3 "$helper" "$@"
fi
temporary="$(mktemp)"
trap 'rm -f -- "$temporary"' EXIT
curl -fsSL --retry 3 --proto '=https' "https://raw.githubusercontent.com/${VEXUS_REPO:-sellerrest/vexus-balancer}/${VEXUS_INSTALL_REF:-main}/scripts/repair_node_auth.py" -o "$temporary"
python3 "$temporary" "$@"
