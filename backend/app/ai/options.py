"""把 .env / settings 翻译成 SDK 的 ClaudeAgentOptions。

★ 版本锁定：claude-agent-sdk==0.2.93（见 backend/requirements.txt）。
  为什么不能升：
    - 0.2.187+ 自带/依赖的 CLI 增加了模型名白名单。当 CLI 认为端点是
      「官方 Anthropic」（例如 ANTHROPIC_BASE_URL 为空或指向 api.anthropic.com）时，
      只接受 `claude-*` 与内置 catalog 里的模型名，否则报：
          [claude-code:unrecognized_model] {"model":"proxy-alias","query_source":"..."}
      典型触发点是「生成会话标题」这类内部小请求（SDK 内部的 small/fast 模型）。
    - 0.2.93 自带 bundled CLI（_bundled/claude = 2.1.167），没有这段校验，
      且无需本机再装 claude；SDK 会优先使用 bundled（见 subprocess_cli._find_cli）。

桌面版只从应用专属 settings.json 提取允许的字段，不继承用户或工作区的工具权限。

侧边栏和骨骼映射通过 LiteLLM Proxy 的 /v1/messages 接口调用模型。
网关地址、模型别名与认证信息只传给 CLI 子进程。
"""

from __future__ import annotations

import json
import logging
import tempfile
import os
import re
from pathlib import Path
from typing import Any

from ..config import _REPO_ROOT, settings

# SDK 属于可选依赖：未安装时路由层返回 available=false，而不是让 import 失败
try:
    from claude_agent_sdk import ClaudeAgentOptions, HookMatcher
except Exception:  # pragma: no cover
    ClaudeAgentOptions = None  # type: ignore[assignment]
    HookMatcher = None  # type: ignore[assignment]


_CLAUDE_DIR = _REPO_ROOT / "backend" / ".claude"

_log = logging.getLogger("editvmd.ai.options")


def configuration_error() -> str | None:
    """仅返回缺失的配置项名称，供状态接口和 CLI 启动前校验共用。"""
    required = {
        "EDITVMD_AI_BASE_URL": settings.ai_base_url,
        "EDITVMD_AI_MODEL": settings.ai_model,
        "EDITVMD_AI_API_KEY": settings.ai_api_key,
    }
    missing = [name for name, value in required.items() if not value]
    if missing:
        return (
            f"LiteLLM 未配置 {'、'.join(missing)}，"
            "请在「设置 → 配置系统」中填写"
        )
    return None


# 模板随 Python 模块打包，不依赖安装目录可写，也不保存模型或凭据。
_DEFAULT_SETTINGS = {"autoMemoryEnabled": False}


def desktop_settings() -> dict[str, bool]:
    directory = Path(os.environ["CLAUDE_CONFIG_DIR"])
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / "settings.json"
    # 即使已有配置，CLI 仍需在此目录写会话状态。
    with tempfile.TemporaryFile(dir=directory):
        pass
    try:
        with path.open("x", encoding="utf-8") as f:
            json.dump(_DEFAULT_SETTINGS, f, indent=2)
    except FileExistsError:
        pass
    data = json.loads(path.read_text(encoding="utf-8-sig"))
    if not isinstance(data, dict):
        raise ValueError("Claude settings.json 必须是 JSON 对象")
    result = _DEFAULT_SETTINGS.copy()
    for key in result:
        if key in data:
            if not isinstance(data[key], bool):
                raise ValueError(f"Claude settings.json 的 {key} 必须是布尔值")
            result[key] = data[key]
    return result


def cli_settings() -> str | None:
    if os.getenv("EDITVMD_DESKTOP") == "1" and os.getenv("CLAUDE_CONFIG_DIR"):
        try:
            return json.dumps(desktop_settings())
        except (OSError, ValueError) as exc:
            _log.warning("cli_config_error", exc_info=True)
            raise RuntimeError("请检查应用 .claude/settings.json 格式和目录读写权限") from exc
    return None


def cli_env() -> dict[str, str]:
    """覆盖 CLI 继承的认证和模型设置，避免使用其他服务的密钥。"""
    if error := configuration_error():
        raise RuntimeError(error)
    # ★ 尊重外部指定的 CLAUDE_CONFIG_DIR（desktop 自检 / 容器部署会先设置它），
    #   仅在未设置时才创建并使用仓库内默认目录，避免污染用户配置目录。
    config_dir = os.environ.get("CLAUDE_CONFIG_DIR", "").strip()
    if not config_dir:
        _CLAUDE_DIR.mkdir(parents=True, exist_ok=True)
        config_dir = str(_CLAUDE_DIR)
    return {
        "CLAUDE_CONFIG_DIR": config_dir,
        "ANTHROPIC_BASE_URL": settings.ai_base_url,
        "ANTHROPIC_MODEL": settings.ai_model,
        "ANTHROPIC_SMALL_FAST_MODEL": settings.ai_model,
        "ANTHROPIC_AUTH_TOKEN": settings.ai_api_key,
        "ANTHROPIC_API_KEY": "",
    }


