#!/usr/bin/env bash
# Copy one explicitly selected Certbot lineage to the unprivileged panel account.
set -Eeuo pipefail
umask 077
die() { printf '[Vexus cert] %s\n' "$*" >&2; exit 1; }
[[ "$EUID" == 0 ]] || die 'Требуется root'
getent group vexus-panel >/dev/null || die 'Сначала установите панель (группа vexus-panel отсутствует)'
[[ "$#" == 1 ]] || die 'Укажите имя каталога в /etc/letsencrypt/live/'
lineage="$1"
[[ "$lineage" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$ && "$lineage" != *..* ]] || die 'Недопустимое имя каталога сертификата'
source_dir="/etc/letsencrypt/live/$lineage"
[[ -r "$source_dir/fullchain.pem" && -r "$source_dir/privkey.pem" ]] || die "Нет fullchain.pem или privkey.pem в $source_dir"

base="/etc/vexus-panel/tls/$lineage"
install -d -m 0750 -o root -g vexus-panel /etc/vexus-panel /etc/vexus-panel/tls "$base" "$base/versions"
stage="$(mktemp -d "$base/versions/cert.XXXXXXXX")"
trap 'if [[ -n "$stage" ]]; then rm -rf -- "$stage"; fi' EXIT
chown root:vexus-panel "$stage"
chmod 0750 "$stage"
install -m 0640 -o root -g vexus-panel "$source_dir/fullchain.pem" "$stage/fullchain.pem"
install -m 0640 -o root -g vexus-panel "$source_dir/privkey.pem" "$stage/privkey.pem"
# Check the copied pair so concurrent renewal cannot publish a mismatched pair.
openssl x509 -in "$stage/fullchain.pem" -noout -checkend 0 >/dev/null
certificate_key="$(openssl x509 -in "$stage/fullchain.pem" -pubkey -noout)"
private_key_public="$(openssl pkey -in "$stage/privkey.pem" -passin pass: -pubout)"
[[ "$certificate_key" == "$private_key_public" ]] || die 'Приватный ключ не соответствует сертификату; файлы не опубликованы'
runuser -u vexus-panel -- test -r "$stage/fullchain.pem"
runuser -u vexus-panel -- test -r "$stage/privkey.pem"
ln -sfn -- "$stage" "$base/current.new"
mv -Tf -- "$base/current.new" "$base/current"
stage=""
printf '%s\n' "$source_dir" >"$base/.source"
chmod 0600 "$base/.source"

install -d -m 0755 /etc/letsencrypt/renewal-hooks /etc/letsencrypt/renewal-hooks/deploy
cat > /etc/letsencrypt/renewal-hooks/deploy/50-vexus-panel-certs <<'HOOK'
#!/usr/bin/env bash
set -Eeuo pipefail
[[ -n "${RENEWED_LINEAGE:-}" ]] || exit 0
lineage_path="${RENEWED_LINEAGE%/}"
name="${lineage_path##*/}"
registered="/etc/vexus-panel/tls/$name/.source"
if [[ -f "$registered" ]] && [[ "$(cat "$registered")" == "$lineage_path" ]]; then
    /usr/local/sbin/vexus-panel-cert-import "$name"
fi
HOOK
chmod 0755 /etc/letsencrypt/renewal-hooks/deploy/50-vexus-panel-certs
printf 'Сертификат доступен панели. Исходные права Certbot не изменены.\n'
printf 'Сертификат: %s/current/fullchain.pem\nКлюч: %s/current/privkey.pem\n' "$base" "$base"
printf 'Автоматическое обновление копий: Certbot deploy hook установлен.\n'
