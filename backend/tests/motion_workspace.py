"""Optional browser / FastAPI / disposable PostgreSQL regression. Run as a non-root user."""
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import threading
import time

import uvicorn
from fastapi import FastAPI

ROOT = Path(__file__).resolve().parents[2]


def check_workspace(tmp: Path):
    # Set the test paths before any application imports. Do not run the regular startup hooks.
    dsn = f'postgresql+psycopg2:///postgres?host={tmp}'
    os.environ.update(EDITVMD_DATABASE_URL=dsn, EDITVMD_STORAGE=str(tmp / 'storage'))
    from app.config import settings
    from app.db import Base, engine
    from app.routers import library, workspace

    if settings.storage_root != tmp / 'storage' or settings.database_url != dsn:
        raise RuntimeError('Test settings did not take effect')
    settings.blobs_dir.mkdir(parents=True)
    Base.metadata.create_all(engine)
    app = FastAPI()
    app.include_router(library.router)
    app.include_router(workspace.router)
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        server = uvicorn.Server(uvicorn.Config(app, log_level='warning', lifespan='off'))
        thread = threading.Thread(target=server.run, kwargs={'sockets': [sock]}, daemon=True)
        thread.start()
        try:
            for _ in range(200):
                if server.started:
                    break
                time.sleep(0.05)
            else:
                raise RuntimeError('Test API did not start')
            subprocess.run(['node', str(ROOT / 'frontend/tests/motion-workspace.mjs'),
                            str(sock.getsockname()[1])], check=True, timeout=80)
        finally:
            server.should_exit = True
            thread.join(5)
            engine.dispose()


if __name__ == '__main__':
    pg = Path(subprocess.check_output(['pg_config', '--bindir'], text=True).strip())
    with tempfile.TemporaryDirectory(prefix='editvmd-', dir='/tmp') as directory:
        tmp = Path(directory)
        data = tmp / 'pg'
        subprocess.run([pg / 'initdb', '-D', data, '--auth-local=peer', '--auth-host=reject',
                        '--no-locale', '--encoding=UTF8'], check=True, stdout=subprocess.DEVNULL)
        ctl = [pg / 'pg_ctl', '-D', data, '-w']
        subprocess.run([*ctl, '-l', tmp / 'log', '-o', f"-k {tmp} -c listen_addresses=''", 'start'], check=True)
        try:
            check_workspace(tmp)
        finally:
            subprocess.run([*ctl, '-m', 'fast', 'stop'], check=True)
