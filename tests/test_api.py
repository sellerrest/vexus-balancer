import os
from pathlib import Path
import tempfile
import unittest

TEST_DATA = tempfile.TemporaryDirectory()
os.environ['VEXUS_DATA_DIR'] = TEST_DATA.name
from backend.main import app, DATA, DB, DB_LOCK, Node, Listener, compile_config, put
from fastapi.testclient import TestClient


def tearDownModule():
    DB.close()
    TEST_DATA.cleanup()


class PanelTests(unittest.TestCase):
    def setUp(self):
        with DB_LOCK:
            DB.execute('DELETE FROM objects')
            DB.commit()
        self.client = TestClient(app)
        self.client.__enter__()

    def tearDown(self):
        self.client.__exit__(None, None, None)

    def login(self):
        r = self.client.post('/api/login', json={'username': 'admin', 'password': (DATA / 'admin-password.txt').read_text()})
        self.assertEqual(r.status_code, 200)
        self.client.headers['X-Vexus-Request'] = 'panel'

    def test_authentication_and_csrf(self):
        self.assertEqual(self.client.get('/api/state').status_code, 401)
        self.assertEqual(self.client.post('/api/login', json={'username': 'admin', 'password': 'wrong'}).status_code, 401)
        self.login()
        self.assertEqual(self.client.get('/api/state').status_code, 200)
        del self.client.headers['X-Vexus-Request']
        self.assertEqual(self.client.post('/api/logout').status_code, 403)

    def test_crud_references_and_protocol_validation(self):
        self.login()
        b = {'name': 'test pool', 'targets': [{'address': '127.0.0.1:8080', 'weight': 2}]}
        self.assertEqual(self.client.put('/api/backends/pool', json=b).status_code, 200)
        l = {'name': 'test', 'bind': '0.0.0.0:1060', 'routes': [{'backend_id': 'pool'}]}
        c = {'name': 'test core', 'listeners': [l]}
        self.assertEqual(self.client.put('/api/cores/core', json=c).status_code, 200)
        self.assertEqual(self.client.delete('/api/backends/pool').status_code, 409)
        l['mode'] = 'l4-sni'; l['protocol'] = 'udp'
        self.assertEqual(self.client.put('/api/cores/invalid', json=c).status_code, 422)
        l['protocol'] = 'tcp'; l['routes'][0]['backend_id'] = 'missing'
        self.assertEqual(self.client.put('/api/cores/invalid', json=c).status_code, 404)
        self.assertEqual(self.client.delete('/api/cores/core').status_code, 200)
        self.assertEqual(self.client.delete('/api/backends/pool').status_code, 200)

    def test_invalid_certificates_and_weights_rejected(self):
        self.login()
        n = {'name': 'invalid', 'address': '127.0.0.1', 'api_key': 'x' * 32, 'certificate': 'not a certificate'}
        self.assertEqual(self.client.put('/api/nodes/bad', json=n).status_code, 422)
        b = {'name': 'bad', 'targets': [{'address': '127.0.0.1:8080', 'weight': 0}]}
        self.assertEqual(self.client.put('/api/backends/bad', json=b).status_code, 422)
        self.assertEqual(len(self.client.get('/api/state').json()['nodes']), 0)

    def test_certificate_paths_are_trimmed_when_saved(self):
        listener = Listener(name='TLS', mode='l7-http', tls=True, cert_location='panel',
                            cert_file=' /etc/tls/fullchain.pem ', key_file=' /etc/tls/privkey.pem\n',
                            routes=[{'backend_id': 'pool'}])
        self.assertEqual(listener.cert_file, '/etc/tls/fullchain.pem')
        self.assertEqual(listener.key_file, '/etc/tls/privkey.pem')

    def test_legacy_node_certificate_paths_are_trimmed_on_compile(self):
        listener = Listener(name='TLS', mode='l7-http', tls=True,
                            cert_file='/etc/tls/fullchain.pem', key_file='/etc/tls/privkey.pem',
                            routes=[{'backend_id': 'pool'}]).model_dump()
        listener['cert_file'] += ' '
        listener['key_file'] += '\n'
        put('cores', {'id': 'legacy', 'name': 'legacy', 'listeners': [listener]})
        config = compile_config({'core_id': 'legacy'})
        self.assertEqual(config['listeners'][0]['cert_file'], '/etc/tls/fullchain.pem')
        self.assertEqual(config['listeners'][0]['key_file'], '/etc/tls/privkey.pem')


if __name__ == '__main__':
    unittest.main()
