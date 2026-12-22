"""系统配置：仅保存界面覆盖项，不改写 .env。"""

import json
import logging
import os
import tempfile
import threading
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

SECRET_KEYS = ('ai_api_key', 'metaso_api_key', 'animchar_api_key')
CONFIG_KEYS = ('ai_base_url', 'ai_model', *SECRET_KEYS)
# AI 连接三要素：其中任何一项「实际变化」才需要重新做模型视觉自检。
AI_CHECK_KEYS = ('ai_base_url', 'ai_model', 'ai_api_key')
_lock = threading.Lock()


class SystemConfigError(ValueError):
    """只报告字段或格式，不包含提交值。"""


def config_file_path(root: Path) -> Path:
    return root / 'system_config.json'


def validate_base_url(value: str) -> str:
    if not value:
        return ''
    try:
        parts = urlsplit(value)
        _ = parts.port
    except ValueError:
        raise SystemConfigError('AI 接口地址格式错误') from None
    if (parts.scheme not in ('http', 'https') or not parts.hostname
            or parts.username is not None or any(c.isspace() or c in '\\?#' for c in value)):
        raise SystemConfigError('请输入不含凭证、查询参数或片段的 HTTP(S) 接口地址')
    return value.rstrip('/')


def _normalize(body: Any) -> dict[str, str]:
    if not isinstance(body, dict) or set(body).difference(CONFIG_KEYS):
        raise SystemConfigError('仅支持 AI 地址、模型及三个 API Key')
    result = {}
    for key, value in body.items():
        if key in SECRET_KEYS and value is None:
            continue
        if not isinstance(value, str) or not value.isprintable() and value != '':
            raise SystemConfigError(f'{key} 必须是单行文本')
        value = value.strip()
        if key in SECRET_KEYS and not value:
            continue
        result[key] = validate_base_url(value) if key == 'ai_base_url' else value
    return result


def plan_update(settings: Any, body: Any) -> dict[str, str]:
    changes = _normalize(body)
    if ('ai_base_url' in changes and changes['ai_base_url'] != settings.ai_base_url
            and settings.ai_api_key and 'ai_api_key' not in changes):
        raise SystemConfigError('更改 AI 接口地址时，请重新填写对应的 AI API Key')
    return changes


def _read(path: Path) -> dict[str, str]:
    try:
        return _normalize(json.loads(path.read_text(encoding='utf-8')))
    except FileNotFoundError:
        return {}
    except ValueError:
        raise SystemConfigError('系统配置文件损坏，请检查 system_config.json') from None


def init_runtime_overrides(settings: Any) -> None:
    try:
        values = _read(config_file_path(settings.storage_root))
    except (OSError, SystemConfigError):
        logging.getLogger(__name__).warning('系统配置读取失败，使用环境默认值')
        return
    for name, value in values.items():
        setattr(settings, name, value)


def public_snapshot(settings: Any) -> dict[str, Any]:
    return {
        'ai_base_url': settings.ai_base_url,
        'ai_model': settings.ai_model,
        **{f'{key}_set': bool(getattr(settings, key).strip()) for key in SECRET_KEYS},
    }


def apply_updates(settings: Any, body: Any) -> dict[str, Any]:
    """在同一锁内校验并合并。先原子替换文件，成功后才更新运行时设置。"""
    snapshot, _ = _apply(settings, body)
    return snapshot


def apply_updates_ex(settings: Any, body: Any) -> tuple[dict[str, Any], bool]:
    """同 apply_updates，额外返回「AI 连接项是否实际变化」。

    ★ 只有 ai_base_url / ai_model / ai_api_key 的**真实**变化才算（提交与当前
      相同的值、或只改秘塔 / AnimChar 等无关 Key 都不算），调用方据此决定是否
      触发模型视觉自检；自检的网络请求不在本模块、也不在配置锁内执行。
    """
    return _apply(settings, body)


def ai_config_snapshot(settings: Any) -> tuple[str, str, str]:
    """在同一把锁内取出 AI 连接三要素，保证自检不会拿到混搭配置。"""
    with _lock:
        return (str(getattr(settings, 'ai_base_url', '') or ''),
                str(getattr(settings, 'ai_model', '') or ''),
                str(getattr(settings, 'ai_api_key', '') or ''))


def _ai_changed(settings: Any, changes: dict[str, str]) -> bool:
    return any(key in changes and changes[key] != getattr(settings, key, '')
               for key in AI_CHECK_KEYS)


def _invalidate_model_check(settings: Any) -> None:
    """AI 连接项变化即作废旧自检结果；失败只记日志，不影响本次保存。"""
    try:
        # 延迟导入：config 模块末尾会 import 本模块，顶层互相引用会成环。
        from .ai import model_check

        model_check.invalidate(settings)
    except Exception:  # noqa: BLE001
        logging.getLogger(__name__).warning('模型自检结果作废失败', exc_info=True)


def _apply(settings: Any, body: Any) -> tuple[dict[str, Any], bool]:
    with _lock:
        changes = plan_update(settings, body)
        if not changes:
            return public_snapshot(settings), False
        ai_changed = _ai_changed(settings, changes)
        path = config_file_path(settings.storage_root)
        merged = {**_read(path), **changes}
        path.parent.mkdir(parents=True, exist_ok=True)
        # mkstemp 在 POSIX 上使用 0600，Windows 继承用户数据目录的 ACL。
        fd, tmp = tempfile.mkstemp(dir=path.parent, prefix='.system-')
        try:
            with os.fdopen(fd, 'w', encoding='utf-8') as stream:
                json.dump(merged, stream, ensure_ascii=False, indent=2)
            os.replace(tmp, path)
        except BaseException:
            Path(tmp).unlink(missing_ok=True)
            raise
        for name, value in changes.items():
            setattr(settings, name, value)
        if ai_changed:
            _invalidate_model_check(settings)
        return public_snapshot(settings), ai_changed
