#!/usr/bin/env bash
# Shared library for the two Linux installers. Sourcing this file changes no services.
set -Eeuo pipefail
umask 077

VEXUS_REPO="${VEXUS_REPO:-sellerrest/vexus-balancer}"
WORK_DIR=""
log() { printf '\n[Vexus] %s\n' "$*" >&2; }
die() { printf '\n[Vexus] ERROR: %s\n' "$*" >&2; exit 1; }
cleanup() {
    if [[ -n "$WORK_DIR" && "$WORK_DIR" == /tmp/vexus-installer.* && -d "$WORK_DIR" ]]; then
        rm -rf -- "$WORK_DIR"
    fi
}
fetch() { curl --fail --silent --show-error --location --retry 3 --connect-timeout 10 --max-time 300 --proto '=https' --tlsv1.2 "$@"; }

prompt() {
    local variable="$1" question="$2" default="${3:-}" answer
    if [[ "${VEXUS_NONINTERACTIVE:-0}" == 1 ]]; then
        [[ -n "${!variable:-}" ]] || printf -v "$variable" '%s' "$default"
        return
    fi
    [[ -r /dev/tty ]] || die "Нет терминала. Для установки без вопросов задайте VEXUS_NONINTERACTIVE=1 и параметры через переменные окружения."
    printf '%s [%s]: ' "$question" "$default" >/dev/tty
    IFS= read -r answer </dev/tty || die "Ввод прерван"
    printf -v "$variable" '%s' "${answer:-$default}"
}
validate_port() {
    [[ "$1" =~ ^[0-9]{1,5}$ ]] || return 1
    (( 10#$1 >= 1 && 10#$1 <= 65535 ))
}
ask_port() {
    local variable="$1" label="$2" default="$3"
    while true; do
        prompt "$variable" "$label" "${!variable:-$default}"
        if validate_port "${!variable}"; then
            printf -v "$variable" '%d' "$((10#${!variable}))"
            return
        fi
        [[ "${VEXUS_NONINTERACTIVE:-0}" != 1 ]] || die "Порт должен быть числом от 1 до 65535"
        log "Порт должен быть числом от 1 до 65535"
        printf -v "$variable" '%s' "$default"
    done
}
canonical_ip() {
    python3 -c 'import ipaddress,sys; print(ipaddress.ip_address(sys.argv[1].strip()))' "$1" 2>/dev/null
}
canonical_extras() {
    python3 -c 'import ipaddress,re,sys; print(",".join(dict.fromkeys(str(ipaddress.ip_address(s)) for s in re.split(r"[,;\s]+",sys.argv[1].strip()) if s)))' "$1" 2>/dev/null
}
detect_ip() {
    local detected="" endpoint
    for endpoint in https://api.ipify.org https://ipv4.icanhazip.com; do
        detected="$(curl -4 -fsS --connect-timeout 3 --max-time 5 --proto '=https' "$endpoint" 2>/dev/null || true)"
        if canonical_ip "$detected"; then return; fi
    done
    for endpoint in https://api64.ipify.org https://ipv6.icanhazip.com; do
        detected="$(curl -6 -fsS --connect-timeout 3 --max-time 5 --proto '=https' "$endpoint" 2>/dev/null || true)"
        if canonical_ip "$detected"; then return; fi
    done
    return 1
}
url_host() { if [[ "$1" == *:* ]]; then printf '[%s]' "$1"; else printf '%s' "$1"; fi; }

prepare_host() {
    [[ "$(uname -s)" == Linux ]] || die "Установщик предназначен для Ubuntu/Debian Linux"
    [[ "$EUID" == 0 ]] || die "Запустите команду от root (sudo -i)"
    [[ -f /etc/os-release ]] || die "Не найдена информация об ОС"
    # shellcheck disable=SC1091
    . /etc/os-release
    case "$ID" in ubuntu|debian) ;; *) die "Поддерживаются Ubuntu и Debian; обнаружено: $ID";; esac
    [[ -d /run/systemd/system ]] || die "Нужна система с работающим systemd (обычный VPS, не контейнер без init)"
    WORK_DIR="$(mktemp -d /tmp/vexus-installer.XXXXXXXX)"
    trap cleanup EXIT
    trap 'printf "\n[Vexus] Установка прервана на строке %s. Проверьте вывод выше.\n" "$LINENO" >&2' ERR
    export DEBIAN_FRONTEND=noninteractive
    log "Установка системных зависимостей"
    apt-get -o DPkg::Lock::Timeout=120 update -qq
    apt-get -o DPkg::Lock::Timeout=120 install -y --no-install-recommends ca-certificates curl python3 openssl tar util-linux
    python3 -c 'import sys; assert sys.version_info >= (3,10), "Нужен Python 3.10+ (Ubuntu 22.04+ / Debian 12+)"'
    case "$(uname -m)" in x86_64) ARCH=amd64;; aarch64|arm64) ARCH=arm64;; *) die "Поддерживаются архитектуры amd64 и arm64";; esac
}
resolve_version() {
    if [[ -z "${VEXUS_VERSION:-}" ]]; then
        if [[ -n "${VEXUS_ASSET_DIR:-}" ]]; then
            VEXUS_VERSION="$(cat "$VEXUS_ASSET_DIR/VERSION")"
        else
            fetch "https://api.github.com/repos/$VEXUS_REPO/releases/latest" -o "$WORK_DIR/release.json"
            VEXUS_VERSION="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["tag_name"])' "$WORK_DIR/release.json")"
        fi
    fi
    [[ "$VEXUS_VERSION" =~ ^v[0-9]+\.[0-9]+\.[0-9]+([.-][A-Za-z0-9.-]+)?$ ]] || die "Некорректная версия релиза"
    log "Релиз $VEXUS_VERSION · $ARCH"
}
asset() {
    local name="$1"
    if [[ -n "${VEXUS_ASSET_DIR:-}" ]]; then
        cp -- "$VEXUS_ASSET_DIR/$name" "$WORK_DIR/$name"
    else
        fetch "https://github.com/$VEXUS_REPO/releases/download/$VEXUS_VERSION/$name" -o "$WORK_DIR/$name"
    fi
}
verified_asset() {
    local name="$1"
    [[ -f "$WORK_DIR/SHA256SUMS" ]] || asset SHA256SUMS
    asset "$name"
    python3 - "$WORK_DIR" "$name" <<'PY'
import hashlib,re,sys
from pathlib import Path
root,name=Path(sys.argv[1]),sys.argv[2]
matches=[]
for line in (root/'SHA256SUMS').read_text().splitlines():
    parts=line.split()
    if len(parts)==2 and parts[1].lstrip('*')==name:
        matches.append(parts[0])
if len(matches)!=1 or not re.fullmatch('[a-fA-F0-9]{64}',matches[0]):
    raise SystemExit('Missing or ambiguous checksum for '+name)
if hashlib.sha256((root/name).read_bytes()).hexdigest()!=matches[0].lower():
    raise SystemExit('CHECKSUM MISMATCH: '+name)
PY
}
ensure_user() {
    if ! id "$1" >/dev/null 2>&1; then
        useradd --system --user-group --home-dir "$2" --shell /usr/sbin/nologin "$1"
    fi
    install -d -m 0700 -o "$1" -g "$1" "$2"
}
prepare_release_dirs() {
    local base="/opt/vexus-$1"
    # Explicitly set every managed parent: creating only releases/ does not
    # repair a pre-existing 0700 application directory from a restrictive umask.
    install -d -m 0755 -o root -g root "$base" "$base/releases"
}
require_service_access() {
    local user="$1" executable="$2"
    if ! runuser -u "$user" -- test -x "$executable"; then
        log "Сервисный пользователь $user не может выполнить $executable"
        namei -l "$executable" >&2 || true
        findmnt --noheadings --output TARGET,OPTIONS --target "$executable" >&2 || true
        die "Проверьте право прохода (x) по каталогам, ACL и опцию noexec файловой системы. Установщик не меняет права общего /opt и параметры монтирования."
    fi
}
port_available() {
    python3 - "$1" <<'PY'
import socket,sys
try:
    with socket.socket() as sock:
        sock.bind(('0.0.0.0',int(sys.argv[1])))
except OSError:
    raise SystemExit(1)
PY
}
check_port() {
    local port="$1" service="$2" old_port="$3"
    if ! port_available "$port"; then
        if [[ "$old_port" != "$port" ]] || ! systemctl is-active --quiet "$service"; then
            die "Порт $port уже занят другим сервисом"
        fi
    fi
}
save_previous() {
    local component="$1"
    PREVIOUS_LINK="$(readlink "/opt/vexus-$component/current" || true)"
    for file in "/etc/vexus-$component/$component.env" "/etc/systemd/system/vexus-$component.service"; do
        [[ ! -f "$file" ]] || cp -p -- "$file" "$WORK_DIR/$(basename "$file").previous"
    done
}
restore_previous() {
    local component="$1" previous
    log "Запуск не удался. Восстанавливаем предыдущую установку."
    if [[ -n "$PREVIOUS_LINK" ]]; then
        ln -sfn -- "$PREVIOUS_LINK" "/opt/vexus-$component/current"
    else
        rm -f -- "/opt/vexus-$component/current"
    fi
    for file in "/etc/vexus-$component/$component.env" "/etc/systemd/system/vexus-$component.service"; do
        previous="$WORK_DIR/$(basename "$file").previous"
        if [[ -f "$previous" ]]; then cp -p -- "$previous" "$file"; else rm -f -- "$file"; fi
    done
    systemctl daemon-reload
    if [[ -n "$PREVIOUS_LINK" ]]; then systemctl restart "vexus-$component" || true; else systemctl stop "vexus-$component" || true; fi
}
activate() {
    local component="$1" release="$2"
    ln -sfn -- "$release" "/opt/vexus-$component/current.new"
    mv -Tf -- "/opt/vexus-$component/current.new" "/opt/vexus-$component/current"
    systemctl daemon-reload
    if ! systemctl restart "vexus-$component"; then
        journalctl -u "vexus-$component" -n 25 --no-pager >&2 || true
        restore_previous "$component"
        die "Не удалось запустить сервис"
    fi
}
wait_health() {
    local component="$1" port="$2" attempt
    for ((attempt=1; attempt<=30; attempt++)); do
        if [[ "$component" == panel ]]; then
            if curl -fsS --max-time 2 "http://127.0.0.1:$port/api/health" >/dev/null 2>&1; then return; fi
        else
            if curl -fsS --max-time 2 --cacert /var/lib/vexus-node/api-cert.pem --config "$WORK_DIR/health.curl" "https://127.0.0.1:$port/v1/status" >/dev/null 2>&1; then return; fi
        fi
        sleep 1
    done
    journalctl -u "vexus-$component" -n 25 --no-pager >&2 || true
    restore_previous "$component"
    die "Сервис не прошёл проверку готовности"
}
finish_service() {
    systemctl enable "vexus-$1" >/dev/null
    log "Автозапуск включён: vexus-$1.service"
    printf 'Статус: systemctl status vexus-%s\nЛоги: journalctl -u vexus-%s -f\n' "$1" "$1"
}
