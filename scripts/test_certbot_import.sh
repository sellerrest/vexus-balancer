#!/usr/bin/env bash
# CI-only fixture: refuse to overwrite an existing lineage on a real server.
set -Eeuo pipefail
[[ "$EUID" == 0 ]] || { echo 'Run this CI fixture as root' >&2; exit 1; }
lineage=vexus-certbot-ci
source_dir="/etc/letsencrypt/live/$lineage"
archive_dir="/etc/letsencrypt/archive/$lineage"
[[ ! -e "$source_dir" && ! -e "$archive_dir" ]] || { echo 'Fixture already exists' >&2; exit 1; }
install -d -m 0700 /etc/letsencrypt /etc/letsencrypt/live /etc/letsencrypt/archive "$source_dir" "$archive_dir"
generate() {
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2 \
        -subj '/CN=Vexus Certbot CI' -addext 'subjectAltName=IP:127.0.0.1' \
        -keyout "$archive_dir/privkey$1.pem" -out "$archive_dir/fullchain$1.pem"
    chmod 0600 "$archive_dir/privkey$1.pem" "$archive_dir/fullchain$1.pem"
    ln -sfn "$archive_dir/fullchain$1.pem" "$source_dir/fullchain.pem"
    ln -sfn "$archive_dir/privkey$1.pem" "$source_dir/privkey.pem"
}
generate 1
if runuser -u vexus-panel -- test -r "$source_dir/privkey.pem"; then
    echo 'Fixture must reproduce denied Certbot key access' >&2; exit 1
fi
bash install-panel-cert.sh "$lineage"
exported="/etc/vexus-panel/tls/$lineage/current"
runuser -u vexus-panel -- openssl pkey -in "$exported/privkey.pem" -noout
runuser -u vexus-panel -- openssl x509 -in "$exported/fullchain.pem" -noout
first="$(openssl x509 -in "$exported/fullchain.pem" -fingerprint -sha256 -noout)"
[[ "$(stat -c %a "$archive_dir/privkey1.pem")" == 600 ]]
[[ "$(stat -c %a /etc/letsencrypt)" == 700 ]]
generate 2
RENEWED_LINEAGE="$source_dir" /etc/letsencrypt/renewal-hooks/deploy/50-vexus-panel-certs
second="$(openssl x509 -in "$exported/fullchain.pem" -fingerprint -sha256 -noout)"
[[ "$first" != "$second" ]]
runuser -u vexus-panel -- openssl pkey -in "$exported/privkey.pem" -noout
if runuser -u vexus-panel -- test -r "$source_dir/privkey.pem"; then
    echo 'Original Certbot key permissions changed' >&2; exit 1
fi
echo 'Certbot import, original permissions and renewal hook: OK'
