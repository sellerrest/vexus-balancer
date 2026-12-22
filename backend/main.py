import asyncio
import contextlib
import hashlib
import hmac
import ipaddress
import json
import os
import re
from pathlib import Path
import secrets
import sqlite3
import ssl
import time
import threading
import functools
from contextlib import asynccontextmanager

import httpx
import psutil
from cryptography import x509
from cryptography.hazmat.primitives import serialization
from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, model_validator
from .access import Accounts, ChannelPolicy, PRINCIPAL, current, owner_only, validate_routes, route_in_scope, permitted_pattern, dns_pattern

ROOT = Path(__file__).resolve().parents[1]
DATA = Path(os.getenv('VEXUS_DATA_DIR', str(ROOT / 'data')))
DATA.mkdir(parents=True, exist_ok=True)
DB = sqlite3.connect(DATA / 'panel.db', check_same_thread=False)
DB.execute('PRAGMA journal_mode=WAL')
DB.executescript('''CREATE TABLE IF NOT EXISTS objects(kind TEXT, id TEXT, body TEXT, PRIMARY KEY(kind,id));
CREATE TABLE IF NOT EXISTS samples(id INTEGER PRIMARY KEY, ts REAL, node_id TEXT, body TEXT);
CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, ts REAL, text TEXT, level TEXT);
CREATE INDEX IF NOT EXISTS samples_ts ON samples(ts);
CREATE INDEX IF NOT EXISTS samples_node_ts ON samples(node_id, ts);''')
DB.commit()
PASSWORD_FILE = DATA / 'admin-password.txt'
if not PASSWORD_FILE.exists():
    PASSWORD_FILE.write_text(secrets.token_urlsafe(18), encoding='utf-8')
PASSWORD = os.getenv('VEXUS_PASSWORD') or PASSWORD_FILE.read_text().strip()
SALT = secrets.token_bytes(32)
PASSWORD_HASH = hashlib.scrypt(PASSWORD.encode(), salt=SALT, n=16384, r=8, p=1)
PASSWORD_WORKERS = threading.BoundedSemaphore(4)
REVISION_KEY = secrets.token_bytes(32)
SESSIONS = {}
LOGIN_FAILURES = {}
START = time.time()
DB_LOCK = threading.RLock()
accounts = Accounts(DB, DB_LOCK)
LOOP = None
statuses = {}
sync_locks = {}
wake = asyncio.Event()


def locked(fn):
    @functools.wraps(fn)
    def wrapped(*args, **kwargs):
        with DB_LOCK:
            return fn(*args, **kwargs)
    return wrapped


@locked
def all_objects(kind):
    return [json.loads(row[0]) for row in DB.execute('SELECT body FROM objects WHERE kind=? ORDER BY rowid', (kind,))]


@locked
def find(kind, identity):
    row = DB.execute('SELECT body FROM objects WHERE kind=? AND id=?', (kind, identity)).fetchone()
    if not row:
        raise HTTPException(404, 'Объект не найден')
    return json.loads(row[0])


@locked
def put(kind, obj):
    DB.execute('INSERT INTO objects VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body', (kind, obj['id'], json.dumps(obj)))
    DB.commit()


@locked
def event(text, level='info'):
    DB.execute('INSERT INTO events(ts,text,level) VALUES(?,?,?)', (time.time(), text, level))
    DB.execute('DELETE FROM events WHERE id < (SELECT COALESCE(MAX(id),0)-1000 FROM events)')
    DB.commit()


class Target(BaseModel):
    id: str = Field(default_factory=lambda: secrets.token_hex(8))
    address: str
    weight: int = Field(default=1, ge=1, le=10000)
    enabled: bool = True
    load_url: str = ''
    proxy_protocol: str = 'none'

    @model_validator(mode='after')
    def valid(self):
        if self.proxy_protocol not in ['none', 'v1', 'v2']:
            raise ValueError('PROXY protocol: none, v1 или v2')
        try:
            host, port = self.address.rsplit(':', 1)
            if not host or not 1 <= int(port) <= 65535:
                raise ValueError()
        except ValueError:
            raise ValueError('Укажите адрес в формате host:port или [IPv6]:port')
        if self.load_url and not self.load_url.startswith(('http://', 'https://')):
            raise ValueError('Метрика нагрузки должна иметь HTTP(S) URL')
        return self


class Backend(BaseModel):
    id: str = Field(default_factory=lambda: secrets.token_hex(8))
    name: str = Field(min_length=1, max_length=100)
    algorithm: str = 'round-robin'
    hash_ttl: int = Field(default=3600, ge=1, le=2592000)
    targets: list[Target] = Field(min_length=1)

    @model_validator(mode='after')
    def valid(self):
        if self.algorithm not in ['round-robin', 'ip-hash', 'least-con', 'least-load', 'least-ping', 'first-alive']:
            raise ValueError('Неизвестный алгоритм')
        if len({t.id for t in self.targets}) != len(self.targets):
            raise ValueError('ID исходящих должны быть уникальны')
        return self


class Route(BaseModel):
    sni: str = ''
    path: str = ''
    headers: dict[str, str] = Field(default_factory=dict)
    backend_id: str
    scheme: str = 'http'
    alpn: str = 'auto'
    tls_verify: bool = True
    tls_server_name: str = ''

    @model_validator(mode='after')
    def valid(self):
        names = [name.lower().rstrip('.') for name in re.split(r'[\s,;]+', self.sni.strip()) if name]
        if any('/' in name or ':' in name or ('*' in name and name != '*' and not (name.startswith('*.') and name.count('*') == 1)) for name in names):
            raise ValueError('SNI: укажите домены без схемы и порта; допустим *.example.com')
        self.sni = ', '.join(dict.fromkeys(names))
        if self.scheme not in ['http', 'https']:
            raise ValueError('Протокол backend должен быть HTTP или HTTPS')
        if self.alpn not in ['auto', 'h1', 'h2']:
            raise ValueError('ALPN backend: auto, h1 или h2')
        self.tls_server_name = self.tls_server_name.strip()
        invalid_name = any(c in self.tls_server_name for c in ['/', '*', ' ', '\n', '\r'])
        if ':' in self.tls_server_name:
            try:
                ipaddress.ip_address(self.tls_server_name)
            except ValueError:
                invalid_name = True
        if invalid_name:
            raise ValueError('TLS SNI backend должен быть именем сервера без схемы и порта')
        return self


