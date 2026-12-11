#!/usr/bin/env bash
set -Eeuo pipefail
VEXUS_REPO="${VEXUS_REPO:-sellerrest/vexus-balancer}"
local_library="$(dirname "${BASH_SOURCE[0]}")/install/common.sh"
if [[ -f "$local_library" ]]; then
    # shellcheck source=install/common.sh
    source "$local_library"
else
    library="$(mktemp)"
    curl -fsSL --retry 3 --proto '=https' "https://raw.githubusercontent.com/$VEXUS_REPO/${VEXUS_INSTALL_REF:-main}/install/common.sh" -o "$library"
    # shellcheck source=install/common.sh
    source "$library"
    rm -f -- "$library"
fi

prepare_host
old_port=""
old_ip=""
old_extras=""
if [[ -f /etc/vexus-node/node.env ]]; then
    old_port="$(sed -n 's/^VEXUS_NODE_PORT=//p' /etc/vexus-node/node.env)"
    old_ip="$(sed -n 's/^VEXUS_NODE_IP=//p' /etc/vexus-node/node.env)"
    old_extras="$(sed -n 's/^VEXUS_NODE_EXTRA_IPS=//p' /etc/vexus-node/node.env)"
fi
ask_port VEXUS_NODE_PORT 'Порт HTTPS API ноды' "${old_port:-9443}"
check_port "$VEXUS_NODE_PORT" vexus-node "$old_port"
VEXUS_NODE_IP="${VEXUS_NODE_IP:-${old_ip:-$(detect_ip || true)}}"
if [[ -z "$VEXUS_NODE_IP" ]]; then
    prompt VEXUS_NODE_IP 'Не удалось определить внешний IP. Введите IP сервера' ''
fi
VEXUS_NODE_IP="$(canonical_ip "$VEXUS_NODE_IP")" || die "Некорректный IP ноды"
log "IP ноды: $VEXUS_NODE_IP"

VEXUS_NODE_EXTRA_IPS="${VEXUS_NODE_EXTRA_IPS-$old_extras}"
if [[ "${VEXUS_NONINTERACTIVE:-0}" != 1 ]]; then
    need_extras=n
    [[ -z "$VEXUS_NODE_EXTRA_IPS" ]] || need_extras=y
    prompt need_extras 'Добавить дополнительные IP в сертификат? y/n' "$need_extras"
    case "$need_extras" in
        y|Y|yes|YES|д|Д|да|Да)
            while true; do
                prompt VEXUS_NODE_EXTRA_IPS 'Дополнительные IPv4/IPv6 через пробел или запятую' "$VEXUS_NODE_EXTRA_IPS"
                if canonical="$(canonical_extras "$VEXUS_NODE_EXTRA_IPS")"; then VEXUS_NODE_EXTRA_IPS="$canonical"; break; fi
                log "Некорректный IP. Используйте адреса без портов и имён доменов."
            done;;
        n|N|no|NO|н|Н|нет|Нет) VEXUS_NODE_EXTRA_IPS="";;
        *) die "Ожидается ответ y или n";;
    esac
fi
VEXUS_NODE_EXTRA_IPS="$(canonical_extras "$VEXUS_NODE_EXTRA_IPS")" || die "Некорректный дополнительный IP"
resolve_version
verified_asset "vexus-node-linux-$ARCH"
ensure_user vexus-node /var/lib/vexus-node
prepare_release_dirs node
install -d -m 0750 -o root -g vexus-node /etc/vexus-node
release="$(mktemp -d "/opt/vexus-node/releases/$VEXUS_VERSION.XXXXXXXX")"
chmod 0755 "$release"
install -m 0755 "$WORK_DIR/vexus-node-linux-$ARCH" "$release/vexus-node"
require_service_access vexus-node "$release/vexus-node"
extra_arguments=()
[[ -z "$VEXUS_NODE_EXTRA_IPS" ]] || extra_arguments=(--extra-ips "$VEXUS_NODE_EXTRA_IPS")
# This validates every SAN before the current service or its configuration changes.
# Existing certificate, private key and API token are reused, never silently replaced.
runuser -u vexus-node -- "$release/vexus-node" --init-only --ip "$VEXUS_NODE_IP" \
    --listen ":$VEXUS_NODE_PORT" --data /var/lib/vexus-node "${extra_arguments[@]}"

save_previous node
printf 'VEXUS_NODE_PORT=%s\nVEXUS_NODE_IP=%s\nVEXUS_NODE_EXTRA_IPS=%s\n' "$VEXUS_NODE_PORT" "$VEXUS_NODE_IP" "$VEXUS_NODE_EXTRA_IPS" >"$WORK_DIR/node.env"
install -m 0640 -o root -g vexus-node "$WORK_DIR/node.env" /etc/vexus-node/node.env
cat > /etc/systemd/system/vexus-node.service <<'UNIT'
[Unit]
Description=Vexus Balancer node
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=vexus-node
Group=vexus-node
WorkingDirectory=/var/lib/vexus-node
EnvironmentFile=/etc/vexus-node/node.env
ExecStart=/opt/vexus-node/current/vexus-node --listen :${VEXUS_NODE_PORT} --ip ${VEXUS_NODE_IP} --extra-ips ${VEXUS_NODE_EXTRA_IPS} --data /var/lib/vexus-node
Restart=on-failure
RestartSec=3
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=strict
ReadWritePaths=/var/lib/vexus-node
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
LimitNOFILE=1048576

[Install]
WantedBy=multi-user.target
UNIT
chmod 0644 /etc/systemd/system/vexus-node.service
printf 'header = "Authorization: Bearer %s"\n' "$(cat /var/lib/vexus-node/api-token.txt)" >"$WORK_DIR/health.curl"
activate node "$release"
wait_health node "$VEXUS_NODE_PORT"
finish_service node
printf '\nНода: https://%s:%s\nIP: %s\nПорт API: %s\nAPI-ключ: ' "$(url_host "$VEXUS_NODE_IP")" "$VEXUS_NODE_PORT" "$VEXUS_NODE_IP" "$VEXUS_NODE_PORT"
cat /var/lib/vexus-node/api-token.txt
printf '\n\nСертификат — скопируйте целиком в панель:\n'
cat /var/lib/vexus-node/api-cert.pem
printf '\nФайлы подключения: /var/lib/vexus-node/connection.json\nПриватный ключ: /var/lib/vexus-node/api-key.pem (остаётся на ноде)\n'
