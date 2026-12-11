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
if [[ -f /etc/vexus-panel/panel.env ]]; then
    old_port="$(sed -n 's/^VEXUS_PANEL_PORT=//p' /etc/vexus-panel/panel.env)"
fi
ask_port VEXUS_PANEL_PORT 'Порт веб-панели' "${old_port:-8000}"
check_port "$VEXUS_PANEL_PORT" vexus-panel "$old_port"
resolve_version
verified_asset vexus-panel.tar.gz

log "Установка Python-окружения"
apt-get -o DPkg::Lock::Timeout=120 install -y --no-install-recommends python3-venv
ensure_user vexus-panel /var/lib/vexus-panel
prepare_release_dirs panel
install -d -m 0750 -o root -g vexus-panel /etc/vexus-panel
release="$(mktemp -d "/opt/vexus-panel/releases/$VEXUS_VERSION.XXXXXXXX")"
chmod 0755 "$release"
python3 - "$WORK_DIR/vexus-panel.tar.gz" "$release" <<'PY'
from pathlib import Path,PurePosixPath
import sys,tarfile
with tarfile.open(sys.argv[1]) as archive:
    members=archive.getmembers()
    for item in members:
        path=PurePosixPath(item.name)
        if path.is_absolute() or '..' in path.parts or not (item.isfile() or item.isdir()):
            raise SystemExit('Unsafe archive entry: '+item.name)
    if sum(m.size for m in members)>256*1024*1024:
        raise SystemExit('Archive is too large')
    archive.extractall(sys.argv[2])
PY
python3 -m venv "$release/venv"
"$release/venv/bin/python" -m pip install --disable-pip-version-check -r "$release/backend/requirements.txt"
# Root builds the environment; the unprivileged service needs read/execute access.
chmod -R a+rX,go-w "$release"
require_service_access vexus-panel "$release/venv/bin/python"
# Credentials are created under the service account, not the installer account.
runuser -u vexus-panel -- env VEXUS_DATA_DIR=/var/lib/vexus-panel PYTHONDONTWRITEBYTECODE=1 \
    "$release/venv/bin/python" -c "import sys; sys.path.insert(0, '$release'); import backend.main"

save_previous panel
printf 'VEXUS_PANEL_PORT=%s\nVEXUS_DATA_DIR=/var/lib/vexus-panel\nPYTHONDONTWRITEBYTECODE=1\n' "$VEXUS_PANEL_PORT" >"$WORK_DIR/panel.env"
install -m 0640 -o root -g vexus-panel "$WORK_DIR/panel.env" /etc/vexus-panel/panel.env
cat > /etc/systemd/system/vexus-panel.service <<'UNIT'
[Unit]
Description=Vexus Balancer control panel
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=vexus-panel
Group=vexus-panel
WorkingDirectory=/opt/vexus-panel/current
EnvironmentFile=/etc/vexus-panel/panel.env
ExecStart=/opt/vexus-panel/current/venv/bin/python -m uvicorn backend.main:app --host 0.0.0.0 --port ${VEXUS_PANEL_PORT} --workers 1
Restart=on-failure
RestartSec=3
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=strict
ReadWritePaths=/var/lib/vexus-panel
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
UNIT
chmod 0644 /etc/systemd/system/vexus-panel.service
activate panel "$release"
wait_health panel "$VEXUS_PANEL_PORT"
finish_service panel
address="$(detect_ip || printf 'SERVER_IP')"
printf '\nПанель: http://%s:%s\nЛогин: admin\nПароль: ' "$(url_host "$address")" "$VEXUS_PANEL_PORT"
cat /var/lib/vexus-panel/admin-password.txt
printf '\nНастройки и база: /var/lib/vexus-panel\nПорт: /etc/vexus-panel/panel.env\n'
