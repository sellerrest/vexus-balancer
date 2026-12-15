import asyncio
import contextlib
import hashlib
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
SESSIONS = {}
LOGIN_FAILURES = {}
START = time.time()
DB_LOCK = threading.RLock()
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
    listeners = []
    for raw in core['listeners']:
        item = dict(raw)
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
    return {'listeners': listeners, 'backends': [b for b in all_objects('backends') if b['id'] in used]}


def require_node_features(config, version):
    required = any(l['mode'] == 'l7-http' and ((l['tls'] and 'h2' in l['alpn']) or
                   any(r['scheme'] == 'https' or r['alpn'] != 'auto' for r in l['routes'])) for l in config['listeners'])
    match = re.match(r'^v?(\d+)\.(\d+)\.(\d+)', version)
    parsed = tuple(map(int, match.groups())) if match else (0, 0, 0)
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
                try:
                    config = compile_config(node)
                    require_node_features(config, status.get('version', '0.0.0'))
                    revision = hashlib.sha256(json.dumps(config, sort_keys=True).encode()).hexdigest()
                    status['desired_revision'] = revision
                    if force or status.get('revision') != revision:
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
    task = asyncio.create_task(poll())
    yield
    task.cancel()
    with contextlib.suppress(asyncio.CancelledError):
        await task
    LOOP = None


app = FastAPI(title='Vexus Balancer', version='0.2.1', lifespan=lifespan)


@app.middleware('http')
async def auth(request: Request, call_next):
    if request.url.path.startswith('/api/') and request.url.path not in ['/api/login', '/api/health']:
        expires = SESSIONS.get(request.cookies.get('vexus_session', ''), 0)
        if expires < time.time():
            return Response('{"detail":"Требуется вход"}', status_code=401, media_type='application/json')
        if request.method not in ('GET', 'HEAD', 'OPTIONS') and request.headers.get('x-vexus-request') != 'panel':
            return Response(status_code=403)
    response = await call_next(request)
    response.headers['X-Content-Type-Options'] = 'nosniff'
    response.headers['Referrer-Policy'] = 'same-origin'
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
    digest = hashlib.scrypt(candidate.encode(), salt=SALT, n=16384, r=8, p=1)
    if body.get('username') != 'admin' or not secrets.compare_digest(digest, PASSWORD_HASH):
        LOGIN_FAILURES[peer] = failures + [time.time()]
        raise HTTPException(401, 'Неверный логин или пароль')
    token = secrets.token_urlsafe(32)
    SESSIONS[token] = time.time() + 86400
    for expired in [k for k, v in SESSIONS.items() if v < time.time()]:
        SESSIONS.pop(expired, None)
    response.set_cookie('vexus_session', token, httponly=True, samesite='strict', secure=request.url.scheme == 'https', max_age=86400)
    return {'username': 'admin'}


@app.post('/api/logout')
def logout(request: Request, response: Response):
    SESSIONS.pop(request.cookies.get('vexus_session', ''), None)
    response.delete_cookie('vexus_session')
    return {'ok': True}


@app.get('/api/state')
@locked
def state():
    nodes = []
    for n in all_objects('nodes'):
        n['api_key'] = ''
        n['status'] = statuses.get(n['id'], {})
        nodes.append(n)
    disk = psutil.disk_usage(str(ROOT))
    mem = psutil.virtual_memory()
    return {'nodes': nodes, 'cores': [Core(**c).model_dump() for c in all_objects('cores')], 'backends': all_objects('backends'),
            'system': {'cpu': psutil.cpu_percent(), 'cores': psutil.cpu_count(), 'ram_used': mem.used, 'ram_total': mem.total,
                       'disk_used': disk.used, 'disk_total': disk.total, 'uptime': time.time() - START},
            'events': [dict(id=r[0], ts=r[1], text=r[2], level=r[3]) for r in DB.execute('SELECT * FROM events ORDER BY id DESC LIMIT 30')]}


@app.get('/api/statistics')
@locked
def statistics(node_id: str = '', hours: int = 1):
    hours = min(max(hours, 1), 168)
    bucket = max(1, hours * 3600 // 300)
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
    validate_proxy_usage([core], updates)
    node['core_id'] = core.id
    with DB:
        for backend in updates.values():
            DB.execute('INSERT INTO objects VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body', ('backends', backend.id, json.dumps(backend.model_dump())))
        DB.execute('INSERT INTO objects VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body', ('cores', core.id, json.dumps(core.model_dump())))
        DB.execute('INSERT INTO objects VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body', ('nodes', node_id, json.dumps(node)))
        remaining_ids = {r['backend_id'] for c in all_objects('cores') for l in c['listeners'] for r in l['routes']}
        for identity in previous_ids - remaining_ids:
            DB.execute('DELETE FROM objects WHERE kind=? AND id=?', ('backends', identity))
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
        DB.commit()
    statuses.pop(identity, None)
    changed()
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
