"""Linux CI smoke test against the actual installed systemd services."""
import argparse
import http.cookiejar
import json
from pathlib import Path
import ssl
import socket
import subprocess
import sys
import urllib.request
import urllib.error

parser = argparse.ArgumentParser()
parser.add_argument('--panel-port', type=int, default=18090)
parser.add_argument('--node-port', type=int, default=19443)
parser.add_argument('--test-l7-cert', action='store_true')
parser.add_argument('--test-auth-repair', action='store_true')
args = parser.parse_args()
panel = f'http://127.0.0.1:{args.panel_port}'
node = f'https://127.0.0.1:{args.node_port}'
cookies = http.cookiejar.CookieJar()
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(cookies))


def request(path, data=None, method=None):
    req = urllib.request.Request(panel + path, data=json.dumps(data).encode() if data is not None else None,
                                 headers={'Content-Type': 'application/json', 'X-Vexus-Request': 'panel'}, method=method)
    with opener.open(req, timeout=15) as result:
        return json.load(result)


password = Path('/var/lib/vexus-panel/admin-password.txt').read_text().strip()
request('/api/login', {'username': 'admin', 'password': password})
certificate = Path('/var/lib/vexus-node/api-cert.pem').read_text()
key = Path('/var/lib/vexus-node/api-token.txt').read_text().strip()
context = ssl.create_default_context(cadata=certificate)
https = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=context))
with https.open(urllib.request.Request(node + '/v1/status', headers={'Authorization': 'Bearer ' + key}), timeout=5) as response:
    assert response.status == 200
request('/api/nodes/installed', {'name': 'Installed node', 'address': '127.0.0.1', 'port': args.node_port,
                               'api_key': key, 'certificate': certificate, 'enabled': False}, 'PUT')
status = request('/api/nodes/installed/check', {}, 'POST')
assert status['online'] and not status.get('sync_error'), status
assert any(n['id'] == 'installed' for n in request('/api/state')['nodes'])
with opener.open(panel, timeout=5) as response:
    assert b'<div id="root">' in response.read()
print('Installed panel frontend, login, node certificate and panel-to-node HTTPS: OK')

# Exercise the same atomic API as the GUI against a real installed Go process.
# Route an ephemeral local port to the panel health endpoint, then remove it.
state = request('/api/state')
installed = next(n for n in state['nodes'] if n['id'] == 'installed')
original = next((c for c in state['cores'] if c['id'] == installed['core_id']), None)
previous_ids = {r['backend_id'] for l in original['listeners'] for r in l['routes']} if original else set()
previous_pools = [b for b in state['backends'] if b['id'] in previous_ids]
with socket.socket() as reservation:
    reservation.bind(('127.0.0.1', 0))
    channel_port = reservation.getsockname()[1]
gui_pool = {'id': 'installed-gui-targets', 'name': 'Installed GUI targets',
            'targets': [{'id': 'panel', 'address': f'127.0.0.1:{args.panel_port}'}]}
gui_listener = {'id': 'installed-gui-channel', 'name': 'Installed GUI channel',
                'bind': f'127.0.0.1:{channel_port}', 'mode': 'l4-port', 'protocol': 'tcp',
                'routes': [{'backend_id': gui_pool['id']}]}
saved = request('/api/node-routing/installed', {'original_core': original,
                'original_backends': previous_pools,
                'listeners': (original['listeners'] if original else []) + [gui_listener],
                'backends': previous_pools + [gui_pool]}, 'PUT')
status = request('/api/nodes/installed/check', {}, 'POST')
assert status['online'] and not status.get('sync_error'), status
with opener.open(f'http://127.0.0.1:{channel_port}/api/health', timeout=5) as response:
    assert response.status == 200
account = request('/api/users', {'username': 'installed-client'}, 'POST')
tenant_cookies = http.cookiejar.CookieJar()
tenant_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(tenant_cookies))
def tenant_request(path, data=None, method=None):
    req = urllib.request.Request(panel + path, data=json.dumps(data).encode() if data is not None else None,
      headers={'Content-Type': 'application/json', 'X-Vexus-Request': 'panel'}, method=method)
    with tenant_opener.open(req, timeout=15) as result:
        return json.load(result)
try:
    request('/api/access/installed/' + gui_listener['id'], {'user_id': account['id'], 'policy': {'allow_private_targets': True}}, 'PUT')
    assert tenant_request('/api/login', {'username': account['username'], 'password': account['password']})['role'] == 'tenant'
    private = tenant_request('/api/state')
    assert private['system'] is None and len(private['nodes']) == 1
    assert 'certificate' not in private['nodes'][0] and 'api_key' not in private['nodes'][0]
    assert [l['id'] for c in private['cores'] for l in c['listeners']] == [gui_listener['id']]
    try:
        tenant_request('/api/users')
        raise AssertionError('tenant reached owner API')
    except urllib.error.HTTPError as exc:
        assert exc.code == 403
    private['backends'][0]['targets'][0]['weight'] = 2
    tenant_request('/api/channel-routes/installed/' + gui_listener['id'], {
      'revision': private['access'][0]['revision'], 'routes': private['cores'][0]['listeners'][0]['routes'],
      'backends': private['backends']}, 'PUT')
    status = request('/api/nodes/installed/check', {}, 'POST')
    assert status['online'] and not status.get('sync_error'), status
    with opener.open(f'http://127.0.0.1:{channel_port}/api/health', timeout=5) as response:
        assert response.status == 200
