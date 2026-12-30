"""模型视觉自检：用一张随机生成的合成色块图验证模型能否正确识图。

设计要点
--------
* 走 video_input.py 同一条 Anthropic /v1/messages 通道（Bearer + 短超时 +
  allow_redirects=False），但不发送会话、路径或工具；图片只在内存中生成
  （PIL → PNG → base64），不落盘。
* 判定只看「答案是否等于预期颜色」，任意文本一律视为未通过。
* 400/422 时再用一个极小文本请求澄清：文本可用 → 模型拒图（vision）；
  文本同样失败 → 按状态码归类（模型 / 路径 / 鉴权等）。
* 错误只落固定中文文案（超时 / 网络 / 鉴权 / 模型 / 路径 / 配额 / 拒图 /
  未验证），绝不回显上游响应、接口地址或密钥。
* 结果原子持久化到 storage_root/ai_model_check.json，仅存配置指纹
  （sha256(url+model+key)），不存原文；AI 配置变化即作废
  （见 model_check.invalidate）。
* 网络请求绝不持有配置锁：先在锁内取一致性快照，锁外请求，落盘前再核对
  指纹与代数（generation），防止旧配置的结果晚到覆盖（stale write），
  也防止两次自检交错读取到混搭配置。
"""

from __future__ import annotations

import base64
import hashlib
import io
import json
import logging
import os
import random
import re
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

import requests

from .vision_budget import vision_budget

log = logging.getLogger("editvmd.ai.model_check")

RESULT_FILENAME = 'ai_model_check.json'
# 视觉模型可能先输出较长思考过程，再输出最终答案；给足预算和等待时间，
# 避免在思考阶段触发 max_tokens 而没有 text 块。
CONNECT_TIMEOUT = 5
READ_TIMEOUT = 45
PROBE_READ_TIMEOUT = 10

# (色块字符, RGB, 可接受答案)。答案集合刻意收紧：只认这些词。
_PALETTE = (
    ('红', (214, 69, 65), ('红', '红色', 'red')),
    ('绿', (76, 175, 80), ('绿', '绿色', 'green')),
    ('蓝', (66, 133, 244), ('蓝', '蓝色', 'blue')),
    ('黄', (244, 180, 0), ('黄', '黄色', 'yellow')),
    ('紫', (156, 39, 176), ('紫', '紫色', 'purple', 'violet')),
    ('橙', (255, 152, 0), ('橙', '橙色', 'orange')),
    ('黑', (33, 33, 33), ('黑', '黑色', 'black')),
)

# 固定安全文案：按 error_code 取值，绝不拼接上游内容或配置原文。
_ERRORS = {
    'incomplete': 'AI 配置不完整，请先填写接口地址、模型与 API Key。',
    'timeout': '连接模型超时，请检查网络后重试。',
    'network': '无法连接模型服务，请检查接口地址与网络。',
    'auth': 'API Key 认证失败，请检查密钥是否正确。',
    'model': '模型名称不可用，请检查模型配置。',
    'path': '请检查接口是否支持 /v1/messages，以及模型名称是否正确。',
    'quota': '模型额度不足或请求过于频繁，请稍后重试。',
    'vision': '模型无法处理图片输入，可能不支持视觉能力。',
    'unverified': '模型未给出正确的识图答案，自检未通过。',
}

_REFUSES_VISION = re.compile(
    r'(无法|不能|不支持|抱歉)[^，。,;；]{0,14}'
    r'(查看|识别|看到|感知|观察|处理|分析|解读)[^，。,;；]{0,8}(图片|图像|照片|视觉|图)')
_NOISE_RE = re.compile(r'[^0-9a-zA-Z\u4e00-\u9fff]+')
# 用于发现「答非所问」：答案里混入了其它颜色词（如「不是红色是蓝色」）。
_COLOR_WORDS_RE = re.compile(
    r'红|绿|蓝|黄|紫|橙|黑|白|青|'
    r'red|blue|green|yellow|purple|violet|orange|black|white|cyan|pink|brown|gray|grey',
    re.I)

