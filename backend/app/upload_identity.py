"""上传和预检共用的内容标识。路径编码与前端 fingerprints.ts 保持一致。"""
import hashlib
from collections.abc import Iterable

from sqlalchemy import text
from sqlalchemy.orm import Session


def lock_upload(session: Session, digest: str) -> None:
    """持有到提交/回滚；跨进程串行化查重到写入之间的窗口。"""
    if session.get_bind().dialect.name == 'postgresql':
        session.execute(text('SELECT pg_advisory_xact_lock(:key)'), {'key': int(digest[:15], 16)})
    elif session.get_bind().dialect.name == 'sqlite':
        connection = session.connection()
        if not connection.connection.driver_connection.in_transaction:
            connection.exec_driver_sql('BEGIN IMMEDIATE')


def package_digest(pmx: str, entries: Iterable[tuple[str, str]]) -> str:
    # 忽略目录选择器附加的一层公共根目录。UTF-8 转 hex 后按 ASCII 排序。
    files = list(entries)
    root = pmx.partition('/')[0] + '/'
    if not all(path.startswith(root) for path, _ in files):
        root = ''

    def key(path: str) -> str:
        return path.removeprefix(root).encode('utf-8').hex()

    lines = sorted(f'{key(path)}:{digest}' for path, digest in files)
    return hashlib.sha256('\n'.join([key(pmx), *lines]).encode('ascii')).hexdigest()
