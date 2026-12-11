from pathlib import Path
import ssl
from demo_servers import HTTP
from http.server import ThreadingHTTPServer

ROOT = Path(__file__).resolve().parents[1]
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain(ROOT / 'node/data/api-cert.pem', ROOT / 'node/data/api-key.pem')
server = ThreadingHTTPServer(('127.0.0.1', 18443), HTTP)
server.label = 'tls-upstream'
server.socket = context.wrap_socket(server.socket, server_side=True)
print('TLS demo upstream on 127.0.0.1:18443', flush=True)
server.serve_forever()
