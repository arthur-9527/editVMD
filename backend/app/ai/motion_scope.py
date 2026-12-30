"""每个聊天会话独立持有动作引用。只接受输入框绑定和成功写入动作库的回执。"""
from __future__ import annotations

import base64
import json
import re
import secrets
from pathlib import Path
from typing import Any

from .video_input import VideoImages

TARGET_TOOLS = frozenset({
    'inspect_motion', 'refine_hands', 'preview_motion', 'get_pose_at_frame', 'schedule_motion',
    'spatial_proposal', 'wrist_events', 'motion_report', 'capture_pose_image',
    'capture_motion_sheet', 'capture_hand_section', 'export_vmd', 'transfer_video_face',
    # 上肢姿势精修（一期）：统一 target，全部要求授权原 target（含双手测量 measure_hands、
    # 脚尖修正 set_toe_pose、整体初始姿势 set_initial_pose）。
    'describe_rig', 'analyze_pose', 'measure_hands', 'find_motion_events', 'compare_motion',
    'adjust_joint_pose', 'move_effector', 'orient_palm', 'set_hand_shape', 'retime_body_part',
    'set_toe_pose', 'set_upper_body_pose', 'set_initial_pose',
    # 高级姿势（二期）：统一 target，全部要求授权原 target。
    'find_motion_artifacts', 'find_support_intervals',
    'follow_body_point', 'repair_motion_artifacts', 'transfer_body_part', 'contact_hands', 'stabilize_contact',
})
# 候选写工具：像 refine_hands 一样要求已 inspect 采样和版本校验，只产生内存候选，
# 绝不进 SAVE_TOOLS（不触发入库确认，也不写 saved）。
_CANDIDATE_TOOLS = frozenset({
    'refine_hands', 'adjust_joint_pose', 'move_effector', 'orient_palm', 'set_hand_shape',
    'retime_body_part', 'set_toe_pose', 'set_upper_body_pose', 'set_initial_pose',
    'follow_body_point', 'repair_motion_artifacts', 'transfer_body_part', 'contact_hands', 'stabilize_contact',
})
# 接触类工具：仅本轮用户明确确认后才可传 confirmed=true，禁止编造确认。
_CONFIRMED_REQUIRED_TOOLS = frozenset({'contact_hands', 'stabilize_contact'})
# 高级姿势能力必须走各自专用工具，禁止经 preview_motion / refine_hands 的 operations 夹带绕过。
_ADVANCED_OP_BLOCKED = frozenset({
    'find_motion_artifacts', 'find_support_intervals',
    'follow_body_point', 'repair_motion_artifacts', 'transfer_body_part', 'contact_hands', 'stabilize_contact',
})
SAVE_TOOLS = frozenset({
    'preview_motion', 'import_vmd_bytes', 'import_emotion_vmd_bytes',
    'import_capture', 'transfer_video_face',
    'generate_motion', 'generate_walk_cycle', 'generate_idle_breath',
})

# 本轮看图凭证：图片工具落盘后登记 ticket → {path, media_type}，
# relay 只把最新工具结果里的已授权凭证换成图片块；每轮 begin() 清空，跨会话不共享。
# 凭证与注入块数量不设上限（latest-only 注入天然限制单轮块数），仅保留单文件大小上限。
_MAX_IMAGE_BYTES = 8 * 1024 * 1024
_IMAGE_MEDIA_TYPES = ('image/png', 'image/jpeg')

# 视频→动作适合度评分（AI 视觉启发式，不是客观计算机视觉测量）。
# 阈值：score≥80 直接动捕；50-79 先征得用户同意再付费重生；<50 建议先修复素材。
ASSESSMENT_STAGES = ('original', 'masked')
_ASSESSMENT_FIELDS = ('score', 'reasons', 'verdict', 'stage')
_MAX_ASSESSMENT_HISTORY = 8
_MAX_REASONS = 6
_MAX_REASON_LEN = 60
_MAX_OPERATION_NOTES = 12
_MAX_NOTE_LEN = 160


def verdict_for_score(score: int) -> str:
    """按适合度阈值推导结论：direct_capture / ask_before_regen / fix_source。"""
    if score >= 80:
        return 'direct_capture'
    if score >= 50:
        return 'ask_before_regen'
    return 'fix_source'


def _key(target: Any) -> tuple[str, str]:
    if isinstance(target, dict) and target.get('kind') in ('clip', 'placement'):
        if isinstance(target.get('id'), str) and target['id']:
            return target['kind'], target['id']
    raise ValueError('请用 @ 选择动作')


