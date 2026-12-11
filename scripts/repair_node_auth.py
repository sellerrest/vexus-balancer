"""Diagnose/pair a managed node without exposing tokens or restarting its process."""
import argparse
import getpass
import hashlib
import http.cookiejar
import json
import os
from pathlib import Path
import re
import shutil
import ssl
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import uuid


def fingerprint(value):
    return hashlib.sha256(value.encode()).hexdigest()[:16]


def certificate_hash(pem):
    return hashlib.sha256(ssl.PEM_cert_to_DER_cert(pem)).hexdigest()


def listener_info(port):
    if not shutil.which('ss'):
        return []
    result = subprocess.run(['ss', '-H', '-ltnp', f'sport = :{port}'], capture_output=True, text=True, check=False)
    found = []
    for pid in sorted(set(re.findall(r'pid=(\d+)', result.stdout))):
        try:
            args = Path(f'/proc/{pid}/cmdline').read_bytes().decode().rstrip('\0').split('\0')
            executable = Path(args[0]).name
            data = None
            if 'vexus-node' in executable:
                for i, arg in enumerate(args):
                    if arg in ['--data', '-data']:
                        data = args[i + 1]
                    elif arg.startswith(('--data=', '-data=')):
                        data = arg.split('=', 1)[1]
                data = Path(data or 'data')
                if not data.is_absolute():
                    data = Path(os.readlink(f'/proc/{pid}/cwd')) / data
            found.append((pid, executable, data))
        except (OSError, UnicodeError, IndexError):
            found.append((pid, 'unknown', None))
    return found


def node_status(directory, host, port, token):
    if len(token) < 16 or any(c.isspace() for c in token):
        raise ValueError('Ключ пустой, слишком короткий или содержит пробелы')
    context = ssl.create_default_context(cafile=str(directory / 'api-cert.pem'))
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=context))
    url_host = f'[{host}]' if ':' in host else host
    request = urllib.request.Request(f'https://{url_host}:{port}/v1/status', headers={'Authorization': 'Bearer ' + token})
    with opener.open(request, timeout=6) as result:
        status = json.load(result)
    if not isinstance(status, dict) or not {'version', 'listeners', 'revision'}.issubset(status):
        raise ValueError('Ответ не похож на Vexus Node API')
    return status


def restore_active_key(path, token):
    if path.is_symlink():
        raise ValueError('api-token.txt является ссылкой; автоматическое изменение отключено')
    metadata = path.stat() if path.exists() else path.parent.stat()
    backup = None
    if path.exists():
        backup = path.with_name('api-token.before-auth-repair.' + uuid.uuid4().hex + '.txt')
        fd = os.open(backup, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, 'wb') as stream:
            stream.write(path.read_bytes())
            stream.flush()
            os.fsync(stream.fileno())
    fd, temporary = tempfile.mkstemp(prefix='.api-token.', dir=path.parent)
    try:
        with os.fdopen(fd, 'w') as stream:
            stream.write(token + '\n')
            stream.flush()
            os.fsync(stream.fileno())
        if os.geteuid() == 0:
            os.chown(temporary, metadata.st_uid, metadata.st_gid)
        os.chmod(temporary, 0o600)
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
    print('В api-token.txt восстановлен проверенный работающий ключ. Резервная копия:', backup or 'исходный файл отсутствовал')


def reconcile_key(directory, token):
    path = directory / 'api-token.txt'
    if not path.exists() or path.read_text().strip() != token:
        restore_active_key(path, token)


