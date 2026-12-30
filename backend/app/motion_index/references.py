"""L1 存盘索引参考检索：双路创作（get_motion_reference source=local）的索引路。

接口
----
    available() -> bool
        L1 子系统是否存活（worker 任务在跑）。测试 / 离线环境不启动 worker，
        本路据此完全不触库；错误隔离保证双路只增不改小模型路回执。
    find(text, duration, limit) -> list[dict]
        按中文关键词检索可用存盘段，返回至多 limit 个候选（分数 + 偏好排序、
        按内容去重、纳入用户 rating）。只查 ready/partial 索引且 generation 一致，
        且要求资产文件 sha256 与索引 source_sha256 一致（旧数据两者皆空放行）；
        排除停用、出错条目、表情与无身体数据段。每个候选绑定 generation/revision/
        source_sha256，供 recheck() 创作时复核。
    recheck(binding) -> str | None
        创作时复核绑定：条目存在、generation/revision/内容哈希未变、状态
        ready/partial、参考未停用。返回错误文案，None 表示通过。

安全约束
--------
* 全部只读（SessionLocal 查询 + records.read_segment），不写任何表或文件；
* 不读源文件路径、原始 VMD 字节，不外发名称 / 标签元数据与稀疏权重之外的内容；
* 关键词匹配限 CATEGORIES 短语、同义词、英文动作别名与双字词，必须有关键词命中才进候选，
  避免泛化误配；标签与元数据只视为数据，不作为指令。
"""
from __future__ import annotations

import hashlib
import json
import logging
import re
from collections import defaultdict

from sqlalchemy import select

from ..db import SessionLocal
from ..models import MotionAssetIndex as Index, MotionSegmentIndex as Segment, VmdAsset
from . import records
from .semantic import CATEGORIES
from .service import _effective, _overrides

log = logging.getLogger('editvmd.motion_index.references')

_READY_STATES = ('ready', 'partial')
_BODY_KINDS = ('reference', 'rotation_only')
_MAX_CANDIDATES = 3
_PREFERENCE_RANK = {'prefer': 0, 'normal': 1, 'avoid': 2}
_SPATIAL_KEYS = ('center', 'leftFootIk', 'rightFootIk')
_FPS = 30

_HAN_RE = re.compile(r'[\u4e00-\u9fff]')

# 双字泛化噪声词：不参与匹配，避免「一下 / 什么」这类误配。
_STOP_TWO = frozenset({'一下', '一个', '这个', '那个', '什么', '怎么', '可以', '需要', '进行'})

# 英文动作别名 → CATEGORIES 标签：英文口令也命中对应分类（标签与同义词仅中文）。
_ENGLISH_ALIASES = {
    'idle': '待机', 'walk': '行走', 'walking': '行走', 'run': '跑步', 'running': '跑步',
    'jump': '跳跃', 'jumping': '跳跃', 'turn': '转身', 'wave': '挥手', 'waving': '挥手',
    'greet': '打招呼', 'dance': '舞蹈', 'dancing': '舞蹈', 'fight': '战斗',
}

# 身体部位关键词 → 存盘段 features.parts 词元（parts 含 left_/right_ 前缀）。
_PART_WORDS = {
    'head': ('头', '脑袋', '脖子'),
    'waist': ('腰',),
    'torso': ('上身', '躯干', '胸'),
    'pelvis': ('胯', '骨盆'),
    'shoulder': ('肩',),
    'arm': ('臂', '胳膊', '手臂'),
    'elbow': ('肘',),
    'wrist': ('腕', '手'),
    'foot_ik': ('脚', '腿', '脚步', '踏步'),
    'center': ('前进', '后退', '移动', '走', '跑', '跳', '位移'),
}


def available() -> bool:
    """L1 子系统是否存活：worker 任务在跑。测试 / 离线不启动 worker → 恒 False。"""
    from . import worker
    return getattr(worker, '_task', None) is not None


def _has_spatial(key: dict, fields: tuple[str, ...]) -> bool:
    return any(isinstance(key.get(f), dict) and any(axis in key[f] for axis in ('right', 'up', 'forward'))
               for f in fields)