def sdk_available() -> bool:
    """SDK 是否已安装。"""
    return ClaudeAgentOptions is not None


def build_system_append(workdir: Path | None = None, *, with_image_tools: bool = True) -> str:
    """系统提示追加段（**纯静态**）。

    ★ 关键设计：返回值必须对所有会话**逐字节相同**，否则供应商的前缀缓存
      （prompt caching）跨会话就完全失效。
      所以这里**不再拼接 workdir / 时间 / 会话 id** —— 那些动态状态一律
      走 user message 的 `[编辑器上下文]`（见 session.py::send）。
    ★ workdir 参数仅为兼容旧调用点保留，**刻意不参与拼接**。
    ★ with_image_tools=False 时用视觉自检失败的稳定变体（不指引看图工具）。
    ★ 具体文案见 `ai/prompts.py`（单一真源）：内核 / 人设 / 用户功能清单 /
      规则 / 路线判定 + MMD 领域速查 + 用户自定义追加。
    """
    from . import prompts

    return prompts.build_static_prefix(with_image_tools=with_image_tools)


def _log_cli(line: str) -> None:
    """CLI 的 stderr 统一走 logging，便于排查认证 / 网关问题。"""
    if os.getenv("EDITVMD_DESKTOP") != "1":
        _log.warning("[ClaudeCLI] %s", line)
        return
    text = line.lower()
    for phrase, category in (("no conversation found", "missing_session"),
                             ("git bash", "git_bash"), ("git-bash", "git_bash"),
                             ("option", "cli_option"), ("settings.json", "settings"),
                             ("eacces", "permission"), ("eperm", "permission"),
                             ("enoent", "missing_file"), ("invalid model", "model"),
                             ("authentication", "auth")):
        if phrase in text:
            break
    else:
        category = "unknown"
    from ..desktop_log import event
    event("cli_stderr", code=category)


# 禁止派生的工具（后台子 agent 入口）
_DENY_TOOLS = {"Task", "Agent"}


async def _deny_background_hook(input_data: dict, tool_use_id: str | None, context: dict) -> dict:
    """PreToolUse 钩子：拦截子 agent 与后台执行。

    ★ 为什么需要它（而不是只靠 disallowed_tools）：
      - 模型在任务复杂时会尝试用 `Task` 派生子 agent，子 agent 在 CLI 里
        后台并行跑，前端既看不到进度也无法停止 —— 这正是「无监管」的根因。
      - `Bash` 的 `run_in_background=True` 同样会在后台常驻。
      这里统一 deny，把「后台不可控」这条路彻底堵死；普通前台 Bash 不受影响。
    """
    hook_name = str(input_data.get("hook_event_name") or "")
    if hook_name and hook_name != "PreToolUse":
        return {}

    tool_name = str(input_data.get("tool_name") or "")

    # ① 子 agent / 派生任务：直接拒绝
    if tool_name in _DENY_TOOLS:
        _log.warning("[ai.guard] 拒绝派生后台子 agent：%s", tool_name)
        return {
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "deny",
                "permissionDecisionReason": (
                    "本环境禁止派生后台子 agent（Task/Agent）。"
                    "请直接在当前会话里串行完成，不要创建子任务。"
                ),
            }
        }

    # ② 后台 Bash：只禁「后台」，前台照常
    if tool_name == "Bash" and settings.ai_deny_background:
        tool_input = input_data.get("tool_input") or {}
        if isinstance(tool_input, dict) and tool_input.get("run_in_background"):
            _log.warning("[ai.guard] 拒绝后台 Bash：%s", str(tool_input)[:200])
            return {
                "hookSpecificOutput": {
                    "hookEventName": "PreToolUse",
                    "permissionDecision": "deny",
                    "permissionDecisionReason": (
                        "本环境禁止后台运行命令（run_in_background）。"
                        "请同步执行并等待结果，不要放后台。"
                    ),
                }
            }

    return {}


# 需要校验路径的文件类工具（file_path / path 入参）
_PATH_TOOLS = {
    "Read", "Write", "Edit", "MultiEdit", "NotebookEdit",
    "Glob", "Grep", "LS", "NotebookRead",
}


def _is_within(path_str: str, root: Path) -> bool:
    """路径（相对或绝对）解析后是否落在 root 之内。"""
    if not path_str:
        return True
    try:
        candidate = Path(path_str)
        if not candidate.is_absolute():
            candidate = root / candidate
        candidate = candidate.resolve()
        candidate.relative_to(root)
        return True
    except (ValueError, OSError):
        return False


