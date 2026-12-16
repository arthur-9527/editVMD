"""Offline checks for tool labels and transient session status."""
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from app.ai.session import AISession
from app.ai.tool_progress import TOOL_LABELS, ToolProgress, tool_label
from app.ai.tools.server import mcp_tool_names

try:
    from claude_agent_sdk.types import (
        AssistantMessage, TextBlock, ThinkingBlock, ToolResultBlock, ToolUseBlock, UserMessage,
    )
except ImportError:  # The SDK is an optional install.
    AssistantMessage = None


class ProgressLabels(unittest.TestCase):
    def test_registered_tools(self):
        names = mcp_tool_names() + ["WebSearch"]
        self.assertEqual(set(TOOL_LABELS), {n.removeprefix("mcp__editvmd__") for n in names})
        for name in names:
            self.assertNotEqual(tool_label(name, {}), "正在处理…", name)
        self.assertEqual(tool_label("mcp__other__private_name", {}), "正在处理…")

    def test_edit_operations(self):
        for op, hint in {
            "retime": "调整动作速度", "smooth": "平滑动作", "reduce": "精简关键帧",
            "repair": "修复关键帧插值", "morph": "调整面部表情", "mirror": "镜像动作",
            "seam": "调整动作衔接",
        }.items():
            args = {"operations": [{"op": op}, {"op": op}]}
            self.assertEqual(tool_label("mcp__editvmd__preview_motion", args), f"正在{hint}…")
        for ops in ([], [None], [{"op": []}], [{"op": "unknown"}], [{"op": "smooth"}, {"op": "morph"}]):
            self.assertEqual(tool_label("preview_motion", {"operations": ops}), "正在编辑动作…")

    def test_parallel_results_and_turn_timer(self):
        with patch("app.ai.tool_progress.time") as clock:
            clock.monotonic.return_value = 100
            progress = ToolProgress()
            progress.start("a", "list_bones", {})
            progress.start("b", "generate_action", {})
            self.assertTrue(progress.update())
            clock.monotonic.return_value = 138
            progress.start("c", "generate_action", {})
            progress.finish("b")
            self.assertTrue(progress.update())
            self.assertEqual(progress.snapshot(), {"elapsed_ms": 38000, "steps": [
                {"id": 2, "label": "生成动作", "state": "done"},
                {"id": 1, "label": "查看模型骨骼", "state": "running"},
                {"id": 3, "label": "生成动作", "state": "running"},
            ]})
            progress.finish("b")
            self.assertFalse(progress.update())
            progress.finish("c")
            progress.finish("a")
            self.assertTrue(progress.update())
            self.assertEqual(progress.snapshot()["elapsed_ms"], 38000)
            self.assertTrue(all(step["state"] == "done" for step in progress.snapshot()["steps"]))

    def test_short_calls_leave_room_for_current_step(self):
        progress = ToolProgress()
        for index in range(7):
            progress.start(str(index), "preview_motion", {})
            progress.finish(str(index))
        steps = progress.snapshot()["steps"]
        self.assertEqual([step["id"] for step in steps], [4, 5, 6, 7])
        self.assertEqual(steps[-1]["label"], "编辑动作（预览）")


@unittest.skipIf(AssistantMessage is None, "optional Claude SDK not installed")
class SessionProgress(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.store = self.enterContext(patch("app.ai.session.store"))
        self.broadcast = AsyncMock()
        self.session = AISession("test-progress", broadcast=self.broadcast)
        self.session._connected = True
        self.session._client = AsyncMock()
        await self.session.send("生成动作")
        self.broadcast.reset_mock()
        self.store.reset_mock()
        self.call = AssistantMessage([
            TextBlock("private-text"), ThinkingBlock("private-thinking", "signature"),
            ToolUseBlock("private-id", "mcp__editvmd__generate_action", {"description": "private-input"}),
        ], model="test")

    async def test_live_status_before_result_and_only_final_text_saved(self):
        await self.session._dispatch(self.call)
        self.assertEqual(self.broadcast.await_count, 1)
        event, status = self.broadcast.await_args.args
        self.assertEqual(event, "session:status")
        self.assertTrue(status["is_streaming"])
        self.assertEqual(status["tool_progress"]["steps"], [{"id": 1, "label": "生成动作", "state": "running"}])
        await self.session._dispatch(UserMessage([ToolResultBlock("private-id", "private-result", is_error=True)]))
        self.assertEqual(self.broadcast.await_args.args[1]["tool_progress"]["steps"][0]["state"], "failed")
        self.assertNotIn("private-", str(self.broadcast.await_args_list))
        self.assertNotIn("generate_action", str(self.broadcast.await_args_list))
        self.store.append_message.assert_not_called()
        await self.session._dispatch(AssistantMessage([TextBlock("请重试。")], model="test"))
        await self.session._handle_result(SimpleNamespace())
        self.store.append_message.assert_called_once_with("test-progress", "assistant", "assistant", "请重试。", turn_index=0)
        self.assertFalse(self.session.is_streaming)

    async def test_search_status_and_final_text(self):
        from claude_agent_sdk.types import ServerToolResultBlock, ServerToolUseBlock

        await self.session._dispatch(AssistantMessage([
            ServerToolUseBlock("private-search", "web_search", {"query": "private-query"}),
        ], model="test"))
        status = self.broadcast.await_args.args[1]
        self.assertEqual(status["tool_progress"]["steps"][0]["label"], "联网查找资料")
        await self.session._dispatch(AssistantMessage([
            ServerToolResultBlock("private-search", {"content": "private-result"}),
            TextBlock("资料已查到。"),
        ], model="test"))
        self.assertEqual(self.broadcast.await_args.args[1]["tool_progress"]["steps"][0]["state"], "done")
        await self.session._handle_result(SimpleNamespace())
        self.assertNotIn("private-", str(self.broadcast.await_args_list))
        self.store.append_message.assert_called_once_with(
            "test-progress", "assistant", "assistant", "资料已查到。", turn_index=0,
        )

    async def test_final_answer_without_separate_tool_result(self):
        await self.session._dispatch(self.call)
        await self.session._dispatch(AssistantMessage([TextBlock("动作已生成。")], model="test"))
        await self.session._handle_result(SimpleNamespace())
        self.store.append_message.assert_called_once_with(
            "test-progress", "assistant", "assistant", "动作已生成。", turn_index=0,
        )
        self.assertIsNone(self.session.runtime_state()["tool_progress"])

    async def test_cancel_ignores_late_tool(self):
        await self.session._dispatch(self.call)
        await self.session.interrupt()
        await self.session._dispatch(self.call)
        self.assertIsNone(self.session.runtime_state()["tool_progress"])
        await self.session._handle_result(SimpleNamespace())
        self.assertFalse(self.session.is_streaming)

    async def test_error_without_tool_result(self):
        await self.session._dispatch(self.call)
        await self.session._handle_result(SimpleNamespace(is_error=True))
        status = self.broadcast.await_args.args[1]
        self.assertFalse(status["is_streaming"])
        self.assertIsNone(status["tool_progress"])