_lock = threading.Lock()      # 保护 _last / _running_fp / _generation / _notifier
_run_lock = threading.Lock()  # 自检串行化（网络在一切锁之外执行）
_generation = 0
_last: dict[str, Any] | None = None  # 含 fingerprint 的最近一次结果
_running_fp: str | None = None
_notifier: Any = None


# ---------------------------------------------------------------- 配置快照

def _ai_config_snapshot(settings: Any) -> tuple[str, str, str]:
    """直接读 settings 的 AI 连接三要素（配置全部来自 .env，无运行期覆盖）。"""
    return (str(getattr(settings, 'ai_base_url', '') or ''),
            str(getattr(settings, 'ai_model', '') or ''),
            str(getattr(settings, 'ai_api_key', '') or ''))


# ---------------------------------------------------------------- 公开接口

def set_notifier(fn: Any) -> None:
    """注册状态推送回调（ai/router 用它经 SSE 通知客户端）。"""
    global _notifier
    _notifier = fn


def result_path(settings: Any) -> Path:
    return Path(settings.storage_root) / RESULT_FILENAME


def current_fingerprint(settings: Any) -> str:
    url, model, key = _ai_config_snapshot(settings)
    return _fingerprint(url, model, key)


def state(settings: Any) -> dict[str, Any]:
    """当前已保存配置对应的自检状态（公开视图：不含指纹 / 密钥 / 上游内容）。"""
    fingerprint = current_fingerprint(settings)
    with _lock:
        if _running_fp == fingerprint:
            return {**_unchecked(), 'status': 'checking'}
        last = _last
    if last and last.get('fingerprint') == fingerprint:
        return _public(last)
    record = _read_file(settings)
    if record and record.get('fingerprint') == fingerprint:
        return _public(record)
    return _unchecked()


def start_check(settings: Any) -> threading.Thread | None:
    """配置保存后触发的后台自检（非阻塞）。配置不完整则跳过，返回 None。"""
    url, model, key = _ai_config_snapshot(settings)
    if not (url and model and key):
        return None

    def run() -> None:
        try:
            perform_check(settings)
        except Exception:  # noqa: BLE001 - 后台线程异常只记日志
            log.warning('model_check_background_failed', exc_info=True)

    thread = threading.Thread(target=run, daemon=True, name='ai-model-check')
    thread.start()
    return thread


def invalidate(settings: Any) -> None:
    """AI 连接配置变化后作废旧结果：删文件 + 清内存 + 代数自增。

    代数自增使仍在途的旧配置自检在落盘前被丢弃（见 _finish）。
    """
    global _last, _running_fp, _generation
    with _lock:
        _generation += 1
        _last = None
        _running_fp = None
    try:
        result_path(settings).unlink(missing_ok=True)
    except OSError:
        log.warning('model_check_invalidate_failed', exc_info=True)


def perform_check(settings: Any) -> dict[str, Any]:
    """对当前已保存配置执行一次视觉自检（同步、短超时），返回公开结果。"""
    global _running_fp
    with _lock:
        generation = _generation
    with _run_lock:
        started = time.monotonic()
        url, model, key = _ai_config_snapshot(settings)
        if not (url and model and key):
            return _public(_result('failed', 'incomplete', started))
        with _lock:
            if generation != _generation:
                return _unchecked()
            fingerprint = _fingerprint(url, model, key)
            _running_fp = fingerprint
        _notify(settings)
        try:
            record = _check_once(url, model, key, started)
        except Exception:  # noqa: BLE001 - 自检不得向外抛错（含本地依赖缺失）
            log.warning('model_check_unexpected_error')
            record = _result('failed', 'unverified', started)
        return _finish(settings, generation, fingerprint, record)


# ---------------------------------------------------------------- 内部实现

