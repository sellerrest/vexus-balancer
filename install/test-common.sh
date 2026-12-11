#!/usr/bin/env bash
# Pure helper tests: no apt, services, user creation or writes outside a temp dir.
set -Eeuo pipefail
# shellcheck source=install/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
for port in 1 80 8000 9443 65535 00080; do validate_port "$port"; done
for port in 0 65536 -1 abc '80;id' '' 123456; do
    if validate_port "$port"; then die "Accepted invalid port: $port"; fi
done
[[ "$(canonical_ip '2001:0db8::1')" == '2001:db8::1' ]]
[[ "$(canonical_extras '192.0.2.1, 2001:db8::1 192.0.2.1')" == '192.0.2.1,2001:db8::1' ]]
if canonical_extras '192.0.2.1,example.com'; then die 'Accepted DNS SAN'; fi
[[ "$(url_host 2001:db8::1)" == '[2001:db8::1]' ]]
[[ "$(url_host 192.0.2.1)" == '192.0.2.1' ]]
VEXUS_NONINTERACTIVE=1
ask_port VEXUS_TEST_PORT 'test' 8000
[[ "$VEXUS_TEST_PORT" == 8000 ]]
VEXUS_TEST_PORT=00080
ask_port VEXUS_TEST_PORT 'test' 8000
[[ "$VEXUS_TEST_PORT" == 80 ]]
printf 'Installer helper tests passed\n'
