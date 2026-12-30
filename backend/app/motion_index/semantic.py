"""L1 语义分析：单次受限多模态请求 + 程序降级。

接口
----
    analyze(segment, sheet, focus) -> dict
        按系统已配置的 AI（settings.ai_enabled + ai_base_url/ai_model/ai_api_key，
        与 model_check 同一套连接三要素）发起**单次、无工具**的受限请求：
        * 视觉探测（复用 model_check 自检状态，不另发探测请求）通过且有九宫格
          JPEG 时随请求附图 → source='vision'；
        * 探测失败 / 模型拒图 / 附图请求失败时退化为纯文本请求 → source='text'；
        * AI 未配置 / ai_enabled 关闭 / 文本也失败 / JSON 校验不过 →
          明确 program 降级 → source='program'（不调用 fallback 之外的任何东西）。
        本函数**绝不抛异常**：一切失败都收敛为 program 降级结果。
    fallback(segment) -> dict
        纯程序分析（不外连），analyze 的降级落点，也可单独使用。

下行契约：返回 dict 含 source / title / description / category / tags /
style_tags / emotion_tags / search_terms / quality / confidence /
naturalness / expressiveness / reusability / credibility。

安全约束
--------
* 只发送「已精简的 features + 少量关键帧权重采样」，严格限长；
* 绝不发送源文件路径、用户文件名、原始 VMD 字节或 warnings 之外的敏感内容；
* 复用 model_check 的超时（CONNECT 5s / READ 45s）、Bearer 认证头与
  allow_redirects=False；网络异常只记类型，不回显上游内容或密钥；
* 分类标签为固定中文词表（带描述与同义词），分数与 confidence 一律 0..100；
  quality 由程序按固定权重综合；program 降级时主观分数为 None，不虚构。
"""
from __future__ import annotations

import asyncio
import json
import logging
import math
import re

from ..config import settings

log = logging.getLogger("editvmd.motion_index.semantic")

# 与 model_check 一致的通道参数（同一条 Anthropic /v1/messages 通道）
CONNECT_TIMEOUT = 5
READ_TIMEOUT = 45

# 发送内容硬限：特征 JSON 与整段 prompt 都不许超长
_MAX_FEATURES_CHARS = 1200
_MAX_WEIGHT_SAMPLES = 6          # 最多采样的关键帧数
_MAX_PROMPT_CHARS = 4000
_MAX_TAGS = 12
_MAX_TERM_LEN = 30

# 固定分类词表：标签 -> (描述, 同义词)。模型只能从中选一个。
CATEGORIES: dict[str, tuple[str, tuple[str, ...]]] = {
    '待机': ('原地小幅动作或几乎静止', ('站立', '空闲', 'idle')),
    '行走': ('双腿交替位移，速度平缓', ('走路', '步行', '散步')),
    '跑步': ('位移明显且速度较高，有腾空期', ('奔跑', '疾走')),
    '跳跃': ('明显的起跳与落地', ('跳', '跃起')),
    '转身': ('以旋转为主的姿态变化', ('转向', '回身')),
    '挥手': ('上肢单侧摆动示意', ('招手', '摆臂示意')),
    '打招呼': ('面向对方的示意动作', ('问候', '致意')),
    '舞蹈': ('有节奏的连续肢体动作', ('跳舞', '律动')),
    '战斗': ('大幅度的攻防动作', ('格斗', '攻击', '武打')),
    '表情': ('仅面部 morph 的表情片段', ('面部表情', '神色')),
    '其他': ('不属于以上任何类别的动作', ('其它', '未分类')),
}

# quality 综合权重（程序计算，模型不给 quality）
_QUALITY_WEIGHTS = {
    'naturalness': 0.30,
    'expressiveness': 0.25,
    'reusability': 0.25,
    'credibility': 0.20,
}

_FENCE_RE = re.compile(r'```(?:json)?\s*|\s*```')
_CONTROL_RE = re.compile(r'[\x00-\x1f\x7f]')


class _AiError(Exception):
    """AI 通道失败：只带安全错误码，绝不带上游内容 / URL / 密钥。"""

    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


# ---------------------------------------------------------------- 对外接口

