"""Build distributable panel and standalone Linux node assets; never package local state."""
import argparse
import hashlib
import os
from pathlib import Path
import re
import subprocess
import tarfile

ROOT = Path(__file__).resolve().parents[1]


def build(version, skip_frontend=False):
    if not re.fullmatch(r'v\d+\.\d+\.\d+(?:[.-][A-Za-z0-9.-]+)?', version):
        raise ValueError('Expected a version such as v0.1.0')
    out = ROOT / 'release'
    out.mkdir(exist_ok=True)
    if not skip_frontend:
        npm = 'npm.cmd' if os.name == 'nt' else 'npm'
        subprocess.run([npm, 'run', 'build'], cwd=ROOT / 'frontend', check=True)
    if not (ROOT / 'frontend/dist/index.html').is_file():
        raise RuntimeError('Missing frontend build')
    panel = out / 'vexus-panel.tar.gz'
    def metadata(item):
        item.uid = item.gid = 0
        item.uname = item.gname = 'root'
        item.mode = 0o755 if item.isdir() else 0o644
        return item

    with tarfile.open(panel, 'w:gz') as archive:
        for name in ['__init__.py', 'main.py', 'access.py', 'requirements.txt']:
            archive.add(ROOT / 'backend' / name, 'backend/' + name, filter=metadata)
        archive.add(ROOT / 'frontend/dist', 'frontend/dist', filter=metadata)
    assets = [panel]
    for arch in ['amd64', 'arm64']:
        target = out / f'vexus-node-linux-{arch}'
        env = {**os.environ, 'GOOS': 'linux', 'GOARCH': arch, 'CGO_ENABLED': '0'}
        subprocess.run(['go', 'build', '-trimpath', '-ldflags=-s -w', '-o', str(target), '.'],
                       cwd=ROOT / 'node', env=env, check=True)
        assets.append(target)
    (out / 'VERSION').write_text(version + '\n', encoding='utf-8')
    assets.append(out / 'VERSION')
    (out / 'SHA256SUMS').write_text(''.join(f'{hashlib.sha256(p.read_bytes()).hexdigest()}  {p.name}\n' for p in assets), encoding='ascii')
    for path in assets:
        print(f'{path.name}: {path.stat().st_size:,} bytes')
    print('Checksums:', out / 'SHA256SUMS')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--version', default='v0.3.0')
    parser.add_argument('--skip-frontend-build', action='store_true')
    args = parser.parse_args()
    build(args.version, args.skip_frontend_build)
