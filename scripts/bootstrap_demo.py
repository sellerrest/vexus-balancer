import json
from pathlib import Path
import sys
import time

import httpx

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))


def main():
    connection = json.loads((ROOT / 'node/data/connection.json').read_text())
    with httpx.Client(base_url='http://127.0.0.1:8000', headers={'X-Vexus-Request': 'panel'}, timeout=15, trust_env=False) as client:
        password = (ROOT / 'data/admin-password.txt').read_text().strip()
        response = client.post('/api/login', json={'username': 'admin', 'password': password})
        response.raise_for_status()
        state = client.get('/api/state').json()
        if any(n['id'] == 'local-demo' for n in state['nodes']):
            print('Local demo already configured; keeping your settings.')
            return
        from backend.main import Backend, Core, Listener, Route, Target
        web = Backend(id='demo-web', name='Web upstreams', targets=[
            Target(id='web-a', address='127.0.0.1:18080', weight=1),
            Target(id='web-b', address='127.0.0.1:18081', weight=2)])
        api = Backend(id='demo-api', name='API upstream', algorithm='least-con', targets=[Target(id='api-a', address='127.0.0.1:18081')])
        udp = Backend(id='demo-udp', name='UDP echo', targets=[Target(id='udp-a', address='127.0.0.1:18082')])
        for b in [web, api, udp]:
            r = client.put('/api/backends/' + b.id, json=b.model_dump());r.raise_for_status()
        core = Core(id='demo-core', name='Local gateway', listeners=[
            Listener(id='tcp-demo', name='TCP forwarding', bind='0.0.0.0:1060', routes=[Route(backend_id=web.id)]),
            Listener(id='udp-demo', name='UDP forwarding', bind='0.0.0.0:1061', protocol='udp', routes=[Route(backend_id=udp.id)]),
            Listener(id='sni-demo', name='TLS SNI gateway', bind='0.0.0.0:1062', mode='l4-sni', routes=[
                Route(sni='web.vexus.test', backend_id=web.id), Route(sni='api.vexus.test', backend_id=api.id)]),
            Listener(id='http-demo', name='HTTP routing', bind='0.0.0.0:1080', mode='l7-http', routes=[
                Route(path='/api', backend_id=api.id), Route(headers={'Referer': 'https://google.com/'}, backend_id=api.id), Route(backend_id=web.id)])])
        # SNI demo upstreams must speak TLS; create dedicated local TLS echo servers.
        # Their process is demo_tls.py, which uses this node's certificate.
        tls_backend = Backend(id='demo-tls', name='TLS upstream', targets=[Target(id='tls-a', address='127.0.0.1:18443')])
        client.put('/api/backends/' + tls_backend.id, json=tls_backend.model_dump()).raise_for_status()
        core.listeners[2].routes = [Route(sni='web.vexus.test', backend_id=tls_backend.id), Route(sni='api.vexus.test', backend_id=tls_backend.id)]
        core.listeners.append(Listener(id='https-demo', name='HTTPS termination', bind='0.0.0.0:1443', mode='l7-http', tls=True,
            cert_location='node', cert_file=str(ROOT / 'node/data/api-cert.pem'), key_file=str(ROOT / 'node/data/api-key.pem'),
            routes=[Route(path='/api', backend_id=api.id), Route(backend_id=web.id)]))
        client.put('/api/cores/' + core.id, json=core.model_dump()).raise_for_status()
        node = {'id': 'local-demo', 'name': 'Local node · 01', 'address': '127.0.0.1', 'port': 9443,
                'api_key': connection['api_key'], 'certificate': connection['certificate'], 'core_id': core.id,
                'interval': 5, 'timeout': 10, 'enabled': True}
        client.put('/api/nodes/local-demo', json=node).raise_for_status()
        result = client.post('/api/nodes/local-demo/check').json()
        if not result.get('online') or result.get('sync_error'):
            raise RuntimeError(result)
        print('Local node connected. Real listeners: TCP :1060, UDP :1061, SNI :1062, HTTP :1080, HTTPS :1443')


if __name__ == '__main__':
    main()
