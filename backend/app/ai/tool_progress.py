"""会话临时进度。只从固定文案中选择，工具输入和回执不进入进度事件。"""

import time
from typing import Any

TOOL_LABELS = {
    'prepare_video': '正在标准化视频…',
    'scan_video_people': '正在识别视频中的人物…',
    'mask_video_person': '正在遮罩其他人物…',
    'segment_video': '正在切分视频…',
    'regenerate_video_for_capture': '正在提交重生任务…',
    'get_capture_job': '正在查询视频任务…',
    'detect_video_cuts': '正在检测视频切镜…',
    'measure_video_quality': '正在分析视频画质…',
    'suggest_capture_segments': '正在规划动捕片段…',
    'list_video_assets': '正在查询视频衍生素材…',
    'inspect_capture_quality': '正在检查动捕结果…',
    'update_video_context': '正在记录视频处理进度…',
    "inspect_video": "正在读取视频信息…",
    "make_contact_sheet": "正在生成视频九宫格…",
    "analyze_video_for_capture": "正在生成动捕预览…",
    "extract_video_frames": "正在提取指定视频帧…",
    "view_image": "正在查看所选视频画面…",
    "capture_video_segments": "正在分段提取动作…",
    "capture_video_motion": "正在提取视频动作并入库…",
    "generate_action_from_video": "正在生成修改版视频并动捕入库…",
    "transfer_video_face": "正在提取表情并对齐动作…",
    "refine_hands": "正在试摆手部姿势…",
    "describe_rig": "正在查看模型骨架…",
    "analyze_pose": "正在测量姿态…",
    "measure_hands": "正在测量双手…",
    "find_motion_events": "正在查找抬手与往返事件…",
    "compare_motion": "正在对比试改候选…",
    "adjust_joint_pose": "正在试调关节姿势…",
    "move_effector": "正在试移手腕…",
    "orient_palm": "正在试转掌面…",
    "set_hand_shape": "正在试摆手型…",
    "set_upper_body_pose": "正在试摆躯干与手臂…",
    "set_toe_pose": "正在试摆脚尖…",
    "retime_body_part": "正在试调手臂速度…",
    "set_initial_pose": "正在试摆初始姿势…",
    "find_motion_artifacts": "正在查找动作突跳与反转…",
    "find_support_intervals": "正在查找支撑区间…",
    "follow_body_point": "正在试做身体跟随…",
    "repair_motion_artifacts": "正在试修动作伪影…",
    "transfer_body_part": "正在试迁移身体部位…",
    "contact_hands": "正在试做双手相触…",
    "stabilize_contact": "正在试稳定接触支撑…",
    "preview_motion": "正在编辑动作…",
    "generate_action": "正在生成动作…",
    "get_motion_reference": "正在获取动作参考（小模型／存盘索引）…",
    "generate_motion": "正在根据关键姿势生成动作…",
    "generate_walk_cycle": "正在生成循环走路动作…",
    "generate_idle_breath": "正在生成待机呼吸动作…",
    "generate_emotion": "正在生成面部表情…",
    "generate_vmd": "正在生成带表情的动作…",
    "export_vmd": "正在导出 VMD 文件…",
    "get_motion_index_status": "正在查询索引任务状态…",
    "list_storage_vmd": "正在检索存盘 VMD…",
    "inspect_storage_vmd": "正在检查存盘 VMD…",
    "view_storage_motion": "正在读取存盘动作画面…",
    "reanalyze_storage_vmd": "正在提交重分析任务…",
    "update_storage_vmd_info": "正在更新存盘 VMD 信息…",
    "inspect_motion": "正在检查所选动作…",
    "get_pose_at_frame": "正在查看指定帧的姿势…",
    "motion_report": "正在分析运动轨迹…",
    "wrist_events": "正在分析手腕摆动…",
    "spatial_proposal": "正在计算姿势调整方案…",
    "schedule_motion": "正在规划动作顺序和时长…",
    "motion_page": "正在读取更多分析结果…",
    "get_model_info": "正在读取模型信息…",
    "list_bones": "正在查看模型骨骼…",
    "list_morphs": "正在查看可用表情…",
    "get_mmd_knowledge": "正在查阅 MMD 资料…",
    "WebSearch": "正在联网查找资料…",
    "capture_pose_image": "正在截取姿势画面…",
    "capture_motion_sheet": "正在生成动作分解图…",
    "capture_hand_section": "正在生成手部剖面图…",
}

_EDIT_LABELS = {
    "retime": "正在调整动作速度…",
    "smooth": "正在平滑动作…",
    "reduce": "正在精简关键帧…",
    "repair": "正在修复关键帧插值…",
    "morph": "正在调整面部表情…",
    "mirror": "正在镜像动作…",
    "seam": "正在调整动作衔接…",
}


def tool_label(name: str, args: Any) -> str:
    name = name.removeprefix("mcp__editvmd__")
    if name == "preview_motion" and isinstance(args, dict):
        operations = args.get("operations")
        if isinstance(operations, list) and operations:
            first = operations[0]
            op = first.get("op") if isinstance(first, dict) else None
            if isinstance(op, str) and op in _EDIT_LABELS and all(
                isinstance(item, dict) and item.get("op") == op for item in operations
            ):
                return _EDIT_LABELS[op]
    return TOOL_LABELS.get(name, "正在处理…")


class ToolProgress:
    """每轮独立计时。保留并行调用和最近回执，SDK 调用 ID 仅在本地匹配。"""

    def __init__(self) -> None:
        self._active: dict[str, dict[str, Any]] = {}
        self._finished: list[dict[str, Any]] = []
        self._sequence = 0
        self.capture_label = ''
        self._dirty = False
        self._since = time.monotonic()

    def start(self, call_id: str, name: str, args: Any) -> None:
        if call_id in self._active:
            return
        self._sequence += 1
        label = tool_label(name, args).removeprefix("正在").removesuffix("…")
        if name.removeprefix("mcp__editvmd__") == "preview_motion":
            label += "（预览）"
        self._active[call_id] = {"id": self._sequence, "label": label, "state": "running"}
        self._dirty = True

    def finish(self, call_id: str, failed: bool = False) -> None:
        step = self._active.pop(call_id, None)
        if step is None:
            return
        self._finished.append({**step, "state": "failed" if failed else "done"})
        self._finished = self._finished[-4:]
        self._dirty = True

    def update(self) -> bool:
        # 一条 SDK 消息中的多项变化只广播一次。
        changed = self._dirty
        self._dirty = False
        return changed

    def snapshot(self) -> dict[str, Any]:
        steps = [*self._finished, *self._active.values()]
        if self.capture_label:
            steps = [{**s, 'label': self.capture_label} if s['state'] == 'running' and
                     s['label'] == '查询视频任务' else s for s in steps]
        return {"steps": steps[-5:], "elapsed_ms": int((time.monotonic() - self._since) * 1000)}