class MotionScope:
    def __init__(self, session_id_provider=None) -> None:
        self._session_id_provider = session_id_provider
        self._scope_loaded = False
        self.refs: dict[tuple[str, str], dict] = {}
        self.videos: dict[str, dict] = {}
        # 当前会话的视频上下文。视频引用由 @ 设置，后续轮次不带 @ 时保留；
        # 新会话会创建新的 MotionScope，因此不会跨会话泄漏。
        self.video_context: dict[str, Any] | None = None
        self.images = VideoImages()
        # 本轮待看图凭证：ticket → {path, media_type}。relay 在最新工具结果上
        # 把已授权凭证换成图片块；begin() 每轮清空，旧轮凭证立即失效。
        self.image_tickets: dict[str, dict] = {}
        # 任务围栏：切换/清空视频或会话中断时递增，与同视频预览图缓存解耦。
        self.turn_epoch: int = 0
        self.saved: dict[tuple[str, str], dict] = {}
        self.checked: dict[tuple[str, str], dict] = {}
        self.sampled = set()
        self.without_candidate: set[tuple[str, str]] = set()
        self.download = False
        # 本轮参考凭证：get_motion_reference(source=local) 双路（小模型 / 存盘索引 L1）成功
        # 且含可用动作键才发放 referenceId。begin() 每轮清空以切断上轮回执；
        # 小模型路分页读完最后一页才 valid=True，存盘索引路凭证即时生效并携带 storage 绑定供创作时复核。
        # 纯表情、视频、失败与空数据不发放，不能作为身体生成的参考。
        self.motion_refs: dict[str, dict] = {}
        self._ref_cursor: dict[str, str] = {}  # 分页 cursor → referenceId
        # 凭证轮次代数：begin() 每轮递增。await 期间迟到的旧轮回执/分页到达时，
        # 服务端据此拒发凭证并作废旧 cursor，不让跨轮数据进新 scope。
        self.ref_epoch: int = 0

    def _scope_path(self):
        sid = self._session_id_provider() if callable(self._session_id_provider) else None
        if not isinstance(sid, str) or not sid:
            return None
        from ..storage import ai_session_root
        return ai_session_root(sid) / 'scope.json'

    def _load_scope(self) -> None:
        if self._scope_loaded:
            return
        path = self._scope_path()
        if not path:
            return
        self._scope_loaded = True
        if not path.is_file():
            return
        try:
            data = json.loads(path.read_text(encoding='utf8'))
            if not isinstance(data, dict):
                return
            raw_videos = data.get('videos')
            if isinstance(raw_videos, dict):
                loaded: dict[str, dict] = {}
                for ref, item in raw_videos.items():
                    if isinstance(ref, str) and re.fullmatch('[0-9a-f]{32}', ref) and isinstance(item, dict):
                        loaded[ref] = item
                if loaded and not self.videos:
                    self.videos = loaded
            video_id = data.get('video_id')
            if isinstance(video_id, str) and video_id in self.videos and self.video_context is None:
                self.video_context = dict(self.videos[video_id])
                self._load_video_cache()
        except (OSError, TypeError, ValueError):
            return

    def _save_scope(self) -> None:
        path = self._scope_path()
        if not path:
            return
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            temp = path.with_suffix('.tmp')
            payload = {
                'videos': self.videos,
                'video_id': self.video_context.get('id') if self.video_context else None,
            }
            temp.write_text(json.dumps(payload, ensure_ascii=False, allow_nan=False), encoding='utf8')
            temp.replace(path)
        except (OSError, TypeError, ValueError):
            return

    def _reset_images(self) -> None:
        self.images.close()
        self.images = VideoImages()

    def register_image(self, path, media_type: str = 'image/png') -> str | None:
        """登记已落盘图片的看图凭证：只接受常规文件且非符号链接，返回随机 ticket。"""
        if media_type not in _IMAGE_MEDIA_TYPES or not isinstance(path, str):
            return None
        file = Path(path)
        if not file.is_file() or file.is_symlink():
            return None
        ticket = secrets.token_hex(16)
        self.image_tickets[ticket] = {'path': str(file), 'media_type': media_type}
        return ticket

    def image_blocks(self, tickets) -> list[dict]:
        """凭证换成 Anthropic 图片块；伪造、跨会话或失效凭证一律忽略，数量不设上限。"""
        blocks: list[dict] = []
        for ticket in tickets or ():
            if not isinstance(ticket, str):
                continue
            entry = self.image_tickets.get(ticket)
            if not isinstance(entry, dict):
                continue
            media_type = entry.get('media_type')
            file = Path(entry.get('path') or '')
            if media_type not in _IMAGE_MEDIA_TYPES or not file.is_file() or file.is_symlink():
                continue
            try:
                data = file.read_bytes()
            except OSError:
                continue
            if not data or len(data) > _MAX_IMAGE_BYTES:
                continue
            blocks.append({'type': 'image', 'source': {
                'type': 'base64', 'media_type': media_type,
                'data': base64.b64encode(data).decode('ascii')}})
        return blocks

    def bind_video_choices(self, content: str) -> None:
        self._video_choices = {}
        if len(self.videos) == 1:
            block = content.partition('## options\n```json\n')[2].partition('\n```')[0]
            if block:
                self._video_choices = {
                    choice: ({} if re.search(r'取消|停止|放弃|不再|cancel', choice, re.I)
                             else self.videos.copy())
                    for choice in json.loads(block)['choices']
                }

    def begin(self, context: str, prompt: str) -> str:
        self._load_scope()
        pending = getattr(self, '_video_choices', {})
        self._video_choices = {}
        prev_video_ids = tuple(sorted(self.videos))
        next_videos = self.videos
        context_valid = False
        if context:
            parsed_videos: dict[str, dict] = {}
            parsed_refs: dict[tuple[str, str], dict] = {}
            try:
                items = json.loads(context)
                if not isinstance(items, list):
                    raise ValueError
                for t in items:
                    if isinstance(t, dict) and t.get('kind') == 'video':
                        ref = t.get('id')
                        if not isinstance(ref, str) or not re.fullmatch('[0-9a-f]{32}', ref):
                            raise ValueError
                        from ..storage import capture_video_rel_path
                        video = {'kind': 'video', 'id': ref, 'label': str(t.get('label', ''))[:256],
                                 'path': capture_video_rel_path(ref)}
                        duration = t.get('duration_ms')
                        if type(duration) is int and 0 < duration < 2**53:
                            video['duration_ms'] = duration
                        if t.get('status') in ('queued', 'converting', 'ready', 'failed'):
                            video['status'] = t['status']
                        parsed_videos[ref] = video
                    else:
                        parsed_refs[_key(t)] = {k: t[k] for k in ('kind', 'id', 'from', 'to', 'version') if k in t}
                context_valid = True
            except (TypeError, ValueError):
                self.refs = {}
                next_videos = {}
            if context_valid:
                self.refs = parsed_refs
                # 有新的 @ 视频时切换当前视频；本轮仅 @ 动作/编排时保留已有会话级视频。
                if parsed_videos:
                    next_videos = parsed_videos
        else:
            if prompt.strip() in pending:
                next_videos = pending[prompt.strip()]
            if self.saved:
                self.refs = self.saved.copy()

        self.videos = next_videos
        next_video_ids = tuple(sorted(self.videos))
        video_changed = next_video_ids != prev_video_ids
        explicit_video = context_valid and bool(parsed_videos)
        if self.videos:
            if video_changed or explicit_video or self.video_context is None or self.video_context.get('id') not in self.videos:
                selected = next(iter(self.videos.values()))
                self.video_context = dict(selected)
                self._load_video_cache()
        else:
            self.video_context = None

        if video_changed:
            self.turn_epoch += 1
            self._reset_images()
        if context or prompt.strip() in pending:
            self._save_scope()

        self.saved.clear()
        self.checked.clear()
        self.sampled.clear()
        self.without_candidate.clear()
        # 本轮图片凭证随轮次作废：旧工具结果里的 ticket 不再注入图片。
        self.image_tickets.clear()
        # 切断上轮回执：本轮之前发放的参考凭证与分页映射全部失效（含跨轮分页/并发）。
        # ref_epoch 递增：begin 清映射后，await 期间迟到的旧轮回执按代数拒发/作废。
        self.motion_refs.clear()
        self._ref_cursor.clear()
        self.ref_epoch += 1
        self.download = bool(re.search(r'下载|导出|download|export', prompt, re.I))
        if not self.refs and not self.videos:
            return '无可用动作或视频引用。修改已有动作或处理视频时请用户用 @ 选择。'
        label = '本次 @ 引用（动作引用默认不含 version；首次检查请直接调用 inspect_motion，不要要求用户重新 @；检查回执会提供后续写操作所需版本；视频已绑定，看画面时若预览不在缓存请直接重新生成预览，不要要求用户重新 @）' if context else '本会话当前视频（无需重复 @）及引用'
        values = [*self.refs.values(), *self.videos.values()]
        return label + json.dumps(values, ensure_ascii=False)

    def update_video_context(self, values: dict[str, Any]) -> dict[str, Any]:
        """由视频工具根据实际结果回填当前视频信息；只接受白名单字段。
        评估字段（score/reasons/verdict/stage）会整体校验：verdict 由服务端按
        阈值从 score 推导，校验通过才写入，并追加有界的分阶段评估历史和一条操作笔记。"""
        if not self.video_context:
            raise ValueError('当前会话没有视频，请先 @ 视频')
        values = {k: v for k, v in (values or {}).items() if v is not None}
        assessment = {k: values.pop(k) for k in _ASSESSMENT_FIELDS if k in values}
        validated = self._check_assessment(assessment) if assessment else None
        allowed = {
            'label', 'name', 'path', 'width', 'height', 'fps', 'frames', 'seconds',
            'is_single_person', 'is_single_shot', 'has_occlusion', 'regenerated',
            'segments_path', 'regenerated_path', 'segment_durations', 'status',
        }
        for key, value in values.items():
            if key in allowed:
                self.video_context[key] = value
        if validated:
            score, stage, verdict, reasons = validated
            self.video_context.update(score=score, verdict=verdict, stage=stage, reasons=reasons)
            history = self.video_context.setdefault('assessment_history', [])
            entry = {'stage': stage, 'score': score, 'verdict': verdict, 'reasons': reasons}
            if not history or history[-1] != entry:  # 连续重复的同一评估不重复入史。
                history.append(entry)
            if len(history) > _MAX_ASSESSMENT_HISTORY:
                del history[:len(history) - _MAX_ASSESSMENT_HISTORY]
            self._append_note(f'评估 {stage} 视频 {score} 分（{verdict}）')
        if self.video_context.get('name') is None:
            self.video_context['name'] = self.video_context.get('label', '')
        self._save_video_cache()
        return dict(self.video_context)

    @staticmethod
    def _check_assessment(assessment: dict[str, Any]) -> tuple[int, str, str, list[str]]:
        """纯校验，不改动上下文；返回 (score, stage, verdict, reasons)，不合法直接报错。"""
        score = assessment.get('score')
        if type(score) is not int or not 0 <= score <= 100:
            raise ValueError('score 必须是 0-100 的整数')
        stage = assessment.get('stage') or 'original'
        if stage not in ASSESSMENT_STAGES:
            raise ValueError('stage 只能是 original 或 masked')
        verdict = verdict_for_score(score)
        given = assessment.get('verdict')
        if given is not None and given != verdict:
            raise ValueError(f'verdict 与 score 不符：{score} 分应为 {verdict}')
        reasons = assessment.get('reasons') or []
        if not isinstance(reasons, list) or not 1 <= len(reasons) <= _MAX_REASONS:
            raise ValueError(f'reasons 须为 1-{_MAX_REASONS} 项的列表')
        for reason in reasons:
            if not isinstance(reason, str) or not reason.strip() or len(reason) > _MAX_REASON_LEN:
                raise ValueError(f'reasons 每项须为非空文本且不超过 {_MAX_REASON_LEN} 字')
        return score, stage, verdict, [r.strip() for r in reasons]

    def _append_note(self, text: str) -> None:
        """追加一条简短操作笔记：去掉首尾空白、限长、窗口内去重、总量有界。
        只记录服务端标识与事实（引用、track、尺寸、状态），不写画面内容或路径。"""
        if not self.video_context:
            return
        text = str(text).strip()[:_MAX_NOTE_LEN]
        if not text:
            return
        notes = self.video_context.setdefault('operation_notes', [])
        if text in notes:
            return
        notes.append(text)
        if len(notes) > _MAX_OPERATION_NOTES:
            del notes[:len(notes) - _MAX_OPERATION_NOTES]

    def record_operation(self, note: str) -> None:
        """记录一次成功操作（prepare/scan/mask/segment/重生/动捕/评估），随视频上下文持久化。"""
        self._append_note(note)
        self._save_video_cache()

    def _cache_path(self):
        from ..storage import capture_video_path
        video_id = self.video_context.get('id') if self.video_context else None
        return capture_video_path(video_id).parent / video_id / 'meta.json' if isinstance(video_id, str) else None

    def _load_video_cache(self) -> None:
        path = self._cache_path()
        if not path or not path.is_file():
            return
        try:
            cached = json.loads(path.read_text(encoding='utf8'))
            if cached.get('source') not in (None, self.video_context.get('id')):
                return
            self.video_context.update({k: v for k, v in cached.items() if k != 'source' and v is not None})
        except (OSError, TypeError, ValueError):
            return

    def _save_video_cache(self) -> None:
        path = self._cache_path()
        if not path:
            return
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            temp = path.with_suffix('.tmp')
            temp.write_text(json.dumps({'source': self.video_context['id'], **self.video_context},
                                       ensure_ascii=False, allow_nan=False), encoding='utf8')
            temp.replace(path)
        except (OSError, TypeError, ValueError):
            return

    def video_prompt(self) -> str:
        if not self.video_context:
            return '[视频上下文] 当前会话未绑定视频；若用户要处理视频，请提示其使用 @ 选择视频。'
        return '[视频上下文] ' + json.dumps(self.video_context, ensure_ascii=False, separators=(',', ':'))

    def authorize(self, tool: str, args: dict) -> None:
        if tool not in TARGET_TOOLS:
            return
        target = args.get('target')
        key = _key(target)
        if tool in _CONFIRMED_REQUIRED_TOOLS and args.get('confirmed') is not True:
            raise ValueError('接触类操作须用户在本轮明确确认后才可传 confirmed=true，禁止编造确认')
        if tool == 'export_vmd' and not self.download:
            raise ValueError('仅在用户明确要求下载 VMD 时导出')
        ref = self.refs.get(key)
        if tool == 'export_vmd' and key in self.saved:
            ref = self.saved[key]
        if not ref:
            raise ValueError('请用 @ 选择要处理的动作')
        if tool == 'inspect_motion' and not ref.get('version'):
            # 首次 @ 引用不带版本；读取当前对象并由编辑器返回权威版本回执。
            target = {k: v for k, v in target.items() if k not in ('version', 'modelVersion')}
            args['target'] = target
        if ref.get('version') and target.get('version', ref['version']) != ref['version']:
            raise ValueError('动作已变化，请重新 @ 选择')
        for field in ('from', 'to'):
            if field in ref and target.get(field, ref[field]) != ref[field]:
                raise ValueError('请沿用引用范围，在操作中指定局部区间')
        if tool in ('preview_motion', 'transfer_video_face') or tool in _CANDIDATE_TOOLS:
            if tool in _CANDIDATE_TOOLS and key not in self.sampled:
                raise ValueError('精修前请用 inspect_motion 采样原动作关键帧')
            checked = self.checked.get(key)
            if not checked or not target.get('version') or checked.get('version') != target['version']:
                raise ValueError('请先读取引用动作的版本')
            for op in args.get('operations', []):
                if not isinstance(op, dict) or not isinstance(op.get('op'), str):
                    raise ValueError('请指定有效动作操作')
                if 'patch' in op or 'sourceReceipt' in op or op['op'] in _ADVANCED_OP_BLOCKED \
                        or op['op'] in _CANDIDATE_TOOLS \
                        or (tool == 'preview_motion' and op['op'] in ('thumbs_up', 'finger_pose', 'lift_wrist')):
                    raise ValueError('姿势精修必须使用专用工具，不能通过通用操作直接入库')
                if op.get('sourceId') and ('clip', op['sourceId']) not in self.refs:
                    raise ValueError('请用 @ 选择替换来源')
            args['target'] = checked.copy()
            if tool == 'transfer_body_part':
                self._authorize_source(args, key)
            # 本轮采样已确认该原件没有候选，不能沿用聊天记录里已关闭的版本。
            # 有候选时不代填或替换版本，仍由编辑器校验追加请求。
            if tool in _CANDIDATE_TOOLS and key in self.without_candidate:
                args.pop('pendingVersion', None)
        else:
            args['target'] = {**ref, **target}

    def _authorize_source(self, args: dict, target_key: tuple[str, str]) -> None:
        """transfer_body_part 的 source 授权：结构与 target 一致（clip/placement）、
        独立授权与版本校验、同轮已非空采样、区间落在其 checked 范围内，
        最后整体用 checked 覆盖。与 target 同一引用或越权来源一律拒绝。"""
        source = args.get('source')
        if not isinstance(source, dict) or source.get('kind') not in ('clip', 'placement') \
                or not isinstance(source.get('id'), str) or not source['id']:
            raise ValueError('请用 @ 选择要迁移的来源动作')
        skey = (source['kind'], source['id'])
        if skey == target_key:
            raise ValueError('来源与目标不能是同一引用')
        sref = self.refs.get(skey)
        if not sref:
            raise ValueError('请用 @ 选择要迁移的来源动作')
        if sref.get('version') and source.get('version', sref['version']) != sref['version']:
            raise ValueError('来源动作已变化，请重新 @ 选择')
        if skey not in self.sampled:
            raise ValueError('迁移前请用 inspect_motion 采样来源动作关键帧')
        schecked = self.checked.get(skey)
        if not schecked or not source.get('version') or schecked.get('version') != source['version']:
            raise ValueError('请先读取来源动作的版本')
        lo, hi = schecked.get('from'), schecked.get('to')
        if isinstance(lo, int) and isinstance(hi, int):
            start, end = args.get('sourceStart'), args.get('sourceEnd')
            if type(start) is not int or type(end) is not int or not lo <= start <= end < hi:
                raise ValueError('来源区间必须在来源动作的已检查范围内')
        args['source'] = schecked.copy()

    def record(self, tool: str, result: dict) -> None:
        data = result.get('data')
        if not result.get('ok') or not isinstance(data, dict) or not data.get('target'):
            return
        target = data['target']
        key = _key(target)
        if tool == 'inspect_motion' and key in self.refs:
            self.checked[key] = target
            self.without_candidate.discard(key)
            if data.get('samples'):
                self.sampled.add(key)
                if 'pendingVersion' not in data:
                    self.without_candidate.add(key)
            else:
                self.sampled.discard(key)
        elif tool in _CANDIDATE_TOOLS:
            self.without_candidate.discard(key)
        elif tool in SAVE_TOOLS and data.get('saved') and key[0] == 'clip':
            self.saved[key] = target
            # 允许在同一轮检查并精修刚生成的基础动作。只信任入库回执，
            # 不把生成当成采样，也不覆盖已有 @ 引用的授权区间。
            if tool == 'import_capture' or (tool in {
                'import_vmd_bytes', 'generate_motion', 'generate_walk_cycle', 'generate_idle_breath',
            } and target.get('version')):
                self.refs.setdefault(key, target.copy())


