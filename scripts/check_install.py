"""Linux CI smoke test against the actual installed systemd services."""
import argparse
import http.cookiejar
import json
from pathlib import Path
import ssl
import urllib.request

parser = argparse.ArgumentParser()
parser.add_argument('--panel-port', type=int, default=18090)
parser.add_argument('--node-port', type=int, default=19443)
parser.add_argument('--test-l7-cert', action='store_true')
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
