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
    def test_megabits_rates_and_restart_handling(self):
        from backend.main import add_rates
        previous={'online':True,'uptime':100,'_sample_ts':10,'checked_at':0,'bytes_in':1_000_000,'bytes_out':2_000_000,
          'targets':{'one':{'bytes_in':100,'bytes_out':200}}}
        status={'online':True,'uptime':105,'bytes_in':2_000_000,'bytes_out':4_000_000,
          'targets':{'one':{'bytes_in':1_000_100,'bytes_out':2_000_200}}}
        add_rates(status,previous,15)
        self.assertEqual(status['rx_mbps'],1.6)
        self.assertEqual(status['tx_mbps'],3.2)
        self.assertEqual(status['targets']['one']['rx_mbps'],1.6)
        first={'bytes_in':10};add_rates(first,{},15);self.assertNotIn('rx_mbps',first)
        restart={'uptime':1,'bytes_in':100};add_rates(restart,previous,20);self.assertNotIn('rx_mbps',restart)
        reset={'uptime':110,'bytes_in':100};add_rates(reset,previous,20);self.assertEqual(reset['rx_mbps'],0)

    def test_large_sni_allowlist(self):
        from backend.access import ChannelPolicy, permitted_pattern
        from pydantic import ValidationError
        names = [f'sni-{i}.example.com' for i in range(804)]
        policy = ChannelPolicy(allowed_sni=names)
        self.assertEqual(policy.allowed_sni, names)
        self.assertTrue(any(permitted_pattern(names[-1], p) for p in policy.allowed_sni))
        self.assertFalse(any(permitted_pattern('other.example.com', p) for p in policy.allowed_sni))
        self.assertEqual(len(ChannelPolicy(allowed_sni=[f'sni-{i}.example.com' for i in range(4096)]).allowed_sni), 4096)
        with self.assertRaises(ValidationError):
            ChannelPolicy(allowed_sni=[f'sni-{i}.example.com' for i in range(4097)])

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

    def test_legacy_shared_pools_migrate_per_channel_idempotently(self):
        from backend.main import migrate_channel_pools, find
        self.login()
        self.client.put('/api/backends/shared',json={'name':'shared','targets':[{'id':'t','address':'127.0.0.1:8080'}]}).raise_for_status()
        listeners=[{'id':str(port),'name':str(port),'bind':'0.0.0.0:'+str(port),'routes':[{'backend_id':'shared'}]} for port in [1080,1090]]
        self.client.put('/api/cores/legacy',json={'name':'legacy','listeners':listeners}).raise_for_status()
        put('nodes',{'id':'legacy-node','name':'legacy','core_id':'legacy','enabled':False})
        migrate_channel_pools()
        node=find('nodes','legacy-node');core=find('cores',node['core_id'])
        pool_ids=[l['routes'][0]['backend_id'] for l in core['listeners']]
        self.assertEqual(len(set(pool_ids)),2)
        self.assertNotIn('shared',pool_ids)
        self.assertEqual([find('backends',identity)['targets'][0]['address'] for identity in pool_ids],['127.0.0.1:8080']*2)
        migrate_channel_pools()
        self.assertEqual(find('nodes','legacy-node'),node)
        self.assertEqual(find('cores',node['core_id']),core)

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



