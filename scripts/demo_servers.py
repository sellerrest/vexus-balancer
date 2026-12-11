"""Local upstreams for an interactive, real traffic demo. No generated metrics."""
import json
import socketserver
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class HTTP(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def do_GET(self):
        value = {'server': self.server.label, 'path': self.path, 'host': self.headers.get('Host'),
                 'referer': self.headers.get('Referer'), 'time': time.time()}
        if self.path == '/load':
            value = {'load': .25 if self.server.label == 'backend-a' else .5}
        body = json.dumps(value).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_):
        pass


class UDP(socketserver.BaseRequestHandler):
    def handle(self):
        data, sock = self.request
        sock.sendto(b'vexus-udp: ' + data, self.client_address)


if __name__ == '__main__':
    for port, label in [(18080, 'backend-a'), (18081, 'backend-b')]:
        server = ThreadingHTTPServer(('127.0.0.1', port), HTTP)
        server.label = label
        threading.Thread(target=server.serve_forever, daemon=True).start()
    udp = socketserver.ThreadingUDPServer(('127.0.0.1', 18082), UDP)
    print('Demo upstreams: HTTP 127.0.0.1:18080 / :18081, UDP :18082', flush=True)
    udp.serve_forever()