class SameOriginRedirect(urllib.request.HTTPRedirectHandler):
    def __init__(self, base):
        self.origin = urllib.parse.urlsplit(base)[:2]

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if urllib.parse.urlsplit(newurl)[:2] != self.origin:
            raise ValueError('Панель перенаправляет на другой адрес; авторизация остановлена')
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def pair_panel(args, directory, token):
    base = args.panel.rstrip('/')
    url = urllib.parse.urlsplit(base)
    if url.scheme != 'https' and not (url.scheme == 'http' and url.hostname in ['127.0.0.1', '::1', 'localhost']):
        raise ValueError('Для удалённой панели требуется HTTPS')
    if url.username or url.password or url.query or url.fragment:
        raise ValueError('Укажите обычный URL панели без учётных данных')
    password = Path(args.password_file).read_text().strip() if args.password_file else getpass.getpass('Пароль администратора панели: ')
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()), SameOriginRedirect(base))

    def request(path, data=None, method=None):
        req = urllib.request.Request(base + path, data=json.dumps(data).encode() if data is not None else None,
                                     headers={'Content-Type': 'application/json', 'X-Vexus-Request': 'panel'}, method=method)
        with opener.open(req, timeout=20) as result:
            return json.load(result)

    request('/api/login', {'username': args.username, 'password': password})
    try:
        state = request('/api/state')
        nodes = [n for n in state['nodes'] if n['address'] == args.address and n['port'] == args.port and (not args.node_id or n['id'] == args.node_id)]
        if len(nodes) != 1:
            raise ValueError('В панели должен быть ровно один узел с указанными IP и портом; при дубликатах задайте --node-id')
        node = nodes[0]
        if certificate_hash(node['certificate']) != certificate_hash((directory / 'api-cert.pem').read_text()):
            raise ValueError('Сертификат выбранной записи панели отличается от сертификата проверенной ноды. Ничего в панели не изменено')
        if args.repair:
            reconcile_key(directory, token)
            body = {k: v for k, v in node.items() if k != 'status'}
            body['api_key'] = token
            request('/api/nodes/' + node['id'], body, 'PUT')
        result = request('/api/nodes/' + node['id'] + '/check', {}, 'POST')
        if not result.get('online'):
            raise ValueError('Проверенный локально ключ передан панели, но подключение от панели не прошло: ' + result.get('error', 'unknown'))
        print('Панель подключилась к узлу:', node['name'], '· IP:', node['address'], '· порт:', node['port'])
        if result.get('sync_error'):
            print('Авторизация работает. Отдельная ошибка применения правил:', result['sync_error'])
        else:
            print('Авторизация и синхронизация: OK. Активных слушателей:', result.get('listeners', 0))
    finally:
        try:
            request('/api/logout', {}, 'POST')
        except Exception:
            pass


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--address', required=True, help='IP ноды, указанный в панели')
    parser.add_argument('--port', type=int, required=True)
    parser.add_argument('--data', default='/var/lib/vexus-node')
    parser.add_argument('--panel', help='URL панели для проверки или исправления записи')
    parser.add_argument('--node-id')
    parser.add_argument('--username', default='admin')
    parser.add_argument('--password-file', help='Необязательный локальный файл пароля для автоматизации')
    parser.add_argument('--repair', action='store_true', help='Согласовать файл ключа и запись панели с проверенным работающим ключом')
    args = parser.parse_args()
    if not hasattr(os, 'geteuid') or os.geteuid() != 0:
        raise ValueError('Запустите от root на проблемной ноде')
    if not 1 <= args.port <= 65535:
        raise ValueError('Некорректный порт')
    directories = [Path(args.data)]
    for pid, executable, data in listener_info(args.port):
        print('Процесс на порту:', executable, 'PID:', pid, 'каталог данных:', data or 'не определён')
        if data and data not in directories:
            directories.append(data)
    candidates = []
    for directory in directories:
        if not (directory / 'api-cert.pem').is_file():
            continue
        values = []
        try:
            values.append(('api-token.txt', (directory / 'api-token.txt').read_text().strip()))
        except OSError:
            pass
        try:
            values.append(('connection.json', json.loads((directory / 'connection.json').read_text())['api_key'].strip()))
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            pass
        tried = set()
        for source, token in values:
            if token in tried:
                continue
            tried.add(token)
            print('Проверка', str(directory / source), '· длина:', len(token), '· SHA256:', fingerprint(token))
            for host in dict.fromkeys(['127.0.0.1', args.address]):
                try:
                    status = node_status(directory, host, args.port, token)
                    print('Ключ принят:', source, '· адрес:', host, '· версия ноды:', status['version'])
                    candidates.append((directory, source, token))
                    break
                except (OSError, ValueError) as error:
                    # URLs and status codes are diagnostic; no tokens are included.
                    print(' ', host, type(error).__name__, str(error))
            if candidates:
                break
        if candidates:
            break
    if not candidates:
        raise ValueError('Ни один сохранённый ключ не принят. Вероятно, запущен другой экземпляр/контейнер или ключ процесса отличается от файлов. Процесс не перезапускался; пришлите этот вывод')
    directory, source, token = candidates[0]
    if args.panel:
        pair_panel(args, directory, token)
    elif args.repair:
        reconcile_key(directory, token)
        print('Ключ на диске проверен. Для исправления записи панели также задайте --panel')
    print('Проверка завершена. Процессы и активные сессии не перезапускались.')


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print('Ошибка:', error, file=sys.stderr)
        sys.exit(1)