class TenantTests(unittest.TestCase):
    def setUp(self):
        from backend.main import statuses, SESSIONS, LOGIN_FAILURES
        self.statuses = statuses
        statuses.clear(); SESSIONS.clear(); LOGIN_FAILURES.clear()
        with DB_LOCK:
            for table in ['objects','users','channel_access','tenant_samples','tenant_events','events']:
                DB.execute('DELETE FROM '+table)
            DB.commit()
        self.owner = TestClient(app)
        self.owner.__enter__()
        self.owner.headers['X-Vexus-Request']='panel'
        self.owner.post('/api/login',json={'username':'admin','password':(DATA/'admin-password.txt').read_text()}).raise_for_status()
        self.alice=self.owner.post('/api/users',json={'username':'alice-client'}).json()
        self.bob=self.owner.post('/api/users',json={'username':'bob-client'}).json()
        pool={'name':'PRIVATE_POOL_NAME','targets':[{'id':'target','address':'8.8.8.8:443','load_url':'http://secret:password@127.0.0.1/load'}]}
        self.owner.put('/api/backends/pool',json=pool).raise_for_status()
        core={'name':'internal configuration','listeners':[
            {'id':'a','name':'Channel A','bind':'0.0.0.0:1080','mode':'l4-sni','routes':[{'sni':'alice.example','backend_id':'pool'}]},
            {'id':'b','name':'Channel B','bind':'0.0.0.0:1090','mode':'l4-sni','routes':[{'sni':'bob.example','backend_id':'pool'}]},
            {'id':'http','name':'HTTP channel','bind':'0.0.0.0:2080','mode':'l7-http','cert_file':'/root/PRIVATE_CERT','key_file':'/root/PRIVATE_KEY','routes':[{'headers':{'X-Customer':'alpha'},'backend_id':'pool'}]}]}
        self.owner.put('/api/cores/core',json=core).raise_for_status()
        put('nodes',{'id':'node','name':'Gateway','address':'192.0.2.10','port':9443,'certificate':'PRIVATE_CERTIFICATE',
                     'api_key':'PRIVATE_API_KEY','interval':5,'timeout':10,'enabled':False,'core_id':'core'})
        self.statuses['node']={'online':True,'version':'0.3.0','active':9999,'bytes_in':999999,'bytes_out':999999,
          'memory':987654,'sync_error':'PRIVATE_CERT_PATH_FROM_OTHER_CUSTOMER','targets':{}}
        self.policy={'allowed_sni':['alice.example','*.apps.example'],'allowed_alpn':['h1']}
        self.owner.put('/api/access/node/a',json={'user_id':self.alice['id'],'policy':self.policy}).raise_for_status()
        self.owner.put('/api/access/node/b',json={'user_id':self.bob['id'],'policy':{'allowed_sni':['bob.example']}}).raise_for_status()
        self.a=self.client(self.alice);self.b=self.client(self.bob)

    def tearDown(self):
        self.a.close();self.b.close()
        self.owner.__exit__(None,None,None)

    def client(self, user):
        client=TestClient(app);client.headers['X-Vexus-Request']='panel'
        client.post('/api/login',json={'username':user['username'],'password':user['password']}).raise_for_status()
        return client

    def payload(self, client, listener_id='a'):
        import copy
        state=client.get('/api/state').json()
        listener=next(l for c in state['cores'] for l in c['listeners'] if l['id']==listener_id)
        grant=next(g for g in state['access'] if g['listener_id']==listener_id)
        ids={r['backend_id'] for r in listener['routes']}
        return copy.deepcopy({'revision':grant['revision'],'routes':listener['routes'],'backends':[b for b in state['backends'] if b['id'] in ids]})

    def test_isolated_state_and_metrics_without_secrets_or_other_channels(self):
        from backend.main import find
        core=find('cores',find('nodes','node')['core_id'])
        for listener in core['listeners']:
            for route in listener['routes']:
                pool=find('backends',route['backend_id'])
                for target in pool['targets']:
                    key=pool['id']+'|'+target['id']+'|'+target['address']
                    self.statuses['node']['targets'][key]={'backend_id':pool['id'],'target_id':target['id'],'address':target['address'],
                        'healthy':True,'probed':True,'ping_ms':1,'active':10 if listener['id']=='a' else 777,'total':20,'bytes_in':50,'bytes_out':100}
        response=self.a.get('/api/state');response.raise_for_status();state=response.json()
        self.assertEqual(state['auth']['role'],'tenant')
        self.assertIsNone(state['system'])
        self.assertEqual([l['id'] for c in state['cores'] for l in c['listeners']],['a'])
        self.assertEqual(state['nodes'][0]['status']['active'],10)
        self.assertNotIn('port',state['nodes'][0]);self.assertNotIn('certificate',state['nodes'][0])
        self.assertNotIn('interval', state['nodes'][0])
        for sentinel in ['Gateway','Channel B','HTTP channel','bob.example','PRIVATE_API_KEY','PRIVATE_CERTIFICATE','PRIVATE_CERT_PATH','PRIVATE_POOL_NAME','secret:password','PRIVATE_KEY']:
            self.assertNotIn(sentinel,response.text)
        self.assertEqual(len(state['backends']),1)
        self.assertNotEqual(state['backends'][0]['id'],self.b.get('/api/state').json()['backends'][0]['id'])
        self.assertNotIn('memory',state['nodes'][0]['status'])

    def test_client_rates_exclude_other_channels(self):
        from backend.main import find
        core=find('cores',find('nodes','node')['core_id'])
        self.statuses['node'].update(rx_mbps=99999,tx_mbps=99999)
        for listener in core['listeners']:
            for route in listener['routes']:
                pool=find('backends',route['backend_id'])
                for target in pool['targets']:
                    key=pool['id']+'|'+target['id']+'|'+target['address']
                    self.statuses['node']['targets'][key]={'backend_id':pool['id'],'target_id':target['id'],'address':target['address'],
                      'rx_mbps':1.6 if listener['id']=='a' else 99999,'tx_mbps':3.2 if listener['id']=='a' else 99999}
        response=self.a.get('/api/state');response.raise_for_status();status=response.json()['nodes'][0]['status']
        self.assertEqual(status['rx_mbps'],1.6)
        self.assertEqual(status['tx_mbps'],3.2)
        self.assertEqual(status['channels']['a']['rx_mbps'],1.6)
        self.assertNotIn('99999',response.text)

    def test_channel_shaping_is_owner_only_scoped_and_version_gated(self):
        from backend.main import find, rate_group, accounts
        self.owner.put('/api/backends/private-shape',json={'name':'owner','targets':[{'id':'p','address':'1.1.1.1:443'}]}).raise_for_status()
        core=find('cores',find('nodes','node')['core_id'])
        core['listeners'][0]['routes'].append({'sni':'reserved.owner','backend_id':'private-shape'})
        self.owner.put('/api/cores/'+core['id'],json=core).raise_for_status()
        policy={**self.policy,'bandwidth_mbps':20}
        self.assertEqual(self.owner.put('/api/access/node/a',json={'user_id':self.alice['id'],'policy':policy}).status_code,422)
        self.statuses['node']['version']='0.4.0'
        self.owner.put('/api/access/node/a',json={'user_id':self.alice['id'],'policy':policy}).raise_for_status()
        cfg=compile_config(find('nodes','node'));group=rate_group(accounts.grant('node','a'))
        routes=next(l for l in cfg['listeners'] if l['id']=='a')['routes']
        self.assertEqual(cfg['traffic_limits'][group],20)
        self.assertEqual(routes[0]['rate_group'],group)
        self.assertNotIn('rate_group',routes[1])
        with self.assertRaises(ValueError):require_node_features(cfg,'0.3.0')
        require_node_features(cfg,'0.4.0')
        body=self.payload(self.a);body['bandwidth_mbps']=0
        self.assertEqual(self.a.put('/api/channel-routes/node/a',json=body).status_code,422)
        policy['bandwidth_mbps']=30
        self.owner.put('/api/access/node/a',json={'user_id':self.alice['id'],'policy':policy}).raise_for_status()
        self.assertEqual(rate_group(accounts.grant('node','a')),group)
        self.assertEqual(compile_config(find('nodes','node'))['traffic_limits'][group],30)

    def test_direct_api_calls_cannot_change_other_tenants_or_owner_settings(self):
        body=self.payload(self.a)
        for path in ['/api/nodes/node','/api/cores/core','/api/backends/pool','/api/node-routing/node','/api/users/test']:
            self.assertEqual(self.a.put(path,json={}).status_code,403,path)
        for path in ['/api/users','/api/access/node/a']:
            self.assertEqual(self.a.get(path).status_code,403,path)
        self.assertEqual(self.a.put('/api/channel-routes/node/b',json=body).status_code,404)
        self.assertEqual(self.a.delete('/api/users/'+self.bob['id']).status_code,403)
        self.assertEqual(self.a.post('/api/nodes/node/check').status_code,403)
        self.assertEqual(self.a.get('/api/statistics?node_id=hidden-node').status_code,404)
        body['listeners']=[]
        self.assertEqual(self.a.put('/api/channel-routes/node/a',json=body).status_code,422)

    def test_sni_policy_subset_and_atomic_save(self):
        body=self.payload(self.a)
        for name in ['*','','*.example','bad.example','alice.example, bad.example','alice.example.evil','*.apps.example.evil']:
            body['routes'][0]['sni']=name
            response=self.a.put('/api/channel-routes/node/a',json=body)
            self.assertEqual(response.status_code,422,(name,response.text))
        body['routes'][0]['sni']='api.apps.example, *.sub.apps.example'
        response=self.a.put('/api/channel-routes/node/a',json=body)
        self.assertEqual(response.status_code,200,response.text)
        self.assertEqual(self.b.get('/api/state').json()['cores'][0]['listeners'][0]['routes'][0]['sni'],'bob.example')
        self.assertEqual(self.a.put('/api/channel-routes/node/a',json=body).status_code,409)

    def test_owner_routes_on_same_port_are_hidden_and_preserved(self):
        from backend.main import find, sample_grants
        import copy
        private_pool={'id':'owner-secret','name':'OWNER_PRIVATE_POOL','targets':[{'id':'owner-target','address':'10.9.8.7:443'}]}
        self.owner.put('/api/backends/owner-secret',json=private_pool).raise_for_status()
        core=find('cores',find('nodes','node')['core_id'])
        listener=next(l for l in core['listeners'] if l['id']=='a')
        listener['routes'].insert(0,{'sni':'OWNER-PRIVATE.example','backend_id':'owner-secret'})
        self.owner.put('/api/cores/'+core['id'],json=core).raise_for_status()
        protected=copy.deepcopy(find('cores',core['id'])['listeners'][0]['routes'][0])
        private_snapshot=copy.deepcopy(find('backends','owner-secret'))
        self.statuses['node']['targets']['secret']={'backend_id':'owner-secret','target_id':'owner-target','address':'10.9.8.7:443','active':999999,'bytes_in':999999,'total':999999}
        visible=self.a.get('/api/state');visible.raise_for_status()
        for secret in ['owner-private.example','owner-secret','OWNER_PRIVATE_POOL','10.9.8.7','999999']:
            self.assertNotIn(secret,visible.text)
        sample_grants(find('nodes','node'))
        self.assertNotIn('999999',self.a.get('/api/statistics').text)
        malicious=self.payload(self.a);malicious['backends'][0]['id']='owner-secret';malicious['routes'][0]['backend_id']='owner-secret'
        self.assertEqual(self.a.put('/api/channel-routes/node/a',json=malicious).status_code,422)
        body=self.payload(self.a);body['routes'][0]['sni']='client.apps.example'
        self.a.put('/api/channel-routes/node/a',json=body).raise_for_status()
        actual=find('cores',core['id'])['listeners'][0]['routes']
        self.assertEqual(actual[0],protected)
        self.assertEqual(find('backends','owner-secret'),private_snapshot)
        body=self.payload(self.a);body['routes']=[];body['backends']=[]
        self.a.put('/api/channel-routes/node/a',json=body).raise_for_status()
        self.assertEqual(find('cores',core['id'])['listeners'][0]['routes'],[protected])
        state=self.a.get('/api/state').json()
        self.assertEqual(state['cores'][0]['listeners'][0]['routes'],[])
        self.assertEqual(state['backends'],[])
        self.assertEqual(state['nodes'][0]['status']['active'],0)
        new={'id':'first-client-target','name':'new','targets':[{'id':'target','address':'1.1.1.1:443'}]}
        body=self.payload(self.a);body.update(routes=[{'sni':'alice.example','backend_id':new['id']}],backends=[new])
        self.a.put('/api/channel-routes/node/a',json=body).raise_for_status()
        self.assertEqual(find('cores',core['id'])['listeners'][0]['routes'][0],protected)

    def test_grant_with_only_owner_rules_starts_with_empty_client_routes(self):
        from backend.main import find
        core=find('cores',find('nodes','node')['core_id'])
        listener=next(l for l in core['listeners'] if l['id']=='a')
        listener['routes'][0]['sni']='admin-only.example'
        self.owner.put('/api/cores/'+core['id'],json=core).raise_for_status()
        before=find('cores',core['id'])
        self.owner.put('/api/access/node/a',json={'user_id':self.alice['id'],'policy':self.policy}).raise_for_status()
        self.assertEqual(find('cores',core['id']),before)
        state=self.a.get('/api/state').json()
        self.assertEqual(state['cores'][0]['listeners'][0]['routes'],[])
        self.assertEqual(state['backends'],[])
        self.assertNotIn('admin-only.example',str(state))

    def test_route_visibility_migration_discards_mixed_history_once(self):
        from backend.main import migrate_route_visibility, accounts, all_objects
        before=all_objects('cores')
        grant=accounts.grant('node','a')
        DB.execute('DELETE FROM schema_migrations WHERE name=?',('route-visibility-v1',))
        DB.execute('INSERT INTO tenant_samples(ts,user_id,node_id,listener_id,generation,body) VALUES(?,?,?,?,?,?)',
          (1,self.alice['id'],'node','a',grant['generation'],'{"active":999999}'))
        DB.commit()
        migrate_route_visibility()
        refreshed=accounts.grant('node','a')
        self.assertNotEqual(refreshed['generation'],grant['generation'])
        self.assertEqual(DB.execute('SELECT count(*) FROM tenant_samples WHERE generation=?',(grant['generation'],)).fetchone()[0],0)
        migrate_route_visibility()
        self.assertEqual(accounts.grant('node','a'),refreshed)
        self.assertEqual(all_objects('cores'),before)

    def test_l7_policy_and_metrics_apply_only_to_client_routes(self):
        from backend.main import find
        self.owner.put('/api/backends/private-http',json={'name':'PRIVATE_HTTP','targets':[{'id':'private','address':'10.0.0.7:8080'}]}).raise_for_status()
        core=find('cores',find('nodes','node')['core_id'])
        listener=next(l for l in core['listeners'] if l['id']=='http')
        listener['routes'][0]['sni']='client.example'
        listener['routes'].append({'sni':'owner.example','headers':{'X-Private':'secret'},'backend_id':'private-http','alpn':'h1'})
        self.owner.put('/api/cores/'+core['id'],json=core).raise_for_status()
        policy={'allowed_sni':['client.example'],'headers':[{'name':'X-Customer','values':['alpha']}],'allowed_alpn':['h2']}
        self.owner.put('/api/access/node/http',json={'user_id':self.alice['id'],'policy':policy}).raise_for_status()
        state=self.a.get('/api/state')
        self.assertNotIn('owner.example',state.text);self.assertNotIn('X-Private',state.text)
        config=compile_config(find('nodes','node'))
        http=next(l for l in config['listeners'] if l['id']=='http')
        self.assertEqual(http['routes'][0]['allowed_alpn'],['h2'])
        self.assertNotIn('allowed_alpn',http['routes'][1]);self.assertEqual(http['routes'][1]['alpn'],'h1')
        self.a.put('/api/channel-routes/node/http',json=self.payload(self.a,'http')).raise_for_status()
        self.assertEqual(find('cores',core['id'])['listeners'][2]['routes'][1]['backend_id'],'private-http')

    def test_headers_alpn_tls_and_target_policy_cannot_be_bypassed(self):
        policy={'allowed_sni':[],'allow_no_sni':True,'require_header':True,'headers':[{'name':'X-Customer','values':['alpha']}],
                'allowed_alpn':['h1'],'allowed_schemes':['https'],'allow_private_targets':False}
        from backend.main import find
        core=find('cores',find('nodes','node')['core_id'])
        listener=next(l for l in core['listeners'] if l['id']=='http')
        listener['routes'][0]['scheme']='https'
        self.owner.put('/api/cores/'+core['id'],json=core).raise_for_status()
        self.owner.put('/api/access/node/http',json={'user_id':self.alice['id'],'policy':policy}).raise_for_status()
        baseline=self.payload(self.a,'http')
        import copy
        mutations=[('headers',{}),('headers',{'X-Customer':'beta'}),('headers',{'Referer':'alpha'}),
                   ('headers',{'X-Customer':'alpha','x-customer':'alpha'}),('headers',{'X-Customer':''}),
                   ('alpn','h2'),('tls_verify',False),('scheme','http'),('sni','*')]
        for field,value in mutations:
            body=copy.deepcopy(baseline);body['routes'][0][field]=value
            self.assertEqual(self.a.put('/api/channel-routes/node/http',json=body).status_code,422,(field,value))
        for address in ['127.0.0.1:8080','169.254.169.254:80','internal.example:80','224.0.0.1:80']:
            body=copy.deepcopy(baseline);body['backends'][0]['targets'][0]['address']=address
            self.assertEqual(self.a.put('/api/channel-routes/node/http',json=body).status_code,422,address)
        body=copy.deepcopy(baseline);body['backends'][0]['targets'][0]['load_url']='http://127.0.0.1/private'
        self.assertEqual(self.a.put('/api/channel-routes/node/http',json=body).status_code,422)
        baseline['routes'][0]['alpn']='auto'
        self.assertEqual(self.a.put('/api/channel-routes/node/http',json=baseline).status_code,200)
        self.assertEqual(self.payload(self.a,'http')['routes'][0]['alpn'],'h1')
        config=compile_config(find('nodes','node'))
        with self.assertRaises(ValueError):require_node_features(config,'0.2.1')
        require_node_features(config,'0.3.0')

    def test_reset_disable_delete_and_reassignment_revoke_access(self):
        reset=self.owner.post('/api/users/'+self.alice['id']+'/reset-password').json()
        self.assertEqual(self.a.get('/api/state').status_code,401)
        refreshed=self.client(reset)
        self.owner.put('/api/users/'+self.alice['id'],json={'enabled':False}).raise_for_status()
        self.assertEqual(refreshed.get('/api/state').status_code,401);refreshed.close()
        self.owner.put('/api/users/'+self.alice['id'],json={'enabled':True}).raise_for_status()
        refreshed=self.client(reset)
        self.owner.put('/api/access/node/a',json={'user_id':self.bob['id'],'policy':self.policy}).raise_for_status()
        self.assertEqual(refreshed.get('/api/state').json()['nodes'],[])
        self.assertEqual(self.owner.delete('/api/users/'+self.alice['id']).status_code,200)
        self.assertEqual(refreshed.get('/api/state').status_code,401);refreshed.close()
        users=self.owner.get('/api/users').text
        self.assertNotIn('password_hash',users);self.assertNotIn('salt',users);self.assertNotIn(reset['password'],users)

    def test_statistics_are_scoped_to_grant_generation(self):
        from backend.main import accounts
        own=accounts.grant('node','a');other=accounts.grant('node','b')
        import time,json
        with DB_LOCK,DB:
            for grant,total in [(own,10),(other,9999)]:
                DB.execute('INSERT INTO tenant_samples(ts,user_id,node_id,listener_id,generation,body) VALUES(?,?,?,?,?,?)',
                    (time.time(),grant['user_id'],'node',grant['listener_id'],grant['generation'],json.dumps({'online':True,'total':total})))
        rows=self.a.get('/api/statistics').json()
        self.assertEqual([s['total'] for s in rows],[10])
        self.owner.put('/api/access/node/a',json={'user_id':self.bob['id'],'policy':self.policy}).raise_for_status()
        self.assertEqual(self.a.get('/api/statistics').json(),[])
        self.assertEqual([s['total'] for s in self.b.get('/api/statistics').json()],[9999])

    def test_parallel_requests_keep_principals_separate(self):
        from concurrent.futures import ThreadPoolExecutor
        def read(index):
            client=self.a if index%2==0 else self.b
            result=client.get('/api/state');self.assertEqual(result.status_code,200)
            names=[l['id'] for c in result.json()['cores'] for l in c['listeners']]
            return names
        with ThreadPoolExecutor(max_workers=4) as executor:
            values=list(executor.map(read,range(16)))
        self.assertEqual(values,[['a'] if i%2==0 else ['b'] for i in range(16)])

    def test_owner_cannot_accidentally_share_delegated_port(self):
        from backend.main import find
        import copy
        core=find('cores',find('nodes','node')['core_id'])
        originals=[find('backends',identity) for identity in {r['backend_id'] for l in core['listeners'] for r in l['routes']}]
        listeners=copy.deepcopy(core['listeners'])
        duplicate=copy.deepcopy(listeners[0]);duplicate['id']='same-input';listeners.append(duplicate)
        response=self.owner.put('/api/node-routing/node',json={'original_core':core,'original_backends':originals,'listeners':listeners,'backends':originals})
        self.assertEqual(response.status_code,422,response.text)
        self.assertEqual(find('cores',core['id']),core)

    def test_request_body_limits_and_login_session_bound(self):
        oversized=self.owner.post('/api/login',content=b'{"password":"'+b'x'*17000+b'"}',headers={'Content-Type':'application/json'})
        self.assertEqual(oversized.status_code,413)
        from backend.main import SESSIONS
        for _ in range(12):
            self.a.post('/api/login',json={'username':self.alice['username'],'password':self.alice['password']}).raise_for_status()
        self.assertLessEqual(sum(s['principal']['id']==self.alice['id'] for s in SESSIONS.values()),10)


if __name__ == '__main__':
    unittest.main()