async def analyze(segment: dict, sheet: bytes, focus: list[str]) -> dict:
    """单段语义分析。任何失败都收敛为明确降级结果，不抛异常。"""
    base = fallback(segment)
    cfg = _ai_config()
    if cfg is None:
        return base  # AI 未配置 / 未启用：不外连，program 降级

    url, model, key = cfg
    prompt = _build_prompt(segment, focus)
    use_image = bool(sheet) and _vision_verified()

    content = _image_content(sheet) if use_image else []
    content.append({'type': 'text', 'text': prompt})
    try:
        text = await _request(url, model, key, content)
    except _AiError:
        if not use_image:
            return base  # 纯文本都失败：program 降级
        # 附图失败 → 退化为纯文本再试一次（仍只一次额外请求）
        try:
            text = await _request(url, model, key,
                                  [{'type': 'text', 'text': prompt}])
        except _AiError:
            return base
        result = _parse(text, base, source='text')
        return result

    source = 'vision' if use_image else 'text'
    return _parse(text, base, source=source)


def fallback(segment: dict) -> dict:
    """纯程序分析（不外连）：features → 分类 / 标签 / 估算技术质量。

    program 降级只给估算的 quality 与低 confidence；主观分数
    （naturalness / expressiveness / reusability / credibility）没有 AI
    证据时一律 None，绝不虚构。
    """
    features = segment.get('features') or {}
    kind = str(segment.get('kind') or '')
    start = int(segment.get('start') or 0)
    end = int(segment.get('end') or 0)

    category = _program_category(features, kind)
    quality = _combine_quality(_program_scores(features, kind))
    tags, style_tags, emotion_tags, search_terms = _program_tags(features, category)

    return {
        'source': 'program',
        'title': f'{category}片段 {start}-{end} 帧',
        'description': f'程序按运动特征判定为「{category}」，未经 AI 语义分析。',
        'category': category,
        'tags': tags,
        'style_tags': style_tags,
        'emotion_tags': emotion_tags,
        'search_terms': search_terms,
        'quality': quality,
        'confidence': 20,  # 0..100：纯程序推断只给低把握
        'naturalness': None,
        'expressiveness': None,
        'reusability': None,
        'credibility': None,
    }


# ---------------------------------------------------------------- AI 通道

def _ai_config() -> tuple[str, str, str] | None:
    """系统已配置的 AI 三要素（直接读 settings）；缺任何一项或 ai_enabled 关闭 → None（不外连）。"""
    if not getattr(settings, 'ai_enabled', False):
        return None
    url = str(getattr(settings, 'ai_base_url', '') or '')
    model = str(getattr(settings, 'ai_model', '') or '')
    key = str(getattr(settings, 'ai_api_key', '') or '')
    if not (url and model and key):
        return None
    return url, model, key


def _vision_verified() -> bool:
    """复用 model_check 的自检结果判断视觉能力（不另发探测请求）。"""
    try:
        from ..ai import model_check
        return model_check.state(settings).get('status') == 'ok'
    except Exception:  # noqa: BLE001 - 探测状态不可用按「未通过」处理
        return False


def _image_content(sheet: bytes) -> list[dict]:
    import base64
    return [{'type': 'image', 'source': {'type': 'base64', 'media_type': 'image/jpeg',
                                         'data': base64.b64encode(sheet).decode('ascii')}}]


async def _request(url: str, model: str, key: str, content: list[dict]) -> str:
    """单次受限请求（无工具）；失败抛 _AiError（只有安全错误码）。"""
    import requests
    from ..ai.vision_budget import vision_budget  # 复用 model_check 同款输出预算

    budget = dict(vision_budget(url, model))
    if 'thinking' not in budget:
        # 输出只是一个小 JSON：上限 1400，同时保证不低于 700（够装下完整字段）。
        # 带 thinking 的兼容接口保持原预算（max_tokens 必须大于思考预算）。
        budget['max_tokens'] = max(700, min(1400, budget['max_tokens']))
    payload = {'model': model, **budget,
               'messages': [{'role': 'user', 'content': content}]}
    headers = {'Authorization': f'Bearer {key}', 'anthropic-version': '2023-06-01',
               'Content-Type': 'application/json'}

    def _post() -> str:
        response = requests.post(url.rstrip('/') + '/v1/messages', json=payload,
                                 headers=headers,
                                 timeout=(CONNECT_TIMEOUT, READ_TIMEOUT),
                                 allow_redirects=False)
        if response.status_code != 200:
            raise _AiError(_status_code(response.status_code))
        try:
            blocks = response.json()['content']
        except (ValueError, KeyError, TypeError):
            raise _AiError('bad_response') from None
        text = '\n'.join(b.get('text', '') for b in blocks
                         if isinstance(b, dict) and b.get('type') == 'text').strip()
        if not text:
            raise _AiError('empty')
        return text

    try:
        return await asyncio.to_thread(_post)
    except _AiError:
        raise
    except Exception as exc:  # noqa: BLE001 - 只记类型，不泄露上游内容
        log.warning('[semantic] AI 请求失败：%s', type(exc).__name__)
        raise _AiError('network') from None