def _deny(reason: str) -> dict:
    return {
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": reason,
        }
    }


def make_sandbox_hook(root: Path):
    """构造一个 PreToolUse 钩子：把文件 / Bash 限制在**本会话目录**内。

    ★ 用**闭包**捕获 session_root（与「每会话一个 MCP server」同一套路）：
      不依赖 SDK 是否支持自定义 context —— 只要求钩子的三元签名。
    ★ 为什么不能只靠 cwd：cwd 只是「默认工作目录」，`Read/Write/Edit` 接受
      绝对路径、`Bash` 可以 `cd`/`..`，单靠 cwd 挡不住越权。这里对路径逐条
      resolve，越出会话根一律 deny。deny 的 reason 是中文可读的，模型会据此
      改用会话内路径重试。
    """
    root = Path(root).resolve()

    async def _sandbox_hook(input_data: dict, tool_use_id: str | None, context: dict) -> dict:
        tool_name = str(input_data.get("tool_name") or "")
        tool_input = input_data.get("tool_input") or {}
        if not isinstance(tool_input, dict):
            return {}

        # ① 文件类工具：校验 file_path / path / pattern 的基准目录
        if tool_name in _PATH_TOOLS:
            for key in ("file_path", "path", "notebook_path", "dir_path"):
                val = tool_input.get(key)
                if isinstance(val, str) and val and not _is_within(val, root):
                    _log.warning("[ai.sandbox] 拒绝越权读写下 %s=%s", tool_name, val)
                    return _deny(
                        "该路径超出了你本会话的工作目录，已被沙箱拒绝。"
                        f"请只使用工作目录（{root}）内的相对路径。"
                    )
            # Glob/Grep 的 search path 若不填默认 cwd，填了就校验
            for key in ("search_path", "path"):
                val = tool_input.get(key)
                if isinstance(val, str) and val and not _is_within(val, root):
                    return _deny(
                        "搜索路径超出你本会话的工作目录，已被沙箱拒绝。"
                        f"请只搜索工作目录（{root}）内的内容。"
                    )
            return {}

        # ② Bash：命中明显越界的绝对路径 / 上跳 / 家目录引用就拒绝
        if tool_name == "Bash":
            command = str(tool_input.get("command") or "")
            if not command:
                return {}
            import re as _re

            bad = False
            # 家目录引用
            if _re.search(r"(^|[\s;&|])(~|\$HOME|\$\{HOME\})", command):
                bad = True
            # 上跳到父目录
            if not bad and _re.search(r"(^|[\s;&|/])\.\.(/|[\s;&|]|$)", command):
                bad = True
            # 命令里出现的绝对路径（以 / 开头的一串）逐个解析
            if not bad:
                for m in _re.finditer(r"([^\s;&|'\"]+)", command):
                    frag = m.group(1)
                    # 只放行「无敏感性」的系统可执行/库路径。
                    # ★ 刻意**不含** /etc（/etc/shadow、/etc/passwd）、不含 /tmp
                    #   （可被用来跨会话写文件），避免沙箱形同虚设。
                    if frag.startswith(("/usr", "/bin", "/sbin", "/lib", "/dev/null")):
                        continue
                    if not _is_within(frag, root):
                        bad = True
                        break
            if bad:
                _log.warning("[ai.sandbox] 拒绝越权 Bash：%s", command[:200])
                return _deny(
                    "该命令试图访问你本会话工作目录之外的位置，已被沙箱拒绝。"
                    f"请只在工作目录（{root}）内操作。"
                )
            return {}

        return {}

    return _sandbox_hook


async def _vmd_search_hook(input_data: dict, tool_use_id: str | None, context: dict) -> dict:
    """只向搜索服务提交简短的动作或 MMD 术语，不允许指定网址。"""
    params = input_data.get('tool_input') or {}
    query = params.get('query') if isinstance(params, dict) else None
    if (not isinstance(query, str) or not re.fullmatch(r'[\w \-、，]+', query)
            or len(query) > 96 or re.search(r'[a-f0-9-]{20,}', query, re.I)
            or not re.search(r'\b(?:mmd|vmd|pmx|mikumikuDance|motion|animation|expression|pose|dance|morphs?)\b|动作|表情|姿势|舞蹈|骨骼|动捕|步态|口型|眨眼|モーション|ボーン', query, re.I)):
        return _deny('请仅搜索与动作、表情或 MMD 相关的通用描述词')
    return {'hookSpecificOutput': {'hookEventName': 'PreToolUse', 'permissionDecision': 'allow',
                                   'updatedInput': {'query': query.strip()}}}