finally:
    request('/api/users/' + account['id'], method='DELETE')
try:
    tenant_request('/api/state')
    raise AssertionError('deleted account remained authenticated')
except urllib.error.HTTPError as exc:
    assert exc.code == 401
state = request('/api/state')
installed = next(n for n in state['nodes'] if n['id'] == 'installed')
fresh_core = next(c for c in state['cores'] if c['id'] == installed['core_id'])
fresh_ids = {r['backend_id'] for l in fresh_core['listeners'] for r in l['routes']}
saved = {'core': fresh_core, 'backends': [b for b in state['backends'] if b['id'] in fresh_ids]}
removed_pool_ids = {r['backend_id'] for l in fresh_core['listeners'] if l['id'] == gui_listener['id'] for r in l['routes']}
request('/api/node-routing/installed', {'original_core': saved['core'],
        'original_backends': saved['backends'],
        'listeners': [l for l in saved['core']['listeners'] if l['id'] != gui_listener['id']],
        'backends': [b for b in saved['backends'] if b['id'] not in removed_pool_ids]}, 'PUT')
status = request('/api/nodes/installed/check', {}, 'POST')
assert status['online'] and not status.get('sync_error'), status
print('GUI API channel creation, actual TCP forwarding and channel removal: OK')
print('Client login, scoped configuration, delegated routing, owner API denial and revocation: OK')

if args.test_auth_repair:
    token_file = Path('/var/lib/vexus-node/api-token.txt')
    original = token_file.read_bytes()
    process_before = subprocess.check_output(['systemctl', 'show', 'vexus-node', '-p', 'MainPID', '--value']).strip()
    request('/api/nodes/installed', {'name': 'Installed node', 'address': '127.0.0.1', 'port': args.node_port,
                                   'api_key': 'deliberately-wrong-key-for-ci', 'certificate': certificate, 'enabled': False}, 'PUT')
    assert not request('/api/nodes/installed/check', {}, 'POST')['online']
    command = [sys.executable, 'scripts/repair_node_auth.py', '--address', '127.0.0.1', '--port', str(args.node_port),
               '--panel', panel, '--node-id', 'installed', '--password-file', '/var/lib/vexus-panel/admin-password.txt', '--repair']
    subprocess.run(command, check=True)
    assert request('/api/nodes/installed/check', {}, 'POST')['online']
    # Emulate editing the token file while a node still accepts its startup token.
    token_file.write_text('a-different-key-written-after-startup\n')
    subprocess.run(command, check=True)
    assert token_file.read_bytes().strip() == original.strip()
    process_after = subprocess.check_output(['systemctl', 'show', 'vexus-node', '-p', 'MainPID', '--value']).strip()
    assert process_before == process_after, 'Repair must not restart the live node'
    assert request('/api/nodes/installed/check', {}, 'POST')['online']
    print('Wrong panel key and changed on-disk key repaired; node PID unchanged: OK')

if args.test_l7_cert:
    exported = Path('/etc/vexus-panel/tls/vexus-certbot-ci/current')
    request('/api/backends/ci-tls-pool', {'name': 'CI panel upstream', 'targets': [{'address': f'127.0.0.1:{args.panel_port}'}]}, 'PUT')
    request('/api/cores/ci-tls-core', {'name': 'CI TLS termination', 'listeners': [{
        'name': 'TLS', 'bind': '127.0.0.1:14443', 'mode': 'l7-http', 'tls': True, 'cert_location': 'panel',
        'cert_file': str(exported / 'fullchain.pem') + ' ', 'key_file': str(exported / 'privkey.pem') + ' ',
        'routes': [{'backend_id': 'ci-tls-pool'}]}]}, 'PUT')
    request('/api/nodes/installed', {'name': 'Installed node', 'address': '127.0.0.1', 'port': args.node_port,
                                   'api_key': key, 'certificate': certificate, 'core_id': 'ci-tls-core', 'enabled': False}, 'PUT')
    status = request('/api/nodes/installed/check', {}, 'POST')
    assert status['online'] and not status.get('sync_error'), status
    traffic_context = ssl.create_default_context(cafile=str(exported / 'fullchain.pem'))
    traffic = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=traffic_context))
    with traffic.open('https://127.0.0.1:14443/api/health', timeout=5) as response:
        assert json.load(response)['ok']
    print('Panel service read protected TLS copies; node terminated HTTPS and proxied HTTP: OK')
