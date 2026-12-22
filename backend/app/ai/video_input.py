"""SDK 保存文本路径；仅在转发当前模型的 Messages 请求时附加本轮选中的图。"""
from __future__ import annotations

import base64
import json
import logging
import secrets
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

import requests

log = logging.getLogger('editvmd.ai.video')
_VIEW = 'mcp__editvmd__view_image'
_PREVIEWS = {_VIEW, 'mcp__editvmd__inspect_video', 'mcp__editvmd__analyze_video_for_capture'}


class VideoImages:
    """每轮一个实例。只允许解析本轮已生成的虚拟路径，不接受文件系统路径。"""
    def __init__(self):
        self._cache = {}
        self._lock = threading.Lock()

    def save(self, ref, image):
        import cv2
        h, w = image.shape[:2]
        for limit, quality in ((1280, 85), (960, 72), (640, 60)):
            scale = min(1, limit / max(w, h))
            resized = cv2.resize(image, (max(1, round(w * scale)), max(1, round(h * scale))))
            ok, encoded = cv2.imencode('.jpg', resized, [cv2.IMWRITE_JPEG_QUALITY, quality])
            if ok and encoded.nbytes <= 240 * 1024:
                path = f'preview/{secrets.token_hex(12)}.jpg'
                with self._lock:
                    if len(self._cache) >= 24:
                        self._cache.pop(next(iter(self._cache)))
                    self._cache[path] = (ref, encoded.tobytes())
                return path
        raise ValueError('预览过大，请缩小取样范围')

    def lookup(self, ref, path):
        if not isinstance(path, str):
            return None
        with self._lock:
            item = self._cache.get(path)
        return item[1] if item and item[0] == ref else None

    def attach(self, messages, *, allow_images=True):
        """只修改本次反序列化的请求副本，不修改 CLI 的消息或会话文件。"""
        calls = {}
        count = 0
        for msg in messages:
            blocks = msg.get('content')
            if not isinstance(blocks, list):
                continue
            for block in blocks:
                if block.get('type') == 'tool_use' and msg.get('role') == 'assistant':
                    calls[block['id']] = block
                if block.get('type') != 'tool_result':
                    continue
                call = calls.get(block.get('tool_use_id'), {})
                if call.get('name') not in _PREVIEWS:
                    continue
                content = block.get('content', [])
                # 兼容旧 SDK 会话中已落盘的视频图片。
                if isinstance(content, list):
                    content = [x for x in content if x.get('type') != 'image']
                    block['content'] = content or '历史预览已省略'
                if (not allow_images or msg is not messages[-1] or msg.get('role') != 'user'
                        or call['name'] != _VIEW or block.get('is_error')):
                    continue
                args = call.get('input') or {}
                data = self.lookup(args.get('reference'), args.get('path'))
                if not data or count >= 3:
                    block.update(is_error=True, content='预览失效或超过每次三张限制，请重新取帧或分批查看')
                    continue
                if isinstance(content, str):
                    content = [{'type': 'text', 'text': content}]
                block['content'] = [*content, {'type': 'image', 'source': {
                    'type': 'base64', 'media_type': 'image/jpeg', 'data': base64.b64encode(data).decode('ascii')}}]
                count += 1
                log.info('video_view jpeg_bytes=%d', len(data))
        return count


class _Handler(BaseHTTPRequestHandler):
    timeout = 30

    def log_message(self, *args):
        pass  # 不记录 URL、鉴权和消息正文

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
            body = self.rfile.read(size)
            if b'__view_image' in body or b'__inspect_video' in body or b'__analyze_video_for_capture' in body:
                payload = json.loads(body)
                relay.scope.images.attach(payload['messages'], allow_images=url.path == '/v1/messages')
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
            pass  # CLI 中断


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