def build_options(
    *,
    session_id: str | None = None,
    resume: str | None = None,
    mcp_servers: dict[str, Any] | None = None,
    extra_allowed_tools: list[str] | None = None,
    cwd: Path | None = None,
    with_image_tools: bool = True,
) -> Any:
    """构造 ClaudeAgentOptions。

    Args:
        session_id: 显式指定会话 id（首次会话可不传，让 SDK 生成）。
        resume: 恢复历史会话时传该会话的 UUID。
        mcp_servers: 编辑器工具 server（由 session 按会话构造，见 tools/server.py）。
        extra_allowed_tools: 额外放行的工具名（如 `mcp__editvmd__*`）。
        cwd: 本会话专属工作目录（沙箱根）。为空时回落到全局 ai_workdir。
        with_image_tools: 视觉自检失败时传 False，系统提示用无图工具稳定变体。
    """

    if ClaudeAgentOptions is None:  # pragma: no cover
        raise RuntimeError("claude-agent-sdk 未安装")

    # ★ 工具白/黑名单全部由配置提供（EDITVMD_AI_TOOLS / EDITVMD_AI_ALLOWED_TOOLS /
    #   EDITVMD_AI_DENY_TOOLS）；deny 优先并去重。永远不继承 .env 中可能遗留的通用 Agent 权限。
    deny = list(dict.fromkeys(settings.ai_deny_tools_list))
    deny_set = set(deny)

    def _permit(names) -> list[str]:
        """按 deny 过滤并去重，保持原有顺序。"""
        kept: list[str] = []
        for name in names:
            if name not in deny_set and name not in kept:
                kept.append(name)
        return kept

    allowed = _permit(settings.ai_allowed_tools_list)
    if extra_allowed_tools:
        # 额外放行只认本项目编辑器 MCP 工具，其余一律过滤。
        allowed = _permit([*allowed, *(t for t in extra_allowed_tools if t.startswith("mcp__editvmd__"))])

    kwargs: dict[str, Any] = {
        "env": cli_env(),
        "model": settings.ai_model,
        "max_turns": settings.ai_max_turns,
        "permission_mode": "dontAsk",
        # 基础工具白名单由配置提供，不加载编码 Agent 工具。
        "tools": _permit(settings.ai_tools_list),
        # 自动放行（不走审批）；含 mcp__editvmd__* 编辑器工具
        "allowed_tools": allowed,
        # ★ 显式禁用：双保险，即使白名单写错也不会派生后台子 agent
        "disallowed_tools": deny,
        # ★ 唯一可读写根：文件工具都被限制在这里（另有沙箱钩子兜住 Bash）
        "cwd": Path(cwd) if cwd is not None else Path(settings.ai_workdir),
        # 只加载我们显式给的 MCP，不让 CLI 自行读 .mcp.json
        "strict_mcp_config": True,
        # 会话目录可能包含外部文件，不从中加载项目级 hooks / 权限。
        "setting_sources": [],
        "settings": cli_settings(),
        "stderr": _log_cli,
        # ★ append 必须是**会话无关的常量**（见 prompts.build_static_prefix），
        #   否则供应商的前缀缓存跨会话失效。当前模型 / 片段 / 帧 / 工作目录
        #   一律走 user message 的 `[编辑器上下文]`（session.py::send）。
        "system_prompt": build_system_append(with_image_tools=with_image_tools),
    }

    # ★ 编辑器工具：in-process MCP server（按会话构造，闭包绑定该会话的 bridge）。
    #   strict_mcp_config=True 时只加载这里给的 server，不会去读 .mcp.json。
    if mcp_servers:
        kwargs["mcp_servers"] = mcp_servers

    # ★ PreToolUse 钩子：① 禁止后台子 agent；② 把文件/Bash 限制在会话目录内
    if HookMatcher is not None:
        pre_hooks = []
        if settings.ai_deny_background:
            pre_hooks.append(_deny_background_hook)
        # 只有拿到会话目录时才启用沙箱钩子（否则退回「仅 cwd」的老行为）
        #   ★ 用 make_sandbox_hook(cwd) 闭包绑定本会话目录，
        #     不依赖 SDK 是否支持自定义 context 键。
        if cwd is not None:
            pre_hooks.append(make_sandbox_hook(cwd))
        matchers = [HookMatcher(matcher='^WebSearch$', hooks=[_vmd_search_hook])]
        if pre_hooks:
            matchers.append(HookMatcher(matcher=None, hooks=pre_hooks))
        kwargs["hooks"] = {"PreToolUse": matchers}

    if session_id:
        kwargs["session_id"] = session_id
    if resume:
        kwargs["resume"] = resume

    return ClaudeAgentOptions(**kwargs)