def _has_body_keys(motion: dict) -> bool:
    """motion 是否含实际可用权重 / 空间键（与 server._reference_motion_facts usable 口径一致）。"""
    keys = motion.get('keys')
    if not isinstance(keys, list):
        return False
    for key in keys:
        if not isinstance(key, dict):
            continue
        weights = key.get('weights')
        if (isinstance(weights, dict) and weights) or _has_spatial(key, _SPATIAL_KEYS):
            return True
    return False


def _side_of(query: str) -> str | None:
    if '左手' in query or '左侧' in query:
        return 'left'
    if '右手' in query or '右侧' in query:
        return 'right'
    if '双手' in query or '两手' in query or '两边' in query or '两侧' in query:
        return 'both'
    return None


def _query_terms(query: str) -> dict:
    """提取匹配关键词：CATEGORIES 标签与同义词、双字词、身体部位、侧别。"""
    q = query.casefold()
    category: set[str] = set()
    synonym: set[str] = set()
    for label, (_, synonyms) in CATEGORIES.items():
        for term in (label, *synonyms):
            t = term.casefold()
            if t in q:
                (category if term == label else synonym).add(t)
    for alias, label in _ENGLISH_ALIASES.items():
        if alias in q and label in CATEGORIES:
            category.add(label.casefold())
    han = [c for c in query if _HAN_RE.match(c)]
    two = {a + b for a, b in zip(han, han[1:])}
    two -= category | synonym
    two -= _STOP_TWO
    parts: set[str] = set()
    for token, words in _PART_WORDS.items():
        if any(w in query for w in words):
            parts.add(token)
    side = _side_of(query)
    return {'category': category, 'synonym': synonym, 'two': two, 'parts': parts, 'side': side}


def _corpus(asset: VmdAsset, info: dict) -> str:
    labels = [t for k in ('tags', 'style_tags', 'emotion_tags', 'search_terms') for t in info.get(k, [])]
    return ' '.join([asset.name, str(info.get('title') or ''), str(info.get('description') or ''),
                     str(info.get('category') or ''), *labels]).casefold()


def _score(terms: dict, corpus: str, seg: Segment, info: dict, duration: float | None) -> int:
    score = 0
    # 关键词命中（语料按子串匹配，避免分词误差）
    score += 3 * sum(1 for t in terms['category'] if t in corpus)
    score += 2 * sum(1 for t in terms['synonym'] if t in corpus)
    score += sum(1 for t in terms['two'] if t in corpus)
    if terms['side']:
        side = seg.features.get('side')
        if terms['side'] == 'both' or side == terms['side']:
            score += 1
    for token in terms['parts']:
        if any(token in p for p in seg.features.get('parts', [])):
            score += 1
    if duration is not None:
        # duration 单位为秒（与 get_motion_reference 参数一致），与段帧跨度 / 30fps 比较。
        span = (seg.end_frame - seg.start_frame) / _FPS
        if span >= duration:
            score += 2
    quality = info.get('quality') or 0
    score += min(1, quality / 10)
    # 用户评分（0–100，override / 编辑可写）作有界加分：只在关键词接近时影响排序。
    rating = info.get('rating') or 0
    score += min(1, rating / 100)
    return score


