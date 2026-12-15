import os
from pathlib import Path
import tempfile
import unittest

TEST_DATA = tempfile.TemporaryDirectory()
os.environ['VEXUS_DATA_DIR'] = TEST_DATA.name
from backend.main import app, DATA, DB, DB_LOCK, Node, Route, Listener, compile_config, put, require_node_features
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

    def test_upstream_protocols_and_tls_defaults(self):
        route = Route(backend_id='pool')
        self.assertEqual(route.scheme, 'http')
        self.assertTrue(route.tls_verify)
        for field,value in [('scheme','ftp'),('alpn','h3'),('tls_server_name','https://origin.test:443')]:
            with self.assertRaises(ValueError):
                Route(**{'backend_id':'pool',field:value})
        with self.assertRaises(ValueError):
            Listener(name='bad',alpn=[],routes=[{'backend_id':'pool'}])
        with self.assertRaises(ValueError):
            Listener(name='bad',alpn=['h2','h2'],routes=[{'backend_id':'pool'}])
        with self.assertRaises(ValueError):
            Listener(name='bad',routes=[{'backend_id':'pool','scheme':'https'}])

    def test_old_host_and_method_constraints_are_removed(self):
        raw={'name':'legacy','mode':'l7-http','routes':[{'backend_id':'pool','host':'old.test','method':'DELETE'}]}
        listener=Listener(**raw)
        route=listener.model_dump()['routes'][0]
        self.assertNotIn('host',route)
        self.assertNotIn('method',route)
        self.assertEqual(route['scheme'],'http')
        put('cores',{'id':'legacy','name':'legacy','listeners':[{**listener.model_dump(),'routes':raw['routes']}]})
        route=compile_config({'core_id':'legacy'})['listeners'][0]['routes'][0]
        self.assertNotIn('host',route)
        self.assertNotIn('method',route)
        self.assertTrue(route['tls_verify'])

    def test_https_is_not_sent_as_plaintext_to_older_nodes(self):
        config={'listeners':[Listener(name='HTTPS backend',mode='l7-http',routes=[{'backend_id':'pool','scheme':'https'}]).model_dump()]}
        for version in ['0.1.0','0.1.1','unknown']:
            with self.assertRaises(ValueError):
                require_node_features(config,version)
        for version in ['0.1.2','v0.1.2','0.1.2-dev','0.2.0']:
            require_node_features(config,version)
        config['listeners'][0]['routes'][0]['scheme']='http'
        require_node_features(config,'0.1.0')

    def domain_fixture(self):
        self.login()
        pool = {'name':'shared', 'targets':[{'id':'one','address':'127.0.0.1:8080'}]}
        self.client.put('/api/backends/pool',json=pool).raise_for_status()
        listener = {'id':'sni', 'name':'SNI', 'mode':'l4-sni', 'routes':[
            {'sni':'first.test','backend_id':'pool'}, {'sni':'second.test','backend_id':'pool'}]}
        self.client.put('/api/cores/core',json={'name':'test','listeners':[listener]}).raise_for_status()
        state = self.client.get('/api/state').json()
        core = state['cores'][0]
        original = state['backends'][0]
        import copy
        return {'original_core':core,'original_backends':[original],
                'routes':copy.deepcopy(core['listeners'][0]['routes']), 'backends':[copy.deepcopy(original)]}

    def test_domain_rules_atomic_save_and_shared_pool_copy(self):
        item = self.domain_fixture()
        item['backends'].append({**item['backends'][0], 'id':'isolated','algorithm':'first-alive'})
        item['routes'][0].update(sni='FIRST.test, alt.test\n*.example.com',backend_id='isolated')
        result = self.client.put('/api/domain-rules/core/sni',json=item)
        self.assertEqual(result.status_code,200,result.text)
        state = self.client.get('/api/state').json()
        self.assertEqual(state['cores'][0]['listeners'][0]['routes'][0]['sni'],'first.test, alt.test, *.example.com')
        self.assertEqual(state['cores'][0]['listeners'][0]['routes'][1]['backend_id'],'pool')
        pools = {b['id']:b for b in state['backends']}
        self.assertEqual(pools['pool']['algorithm'],'round-robin')
        self.assertEqual(pools['isolated']['algorithm'],'first-alive')
        # A stale second editor must not overwrite the saved rules.
        self.assertEqual(self.client.put('/api/domain-rules/core/sni',json=item).status_code,409)

    def test_domain_rules_conflict_and_validation_write_nothing(self):
        item = self.domain_fixture()
        self.client.put('/api/backends/pool',json={**item['backends'][0],'name':'changed'}).raise_for_status()
        item['routes'][0]['sni']='must-not-save.test'
        self.assertEqual(self.client.put('/api/domain-rules/core/sni',json=item).status_code,409)
        self.assertEqual(self.client.get('/api/state').json()['cores'][0],item['original_core'])
        item = self.domain_fixture()
        item['backends'][0]['algorithm']='first-alive'
        item['routes'][0]['scheme']='https' # invalid on L4
        self.assertEqual(self.client.put('/api/domain-rules/core/sni',json=item).status_code,422)
        state = self.client.get('/api/state').json()
        self.assertEqual(state['backends'][0]['algorithm'],'round-robin')
        self.assertEqual(state['cores'][0],item['original_core'])

    def test_proxy_protocol_validation_and_feature_gate(self):
        item = self.domain_fixture()
        item['backends'][0]['targets'][0]['proxy_protocol']='v2'
        self.assertEqual(self.client.put('/api/domain-rules/core/sni',json=item).status_code,200)
        config = compile_config({'core_id':'core'})
        with self.assertRaises(ValueError):
            require_node_features(config,'0.1.2')
        require_node_features(config,'0.2.0')

        listener = item['original_core']['listeners'][0]
        listener['mode']='l7-http'
        self.assertEqual(self.client.put('/api/cores/core',json=item['original_core']).status_code,422)
        config['backends'][0]['targets'][0]['proxy_protocol']='none'
        config['listeners'][0]['routes'][0]['sni']='first.test, second.test'
        with self.assertRaises(ValueError):
            require_node_features(config,'0.1.2')
        require_node_features(config,'0.2.0')

    def test_node_routing_forks_legacy_shared_configuration(self):
        item = self.domain_fixture()
        for identity in ['one', 'two']:
            put('nodes', {'id':identity, 'name':identity, 'core_id':'core', 'enabled':False,
                          'api_key':'preserved-key-for-test', 'address':'127.0.0.1', 'port':9443})
        body = {'original_core':item['original_core'], 'original_backends':item['original_backends'],
                'listeners':item['original_core']['listeners'], 'backends':item['backends']}
        body['backends'][0]['algorithm'] = 'first-alive'
        response = self.client.put('/api/node-routing/one',json=body)
        self.assertEqual(response.status_code,200,response.text)
        saved = response.json()
        self.assertNotEqual(saved['core']['id'],'core')
        self.assertNotEqual(saved['core']['listeners'][0]['routes'][0]['backend_id'],'pool')
        from backend.main import find
        self.assertEqual(find('nodes','one')['core_id'],saved['core']['id'])
        self.assertEqual(find('nodes','two')['core_id'],'core')
        self.assertEqual(find('nodes','one')['api_key'],'preserved-key-for-test')
        self.assertEqual([n['id'] for n in self.client.get('/api/state').json()['nodes']],['one','two'])
        self.assertEqual(find('backends','pool')['algorithm'],'round-robin')
        self.assertEqual(find('cores','core'),item['original_core'])
        self.assertEqual(self.client.put('/api/node-routing/one',json=body).status_code,409)

    def test_node_routing_create_remove_and_invalid_update_are_atomic(self):
        self.login()
        put('nodes',{'id':'empty','name':'empty','core_id':'','enabled':False})
        body={'original_core':None,'original_backends':[],
              'backends':[{'id':'new-targets','name':'first','targets':[{'id':'a','address':'127.0.0.1:8080'}]}],
              'listeners':[{'id':'port','name':'port','bind':'0.0.0.0:1060','routes':[{'backend_id':'new-targets'}]}]}
        response=self.client.put('/api/node-routing/empty',json=body)
        self.assertEqual(response.status_code,200,response.text)
        saved=response.json()
        current={'original_core':saved['core'],'original_backends':saved['backends'],
                 'backends':saved['backends'],'listeners':[dict(l) for l in saved['core']['listeners']]}
        import copy
        invalid=copy.deepcopy(current)
        invalid['listeners'].append({**invalid['listeners'][0],'id':'duplicate-bind'})
        self.assertEqual(self.client.put('/api/node-routing/empty',json=invalid).status_code,422)
        from backend.main import find
        self.assertEqual(find('cores',saved['core']['id']),saved['core'])
        current['listeners']=[];current['backends']=[]
        self.assertEqual(self.client.put('/api/node-routing/empty',json=current).status_code,200)
        self.assertEqual(find('cores',saved['core']['id'])['listeners'],[])
        self.assertNotIn('new-targets',[b['id'] for b in self.client.get('/api/state').json()['backends']])



if __name__ == '__main__':
    unittest.main()