class Listener(BaseModel):
    id: str = Field(default_factory=lambda: secrets.token_hex(8))
    name: str = Field(min_length=1, max_length=100)
    bind: str = '0.0.0.0:1060'
    mode: str = 'l4-port'
    protocol: str = 'tcp'
    tls: bool = False
    alpn: list[str] = Field(default_factory=lambda: ['http/1.1'])
    cert_location: str = 'node'
    cert_file: str = ''
    key_file: str = ''
    routes: list[Route] = Field(min_length=1)

    @model_validator(mode='after')
    def valid(self):
        self.cert_file = self.cert_file.strip()
        self.key_file = self.key_file.strip()
        if not self.alpn or any(p not in ['http/1.1', 'h2'] for p in self.alpn) or len(set(self.alpn)) != len(self.alpn):
            raise ValueError('ALPN слушателя: h1 (http/1.1), h2 или оба протокола')
        self.alpn = [p for p in ['h2', 'http/1.1'] if p in self.alpn]
        Target(address=self.bind)
        if self.mode not in ['l4-port', 'l4-sni', 'l7-http'] or self.protocol not in ['tcp', 'udp']:
            raise ValueError('Неизвестный режим или протокол')
        if self.protocol == 'udp' and self.mode != 'l4-port':
            raise ValueError('UDP поддерживается в L4 Port; SNI принадлежит TLS поверх TCP')
        if self.tls and self.mode != 'l7-http':
            raise ValueError('Терминация TLS доступна в L7 HTTP')
        if self.cert_location not in ['node', 'panel']:
            raise ValueError('Неизвестное расположение сертификата')
        if self.tls and (not self.cert_file or not self.key_file):
            raise ValueError('Укажите пути сертификата и приватного ключа')
        if self.mode == 'l4-port' and len(self.routes) != 1:
            raise ValueError('Для L4 Port требуется ровно один backend')
        if self.mode != 'l7-http' and any(r.path or r.headers or r.scheme != 'http' or r.alpn != 'auto' or r.tls_server_name or not r.tls_verify for r in self.routes):
            raise ValueError('HTTP-условия доступны только в L7')
        return self


class Core(BaseModel):
    id: str = Field(default_factory=lambda: secrets.token_hex(8))
    name: str = Field(min_length=1, max_length=100)
    listeners: list[Listener] = Field(default_factory=list)


class Node(BaseModel):
    id: str = Field(default_factory=lambda: secrets.token_hex(8))
    name: str = Field(min_length=1, max_length=100)
    address: str
    port: int = Field(default=9443, ge=1, le=65535)
    api_key: str = Field(min_length=16)
    certificate: str
    core_id: str = ''
    interval: int = Field(default=5, ge=1, le=3600)
    timeout: int = Field(default=10, ge=1, le=120)
    enabled: bool = True

    @model_validator(mode='after')
    def valid(self):
        ip = ipaddress.ip_address(self.address)
        cert = x509.load_pem_x509_certificate(self.certificate.encode())
        if ip not in cert.extensions.get_extension_for_class(x509.SubjectAlternativeName).value.get_values_for_type(x509.IPAddress):
            raise ValueError('IP узла отсутствует в SAN сертификата')
        if self.core_id:
            find('cores', self.core_id)
        return self


@locked
def compile_config(node):
    core = Core(**find('cores', node['core_id'])).model_dump() if node['core_id'] else {'listeners': []}
    grants = {g['listener_id']: g for g in accounts.grants(node_id=node.get('id'))} if node.get('id') else {}
    policies = {identity: ChannelPolicy(**g['policy']) for identity, g in grants.items()}
    limits = {rate_group(g): policies[identity].bandwidth_mbps for identity, g in grants.items()}
    listeners = []
    for raw in core['listeners']:
        item = dict(raw)
        if item['id'] in policies and item['mode'] == 'l7-http':
            policy = policies[item['id']]
            item['routes'] = [dict(r, allowed_alpn=policy.allowed_alpn,
                alpn=policy.allowed_alpn[0] if r['alpn'] == 'auto' and len(policy.allowed_alpn) == 1 else r['alpn'])
                if route_in_scope(Route(**r), item['mode'], policy) else r for r in item['routes']]
        if item['id'] in grants:
            policy = policies[item['id']]
            group = rate_group(grants[item['id']])
            item['routes'] = [dict(r, rate_group=group) if route_in_scope(Route(**r), item['mode'], policy) else r for r in item['routes']]
        # Also normalize configurations saved before input normalization existed.
        item['cert_file'] = item['cert_file'].strip()
        item['key_file'] = item['key_file'].strip()
        if item['tls'] and item['cert_location'] == 'panel':
            try:
                cert_data = Path(item['cert_file']).read_text()
                key_data = Path(item['key_file']).read_text()
                cert = x509.load_pem_x509_certificate(cert_data.encode())
                key = serialization.load_pem_private_key(key_data.encode(), password=None)
                fmt = serialization.PublicFormat.SubjectPublicKeyInfo
                if key.public_key().public_bytes(serialization.Encoding.DER, fmt) != cert.public_key().public_bytes(serialization.Encoding.DER, fmt):
                    raise ValueError('Ключ не соответствует сертификату')
                item.update(cert_pem=cert_data, key_pem=key_data)
            except Exception as exc:
                raise ValueError(f'Не удалось загрузить сертификат на панели: {exc}') from exc
        listeners.append(item)
    used = {r['backend_id'] for l in listeners for r in l['routes']}
    return {'listeners': listeners, 'backends': [b for b in all_objects('backends') if b['id'] in used], 'traffic_limits': limits}


def require_node_features(config, version):
    required = any(l['mode'] == 'l7-http' and ((l['tls'] and 'h2' in l['alpn']) or
                   any(r['scheme'] == 'https' or r['alpn'] != 'auto' for r in l['routes'])) for l in config['listeners'])
    match = re.match(r'^v?(\d+)\.(\d+)\.(\d+)', version)
    parsed = tuple(map(int, match.groups())) if match else (0, 0, 0)
    if parsed < (0, 4, 0) and any(value > 0 for value in config.get('traffic_limits', {}).values()):
        raise ValueError('Для ограничения скорости обновите ноду до v0.4.0')
    if parsed < (0, 3, 0) and any(r.get('allowed_alpn') for l in config['listeners'] for r in l['routes']):
        raise ValueError('Для политики ALPN клиентских каналов обновите ноду до v0.3.0')
    if required and parsed < (0, 1, 2):
        raise ValueError('Обновите ноду до v0.1.2 или новее: выбран HTTPS backend или ALPN h1/h2')
    if parsed < (0, 2, 0) and (any(b['algorithm'] == 'first-alive' or any(t.get('proxy_protocol', 'none') != 'none' for t in b['targets']) for b in config.get('backends', [])) or
            any(len(re.split(r'[\s,;]+', r.get('sni', '').strip())) > 1 for l in config['listeners'] for r in l['routes'])):
        raise ValueError('Обновите ноду до v0.2.0: несколько SNI, PROXY protocol или алгоритм «Первая доступная»')


