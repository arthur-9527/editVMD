"""会话临时进度。只从固定文案中选择，工具输入和回执不进入进度事件。"""

import time
from typing import Any

TOOL_LABELS = {
    "refine_hands": "正在试摆手部姿势…",
    "preview_motion": "正在编辑动作…",
    "generate_action": "正在生成动作…",
    "generate_action_from_text": "正在根据描述生成动作…",
    "generate_motion": "正在补全关键姿势之间的动作…",
    "generate_walk_cycle": "正在生成循环走路动作…",
    "generate_idle_breath": "正在生成待机呼吸动作…",
    "generate_emotion": "正在生成面部表情…",
    "generate_vmd": "正在生成带表情的动作…",
    "export_vmd": "正在导出 VMD 文件…",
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
    "vision_status": "正在检查识图能力状态…",
    "vision_probe": "正在测试识图能力…",
    "vision_answer": "正在核对识图测试结果…",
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
    """同一轮并行调用共用一行，优先展示生成、编辑和导出。"""

    def __init__(self) -> None:
        self._active: dict[str, tuple[bool, str]] = {}
        self._label = ""
        self._since = time.monotonic()

    def start(self, call_id: str, name: str, args: Any) -> None:
        name = name.removeprefix("mcp__editvmd__")
        priority = name in ("preview_motion", "export_vmd") or name.startswith("generate_")
        self._active[call_id] = (priority, tool_label(name, args))

    def finish(self, call_id: str) -> None:
        self._active.pop(call_id, None)

    def update(self) -> bool:
        # 一条 SDK 消息可能同时开始或结束多项调用，统一选一次即可。
        _, label = max(self._active.values(), key=lambda item: item[0], default=(False, ""))
        if label == self._label:
            return False
        self._label = label
        self._since = time.monotonic()
        return True

    def snapshot(self) -> dict[str, Any] | None:
        if not self._label:
            return None
        return {"label": self._label, "elapsed_ms": int((time.monotonic() - self._since) * 1000)}
