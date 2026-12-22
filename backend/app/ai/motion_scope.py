"""每个聊天会话独立持有动作引用。只接受输入框绑定和成功写入动作库的回执。"""
from __future__ import annotations

import json
import re
from typing import Any

from .video_input import VideoImages

TARGET_TOOLS = frozenset({
    'inspect_motion', 'refine_hands', 'preview_motion', 'get_pose_at_frame', 'schedule_motion',
    'spatial_proposal', 'wrist_events', 'motion_report', 'capture_pose_image',
    'capture_motion_sheet', 'export_vmd', 'transfer_video_face',
    # 上肢姿势精修（一期）：统一 target，全部要求授权原 target（含脚尖修正 set_toe_pose、整体初始姿势 set_initial_pose）。
    'describe_rig', 'analyze_pose', 'find_motion_events', 'compare_motion',
    'adjust_joint_pose', 'move_effector', 'orient_palm', 'set_hand_shape', 'retime_body_part',
    'set_toe_pose', 'set_initial_pose',
    # 高级姿势（二期）：统一 target，全部要求授权原 target。
    'find_motion_artifacts', 'find_support_intervals',
    'follow_body_point', 'repair_motion_artifacts', 'transfer_body_part', 'contact_hands', 'stabilize_contact',
})
# 候选写工具：像 refine_hands 一样要求已 inspect 采样和版本校验，只产生内存候选，
# 绝不进 SAVE_TOOLS（不触发入库确认，也不写 saved）。
_CANDIDATE_TOOLS = frozenset({
    'refine_hands', 'adjust_joint_pose', 'move_effector', 'orient_palm', 'set_hand_shape',
    'retime_body_part', 'set_toe_pose', 'set_initial_pose',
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


def _key(target: Any) -> tuple[str, str]:
    if isinstance(target, dict) and target.get('kind') in ('clip', 'placement'):
        if isinstance(target.get('id'), str) and target['id']:
            return target['kind'], target['id']
    raise ValueError('请用 @ 选择动作')


class MotionScope:
    def __init__(self) -> None:
        self.refs: dict[tuple[str, str], dict] = {}
        self.videos: dict[str, dict] = {}
        self.images = VideoImages()
        self.saved: dict[tuple[str, str], dict] = {}
        self.checked: dict[tuple[str, str], dict] = {}
        self.sampled = set()
        self.without_candidate: set[tuple[str, str]] = set()
        self.download = False

    def begin(self, context: str, prompt: str) -> str:
        self.videos = {}
        self.images = VideoImages()
        if context:
            self.refs = {}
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
                        self.videos[ref] = video
                    else:
                        self.refs[_key(t)] = {k: t[k] for k in ('kind', 'id', 'from', 'to', 'version') if k in t}
            except (TypeError, ValueError):
                self.refs = {}
                self.videos = {}
        elif self.saved:
            self.refs = self.saved.copy() if len(self.saved) == 1 else {}
        self.saved.clear()
        self.checked.clear()
        self.sampled.clear()
        self.without_candidate.clear()
        self.download = bool(re.search(r'下载|导出|download|export', prompt, re.I))
        if not self.refs and not self.videos:
            return '无可用动作引用。修改已有动作时请用户用 @ 选择。'
        label = '本次 @ 引用' if context else '仅供明确续改、追问或回答澄清时使用'
        return label + json.dumps([*self.refs.values(), *self.videos.values()], ensure_ascii=False)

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