async def sync_node(node, force=False):
    lock = sync_locks.setdefault(node['id'], asyncio.Lock())
    async with lock:
        started = time.monotonic()
        previous = statuses.get(node['id'], {})
        status = {'online': False, 'checked_at': time.time(), 'error': '', 'sync_error': ''}
        try:
            ctx = ssl.create_default_context(cadata=node['certificate'])
            host = f"[{node['address']}]" if ':' in node['address'] else node['address']
            async with httpx.AsyncClient(base_url=f"https://{host}:{node['port']}", verify=ctx,
                                         headers={'Authorization': 'Bearer ' + node['api_key']}, timeout=node['timeout'], trust_env=False) as client:
                result = await client.get('/v1/status')
                result.raise_for_status()
                status.update(result.json(), online=True)
                add_rates(status, previous, time.monotonic())
                try:
                    config = compile_config(node)
                    require_node_features(config, status.get('version', '0.0.0'))
                    revision = hashlib.sha256(json.dumps(config, sort_keys=True).encode()).hexdigest()
                    status['desired_revision'] = revision
                    if force or status.get('revision') != revision or status.get('version') != previous.get('version'):
                        response = await client.put('/v1/config', json={**config, 'revision': revision})
                        if response.status_code != 200:
                            raise ValueError(response.text)
                        status['revision'] = revision
                        event(f"Конфигурация применена: {node['name']}")
                except Exception as exc:
                    status['sync_error'] = str(exc)[:1500]
        except Exception as exc:
            status['error'] = str(exc)[:1500]
        status['latency_ms'] = round((time.monotonic() - started) * 1000, 1)
        statuses[node['id']] = status
        if status['online'] != previous.get('online'):
            event(f"Узел {node['name']}: {'подключён' if status['online'] else 'недоступен'}", 'info' if status['online'] else 'error')
        with DB_LOCK:
            history = {k: status[k] for k in ['online', 'bytes_in', 'bytes_out', 'active', 'total', 'latency_ms'] if k in status}
            sample_grants(node)
            DB.execute('INSERT INTO samples(ts,node_id,body) VALUES(?,?,?)', (time.time(), node['id'], json.dumps(history)))
            DB.execute('DELETE FROM samples WHERE ts < ?', (time.time() - 86400 * 7,))
            DB.commit()
        return status


async def poll():
    while True:
        wake.clear()
        now = time.time()
        due = [n for n in all_objects('nodes') if n['enabled'] and now - statuses.get(n['id'], {}).get('checked_at', 0) >= n['interval']]
        await asyncio.gather(*(sync_node(n) for n in due), return_exceptions=True)
        try:
            await asyncio.wait_for(wake.wait(), timeout=1)
        except asyncio.TimeoutError:
            pass


@asynccontextmanager
async def lifespan(app):
    global LOOP, wake
    LOOP = asyncio.get_running_loop()
    wake = asyncio.Event()
    sync_locks.clear()
    migrate_channel_pools()
    migrate_route_visibility()
    task = asyncio.create_task(poll())
    yield
    task.cancel()
    with contextlib.suppress(asyncio.CancelledError):
        await task
    LOOP = None


app = FastAPI(title='Vexus Balancer', version='0.4.0', lifespan=lifespan)


class RequestBodyLimit:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope['type'] != 'http' or not scope.get('path', '').startswith('/api/'):
            return await self.app(scope, receive, send)
        limit = 16 * 1024 if scope['path'] == '/api/login' else 4 * 1024 * 1024
        size = 0
        async def bounded_receive():
            nonlocal size
            message = await receive()
            if message['type'] == 'http.request':
                size += len(message.get('body', b''))
                if size > limit:
                    raise HTTPException(413, 'Слишком большой запрос')
            return message
        return await self.app(scope, bounded_receive, send)


app.add_middleware(RequestBodyLimit)


def authenticate_credentials(username, password):
    with PASSWORD_WORKERS:
        if username == 'admin':
            digest = hashlib.scrypt(password.encode(), salt=SALT, n=16384, r=8, p=1)
            return {'id': 'owner', 'username': 'admin', 'role': 'owner'} if secrets.compare_digest(digest, PASSWORD_HASH) else None
        return accounts.authenticate(username, password)


@app.middleware('http')
async def auth(request: Request, call_next):
    principal = None
    if request.url.path.startswith('/api/') and request.url.path not in ['/api/login', '/api/health']:
        session = SESSIONS.get(request.cookies.get('vexus_session', ''))
        if not session or session['expires'] < time.time():
            return Response('{"detail":"Требуется вход"}', status_code=401, media_type='application/json')
        try:
            principal = session['principal'] if session['principal']['role'] == 'owner' else accounts.principal(session['principal']['id'], session['principal']['version'])
        except HTTPException:
            return Response('{"detail":"Требуется вход"}', status_code=401, media_type='application/json')
        if principal['role'] != 'owner':
            permitted = (request.method == 'GET' and request.url.path in ['/api/state', '/api/statistics', '/api/me']) or (request.method == 'POST' and request.url.path == '/api/logout') or (request.method == 'PUT' and re.fullmatch(r'/api/channel-routes/[^/]+/[^/]+', request.url.path))
            if not permitted:
                return Response('{"detail":"Доступно только владельцу"}', status_code=403, media_type='application/json')
        if request.method not in ('GET', 'HEAD', 'OPTIONS') and request.headers.get('x-vexus-request') != 'panel':
            return Response(status_code=403)
    context = PRINCIPAL.set(principal)
    try:
        response = await call_next(request)
    finally:
        PRINCIPAL.reset(context)
    response.headers['X-Content-Type-Options'] = 'nosniff'
    response.headers['Referrer-Policy'] = 'same-origin'
    if request.url.path.startswith('/api/'):
        response.headers['Cache-Control'] = 'no-store'
    return response


@app.get('/api/health')
def health():
    return {'ok': True}


@app.post('/api/login')
async def login(request: Request, response: Response):
    peer = request.client.host
    failures = [t for t in LOGIN_FAILURES.get(peer, []) if t > time.time() - 300]
    if len(failures) >= 10:
        raise HTTPException(429, 'Слишком много попыток. Подождите 5 минут')
    body = await request.json()
    candidate = str(body.get('password', ''))[:1024]
    username = str(body.get('username', '')).strip().lower()
    principal = await asyncio.to_thread(authenticate_credentials, username, candidate)
    if not principal:
        LOGIN_FAILURES[peer] = [t for t in LOGIN_FAILURES.get(peer, []) if t > time.time()-300] + [time.time()]
        raise HTTPException(401, 'Неверный логин или пароль')
    token = secrets.token_urlsafe(32)
    for expired in [k for k, v in SESSIONS.items() if v['expires'] < time.time()]:
        SESSIONS.pop(expired, None)
    existing = [k for k, v in SESSIONS.items() if v['principal']['id'] == principal['id']]
    for old in existing[:-9] if len(existing) >= 10 else []:
        SESSIONS.pop(old, None)
    SESSIONS[token] = {'expires': time.time() + 86400, 'principal': principal}
    response.set_cookie('vexus_session', token, httponly=True, samesite='strict', secure=request.url.scheme == 'https', max_age=86400)
    return {k: v for k, v in principal.items() if k != 'version'}


@app.get('/api/me')
def me():
    return {k: v for k, v in current().items() if k != 'version'}


@app.post('/api/logout')
def logout(request: Request, response: Response):
    SESSIONS.pop(request.cookies.get('vexus_session', ''), None)
    response.delete_cookie('vexus_session')
    return {'ok': True}


