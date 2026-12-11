#!/usr/bin/env bash
set -Eeuo pipefail
[[ "$EUID" == 0 ]] || { echo 'Запустите от root на сервере панели' >&2; exit 1; }
[[ "$#" == 1 ]] || { echo "Использование: bash install-panel-cert.sh ИМЯ_КАТАЛОГА_CERTBOT" >&2; exit 1; }
helper="$(dirname "${BASH_SOURCE[0]}")/install/panel-cert-import.sh"
if [[ -f "$helper" ]]; then
    install -m 0755 -o root -g root "$helper" /usr/local/sbin/vexus-panel-cert-import
else
    temporary="$(mktemp)"
    trap 'rm -f -- "$temporary"' EXIT
    curl -fsSL --retry 3 --proto '=https' "https://raw.githubusercontent.com/${VEXUS_REPO:-sellerrest/vexus-balancer}/${VEXUS_INSTALL_REF:-main}/install/panel-cert-import.sh" -o "$temporary"
    install -m 0755 -o root -g root "$temporary" /usr/local/sbin/vexus-panel-cert-import
    rm -f -- "$temporary"
    trap - EXIT
fi
exec /usr/local/sbin/vexus-panel-cert-import "$1"
