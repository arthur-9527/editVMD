"""每个聊天会话独立持有动作引用。只接受输入框绑定和成功写入动作库的回执。"""
from __future__ import annotations

import json
import re
from typing import Any

TARGET_TOOLS = frozenset({
    'inspect_motion', 'refine_hands', 'preview_motion', 'get_pose_at_frame', 'schedule_motion',
    'spatial_proposal', 'wrist_events', 'motion_report', 'capture_pose_image',
    'capture_motion_sheet', 'export_vmd', 'transfer_video_face',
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
        self.saved: dict[tuple[str, str], dict] = {}
        self.checked: dict[tuple[str, str], dict] = {}
        self.sampled = set()
        self.download = False

    def begin(self, context: str, prompt: str) -> str:
        self.videos = {}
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
                        self.videos[ref] = {'kind': 'video', 'id': ref, 'label': str(t.get('label', ''))[:256]}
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
        if tool in ('preview_motion', 'refine_hands', 'transfer_video_face'):
            if tool == 'refine_hands' and key not in self.sampled:
                raise ValueError('手部精修前请用 inspect_motion 采样原动作关键帧')
            checked = self.checked.get(key)
            if not checked or not target.get('version') or checked.get('version') != target['version']:
                raise ValueError('请先读取引用动作的版本')
            for op in args.get('operations', []):
                if op.get('sourceId') and ('clip', op['sourceId']) not in self.refs:
                    raise ValueError('请用 @ 选择替换来源')
            args['target'] = checked.copy()
        else:
            args['target'] = {**ref, **target}

    def record(self, tool: str, result: dict) -> None:
        data = result.get('data')
        if not result.get('ok') or not isinstance(data, dict) or not data.get('target'):
            return
        target = data['target']
        key = _key(target)
        if tool == 'inspect_motion' and key in self.refs:
            self.checked[key] = target
            if data.get('samples'):
                self.sampled.add(key)
            else:
                self.sampled.discard(key)
        elif tool in SAVE_TOOLS and data.get('saved') and key[0] == 'clip':
            self.saved[key] = target
            if tool == 'import_capture':
                self.refs[key] = target


def public_reply(value: str) -> str:
    text = re.sub(r'<details\b[^>]*>.*?(?:</details\s*>|\Z)', '', value, flags=re.I | re.S)
    text = re.sub(r'```(?:json)?\s*.*?(?:```|\Z)', '', text, flags=re.I | re.S)
    return '\n'.join(line for line in text.splitlines() if not re.search(
        r'request_?id|draft_?version|importReceipt|modelVersion|当前候选版本|内部动作引用|'
        r'\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b|mcp__|https?://|'
        r'\.(?:mp4|webm|png|jpg|jpeg|gif)\b|data:image/', line, re.I)).strip()
