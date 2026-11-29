"""One-command local jury demo: python demo.py (Python + Node.js required)."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import venv

ROOT=Path(__file__).resolve().parent
DATA=ROOT/'.bovid-demo'


def run(command, *, cwd=ROOT, env=None):
    batch=os.name=='nt' and str(command[0]).lower().endswith(('.cmd','.bat'))
    subprocess.run([str(arg) for arg in command],cwd=cwd,env=env,check=True,shell=batch)


def main():
    parser=argparse.ArgumentParser(description='Run an isolated artificial BoviD demo for review')
    parser.add_argument('--port',type=int,default=8000)
    parser.add_argument('--host',choices=['127.0.0.1','0.0.0.0'],default='127.0.0.1',help='0.0.0.0 allows devices on your network to use this one server')
    parser.add_argument('--prepare-only',action='store_true',help='Install, build and prepare; do not start HTTP')
    args=parser.parse_args()
    if sys.version_info<(3,11):raise RuntimeError('Python 3.11+ is required')
    if not 1<=args.port<=65535:raise RuntimeError('Port must be 1..65535')
    node=shutil.which('node');npm=shutil.which('npm')
    if not node or not npm:raise RuntimeError('Install Node.js >=22.13.0 with npm first')
    version=subprocess.check_output([node,'--version'],text=True).strip().lstrip('v')
    major,minor=map(int,version.split('.')[:2])
    if not (major>22 or (major==22 and minor>=13)):
        raise RuntimeError('Node.js >=22.13.0 is required; found '+version)
    if not args.prepare_only:
        with socket.socket() as sock:
            try:sock.bind((args.host,args.port))
            except OSError:raise RuntimeError(f'Port {args.port} is busy. Stop the old server or use --port 8001')
    DATA.mkdir(exist_ok=True)
    python=DATA/'venv'/('Scripts/python.exe' if os.name=='nt' else 'bin/python')
    if not python.exists():venv.EnvBuilder(with_pip=True).create(DATA/'venv')
    environment={**os.environ,'BOVID_DB':str(DATA/'demo.db'),'BOVID_SEED_USERS':'0',
        'BOVID_ALLOWED_ORIGINS':f'http://localhost:{args.port},http://127.0.0.1:{args.port}',
        'VITE_API_URL':'','PYTHONIOENCODING':'utf-8'}
    digest=hashlib.sha256()
    for path in (ROOT/'backend/requirements-dev.txt',ROOT/'backend/requirements.txt',ROOT/'frontend/package-lock.json'):
        digest.update(path.read_bytes())
    fingerprint=digest.hexdigest();stamp=DATA/'dependencies.json'
    cached=json.loads(stamp.read_text()) if stamp.exists() else {}
    if cached.get('fingerprint')!=fingerprint or not (ROOT/'frontend/node_modules').exists():
        run([python,'-m','pip','install','-r',ROOT/'backend/requirements-dev.txt'],env=environment)
        run([npm,'ci'],cwd=ROOT/'frontend',env=environment)
        stamp.write_text(json.dumps({'fingerprint':fingerprint}))
    run([npm,'run','build'],cwd=ROOT/'frontend',env=environment)
    run([python,ROOT/'backend/demo_data.py','--directory',DATA],env=environment)
    if args.prepare_only:
        print('Preparation complete; no server started.');return
    print(f'\nOpen http://localhost:{args.port} (artificial demo; Ctrl+C to stop)',flush=True)
    if args.host=='0.0.0.0': print('Other devices: use this computer LAN IP and the same port. localhost always points to the device opening the page.',flush=True)
    run([python,'-m','uvicorn','main:app','--host',args.host,'--port',str(args.port),'--workers','1'],cwd=ROOT/'backend',env=environment)


if __name__=='__main__':
    try:main()
    except KeyboardInterrupt:pass
    except (RuntimeError,subprocess.CalledProcessError) as exc:
        print('Demo startup failed:',exc,file=sys.stderr);sys.exit(1)
