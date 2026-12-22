"""Accounts, channel grants and server-side validation of delegated routing."""
import contextvars
import hashlib
import ipaddress
import json
import re
import secrets
import time

from fastapi import HTTPException
from pydantic import BaseModel, Field, model_validator

PRINCIPAL = contextvars.ContextVar('vexus_principal', default=None)
ALGORITHMS = ['round-robin', 'least-con', 'ip-hash', 'first-alive', 'least-ping', 'least-load']


def current():
    user = PRINCIPAL.get()
    if not user:
        raise HTTPException(401, 'Требуется вход')
    return user


def owner_only():
    if current()['role'] != 'owner':
        raise HTTPException(403, 'Доступно только владельцу')


def dns_pattern(value):
    value = value.strip().lower().rstrip('.')
    if value == '*':
        return value
    wildcard = value.startswith('*.')
    name = value[2:] if wildcard else value
    try:
        name = name.encode('idna').decode('ascii')
    except UnicodeError as exc:
        raise ValueError('Некорректный домен SNI') from exc
    if len(name) > 253 or not name or any(not re.fullmatch(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?', label) for label in name.split('.')):
        raise ValueError('SNI должен быть доменом без схемы, пути и порта')
    return ('*.' if wildcard else '') + name


def permitted_pattern(candidate, allowed):
    if allowed == '*' or candidate == allowed:
        return True
    if candidate == '*' or not allowed.startswith('*.'):
        return False
    suffix = allowed[1:]
    name = candidate[2:] if candidate.startswith('*.') else candidate
    return name.endswith(suffix) and len(name) > len(suffix)


class HeaderPermission(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    values: list[str] = Field(default_factory=list, max_length=100)
    any_value: bool = False

    @model_validator(mode='after')
    def valid(self):
        self.name = self.name.strip().lower()
        if not re.fullmatch(r"[!#$%&'*+.^_`|~0-9a-z-]+", self.name):
            raise ValueError('Некорректное имя заголовка')
        if not self.any_value and not self.values:
            raise ValueError('Задайте допустимые значения заголовка или явно разрешите любые')
        if any(len(v) > 2048 or '\r' in v or '\n' in v for v in self.values):
            raise ValueError('Некорректное значение заголовка')
        return self


class ChannelPolicy(BaseModel):
    allowed_sni: list[str] = Field(default_factory=list, max_length=4096)
    allow_no_sni: bool = False
    headers: list[HeaderPermission] = Field(default_factory=list, max_length=64)
    require_header: bool = True
    allowed_alpn: list[str] = Field(default_factory=lambda: ['h1'], min_length=1, max_length=2)
    allowed_schemes: list[str] = Field(default_factory=lambda: ['http', 'https'], min_length=1, max_length=2)
    algorithms: list[str] = Field(default_factory=lambda: list(ALGORITHMS), min_length=1, max_length=6)
    max_routes: int = Field(default=32, ge=1, le=256)
    max_targets: int = Field(default=32, ge=1, le=256)
    bandwidth_mbps: float = Field(default=0, ge=0, le=1_000_000, allow_inf_nan=False)
    allow_insecure_tls: bool = False
    allow_proxy_protocol: bool = False
    allow_private_targets: bool = False

    @model_validator(mode='after')
    def valid(self):
        self.allowed_sni = list(dict.fromkeys(dns_pattern(s) for s in self.allowed_sni))
        if 0 < self.bandwidth_mbps < 0.01:
            raise ValueError('Минимальная ограниченная скорость — 0.01 Мбит/с; 0 отключает лимит')
        for values, supported in [(self.allowed_alpn, ['h1', 'h2']), (self.allowed_schemes, ['http', 'https']), (self.algorithms, ALGORITHMS)]:
            if len(set(values)) != len(values) or any(v not in supported for v in values):
                raise ValueError('Неизвестный или повторяющийся протокол / алгоритм')
        if len({h.name for h in self.headers}) != len(self.headers):
            raise ValueError('Заголовки в политике не должны повторяться')
        return self


def route_in_scope(route, mode, policy):
    """Only explicitly delegated SNI/header conditions belong to this client."""
    if mode == 'l4-port':
        return True
    try:
        names = [dns_pattern(s) for s in re.split(r'[\s,;]+', route.sni.strip()) if s]
    except ValueError:
        return False
    if not names and (mode == 'l4-sni' or not policy.allow_no_sni):
        return False
    if any(not any(permitted_pattern(name, allowed) for allowed in policy.allowed_sni) for name in names):
        return False
    if mode == 'l7-http':
        if policy.require_header and (not route.headers or any(not v for v in route.headers.values())):
            return False
        headers = {h.name: h for h in policy.headers}
        for name, value in route.headers.items():
            permission = headers.get(name.lower())
            if not permission or (not permission.any_value and value not in permission.values):
                return False
    return True


def validate_routes(listener, backends, policy):
    if len(listener.routes) > policy.max_routes:
        raise HTTPException(422, f'Разрешено не более {policy.max_routes} маршрутов')
    for i, route in enumerate(listener.routes, 1):
        if listener.mode != 'l4-port':
            names = [dns_pattern(s) for s in re.split(r'[\s,;]+', route.sni.strip()) if s]
            if not names and (listener.mode == 'l4-sni' or not policy.allow_no_sni):
                raise HTTPException(422, f'Маршрут {i}: требуется разрешённый SNI')
            if any(not any(permitted_pattern(name, allowed) for allowed in policy.allowed_sni) for name in names):
                raise HTTPException(422, f'Маршрут {i}: SNI отсутствует в разрешённом списке')
            route.sni = ', '.join(dict.fromkeys(names))
        elif route.sni not in ['', '*']:
            raise HTTPException(422, 'В прямом пробросе SNI не используется')
        if listener.mode == 'l7-http':
            if policy.require_header and not route.headers:
                raise HTTPException(422, f'Маршрут {i}: требуется разрешённое условие по заголовку')
            if policy.require_header and any(not value for value in route.headers.values()):
                raise HTTPException(422, f'Маршрут {i}: обязательный заголовок должен иметь непустое значение')
            allowed_headers = {h.name: h for h in policy.headers}
            normalized = set()
            for name, value in route.headers.items():
                permission = allowed_headers.get(name.lower())
                if name.lower() in normalized or not permission or '\r' in value or '\n' in value or (not permission.any_value and value not in permission.values):
                    raise HTTPException(422, f'Маршрут {i}: заголовок или его значение не разрешены')
                normalized.add(name.lower())
            if route.scheme not in policy.allowed_schemes:
                raise HTTPException(422, f'Маршрут {i}: протокол backend не разрешён')
            if route.alpn == 'auto' and len(policy.allowed_alpn) == 1:
                route.alpn = policy.allowed_alpn[0]
            if route.alpn != 'auto' and route.alpn not in policy.allowed_alpn:
                raise HTTPException(422, f'Маршрут {i}: ALPN не разрешён')
            if route.scheme == 'https' and not route.tls_verify and not policy.allow_insecure_tls:
                raise HTTPException(422, 'Владелец запретил отключать проверку сертификата backend')
    used = {r.backend_id for r in listener.routes}
    if sum(len(backends[identity].targets) for identity in used) > policy.max_targets:
        raise HTTPException(422, f'Разрешено не более {policy.max_targets} целей на канал')
    for identity in used:
        backend = backends[identity]
        if backend.algorithm not in policy.algorithms:
            raise HTTPException(422, 'Алгоритм балансировки не разрешён')
        for target in backend.targets:
            host = target.address.rsplit(':', 1)[0].strip('[]')
            try:
                ip = ipaddress.ip_address(host)
            except ValueError as exc:
                raise HTTPException(422, 'Для клиентских целей укажите IP-адрес, а не DNS-имя') from exc
            if ip.is_multicast or ip.is_unspecified:
                raise HTTPException(422, 'Цель должна иметь индивидуальный IP-адрес сервера')
            if not policy.allow_private_targets and (not ip.is_global or ip.is_loopback or ip.is_link_local):
                raise HTTPException(422, 'Для этого канала разрешены только публичные IP целей')
            if target.proxy_protocol != 'none' and not policy.allow_proxy_protocol:
                raise HTTPException(422, 'PROXY protocol не разрешён')


class Accounts:
    def __init__(self, db, lock):
        self.db, self.lock = db, lock
        db.executescript('''CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, username TEXT UNIQUE COLLATE NOCASE,
          salt TEXT, password_hash TEXT, enabled INTEGER, version INTEGER, created_at REAL);
        CREATE TABLE IF NOT EXISTS channel_access(node_id TEXT, listener_id TEXT, user_id TEXT, generation TEXT,
          policy TEXT, PRIMARY KEY(node_id,listener_id));
        CREATE TABLE IF NOT EXISTS tenant_samples(id INTEGER PRIMARY KEY,ts REAL,user_id TEXT,node_id TEXT,
          listener_id TEXT,generation TEXT,body TEXT);
        CREATE INDEX IF NOT EXISTS tenant_samples_user_ts ON tenant_samples(user_id,ts);
        CREATE TABLE IF NOT EXISTS tenant_events(id INTEGER PRIMARY KEY,ts REAL,user_id TEXT,generation TEXT,text TEXT);
        CREATE INDEX IF NOT EXISTS tenant_events_user ON tenant_events(user_id,id);
        CREATE INDEX IF NOT EXISTS channel_access_user ON channel_access(user_id);''')
        db.commit()

    def rows(self):
        with self.lock:
            return [dict(id=r[0], username=r[1], enabled=bool(r[2]), created_at=r[3]) for r in self.db.execute('SELECT id,username,enabled,created_at FROM users ORDER BY created_at')]

    def principal(self, identity, version):
        with self.lock:
            row = self.db.execute('SELECT username,enabled,version FROM users WHERE id=?', (identity,)).fetchone()
            if not row or not row[1] or row[2] != version:
                raise HTTPException(401, 'Требуется вход')
            return {'id': identity, 'username': row[0], 'role': 'tenant', 'version': row[2]}

    def authenticate(self, username, password):
        with self.lock:
            row = self.db.execute('SELECT id,salt,password_hash,enabled,version FROM users WHERE username=? COLLATE NOCASE', (username,)).fetchone()
        salt = bytes.fromhex(row[1]) if row else b'vexus-invalid-user-salt'
        digest = hashlib.scrypt(password.encode(), salt=salt, n=16384, r=8, p=1).hex()
        if row and row[3] and secrets.compare_digest(digest, row[2]):
            return {'id': row[0], 'username': username, 'role': 'tenant', 'version': row[4]}
        return None

    def create(self, username, password=None):
        username = username.strip().lower()
        if username == 'admin' or not re.fullmatch(r'[a-z0-9][a-z0-9_.-]{2,63}', username):
            raise HTTPException(422, 'Логин: 3–64 символа a–z, 0–9, _, -, .; admin зарезервирован')
        password = self.valid_password(password)
        salt = secrets.token_bytes(32)
        digest = hashlib.scrypt(password.encode(), salt=salt, n=16384, r=8, p=1).hex()
        with self.lock, self.db:
            if self.db.execute('SELECT 1 FROM users WHERE username=? COLLATE NOCASE', (username,)).fetchone():
                raise HTTPException(409, 'Такой логин уже существует')
            identity = secrets.token_hex(16)
            self.db.execute('INSERT INTO users VALUES(?,?,?,?,?,?,?)', (identity, username, salt.hex(), digest, 1, 1, time.time()))
        return {'id': identity, 'username': username, 'password': password}

    @staticmethod
    def valid_password(password):
        password = password if password is not None else secrets.token_urlsafe(24)
        if not isinstance(password, str) or not 12 <= len(password) <= 128:
            raise HTTPException(422, 'Пароль должен содержать от 12 до 128 символов')
        return password

    def reset(self, identity):
        password = self.valid_password(None)
        salt = secrets.token_bytes(32)
        digest = hashlib.scrypt(password.encode(), salt=salt, n=16384, r=8, p=1).hex()
        with self.lock, self.db:
            row = self.db.execute('SELECT username FROM users WHERE id=?', (identity,)).fetchone()
            if not row:
                raise HTTPException(404, 'Пользователь не найден')
            self.db.execute('UPDATE users SET salt=?,password_hash=?,version=version+1 WHERE id=?', (salt.hex(), digest, identity))
        return {'id': identity, 'username': row[0], 'password': password}

    def grants(self, user_id=None, node_id=None):
        with self.lock:
            conditions, values = [], []
            if user_id is not None:
                conditions.append('user_id=?'); values.append(user_id)
            if node_id is not None:
                conditions.append('node_id=?'); values.append(node_id)
            rows = self.db.execute('SELECT node_id,listener_id,user_id,generation,policy FROM channel_access' + (' WHERE '+' AND '.join(conditions) if conditions else ''), values).fetchall()
            return [dict(node_id=r[0], listener_id=r[1], user_id=r[2], generation=r[3], policy=json.loads(r[4])) for r in rows]

    def grant(self, node_id, listener_id):
        with self.lock:
            row = self.db.execute('SELECT user_id,generation,policy FROM channel_access WHERE node_id=? AND listener_id=?', (node_id,listener_id)).fetchone()
            return dict(node_id=node_id,listener_id=listener_id,user_id=row[0],generation=row[1],policy=json.loads(row[2])) if row else None
