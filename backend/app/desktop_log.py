"""Desktop diagnostics: only emit metadata, never request bodies or raw SDK messages."""
import logging
import re
import sys
import time
from contextvars import ContextVar

request_id = ContextVar('desktop_request', default='-')


def event(action: str, **fields) -> None:
    if sys.stderr is None:
        return
    values = ' '.join(f'{key}={value}' for key, value in fields.items())
    try:
        print(f'EDITVMD_EVENT req={request_id.get()} {action} {values}', file=sys.stderr, flush=True)
    except (OSError, ValueError):
        pass


class OperationLog(logging.Handler):
    def emit(self, record):
        if 'app' not in record.pathname.replace('\\', '/').split('/'):
            return
        fields = dict(level=record.levelname, source=f'{record.module}.{record.funcName}:{record.lineno}')
        for stage in ('capture_preflight', 'capture_upload', 'glb_to_vmd', 'ai_result_error', 'ai_result_ok'):
            if record.msg == stage:
                fields['stage'] = stage
                break
        if record.module == 'media' and isinstance(record.msg, str):
            if record.msg.startswith('[media] 转换失败'):
                fields['stage'] = 'conversion_failed'
                if isinstance(record.args, tuple) and len(record.args) > 1:
                    code = getattr(record.args[1], 'code', '')
                    if isinstance(code, str) and re.fullmatch('[a-z_]{1,60}', code):
                        fields['code'] = code
            elif record.msg.startswith('[media] 转换完成'):
                fields['stage'] = 'conversion_done'
        if record.exc_info and record.exc_info[0]:
            fields['error'] = record.exc_info[0].__name__
            exit_code = getattr(record.exc_info[1], 'exit_code', None)
            if isinstance(exit_code, int):
                fields['exit_code'] = exit_code
        if record.module == 'session' and record.funcName == 'start':
            fields['stage'] = 'cli_connect'
        event('operation', **fields)


class RequestLog:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope['type'] != 'http':
            return await self.app(scope, receive, send)
        raw = dict(scope['headers']).get(b'x-editvmd-request', b'')
        token = request_id.set(raw.decode() if re.fullmatch(rb'[0-9]{1,20}', raw) else '-')
        start = time.monotonic()
        status = 500

        async def respond(message):
            nonlocal status
            if message['type'] == 'http.response.start':
                status = message['status']
            await send(message)

        try:
            await self.app(scope, receive, respond)
        except Exception as exc:
            event('exception', error=type(exc).__name__)
            raise
        finally:
            route = getattr(scope.get('route'), 'path', 'unmatched')
            event('http', method=scope['method'], route=route, status=status,
                  ms=int((time.monotonic() - start) * 1000))
            request_id.reset(token)