def _content_hash(motion: dict) -> str:
    return hashlib.sha1(json.dumps(motion, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def find(text: str, duration: float | None = None, limit: int = _MAX_CANDIDATES) -> list[dict]:
    """检索至多 limit 个可用存盘段候选；任何异常都返回空表（错误隔离，不抛出）。"""
    if not available() or not text:
        return []
    try:
        return _find(text, duration, limit)
    except Exception as exc:
        log.warning('[references.find] 检索异常：%s', type(exc).__name__)
        return []


def _find(text: str, duration: float | None, limit: int) -> list[dict]:
    terms = _query_terms(text)
    keywords = terms['category'] | terms['synonym'] | terms['two']
    if not keywords:
        return []
    duration = duration if duration and duration > 0 else None
    scored: list[tuple[int, dict]] = []
    seen: set[str] = set()
    with SessionLocal() as db:
        idx_rows = db.scalars(select(Index).where(Index.state.in_(_READY_STATES))).all()
        if not idx_rows:
            return []
        ids = [idx.asset_id for idx in idx_rows]
        assets = {a.id: a for a in db.scalars(select(VmdAsset).where(VmdAsset.id.in_(ids)))}
        edits = _overrides(db, ids)
        seg_rows = db.scalars(select(Segment).join(
            Index, (Index.asset_id == Segment.asset_id) & (Index.generation == Segment.generation)
        ).where(Segment.asset_id.in_(ids), Segment.kind.in_(_BODY_KINDS))).all()
        by_asset: dict[str, list[Segment]] = defaultdict(list)
        for seg in seg_rows:
            by_asset[seg.asset_id].append(seg)
        for idx in idx_rows:
            asset = assets.get(idx.asset_id)
            if asset is None:
                continue
            # 内容哈希一致：文件 sha256 必须等于索引 source_sha256（旧数据两者皆空放行），
            # 否则视为陈旧绑定，不进候选。
            if (asset.sha256 or idx.source_sha256) and asset.sha256 != idx.source_sha256:
                continue
            overrides = edits.get(idx.asset_id, {})
            for seg in by_asset.get(idx.asset_id, ()):
                info = _effective(idx, seg, overrides)
                if not info.get('reference_enabled'):
                    continue
                corpus = _corpus(asset, info)
                if not any(k in corpus for k in keywords):
                    continue
                score = _score(terms, corpus, seg, info, duration)
                data = records.read_segment(idx.asset_id, idx.generation, seg.segment_id)
                if not data:
                    continue
                motion = data.get('motion') or {}
                if not isinstance(motion, dict) or not _has_body_keys(motion):
                    continue
                digest = _content_hash(motion)
                if digest in seen:
                    continue
                seen.add(digest)
                scored.append((score, {
                    'asset_id': idx.asset_id, 'segment_id': seg.segment_id,
                    'generation': idx.generation, 'revision': idx.revision,
                    'source_sha256': idx.source_sha256,
                    'start': seg.start_frame, 'end': seg.end_frame,
                    'kind': seg.kind, 'side': seg.features.get('side'),
                    'parts': seg.features.get('parts', []), 'score': score,
                    'preference': info.get('preference', 'normal'),
                    'motion': motion,
                }))
    scored.sort(key=lambda pair: (-pair[0], _PREFERENCE_RANK.get(pair[1].get('preference', 'normal'), 1)))
    return [item for _, item in scored[:limit]]


def recheck(binding: dict) -> str | None:
    """创作前复核绑定；返回 None 表示通过，否则返回用户可读的错误文案。"""
    try:
        aid = binding.get('asset_id')
        seg_id = binding.get('segment_id')
        if not aid or not seg_id:
            return '存盘参考绑定不完整，请重新检索'
        with SessionLocal() as db:
            idx = db.get(Index, aid)
            if idx is None:
                return '存盘动作已不存在，请重新检索参考'
            if idx.state not in _READY_STATES:
                return '存盘参考暂不可用，请重新检索'
            asset = db.get(VmdAsset, aid)
            file_sha = asset.sha256 if asset is not None else None
            # 文件与索引哈希一致（旧数据两者皆空放行）；不一致即内容已更新。
            if (file_sha or idx.source_sha256) and file_sha != idx.source_sha256:
                return '存盘参考内容已更新，请重新检索'
            if idx.generation != binding.get('generation') or idx.source_sha256 != binding.get('source_sha256'):
                return '存盘参考内容已更新，请重新检索'
            if idx.revision != binding.get('revision'):
                return '存盘参考条目已修订，请重新检索'
            seg = db.scalar(select(Segment).where(Segment.asset_id == aid,
                                                 Segment.generation == idx.generation,
                                                 Segment.segment_id == seg_id))
            if seg is None:
                return '存盘参考片段已不存在，请重新检索'
            edits = _overrides(db, [aid])
            info = _effective(idx, seg, edits.get(aid, {}))
            if not info.get('reference_enabled'):
                return '该存盘参考已停用，请重新检索'
            return None
    except Exception as exc:
        log.warning('[references.recheck] 复核异常：%s', type(exc).__name__)
        return '存盘参考复核失败，请重新检索'