_INTERNAL = re.compile(
    r'request_?id|draft_?version|pending_?version|importReceipt|modelVersion|当前候选版本|内部动作引用|'
    r'\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b|mcp__|https?://|'
    r'\.(?:mp4|webm|png|jpg|jpeg|gif)\b|data:image/', re.I)
_OPTIONS_HEADER = re.compile(r'^\s*#{1,6}[ \t]*options[ \t]*$', re.I | re.M)


def _public_options(block: str) -> str:
    """只重建允许的字段，不原样放行模型输出的 JSON。"""
    match = re.fullmatch(r'```(?:json)?\s*(.*?)\s*```', block.strip(), re.I | re.S)
    if not match:
        return ''
    try:
        data = json.loads(match[1])
    except (ValueError, RecursionError):
        return ''
    if not isinstance(data, dict) or not isinstance(data.get('choices'), list):
        return ''
    choices = data['choices']
    if not 2 <= len(choices) <= 5:
        return ''
    prompt = data.get('prompt', '')
    for label in [*choices, prompt]:
        if (not isinstance(label, str) or len(label) > 120 or not label.isprintable()
                or _INTERNAL.search(label) or re.search(r'[<>`]', label)):
            return ''
    choices = [label.strip() for label in choices]
    if not all(choices) or len(set(choices)) != len(choices):
        return ''
    payload = {'choices': choices}
    if prompt.strip():
        payload['prompt'] = prompt.strip()
    return '## options\n```json\n' + json.dumps(payload, ensure_ascii=False) + '\n```'


def public_reply(value: str, *, allow_options: bool = True) -> str:
    text = re.sub(r'<details\b[^>]*>.*?(?:</details\s*>|\Z)', '', value, flags=re.I | re.S)
    body, *blocks = _OPTIONS_HEADER.split(text.replace('\r\n', '\n'), maxsplit=1)
    body = re.sub(r'```.*?(?:```|\Z)', '', body, flags=re.S)
    body = '\n'.join(line for line in body.splitlines() if not _INTERNAL.search(line)).strip()
    options = _public_options(blocks[0]) if blocks and allow_options else ''
    return '\n\n'.join(part for part in (body, options) if part)
