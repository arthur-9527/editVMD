"""视频预览落盘；主模型经 relay 直接查看本轮授权图片，SDK 历史只留路径与文本。"""
from __future__ import annotations

import json
import logging
import secrets
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

import requests

log = logging.getLogger(__name__)


class VideoImages:
    """仅按本轮生成的引用和精确路径读取，不接受任意本地路径。"""
    def __init__(self):
        self._cache = {}
        self._lock = threading.Lock()
        self._folder = None

    def save(self, ref, image):
        import cv2
        h, w = image.shape[:2]
        for limit, quality in ((1280, 85), (960, 72), (640, 60)):
            scale = min(1, limit / max(w, h))
            resized = cv2.resize(image, (max(1, round(w * scale)), max(1, round(h * scale))))
            ok, encoded = cv2.imencode('.jpg', resized, [cv2.IMWRITE_JPEG_QUALITY, quality])
            if ok and encoded.nbytes <= 240 * 1024:
                with self._lock:
                    if self._folder is None:
                        self._folder = TemporaryDirectory(prefix='editvmd-preview-')
                    file = Path(self._folder.name) / (secrets.token_hex(12) + '.jpg')
                    file.write_bytes(encoded.tobytes())
                    if len(self._cache) >= 24:
                        old = next(iter(self._cache))
                        Path(old).unlink(missing_ok=True)
                        del self._cache[old]
                    self._cache[str(file)] = ref
                    return str(file)
        raise ValueError('预览过大，请缩小取样范围')

    def close(self):
        with self._lock:
            self._cache.clear()
            if self._folder is not None:
                self._folder.cleanup()
                self._folder = None

    def lookup(self, ref, path):
        with self._lock:
            if not isinstance(path, str) or not ref or self._cache.get(path) != ref:
                return None
            file = Path(path)
            if file.is_file() and not file.is_symlink():
                return file.read_bytes()
        return None


def _result_tickets(content) -> list[str]:
    """从工具结果文本里取图片凭证；只认 JSON 回执中的 image_ticket / image_tickets。"""
    texts: list[str] = []
    if isinstance(content, list):
        texts = [b['text'] for b in content
                 if isinstance(b, dict) and b.get('type') == 'text' and isinstance(b.get('text'), str)]
    elif isinstance(content, str):
        texts = [content]
    tickets: list[str] = []
    for text in texts:
        try:
            data = json.loads(text)
        except (ValueError, TypeError):
            continue
        if not isinstance(data, dict):
            continue
        single = data.get('image_ticket')
        if isinstance(single, str):
            tickets.append(single)
        batch = data.get('image_tickets')
        if isinstance(batch, list):
            tickets.extend(t for t in batch if isinstance(t, str))
    return tickets


def inject_ticket_images(messages, scope) -> None:
    """仅最新一条带工具结果的消息：把已授权凭证换成图片块。

    伪造、跨会话或已失效的凭证不注入；旧历史里的真实图片块由 strip_media 先剥离。"""
    resolve = getattr(scope, 'image_blocks', None)
    if not callable(resolve):
        return
    for message in reversed(messages):
        blocks = message.get('content')
        if not isinstance(blocks, list):
            continue
        results = [b for b in blocks if isinstance(b, dict) and b.get('type') == 'tool_result']
        if not results:
            continue
        for block in results:
            tickets = _result_tickets(block.get('content'))
            if not tickets:
                continue
            images = resolve(tickets)
            if not images:
                continue
            content = block.get('content')
            if isinstance(content, list):
                content.extend(images)
            elif isinstance(content, str):
                block['content'] = [{'type': 'text', 'text': content}, *images]
            else:
                block['content'] = images
        break


def strip_media(messages):
    """包括恢复的旧 SDK 历史；工具结果中的图片也不能传入主模型。"""
    for message in messages:
        blocks = message.get('content')
        if not isinstance(blocks, list):
            continue
        for block in blocks:
            if block.get('type') in ('image', 'video'):
                block.clear()
                block.update(type='text', text='媒体已省略')
            elif block.get('type') == 'tool_result':
                strip_media([block])


class _Handler(BaseHTTPRequestHandler):
    timeout = 30

    def log_message(self, *args):
        pass

    def do_POST(self):
        relay = self.server
        url = urlsplit(self.path)
        if url.path not in ('/v1/messages', '/v1/messages/count_tokens') or not secrets.compare_digest(
                self.headers.get('Authorization', '').encode(), b'Bearer ' + relay.token.encode()):
            self.send_error(403)
            return
        try:
            size = int(self.headers.get('Content-Length', '0'))
            if not 0 < size <= 64 * 1024 * 1024:
                self.send_error(413)
                return
            payload = json.loads(self.rfile.read(size))
            strip_media(payload['messages'])
            inject_ticket_images(payload['messages'], relay.scope)
            body = json.dumps(payload, ensure_ascii=False, separators=(',', ':')).encode()
        except (ValueError, KeyError, TypeError, AttributeError):
            self.send_error(400)
            return
        headers = {k: v for k, v in self.headers.items() if k.lower().startswith(('anthropic-', 'x-stainless-'))
                   or k.lower() in ('accept', 'user-agent', 'content-type', 'x-app', 'x-client-request-id')}
        headers.update(Authorization='Bearer ' + relay.api_key, **{'Accept-Encoding': 'identity'})
        started = False
        try:
            with requests.post(relay.base + url.path + ('?' + url.query if url.query else ''),
                               data=body, headers=headers, stream=True, allow_redirects=False,
                               timeout=(15, 600)) as response:
                self.send_response(response.status_code)
                for key, value in response.headers.items():
                    if key.lower() in ('content-type', 'request-id', 'retry-after') or key.lower().startswith('anthropic-'):
                        self.send_header(key, value)
                self.end_headers()
                started = True
                for chunk in response.iter_content(chunk_size=None):
                    self.wfile.write(chunk)
        except requests.RequestException as exc:
            log.warning('model_forward_error type=%s', type(exc).__name__)
            if not started:
                self.send_error(502)
        except OSError:
            pass


class VideoRelay(ThreadingHTTPServer):
    """每个 SDK 连接一个回环端口和临时令牌；目的地址仅来自应用配置。"""
    def __init__(self, env, scope):
        super().__init__(('127.0.0.1', 0), _Handler)
        self.scope = scope
        self.base = env['ANTHROPIC_BASE_URL'].rstrip('/')
        self.api_key = env['ANTHROPIC_AUTH_TOKEN']
        self.token = secrets.token_hex(32)
        env.update(ANTHROPIC_BASE_URL=f'http://127.0.0.1:{self.server_port}',
                   ANTHROPIC_AUTH_TOKEN=self.token, NO_PROXY='127.0.0.1,localhost', no_proxy='127.0.0.1,localhost')
        threading.Thread(target=self.serve_forever, args=(.1,), daemon=True).start()

    def close(self):
        self.shutdown()
        self.server_close()