def _status_code(status: int) -> str:
    if status in (401, 403):
        return 'auth'
    if status == 429:
        return 'quota'
    if status >= 500:
        return 'network'
    return 'model'


# ---------------------------------------------------------------- prompt 构造

def _compact_features(segment: dict) -> str:
    """features 精简为短 JSON（严格限长，不含路径 / 文件名）。"""
    features = segment.get('features') or {}
    compact = {
        'parts': features.get('parts', [])[:12],
        'side': features.get('side'),
        'footwork': bool(features.get('footwork')),
        'attributes': features.get('attributes') or {},
    }
    text = json.dumps(compact, ensure_ascii=False, sort_keys=True)
    return text[:_MAX_FEATURES_CHARS]


def _weight_samples(segment: dict) -> str:
    """motion.keys 的少量权重采样（每帧权重保留 2 位，不含位置 / 路径）。"""
    motion = segment.get('motion')
    if not isinstance(motion, dict):
        return ''
    keys = motion.get('keys') or []
    if not keys:
        return ''
    step = max(1, len(keys) // _MAX_WEIGHT_SAMPLES)
    samples = []
    for key in keys[::step][: _MAX_WEIGHT_SAMPLES]:
        weights = {}
        for group, chan in (key.get('weights') or {}).items():
            weights[group] = {k: round(float(v), 2) for k, v in chan.items()}
        samples.append({'frame': key.get('frame'), 'weights': weights})
    text = json.dumps(samples, ensure_ascii=False, sort_keys=True)
    return text[:_MAX_FEATURES_CHARS]


_CONTROL_FIELDS = ('center', 'leftFootIk', 'rightFootIk')


def _control_samples(segment: dict) -> str:
    """采样帧的 center / 足ＩＫ 控制点摘要（片内局部坐标，不含源路径）。"""
    motion = segment.get('motion')
    if not isinstance(motion, dict):
        return ''
    keys = motion.get('keys') or []
    if not keys:
        return ''
    step = max(1, len(keys) // _MAX_WEIGHT_SAMPLES)
    samples = []
    for key in keys[::step][: _MAX_WEIGHT_SAMPLES]:
        entry = {'frame': key.get('frame')}
        for field in _CONTROL_FIELDS:
            value = key.get(field)
            if isinstance(value, dict):
                entry[field] = [round(float(value.get(axis, 0.0)), 2)
                                for axis in ('right', 'up', 'forward')]
        if len(entry) > 1:
            samples.append(entry)
    text = json.dumps(samples, ensure_ascii=False, sort_keys=True)
    return text[:_MAX_FEATURES_CHARS]


def _morph_peaks(segment: dict, limit: int = 4) -> str:
    """表情轨峰值摘要：每轨取权重最高的两帧（不含路径 / 用户数据）。"""
    tracks = segment.get('morphTracks') or {}
    peaks = []
    for name, entries in list(tracks.items())[:limit]:
        pairs = [(f, w) for f, w in (entries or [])
                 if isinstance(w, (int, float)) and not isinstance(w, bool)
                 and math.isfinite(w)]
        if not pairs:
            continue
        top = sorted(pairs, key=lambda e: -e[1])[:2]
        peaks.append({'morph': name, 'peaks': [[int(f), round(w, 2)] for f, w in top]})
    text = json.dumps(peaks, ensure_ascii=False, sort_keys=True)
    return text[:400]


def _sanitize_focus(focus: list[str] | None) -> list[str]:
    """focus 限长去噪：最多 8 条、每条去控制字符并截断。"""
    out: list[str] = []
    for item in focus or []:
        if not isinstance(item, str):
            continue
        cleaned = _CONTROL_RE.sub('', item).strip()[:_MAX_TERM_LEN]
        if cleaned and cleaned not in out:
            out.append(cleaned)
        if len(out) >= 8:
            break
    return out


def _build_prompt(segment: dict, focus: list[str] | None) -> str:
    kind = str(segment.get('kind') or '')
    start = int(segment.get('start') or 0)
    end = int(segment.get('end') or 0)
    lines = [
        '你是动作数据标注员。根据下面给出的精简特征与权重采样，为一段 VMD 动作片段标注。',
        '不得虚构输入之外的信息；输出必须是单个 JSON 对象，不要输出其它文字。',
        '',
        f'片段类型 kind={kind or "unknown"}，原片帧区间 [{start}, {end})。',
        f'特征（已精简）：{_compact_features(segment)}',
    ]
    weights = _weight_samples(segment)
    if weights:
        lines.append(f'权重采样（少量关键帧）：{weights}')
    controls = _control_samples(segment)
    if controls:
        lines.append(f'控制点摘要（center / 足ＩＫ，采样帧）：{controls}')
    peaks = _morph_peaks(segment)
    if peaks:
        lines.append(f'表情峰值摘要（每轨前两大权重帧）：{peaks}')
    focus_terms = _sanitize_focus(focus)
    if focus_terms:
        lines.append(f'用户关注点（标注时优先参考）：{"、".join(focus_terms)}')
    lines.append('')
    lines.append('固定分类词表（category 只能从中选一个）：')
    for label, (desc, synonyms) in CATEGORIES.items():
        lines.append(f'- {label}：{desc}（同义词：{"、".join(synonyms)}）')
    lines.append('')
    lines.append('输出 JSON 字段：')
    lines.append('  category: 分类词表中的标签')
    lines.append('  title: 不超过 20 字的中文标题')
    lines.append('  description: 不超过 60 字的中文描述')
    lines.append('  tags: 中文动作标签数组（最多 6 个）')
    lines.append('  style_tags: 风格标签数组（如 可爱 / 帅气 / 日常，最多 4 个）')
    lines.append('  emotion_tags: 情绪标签数组（最多 4 个）')
    lines.append('  search_terms: 检索同义词数组（最多 6 个）')
    lines.append('  naturalness: 0..100 整数，自然度')
    lines.append('  expressiveness: 0..100 整数，表现力')
    lines.append('  reusability: 0..100 整数，复用性（通用程度）')
    lines.append('  credibility: 0..100 整数，可信度（数据可靠程度）')
    lines.append('  confidence: 0..100 整数，你对本次标注的把握')
    prompt = '\n'.join(lines)
    return prompt[:_MAX_PROMPT_CHARS]


# ---------------------------------------------------------------- 解析与校验

def _parse(text: str, base: dict, source: str) -> dict:
    """严格 JSON 校验；任何不合规都回落到 program 降级（source 保持降级值）。"""
    cleaned = _FENCE_RE.sub('', text).strip()
    start, end = cleaned.find('{'), cleaned.rfind('}')
    if start < 0 or end <= start:
        return base
    try:
        obj = json.loads(cleaned[start:end + 1])
    except ValueError:
        return base
    if not isinstance(obj, dict):
        return base

    category = obj.get('category')
    if category not in CATEGORIES:
        return base
    scores = {}
    for key in ('naturalness', 'expressiveness', 'reusability', 'credibility'):
        score = _score(obj.get(key))
        if score is None:
            return base
        scores[key] = score
    confidence = obj.get('confidence')
    if not isinstance(confidence, (int, float)) or isinstance(confidence, bool):
        return base
    if not math.isfinite(confidence) or confidence < 0 or confidence > 100:
        return base  # 严格校验：非有限 / 越界一律降级，不做静默截断
    confidence = round(confidence)

    title = _clean_text(obj.get('title'), 40)
    description = _clean_text(obj.get('description'), 120)
    if not title or not description:
        return base

    return {
        'source': source,
        'title': title,
        'description': description,
        'category': category,
        'tags': _clean_str_list(obj.get('tags'), _MAX_TAGS),
        'style_tags': _clean_str_list(obj.get('style_tags'), 4),
        'emotion_tags': _clean_str_list(obj.get('emotion_tags'), 4),
        'search_terms': _clean_str_list(obj.get('search_terms'), 6),
        'quality': _combine_quality(scores),
        'confidence': confidence,
        'naturalness': scores['naturalness'],
        'expressiveness': scores['expressiveness'],
        'reusability': scores['reusability'],
        'credibility': scores['credibility'],
    }


def _score(value) -> int | None:
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        return None
    value = float(value)
    if not math.isfinite(value) or value < 0 or value > 100:
        return None
    return round(value)


def _clean_text(value, limit: int) -> str:
    if not isinstance(value, str):
        return ''
    return _CONTROL_RE.sub('', value).strip()[:limit]


def _clean_str_list(value, limit: int) -> list[str]:
    if not isinstance(value, list):
        return []
    out: list[str] = []
    for item in value:
        cleaned = _clean_text(item, _MAX_TERM_LEN)
        if cleaned and cleaned not in out:
            out.append(cleaned)
        if len(out) >= limit:
            break
    return out


# ---------------------------------------------------------------- 程序分析

def _program_category(features: dict, kind: str) -> str:
    if kind == 'expression':
        return '表情'
    attrs = features.get('attributes') or {}
    displacement = attrs.get('displacement') or 0
    speed = attrs.get('speed') or 0
    amplitude = attrs.get('amplitude') or 0
    rhythm = attrs.get('rhythm')
    if features.get('footwork') and displacement > 5:
        return '跑步' if speed > 50 else '行走'
    if rhythm is not None and rhythm > 20 and amplitude > 30:
        return '舞蹈'
    if amplitude > 60:
        return '战斗'
    if displacement > 5:
        return '行走'
    return '其他'


def _program_scores(features: dict, kind: str) -> dict[str, int]:
    attrs = features.get('attributes') or {}
    smoothness = attrs.get('smoothness')
    symmetry = attrs.get('symmetry')
    naturalness = _avg(smoothness, symmetry, default=50)
    expressiveness = _avg(attrs.get('amplitude'), attrs.get('energy'), default=40)
    complexity = attrs.get('complexity')
    reusability = _avg(100 - (complexity if complexity is not None else 50),
                       symmetry, default=50)
    credibility = {'reference': 80, 'rotation_only': 55, 'expression': 70}.get(kind, 50)
    return {
        'naturalness': naturalness,
        'expressiveness': expressiveness,
        'reusability': reusability,
        'credibility': credibility,
    }


def _avg(*values, default: float) -> int:
    vals = [v for v in values if isinstance(v, (int, float)) and not isinstance(v, bool)]
    if not vals:
        return round(default)
    return max(0, min(100, round(sum(vals) / len(vals))))


def _combine_quality(scores: dict[str, int]) -> int:
    total = sum(_QUALITY_WEIGHTS[k] * scores[k] for k in _QUALITY_WEIGHTS)
    return max(0, min(100, round(total)))


_PROGRAM_TAGS = {
    'pelvis': '骨盆', 'torso': '躯干', 'head': '头部', 'waist': '腰部',
    'center': '重心位移', 'foot_ik': '足ＩＫ', 'morph': '表情',
    'left': '左侧', 'right': '右侧',
}
_PART_LABEL_TAG = {'shoulder': '肩部', 'arm': '手臂', 'elbow': '肘部', 'wrist': '手腕'}


def _program_tags(features: dict, category: str) -> tuple[list, list, list, list]:
    parts = features.get('parts') or []
    tags = []
    for part in parts:
        if part.startswith('left_') or part.startswith('right_'):
            side, _, label = part.partition('_')
            tags.append(_PART_LABEL_TAG.get(label, label))
        elif part in _PROGRAM_TAGS:
            tags.append(_PROGRAM_TAGS[part])
    if features.get('footwork'):
        tags.append('步法')
    tags = tags[:_MAX_TAGS] or [category]

    attrs = features.get('attributes') or {}
    style_tags = []
    if (attrs.get('smoothness') or 0) >= 70:
        style_tags.append('流畅')
    if (attrs.get('amplitude') or 0) >= 60:
        style_tags.append('幅度大')
    if (attrs.get('symmetry') or 0) >= 70:
        style_tags.append('对称')
    style_tags = style_tags[:4]

    emotion_tags = []
    if category in ('舞蹈', '打招呼', '挥手'):
        emotion_tags.append('活泼')
    elif category == '战斗':
        emotion_tags.append('激烈')
    elif category == '表情':
        emotion_tags.append('表情丰富')

    search_terms = [category, *CATEGORIES[category][1]]
    if features.get('footwork'):
        search_terms.append('位移')
    return tags, style_tags, emotion_tags, search_terms[:6]


__all__ = ['analyze', 'fallback', 'CATEGORIES']