@app.get('/api/state')
@locked
def state():
    principal = current()
    if principal['role'] != 'owner':
        accounts.principal(principal['id'], principal['version'])
        return tenant_state(principal)
    nodes = []
    for n in all_objects('nodes'):
        n['api_key'] = ''
        n['status'] = {k: v for k, v in statuses.get(n['id'], {}).items() if not k.startswith('_')}
        if n.get('core_id'):
            n['status']['channels'] = channel_rates(n, Core(**find('cores', n['core_id'])))
        nodes.append(n)
    disk = psutil.disk_usage(str(ROOT))
    mem = psutil.virtual_memory()
    return {'auth': me(), 'access': [], 'nodes': nodes, 'cores': [Core(**c).model_dump() for c in all_objects('cores')], 'backends': all_objects('backends'),
            'system': {'cpu': psutil.cpu_percent(), 'cores': psutil.cpu_count(), 'ram_used': mem.used, 'ram_total': mem.total,
                       'disk_used': disk.used, 'disk_total': disk.total, 'uptime': time.time() - START},
            'events': [dict(id=r[0], ts=r[1], text=r[2], level=r[3]) for r in DB.execute('SELECT * FROM events ORDER BY id DESC LIMIT 30')]}


@app.get('/api/statistics')
@locked
def statistics(node_id: str = '', hours: int = 1):
    hours = min(max(hours, 1), 168)
    bucket = max(1, hours * 3600 // 300)
    if current()['role'] != 'owner':
        return tenant_statistics(current(), node_id, hours, bucket)
    rows = DB.execute('''SELECT ts,node_id,body FROM samples WHERE id IN
        (SELECT MAX(id) FROM samples WHERE ts>? AND (?='' OR node_id=?)
         GROUP BY node_id, CAST(ts / ? AS INTEGER)) ORDER BY ts''',
        (time.time() - hours * 3600, node_id, node_id, bucket)).fetchall()
    return [{'ts': r[0], 'node_id': r[1], **{k: v for k, v in json.loads(r[2]).items() if k in ['online', 'bytes_in', 'bytes_out', 'active', 'total', 'latency_ms']}} for r in rows]


def changed():
    for s in list(statuses.values()):
        s['checked_at'] = 0
    if LOOP:
        LOOP.call_soon_threadsafe(wake.set)


@app.put('/api/backends/{identity}')
@locked
def save_backend(identity: str, item: Backend):
    item.id = identity
    validate_proxy_usage([Core(**c) for c in all_objects('cores')], {identity: item})
    put('backends', item.model_dump())
    changed()
    return item


@app.put('/api/cores/{identity}')
@locked
def save_core(identity: str, item: Core):
    item.id = identity
    for l in item.listeners:
        for r in l.routes:
            find('backends', r.backend_id)
    validate_proxy_usage([item], {b['id']: Backend(**b) for b in all_objects('backends')})
    validate_bindings(item)
    put('cores', item.model_dump())
    changed()
    return item


def validate_bindings(item):
    if len({l.id for l in item.listeners}) != len(item.listeners):
        raise HTTPException(422, 'ID каналов должны быть уникальны')
    # Bind validation mirrors the node's grouping rules; node performs final socket/TLS checks.
    groups = {}
    for l in item.listeners:
        signature = (l.mode, l.tls)
        key = (l.bind, l.protocol)
        if key in groups and (groups[key] != signature or l.mode == 'l4-port'):
            raise HTTPException(422, 'На одном адресе и порту совместимы только правила одного режима SNI или L7')
        groups[key] = signature


def validate_proxy_usage(cores, backends):
    for core in cores:
        for listener in core.listeners:
            for route in listener.routes:
                backend = backends.get(route.backend_id)
                if backend and any(t.proxy_protocol != 'none' for t in backend.targets) and (listener.protocol != 'tcp' or listener.mode == 'l7-http'):
                    raise HTTPException(422, 'PROXY protocol доступен только для L4 TCP и L4 TCP SNI')


class DomainRulesUpdate(BaseModel):
    original_core: Core
    original_backends: list[Backend]
    routes: list[Route] = Field(min_length=1)
    backends: list[Backend]


@app.put('/api/domain-rules/{core_id}/{listener_id}')
@locked
def save_domain_rules(core_id: str, listener_id: str, item: DomainRulesUpdate):
    # Validate everything before starting a single transaction. Pollers cannot see
    # half of a rule update, and another editor cannot silently overwrite it.
    current = Core(**find('cores', core_id))
    if current != item.original_core:
        raise HTTPException(409, 'Ядро изменилось. Закройте редактор и откройте его заново.')
    listener = next((l for l in current.listeners if l.id == listener_id), None)
    if listener is None:
        raise HTTPException(404, 'Слушатель удалён')
    originals = {b.id: b for b in item.original_backends}
    referenced = {r.backend_id for r in listener.routes}
    if set(originals) != referenced:
        raise HTTPException(422, 'Передайте исходные backend-пулы всех правил слушателя')
    for identity, original in originals.items():
        if Backend(**find('backends', identity)) != original:
            raise HTTPException(409, 'Backend изменился. Откройте редактор заново.')
    updates = {b.id: b for b in item.backends}
    if len(updates) != len(item.backends):
        raise HTTPException(422, 'Повторяющийся ID backend')
    existing = {b['id'] for b in all_objects('backends')}
    for identity in updates:
        if identity in existing and identity not in originals:
            raise HTTPException(409, 'Этот ID backend уже занят')
    if set(updates) != {r.backend_id for r in item.routes}:
        raise HTTPException(422, 'Backend-пулы должны соответствовать маршрутам')
    try:
        replacement = Listener(**{**listener.model_dump(), 'routes': [r.model_dump() for r in item.routes]})
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    current.listeners = [replacement if l.id == listener_id else l for l in current.listeners]
    validate_proxy_usage([current] + [Core(**c) for c in all_objects('cores') if c['id'] != current.id], updates)
    with DB:
        for backend in updates.values():
            DB.execute('INSERT INTO objects VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body', ('backends', backend.id, json.dumps(backend.model_dump())))
        DB.execute('INSERT INTO objects VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body', ('cores', current.id, json.dumps(current.model_dump())))
    changed()
    event(f'Обновлены домены и цели слушателя {listener.name}')
    return current


class NodeRoutingUpdate(BaseModel):
    original_core: Core | None = None
    original_backends: list[Backend] = Field(default_factory=list)
    listeners: list[Listener]
    backends: list[Backend]


@app.put('/api/node-routing/{node_id}')
@locked
def save_node_routing(node_id: str, item: NodeRoutingUpdate):
    node = find('nodes', node_id)
    original = Core(**find('cores', node['core_id'])) if node.get('core_id') else None
    if original != item.original_core:
        raise HTTPException(409, 'Маршруты узла изменились. Откройте настройки заново.')
    previous_ids = {r.backend_id for l in original.listeners for r in l.routes} if original else set()
    baselines = {b.id: b for b in item.original_backends}
    if set(baselines) != previous_ids or len(baselines) != len(item.original_backends):
        raise HTTPException(422, 'Не передан исходный снимок целей узла')
    stored = {b['id']: Backend(**b) for b in all_objects('backends')}
    if any(stored.get(identity) != baseline for identity, baseline in baselines.items()):
        raise HTTPException(409, 'Цели изменились. Откройте настройки заново.')
    updates = {b.id: b.model_copy(deep=True) for b in item.backends}
    used = {r.backend_id for l in item.listeners for r in l.routes}
    if len(updates) != len(item.backends) or set(updates) != used:
        raise HTTPException(422, 'Цели должны соответствовать маршрутам узла')
    if any(identity in stored and identity not in previous_ids for identity in updates):
        raise HTTPException(409, 'ID целей уже используется другим каналом')
    shared = original and any(n['id'] != node_id and n.get('core_id') == original.id for n in all_objects('nodes'))
    core = Core(id=original.id if original and not shared else secrets.token_hex(16), name=node['name'], listeners=item.listeners)
    other_cores = [Core(**c) for c in all_objects('cores') if not original or c['id'] != original.id]
    outside_ids = {r.backend_id for c in other_cores for l in c.listeners for r in l.routes}
    if shared:
        outside_ids |= previous_ids
    # A node-local edit must never alter another node's destinations, even when
    # legacy records share the same core or backend. Old sessions keep snapshots.
    for identity, backend in list(updates.items()):
        if identity in outside_ids and identity in stored and backend != stored[identity]:
            backend.id = secrets.token_hex(16)
            del updates[identity]
            updates[backend.id] = backend
            for listener in core.listeners:
                for route in listener.routes:
                    if route.backend_id == identity:
                        route.backend_id = backend.id
    validate_bindings(core)
    isolate_channel_pools(core, updates)
    validate_proxy_usage([core], updates)
    for grant in accounts.grants(node_id=node_id):
        delegated = next((l for l in core.listeners if l.id == grant['listener_id']), None)
        if delegated:
            require_exclusive_binding(node_id, delegated, core)
    node['core_id'] = core.id
    with DB:
        for backend in updates.values():
            DB.execute('INSERT INTO objects VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body', ('backends', backend.id, json.dumps(backend.model_dump())))
        DB.execute('INSERT INTO objects VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body', ('cores', core.id, json.dumps(core.model_dump())))
        DB.execute('INSERT INTO objects VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body', ('nodes', node_id, json.dumps(node)))
        remaining_ids = {r['backend_id'] for c in all_objects('cores') for l in c['listeners'] for r in l['routes']}
        for identity in previous_ids - remaining_ids:
            DB.execute('DELETE FROM objects WHERE kind=? AND id=?', ('backends', identity))
        retained = {l.id for l in core.listeners}
        for grant in accounts.grants(node_id=node_id):
            if grant['listener_id'] not in retained:
                DB.execute('DELETE FROM channel_access WHERE node_id=? AND listener_id=?', (node_id, grant['listener_id']))
                DB.execute('DELETE FROM tenant_samples WHERE generation=?', (grant['generation'],))
                DB.execute('DELETE FROM tenant_events WHERE generation=?', (grant['generation'],))
    changed()
    event(f'Обновлены каналы узла {node["name"]}')
    return {'core': core, 'backends': list(updates.values())}


@app.put('/api/nodes/{identity}')
async def save_node(identity: str, request: Request):
    return write_node(identity, await request.json())


@locked
def write_node(identity, raw):
    if 'core_id' not in raw:
        try:
            raw['core_id'] = find('nodes', identity).get('core_id', '')
        except HTTPException as exc:
            if exc.status_code != 404:
                raise
            raw['core_id'] = ''
    if not raw.get('api_key'):
        raw['api_key'] = find('nodes', identity)['api_key']
    try:
        item = Node(**{**raw, 'id': identity})
    except Exception as exc:
        raise HTTPException(422, str(exc)) from exc
    put('nodes', item.model_dump())
    changed()
    return {'id': identity}


@app.post('/api/nodes/{identity}/check')
async def check_node(identity: str):
    return await sync_node(find('nodes', identity), force=True)


@app.delete('/api/{kind}/{identity}')
async def delete(kind: str, identity: str, force: bool = False):
    if kind == 'users':
        return delete_user(identity)
    if kind not in ['nodes', 'cores', 'backends']:
        raise HTTPException(404)
    find(kind, identity)
    if kind == 'backends' and any(r['backend_id'] == identity for c in all_objects('cores') for l in c['listeners'] for r in l['routes']):
        raise HTTPException(409, 'Backend используется в правилах')
    if kind == 'cores' and any(n['core_id'] == identity for n in all_objects('nodes')):
        raise HTTPException(409, 'Ядро назначено узлу')
    if kind == 'nodes' and not force:
        # Detach gracefully: existing TCP/UDP sessions drain on the node.
        n = find('nodes', identity)
        n['core_id'] = ''
        result = await sync_node(n)
        if not result['online'] or result.get('sync_error'):
            raise HTTPException(409, 'Не удалось отключить слушатели. Для удаления записи без связи с узлом включите соответствующий переключатель. ' + (result.get('error') or result.get('sync_error', '')))
    with DB_LOCK:
        DB.execute('DELETE FROM objects WHERE kind=? AND id=?', (kind, identity))
        if kind == 'nodes':
            DB.execute('DELETE FROM tenant_events WHERE generation IN (SELECT generation FROM channel_access WHERE node_id=?)', (identity,))
            DB.execute('DELETE FROM channel_access WHERE node_id=?', (identity,))
            DB.execute('DELETE FROM tenant_samples WHERE node_id=?', (identity,))
        DB.commit()
    statuses.pop(identity, None)
    changed()
    return {'ok': True}


def isolate_channel_pools(core, updates):
    contexts = {}
    for listener in core.listeners:
        for route in listener.routes:
            contexts.setdefault(route.backend_id, set()).add(listener.id)
    for listener in core.listeners:
        replacements = {}
        for route in listener.routes:
            identity = route.backend_id
            if len(contexts[identity]) > 1:
                if identity not in replacements:
                    backend = updates[identity].model_copy(deep=True)
                    backend.id = secrets.token_hex(16)
                    replacements[identity] = backend.id
                    updates[backend.id] = backend
                route.backend_id = replacements[identity]
    used = {r.backend_id for l in core.listeners for r in l.routes}
    for identity in list(updates):
        if identity not in used:
            del updates[identity]


@locked
def migrate_channel_pools():
    # One-time, idempotent separation of legacy pools shared by different input
    # channels. Keep old records and Go snapshots so established sessions drain.
    nodes = all_objects('nodes')
    contexts = {}
    prepared = []
    for node in nodes:
        if not node.get('core_id'):
            continue
        core = Core(**find('cores', node['core_id']))
        prepared.append((node, core))
        for listener in core.listeners:
            for route in listener.routes:
                contexts.setdefault(route.backend_id, set()).add((node['id'], listener.id))
    shared = {identity for identity, uses in contexts.items() if len(uses) > 1}
    if not shared:
        return
    with DB:
        for node, core in prepared:
            if not any(r.backend_id in shared for l in core.listeners for r in l.routes):
                continue
            core.id = secrets.token_hex(16)
            core.name = node['name']
            for listener in core.listeners:
                replacements = {}
                for route in listener.routes:
                    identity = route.backend_id
                    if identity in shared:
                        if identity not in replacements:
                            backend = Backend(**find('backends', identity))
                            backend.id = secrets.token_hex(16)
                            replacements[identity] = backend.id
                            DB.execute('INSERT INTO objects VALUES(?,?,?)', ('backends', backend.id, json.dumps(backend.model_dump())))
                        route.backend_id = replacements[identity]
            node['core_id'] = core.id
            DB.execute('INSERT INTO objects VALUES(?,?,?)', ('cores', core.id, json.dumps(core.model_dump())))
            DB.execute('UPDATE objects SET body=? WHERE kind=? AND id=?', (json.dumps(node), 'nodes', node['id']))


def channel_record(node_id, listener_id):
    node = find('nodes', node_id)
    core = Core(**find('cores', node['core_id'])) if node.get('core_id') else None
    listener = next((l for l in core.listeners if l.id == listener_id), None) if core else None
    if not listener:
        raise HTTPException(404, 'Канал не найден')
    return node, core, listener


def require_grant(node_id, listener_id):
    user = current()
    if user['role'] != 'tenant':
        raise HTTPException(403, 'Этот API предназначен для клиентских каналов')
    accounts.principal(user['id'], user['version'])
    grant = accounts.grant(node_id, listener_id)
    if not grant or grant['user_id'] != user['id']:
        raise HTTPException(404, 'Канал не найден')
    return grant


def channel_revision(listener, backends, grant):
    payload = {'listener': listener.model_dump(), 'backends': sorted([b.model_dump() for b in backends.values()], key=lambda b: b['id']), 'generation': grant['generation'], 'policy': grant['policy']}
    return hmac.new(REVISION_KEY, json.dumps(payload, sort_keys=True).encode(), hashlib.sha256).hexdigest()


def channel_backends(listener):
    return {identity: Backend(**find('backends', identity)) for identity in {r.backend_id for r in listener.routes}}


def scoped_listener(listener, grant):
    policy = ChannelPolicy(**grant['policy'])
    return listener.model_copy(deep=True, update={'routes': [r.model_copy(deep=True) for r in listener.routes if route_in_scope(r, listener.mode, policy)]})


def routes_overlap(first, second):
    def names(route):
        return [dns_pattern(n) for n in re.split(r'[\s,;]+', route.sni) if n] or ['*']
    if not any(permitted_pattern(a, b) or permitted_pattern(b, a) for a in names(first) for b in names(second)):
        return False
    if not (first.path.startswith(second.path) or second.path.startswith(first.path)):
        return False
    headers = {k.lower(): v for k, v in first.headers.items()}
    return not any(k.lower() in headers and headers[k.lower()] != v for k, v in second.headers.items())


@locked
def migrate_route_visibility():
    # Older samples could combine owner and customer routes on the same port.
    DB.execute('CREATE TABLE IF NOT EXISTS schema_migrations(name TEXT PRIMARY KEY)')
    if DB.execute('SELECT 1 FROM schema_migrations WHERE name=?', ('route-visibility-v1',)).fetchone():
        return
    with DB:
        for grant in accounts.grants():
            DB.execute('DELETE FROM tenant_samples WHERE generation=?', (grant['generation'],))
            DB.execute('DELETE FROM tenant_events WHERE generation=?', (grant['generation'],))
            DB.execute('UPDATE channel_access SET generation=? WHERE node_id=? AND listener_id=?', (secrets.token_hex(16), grant['node_id'], grant['listener_id']))
        DB.execute('INSERT INTO schema_migrations VALUES(?)', ('route-visibility-v1',))


def add_rates(status, previous, now):
    status['_sample_ts'] = now
    elapsed = now - previous.get('_sample_ts', now)
    if elapsed <= 0 or not previous.get('online') or status.get('uptime', 0) < previous.get('uptime', 0):
        return
    for current, old in [(status, previous)] + [(value, previous.get('targets', {}).get(key, {})) for key, value in status.get('targets', {}).items()]:
        for field, rate in [('bytes_in', 'rx_mbps'), ('bytes_out', 'tx_mbps')]:
            if field in current and field in old:
                current[rate] = max(0, current[field] - old[field]) * 8 / elapsed / 1_000_000


def channel_rates(node, core, grants=None):
    result = {}
    for listener in core.listeners:
        if grants is not None and listener.id not in grants:
            continue
        delegated = scoped_listener(listener, grants[listener.id]) if grants is not None else listener
        own_ids = {r.backend_id for r in delegated.routes}
        outside = {r.backend_id for l in core.listeners for r in l.routes if l.id != listener.id or r not in delegated.routes}
        targets = [t for t in statuses.get(node['id'], {}).get('targets', {}).values() if t.get('backend_id') in own_ids]
        expected = sum(len(find('backends', identity)['targets']) for identity in own_ids)
        metrics = {}
        if len(targets) == expected and not own_ids.intersection(outside):
            for field in ['rx_mbps', 'tx_mbps']:
                if all(field in t for t in targets):
                    metrics[field] = sum(t[field] for t in targets)
        result[listener.id] = metrics
    return result


def tenant_node_status(node, core, listener_ids, user_id):
    raw = statuses.get(node['id'], {})
    grants = {g['listener_id']: g for g in accounts.grants(user_id, node_id=node['id'])}
    own_ids, outside_ids = set(), set()
    for listener in core.listeners:
        grant = grants.get(listener.id) if listener.id in listener_ids else None
        policy = ChannelPolicy(**grant['policy']) if grant else None
        for route in listener.routes:
            (own_ids if policy and route_in_scope(route, listener.mode, policy) else outside_ids).add(route.backend_id)
    status = {k: raw[k] for k in ['online', 'checked_at', 'latency_ms'] if k in raw}
    if raw.get('sync_error'):
        status['sync_error'] = 'Изменения ожидают применения. Обратитесь к владельцу.'
    status['targets'] = {}
    for key, target in raw.get('targets', {}).items():
        if target.get('backend_id') not in own_ids:
            continue
        fields = ['backend_id', 'target_id', 'address', 'healthy', 'probed', 'ping_ms']
        if target['backend_id'] not in outside_ids:
            fields += ['active', 'total', 'bytes_in', 'bytes_out', 'load', 'load_valid', 'rx_mbps', 'tx_mbps']
        status['targets'][key] = {k: target[k] for k in fields if k in target}
    expected = sum(len(find('backends', identity)['targets']) for identity in own_ids)
    targets = list(status['targets'].values())
    if not expected:
        status.update(active=0, total=0, bytes_in=0, bytes_out=0, rx_mbps=0, tx_mbps=0)
    elif len(targets) == expected:
        for field in ['active', 'total', 'bytes_in', 'bytes_out', 'rx_mbps', 'tx_mbps']:
            if all(field in t for t in targets):
                status[field] = sum(t[field] for t in targets)
    status['listeners'] = len(listener_ids)
    status['channels'] = channel_rates(node, core, {key: grant for key, grant in grants.items() if key in listener_ids})
    return status


def tenant_state(principal):
    result = {'auth': me(), 'access': [], 'nodes': [], 'cores': [], 'backends': [], 'system': None, 'events': []}
    grants = accounts.grants(principal['id'])
    by_node = {}
    for grant in grants:
        by_node.setdefault(grant['node_id'], []).append(grant)
    pools = {}
    for node_id, node_grants in by_node.items():
        try:
            node = find('nodes', node_id)
            core = Core(**find('cores', node['core_id']))
        except HTTPException:
            continue
        visible = []
        for grant in node_grants:
            listener = next((l for l in core.listeners if l.id == grant['listener_id']), None)
            if not listener:
                continue
            backends = channel_backends(listener)
            result['access'].append({**grant, 'revision': channel_revision(listener, backends, grant)})
            delegated = scoped_listener(listener, grant)
            safe = delegated.model_dump()
            safe.update(cert_file='', key_file='', cert_location='node')
            visible.append(safe)
            for identity, backend in channel_backends(delegated).items():
                pool = backend.model_dump()
                pool['name'] = listener.name
                for target in pool['targets']:
                    target['load_url'] = ''
                pools[identity] = pool
        if not visible:
            continue
        safe_node = {k: node[k] for k in ['id', 'address', 'enabled'] if k in node}
        safe_node['name'] = 'Выданные каналы'
        safe_node['core_id'] = 'access-' + node_id
        safe_node['status'] = tenant_node_status(node, core, {l['id'] for l in visible}, principal['id'])
        result['nodes'].append(safe_node)
        result['cores'].append({'id': safe_node['core_id'], 'name': 'Мои каналы', 'listeners': visible})
    result['backends'] = list(pools.values())
    generations = {g['generation'] for g in grants}
    result['events'] = [dict(id=r[0], ts=r[1], text=r[3], level='info') for r in DB.execute('SELECT id,ts,generation,text FROM tenant_events WHERE user_id=? ORDER BY id DESC LIMIT 100', (principal['id'],)) if r[2] in generations][:30]
    return result


def tenant_statistics(principal, node_id, hours, bucket):
    accounts.principal(principal['id'], principal['version'])
    grants = accounts.grants(principal['id'])
    if node_id and not any(g['node_id'] == node_id for g in grants):
        raise HTTPException(404, 'Узел не найден')
    # Historical global node samples are never exposed to a tenant. Each row
    # belongs to one grant generation; reassignment cannot reveal its history.
    rows = DB.execute('''SELECT ts,node_id,listener_id,body FROM tenant_samples WHERE id IN (
      SELECT MAX(s.id) FROM tenant_samples s JOIN channel_access g
      ON g.node_id=s.node_id AND g.listener_id=s.listener_id AND g.generation=s.generation AND g.user_id=s.user_id
      WHERE s.user_id=? AND s.ts>? AND (?='' OR s.node_id=?)
      GROUP BY s.node_id,s.listener_id,CAST(s.ts / ? AS INTEGER)) ORDER BY ts''',
      (principal['id'], time.time()-hours*3600, node_id, node_id, bucket)).fetchall()
    return [{'ts':ts, 'node_id':nid+'/'+lid, **json.loads(body)} for ts,nid,lid,body in rows]


def sample_grants(node):
    try:
        core = Core(**find('cores', node['core_id']))
    except HTTPException:
        return
    for grant in accounts.grants(node_id=node['id']):
        if not any(l.id == grant['listener_id'] for l in core.listeners):
            continue
        scoped = tenant_node_status(node, core, {grant['listener_id']}, grant['user_id'])
        sample = {k: scoped[k] for k in ['online', 'active', 'total', 'bytes_in', 'bytes_out'] if k in scoped}
        DB.execute('INSERT INTO tenant_samples(ts,user_id,node_id,listener_id,generation,body) VALUES(?,?,?,?,?,?)',
          (time.time(), grant['user_id'], node['id'], grant['listener_id'], grant['generation'], json.dumps(sample)))
    DB.execute('DELETE FROM tenant_samples WHERE ts<?', (time.time()-7*86400,))


class UserCreate(BaseModel):
    username: str = Field(min_length=3, max_length=64)
    password: str | None = Field(default=None, max_length=128)


class UserEnabled(BaseModel):
    enabled: bool


@app.get('/api/users')
def users():
    owner_only()
    return {'users': accounts.rows(), 'grants': accounts.grants()}


@app.post('/api/users')
def create_user(item: UserCreate):
    owner_only()
    result = accounts.create(item.username, item.password)
    event(f'Создан клиент {result["username"]}')
    return result


@app.put('/api/users/{identity}')
@locked
def enable_user(identity: str, item: UserEnabled):
    owner_only()
    with DB:
        cursor = DB.execute('UPDATE users SET enabled=?,version=version+1 WHERE id=?', (int(item.enabled), identity))
        if not cursor.rowcount:
            raise HTTPException(404, 'Пользователь не найден')
    return {'ok': True}


@app.post('/api/users/{identity}/reset-password')
def reset_user_password(identity: str):
    owner_only()
    return accounts.reset(identity)


@app.delete('/api/users/{identity}')
@locked
def delete_user(identity: str):
    owner_only()
    with DB:
        if not DB.execute('DELETE FROM users WHERE id=?', (identity,)).rowcount:
            raise HTTPException(404, 'Пользователь не найден')
        DB.execute('DELETE FROM channel_access WHERE user_id=?', (identity,))
        DB.execute('DELETE FROM tenant_samples WHERE user_id=?', (identity,))
        DB.execute('DELETE FROM tenant_events WHERE user_id=?', (identity,))
    return {'ok': True}


class GrantUpdate(BaseModel):
    user_id: str
    policy: ChannelPolicy


def require_exclusive_binding(node_id, listener, core):
    if any(l.id != listener.id and l.bind == listener.bind and l.protocol == listener.protocol for l in core.listeners):
        raise HTTPException(422, 'Перед выдачей доступа объедините правила этого порта в один входящий канал')


def rate_group(grant):
    return 'channel-' + hashlib.sha256(f"{grant['user_id']}|{grant['node_id']}|{grant['listener_id']}".encode()).hexdigest()


def require_policy_node(node_id, listener, policy=None):
    if policy and policy.bandwidth_mbps > 0:
        match = re.match(r'^v?(\d+)\.(\d+)\.(\d+)', statuses.get(node_id, {}).get('version', ''))
        if not match or tuple(map(int, match.groups())) < (0, 4, 0):
            raise HTTPException(422, 'Для ограничения скорости обновите ноду до v0.4.0 и проверьте её статус')
    if listener.mode == 'l7-http':
        match = re.match(r'^v?(\d+)\.(\d+)\.(\d+)', statuses.get(node_id, {}).get('version', ''))
        if not match or tuple(map(int, match.groups())) < (0, 3, 0):
            raise HTTPException(422, 'Для делегирования L7 обновите ноду до v0.3.0 и проверьте её статус')


@app.put('/api/access/{node_id}/{listener_id}')
@locked
def assign_channel(node_id: str, listener_id: str, item: GrantUpdate):
    owner_only()
    if not any(u['id'] == item.user_id for u in accounts.rows()):
        raise HTTPException(404, 'Пользователь не найден')
    node, core, listener = channel_record(node_id, listener_id)
    require_exclusive_binding(node_id, listener, core)
    require_policy_node(node_id, listener, item.policy)
    delegated = scoped_listener(listener, {'policy': item.policy.model_dump()})
    backends = channel_backends(delegated)
    try:
        validate_routes(delegated, backends, item.policy)
    except (ValueError, HTTPException) as exc:
        detail = exc.detail if isinstance(exc, HTTPException) else str(exc)
        raise HTTPException(422, 'Текущая конфигурация не соответствует политике: ' + detail) from exc
    # Allocate private pools on every transfer. Existing streams keep their
    # immutable snapshot; the next tenant never inherits another tenant's counters.
    cloned = {}
    for identity, backend in backends.items():
        private = backend.model_copy(deep=True)
        private.id = secrets.token_hex(16)
        cloned[identity] = private
    normalized = iter(delegated.routes)
    listener.routes = [next(normalized) if route_in_scope(r, listener.mode, item.policy) else r for r in listener.routes]
    # Preserve the owner's relative rule order and only replace delegated pools.
    for route in listener.routes:
        if not route_in_scope(route, listener.mode, item.policy):
            continue
        route.backend_id = cloned[route.backend_id].id
    listeners = [listener if l.id == listener_id else l for l in core.listeners]
    original = Core(**find('cores', core.id))
    pool_ids = {r.backend_id for l in original.listeners for r in l.routes}
    original_pools = [Backend(**find('backends', identity)) for identity in pool_ids]
    projected = {b.id: b for b in original_pools}
    projected.update({b.id: b for b in cloned.values()})
    used = {r.backend_id for l in listeners for r in l.routes}
    # save_node_routing performs the validated transaction; the outer lock keeps
    # all readers out until both routing and the access grant have been updated.
    save_node_routing(node_id, NodeRoutingUpdate(original_core=original, original_backends=original_pools,
      listeners=listeners, backends=[b for identity, b in projected.items() if identity in used]))
    previous = accounts.grant(node_id, listener_id)
    generation = secrets.token_hex(16)
    with DB:
        if previous:
            DB.execute('DELETE FROM tenant_samples WHERE generation=?', (previous['generation'],))
            DB.execute('DELETE FROM tenant_events WHERE generation=?', (previous['generation'],))
        DB.execute('INSERT INTO channel_access VALUES(?,?,?,?,?) ON CONFLICT(node_id,listener_id) DO UPDATE SET user_id=excluded.user_id,generation=excluded.generation,policy=excluded.policy',
          (node_id, listener_id, item.user_id, generation, json.dumps(item.policy.model_dump())))
    changed()
    return {'ok': True}


@app.delete('/api/access/{node_id}/{listener_id}')
@locked
def revoke_channel(node_id: str, listener_id: str):
    owner_only()
    grant = accounts.grant(node_id, listener_id)
    if grant:
        with DB:
            DB.execute('DELETE FROM channel_access WHERE node_id=? AND listener_id=?', (node_id, listener_id))
            DB.execute('DELETE FROM tenant_samples WHERE generation=?', (grant['generation'],))
            DB.execute('DELETE FROM tenant_events WHERE generation=?', (grant['generation'],))
    changed()
    return {'ok': True}


class TenantRoutesUpdate(BaseModel):
    model_config = {'extra': 'forbid'}
    revision: str = Field(min_length=64, max_length=64)
    routes: list[Route] = Field(max_length=256)
    backends: list[Backend] = Field(max_length=256)


@app.put('/api/channel-routes/{node_id}/{listener_id}')
@locked
def tenant_save_routes(node_id: str, listener_id: str, item: TenantRoutesUpdate):
    grant = require_grant(node_id, listener_id)
    node, core, listener = channel_record(node_id, listener_id)
    previous_pools = channel_backends(scoped_listener(listener, grant))
    if item.revision != channel_revision(listener, channel_backends(listener), grant):
        raise HTTPException(409, 'Настройки или ограничения изменились. Откройте канал заново.')
    pools = {b.id: b for b in item.backends}
    if len(pools) != len(item.backends) or set(pools) != {r.backend_id for r in item.routes}:
        raise HTTPException(422, 'Цели не соответствуют маршрутам')
    all_pool_ids = {b['id'] for b in all_objects('backends')}
    if any(identity in all_pool_ids and identity not in previous_pools for identity in pools):
        raise HTTPException(422, 'Недопустимый ID целей')
    for backend in pools.values():
        if not re.fullmatch(r'[A-Za-z0-9_.-]{1,128}', backend.id) or any(not re.fullmatch(r'[A-Za-z0-9_.-]{1,128}', t.id) for t in backend.targets):
            raise HTTPException(422, 'Недопустимый ID целей')
        backend.name = listener.name
        for target in backend.targets:
            if target.load_url:
                raise HTTPException(422, 'URL проверки нагрузки задаёт только владелец')
            previous = next((t for b in previous_pools.values() for t in b.targets if t.id == target.id and t.address == target.address), None)
            target.load_url = previous.load_url if previous else ''
    policy = ChannelPolicy(**grant['policy'])
    try:
        replacement = listener.model_copy(deep=True, update={'routes': item.routes})
        validate_routes(replacement, pools, policy)
        protected = [r for r in listener.routes if not route_in_scope(r, listener.mode, policy)]
        if any(routes_overlap(r, private) for r in replacement.routes for private in protected):
            raise HTTPException(422, 'Маршрут пересекается с зарезервированными условиями владельца. Уточните SNI, путь или заголовки.')
        own = iter(replacement.routes)
        merged = [next(own, None) if route_in_scope(r, listener.mode, policy) else r for r in listener.routes]
        replacement.routes = [r for r in merged if r is not None] + list(own)
        replacement = Listener(**replacement.model_dump())
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    original_ids = {r.backend_id for l in core.listeners for r in l.routes}
    originals = [Backend(**find('backends', identity)) for identity in original_ids]
    updates = {b.id: b for b in originals}
    updates.update(pools)
    listeners = [replacement if l.id == listener_id else l for l in core.listeners]
    used = {r.backend_id for l in listeners for r in l.routes}
    # Tenant pools may only be changed inside this channel; split legacy shared
    # pool identities before passing the complete internal snapshot to the writer.
    outside = {r.backend_id for l in core.listeners for r in l.routes
               if l.id != listener_id or not route_in_scope(r, listener.mode, policy)}
    for identity in list(pools):
        if identity in outside:
            backend = updates.pop(identity).model_copy(deep=True)
            backend.id = secrets.token_hex(16)
            updates[backend.id] = backend
            updates[identity] = Backend(**find('backends', identity))
            for route in replacement.routes:
                if route.backend_id == identity and route_in_scope(route, listener.mode, policy):
                    route.backend_id = backend.id
    used = {r.backend_id for l in listeners for r in l.routes}
    save_node_routing(node_id, NodeRoutingUpdate(original_core=core, original_backends=originals,
      listeners=listeners, backends=[b for identity, b in updates.items() if identity in used]))
    with DB:
        DB.execute('INSERT INTO tenant_events(ts,user_id,generation,text) VALUES(?,?,?,?)',
          (time.time(), current()['id'], grant['generation'], f'Сохранены маршруты канала «{listener.name}»'))
        DB.execute('DELETE FROM tenant_events WHERE user_id=? AND id NOT IN (SELECT id FROM tenant_events WHERE user_id=? ORDER BY id DESC LIMIT 1000)', (current()['id'], current()['id']))
    return {'ok': True}


DIST = ROOT / 'frontend' / 'dist'
if DIST.exists():
    app.mount('/assets', StaticFiles(directory=DIST / 'assets'), name='assets')


@app.get('/{path:path}')
def frontend(path: str):
    if path.startswith('api/'):
        raise HTTPException(404)
    if (DIST / 'index.html').exists():
        return FileResponse(DIST / 'index.html')
    return {'message': 'Запустите Vite на :5173 или соберите frontend npm run build'}