def _fingerprint(url: str, model: str, key: str) -> str:
    return hashlib.sha256(f'{url}\n{model}\n{key}'.encode('utf-8')).hexdigest()


def make_probe() -> dict[str, Any]:
    """随机生成一张简单色块图（仅内存），返回 base64 PNG、提问与可接受答案。"""
    from PIL import Image, ImageDraw

    char, rgb, answers = random.choice(_PALETTE)
    canvas = Image.new('RGB', (320, 320), 'white')
    draw = ImageDraw.Draw(canvas)
    size = random.randint(120, 170)
    left = random.randint(40, 280 - size)
    top = random.randint(40, 280 - size)
    if random.random() < 0.5:
        draw.ellipse((left, top, left + size, top + size), fill=rgb)
        shape = '圆形'
    else:
        draw.rectangle((left, top, left + size, top + size), fill=rgb)
        shape = '方形'
    buffer = io.BytesIO()
    canvas.save(buffer, format='PNG')
    return {
        'image_b64': base64.b64encode(buffer.getvalue()).decode('ascii'),
        'question': f'这张图里只有一个彩色{shape}。它是什么颜色？只回答颜色名称，不要输出其它内容。',
        'answers': answers,
        'char': char,
    }


def evaluate_answer(text: Any, probe: dict[str, Any]) -> str:
    """'correct' / 'wrong' / 'refusal'：只认预期颜色，任意文本不算通过。"""
    raw = str(text or '').strip()
    if not raw:
        return 'wrong'
    if _REFUSES_VISION.search(raw):
        return 'refusal'
    flat = _NOISE_RE.sub('', raw).lower()
    if not flat or len(flat) > 24:
        return 'wrong'
    if flat.startswith(('不', '非', '无')) or '不是' in flat or '并非' in flat:
        return 'wrong'
    tokens = {m.group(0) for m in _COLOR_WORDS_RE.finditer(flat)}
    expected = {str(a).lower() for a in probe.get('answers', ())}
    # 混入其它颜色词（答非所问）或没命中任何预期颜色词都不算通过。
    if not tokens or tokens - expected:
        return 'wrong'
    return 'correct' if tokens & expected else 'wrong'


def _headers(key: str) -> dict[str, str]:
    return {'Authorization': f'Bearer {key}', 'anthropic-version': '2023-06-01',
            'Content-Type': 'application/json'}


def _extract_text(payload: Any) -> str:
    return '\n'.join(b['text'] for b in payload['content'] if b.get('type') == 'text').strip()


def _status_error(status: int) -> str | None:
    """HTTP 状态码 → 安全错误码；仅 400/422 返回 None（需文本探测澄清）。"""
    if status in (401, 403):
        return 'auth'
    if status in (404, 405):
        return 'path'
    if status == 429:
        return 'quota'
    if status >= 500:
        return 'network'
    if 300 <= status < 400:
        return 'path'
    if status in (400, 422):
        return None
    return 'unverified'


def _text_probe(url: str, model: str, key: str) -> str | None:
    """400/422 时用极小文本请求澄清：成功（None）= 连接与模型可用、图片被拒；
    失败则返回归类错误码。探测结果文本不落盘、不外显。"""
    payload = {'model': model, 'max_tokens': 8,
               'messages': [{'role': 'user', 'content': [{'type': 'text', 'text': '只回复：好'}]}]}
    try:
        response = requests.post(url.rstrip('/') + '/v1/messages', json=payload,
                                 headers=_headers(key),
                                 timeout=(CONNECT_TIMEOUT, PROBE_READ_TIMEOUT),
                                 allow_redirects=False)
    except requests.Timeout:
        return 'timeout'
    except requests.RequestException:
        return 'network'
    if response.status_code == 200:
        try:
            return None if _extract_text(response.json()) else 'unverified'
        except (ValueError, KeyError, TypeError, AttributeError):
            return 'unverified'
    return _status_error(response.status_code) or 'model'


def _check_once(url: str, model: str, key: str, started: float) -> dict[str, Any]:
    probe = make_probe()
    content = [
        {'type': 'image', 'source': {'type': 'base64', 'media_type': 'image/png',
                                     'data': probe['image_b64']}},
        {'type': 'text', 'text': probe['question']},
    ]
    payload = {'model': model, **vision_budget(url, model),
               'messages': [{'role': 'user', 'content': content}]}
    try:
        response = requests.post(url.rstrip('/') + '/v1/messages', json=payload,
                                 headers=_headers(key),
                                 timeout=(CONNECT_TIMEOUT, READ_TIMEOUT),
                                 allow_redirects=False)
    except requests.exceptions.Timeout:
        return _result('failed', 'timeout', started)
    except requests.exceptions.RequestException:
        return _result('failed', 'network', started)
    if response.status_code != 200:
        code = _status_error(response.status_code)
        if code is None:
            # 400/422：用极小文本请求澄清是拒图还是配置问题。
            code = _text_probe(url, model, key) or 'vision'
        return _result('failed', code, started)
    try:
        answer = _extract_text(response.json())
    except (ValueError, KeyError, TypeError, AttributeError):
        return _result('failed', 'unverified', started)
    kind = evaluate_answer(answer, probe)
    if kind == 'correct':
        return _result('ok', None, started)
    return _result('failed', 'vision' if kind == 'refusal' else 'unverified', started)


def _result(status: str, code: str | None, started: float) -> dict[str, Any]:
    failed = status == 'failed'
    return {
        'status': status,
        'duration_ms': max(0, round((time.monotonic() - started) * 1000)),
        'checked_at': time.time(),
        'error': _ERRORS.get(code) if failed else None,
        'error_code': code if failed else None,
    }


def _finish(settings: Any, generation: int, fingerprint: str,
            record: dict[str, Any]) -> dict[str, Any]:
    """落盘前核对配置指纹与代数：配置已变（或曾变）则丢弃，防止 stale write。"""
    global _last, _running_fp
    current = current_fingerprint(settings)
    with _lock:
        _running_fp = None
        if current == fingerprint and _generation == generation:
            _last = {**record, 'fingerprint': fingerprint}
            try:
                _persist(settings, record, fingerprint)
            except (OSError, ValueError):
                log.warning('model_check_persist_failed', exc_info=True)
    _notify(settings)
    return _public(record)


def _persist(settings: Any, record: dict[str, Any], fingerprint: str) -> None:
    path = result_path(settings)
    path.parent.mkdir(parents=True, exist_ok=True)
    # 只存指纹与结果，不存 url / 模型 / 密钥原文；mkstemp 在 POSIX 上为 0600。
    payload = {'fingerprint': fingerprint, **record}
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix='.ai-check-')
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as stream:
            json.dump(payload, stream, ensure_ascii=False)
        os.replace(tmp, path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


def _read_file(settings: Any) -> dict[str, Any] | None:
    try:
        record = json.loads(result_path(settings).read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None
    return record if isinstance(record, dict) else None


def _public(record: dict[str, Any]) -> dict[str, Any]:
    return {key: record.get(key)
            for key in ('status', 'duration_ms', 'checked_at', 'error', 'error_code')}


def _unchecked() -> dict[str, Any]:
    return {'status': 'unchecked', 'duration_ms': None, 'checked_at': None,
            'error': None, 'error_code': None}


def _notify(settings: Any) -> None:
    notifier = _notifier
    if notifier is None:
        return
    try:
        notifier(state(settings))
    except Exception:  # noqa: BLE001
        log.warning('model_check_notify_failed', exc_info=True)


__all__ = ['perform_check', 'start_check', 'state', 'invalidate', 'set_notifier',
           'current_fingerprint', 'result_path', 'make_probe', 'evaluate_answer']