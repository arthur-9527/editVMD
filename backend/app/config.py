"""后端配置：环境变量 / .env 读取。

所有可调项集中在这里，模块内其它地方只 import `settings`，不散落 os.environ。

环境变量前缀固定 ``EDITVMD_``，例如：

    EDITVMD_DATABASE_URL=postgresql+psycopg2://editvmd:editvmd@127.0.0.1:55432/editvmd
    EDITVMD_STORAGE=/abs/path/to/editVMD/storage   # 留空 = 默认 <仓库根>/storage
"""

from __future__ import annotations

import logging
import shutil
import sys
from pathlib import Path

from pydantic import AliasChoices, Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

_log = logging.getLogger("editvmd.config")

# backend/app/config.py -> backend/app -> backend -> <repo>
_REPO_ROOT = Path(__file__).resolve().parents[2]


def _bundled_person_seg_model() -> Path:
    """人物分割模型默认路径。

    ★ PyInstaller 打包（backend/desktop.spec）时模型落在 <_MEIPASS>/models/ 下，
      仓库内路径解析不到，需优先检查；开发 / Docker 环境用仓库内 backend/models/。
    """
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        bundled = Path(meipass) / "models" / "yolov8n-seg.onnx"
        if bundled.is_file():
            return bundled
    return _REPO_ROOT / "backend" / "models" / "yolov8n-seg.onnx"


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_prefix="EDITVMD_",
        env_file=_REPO_ROOT / "backend" / ".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    # ------------------------------------------------------------ 数据库
    database_url: str = "postgresql+psycopg2://editvmd:editvmd@127.0.0.1:55432/editvmd"

    # ------------------------------------------------------------ 存储根
    # 「指定文件夹」：所有上传的模型、VMD、系统生成物都落在这里。
    # ★ validation_alias：字段名是 storage_root，不加别名时 pydantic-settings
    #   只认 EDITVMD_STORAGE_ROOT，而文档 / .env.example 里写的是 EDITVMD_STORAGE。
    storage_root: Path = Field(
        default=_REPO_ROOT / "storage",
        validation_alias=AliasChoices("EDITVMD_STORAGE", "EDITVMD_STORAGE_ROOT"),
    )

    # ------------------------------------------------------------ 固定首帧
    # 能力1（文本→动作）的固定首帧 pose.png，随仓库分发（AI 生成，可商用）。
    # 也可用 EDITVMD_POSE_PATH 覆盖（Docker / 自定义资产场景）。
    pose_path: Path = _REPO_ROOT / "backend" / "app" / "media" / "pose.png"

    # ------------------------------------------------------------ 人物分割模型
    # 多人扫描 / 遮罩管线（media/person_mask.py）用的 YOLOv8n-seg ONNX，
    # 随仓库分发于 backend/models/yolov8n-seg.onnx（COCO person = 类别 0）。
    # 用 EDITVMD_PERSON_SEG_MODEL 覆盖路径；模型缺失或 onnxruntime 不可用时
    # person_mask 自动透明降级为 OpenCV HOG（只有框、无像素 mask）。
    person_seg_model: Path = Field(default_factory=_bundled_person_seg_model)

    # ------------------------------------------------------------ 限制
    # 撤销栈最多保留多少步（需求：30 步，含导入 PMX / 导入 VMD）
    history_limit: int = 30

    # ------------------------------------------------------------ AI 侧边栏
    # 内核：claude-agent-sdk（底层调用本机 claude CLI）。
    # 侧边栏与骨骼映射共用 LiteLLM Proxy 的 Anthropic Messages 接口。
    ai_enabled: bool = True
    ai_base_url: str = ""
    ai_model: str = ""
    ai_api_key: str = Field(default="", repr=False)
    ai_max_turns: int = 20
    # 仅允许专用 VMD 工具与联网检索；不开放通用命令或文件工具。
    ai_permission_mode: str = "bypassPermissions"
    ai_tools: str = "WebSearch,WebFetch"
    ai_deny_tools: str = "Task,Agent,Bash,Read,Write,Edit,Glob,Grep"
    ai_deny_background: bool = True
    ai_allowed_tools: str = "WebSearch,WebFetch"
    # ★ 串行：同一会话上一轮未结束时不接受新消息（一次只跑一条）
    ai_serial: bool = True
    # 追加到 CLI 默认系统提示之后（中文人设见 ai/options.py）
    ai_system_prompt: str = ""
    # 同时存活的会话上限（超出按 LRU 回收）
    ai_max_sessions: int = 10
    # ★ AI 唯一可读写根目录：作为 SDK 的 cwd，不配 add_dirs
    ai_workdir: Path = _REPO_ROOT / "storage" / "ai_workspace"

    # ------------------------------------------------------------ 推理服务（远端）
    # ★ 动作 / 表情生成已**去内嵌化**：不再在本进程加载任何推理栈，
    #   而是调用独立的 text2motion HTTP 服务（见 backend/app/gen_client.py）。
    #   它把「一句中文」变成骨骼 VMD / morph 记录，纯 CPU（可跑在任何机器）。
    gen_enabled: bool = True
    # text2motion 服务地址（容器内用服务名：http://text2motion:8100）。
    gen_url: str = "http://127.0.0.1:8100"
    # 单次请求超时（秒；生成本身通常 <1s，取宽裕值防网络抖动）。
    gen_timeout: int = 120
    # 启动预热：仅做一次探活（不加载模型），失败只记日志。
    gen_warmup: bool = True

    # ---- 视频动捕（motioncap / FlowHMR，需 NVIDIA GPU）----
    # ★ 两种模式：
    #   offline = 走本地 motioncap 容器（mp4 动捕 + 按 PMX 直接导出 VMD）；
    #   online  = 走云端 AnimChar（先出 .glb，再由本地 glb2vmd 转 VMD）。
    #   选哪份 compose 决定模式（见根目录 docker-compose-online/offline.yml）。
    mocap_mode: str = "online"
    # motioncap 服务地址（容器内用服务名：http://motioncap:8300）。
    mocap_url: str = "http://127.0.0.1:8300"
    # motioncap 推理设备：cuda / cpu。
    mocap_device: str = "cuda"
    # 动捕任务总超时（秒）。
    mocap_timeout: int = 1800
    # ★ PMX 路径换算："本机前缀=容器前缀"，分号分隔多条。
    #   storage 与 motioncap 通过 bind mount 共享时，把本机 PMX 绝对路径
    #   映射成 motioncap 容器内可见路径（motioncap 的 pmx 参数是路径字符串）。
    mocap_pmx_path_map: str = ""

    # ------------------------------------------------------------ 媒体（视频 → 动作）
    # 参考视频窗口 + 文本生成动作 两条能力都靠这条管线：
    #   MiniMax-H3 图生视频（i2v）→ AnimChar 视频动捕 → 本地 glb2vmd → VMD。
    media_enabled: bool = True
    # 能力1（文本→动作）用的 MiniMax-H3 图生视频（Metaso 中转，mk- 前缀）
    metaso_api_key: str = ""
    # 能力1/2 用的 AnimChar 动捕（api.animchar.com），区域固定 CN（见 media/animchar.py）
    animchar_api_key: str = ""
    # ★ glb2vmd 已内嵌（backend/app/media/glb2vmd_core/），不再依赖外部目录/venv。
    #   目标 PMX 用「当前系统正在用的模型」，也不作为配置项。
    # 上传参考视频的时长（秒）和文件大小（MiB）上限，含边界。
    video_max_seconds: int = 300
    video_max_mb: int = 800

    @property
    def mocap_is_offline(self) -> bool:
        """动捕是否走本地 motioncap（否则走云端 AnimChar）。"""
        return (self.mocap_mode or "").strip().lower() == "offline"

    @property
    def gen_configured(self) -> bool:
        """text2motion 地址是否已配置（不代表可达）。"""
        return bool((self.gen_url or "").strip())

    # ------------------------------------------------------------ AI 会话沙箱
    #
    # ★ 每个 AI 会话有**独立目录**，同时充当该会话 SDK 的 cwd：
    #       storage/ai_workspace/<session_id>/
    #           ai_videos/<video_id>.mp4    本会话生成的视频（可作参考视频回传）
    #           tmp/                        动捕 / 转换的中间产物
    #           ...                         AI 自己写出来的任何文件
    #   删除会话 = 删掉这个目录（见 media/ai_videos.delete_by_session）。
    #   生成的 VMD 落在全局 storage/vmd/，**不随会话删除**（它在用户动作库里）。

    @property
    def ai_workspace_dir(self) -> Path:
        """AI 会话沙箱根（= AI 的默认工作目录）。"""
        return self.ai_workdir

    def ai_session_dir(self, session_id: str) -> Path:
        """某个会话的独立沙箱目录。"""
        return self.ai_workspace_dir / session_id

    # ------------------------------------------------------------ 媒体派生路径

    @property
    def media_dir(self) -> Path:
        """媒体根目录：capture / glb / pose.png 都放这下面。"""
        return self.storage_root / "media"

    @property
    def media_videos_dir(self) -> Path:
        """**旧版**参考视频目录，仅用于历史数据迁移兼容（见 media_layout.py）。

        ★ 新数据一律写 `capture_videos_dir`，不要再往这里写。
        """
        return self.media_dir / "videos"

    # ---- 视频捕捉（参考视频 → 动作）独立目录 ----
    #
    # ★ 与 AI 的 `ai_workspace/<session_id>/ai_videos/` 彻底分开：
    #   捕捉窗口的列表 / 接口只认这一份目录，AI 生成的视频与动作
    #   不会混进「参考视频」列表。

    @property
    def capture_dir(self) -> Path:
        return self.media_dir / "capture"

    @property
    def capture_videos_dir(self) -> Path:
        """参考视频窗口上传的 mp4。"""
        return self.capture_dir / "videos"

    @property
    def capture_actions_dir(self) -> Path:
        """视频捕捉生成的动作（旁挂 VMD，只进动作库 L2）。"""
        return self.capture_dir / "actions"

    @property
    def media_glb_dir(self) -> Path:
        return self.media_dir / "glb"

    @property
    def action_first_frame(self) -> Path:
        """能力1（文本→动作）的**固定首帧**：pose.png。不允许替换。"""
        return self.media_dir / "pose.png"

    @property
    def pose_source_path(self) -> Path:
        """随仓库附带的 pose.png，首次启动时复制到 media_dir。"""
        return self.pose_path

    @property
    def models_dir(self) -> Path:
        return self.storage_root / "models"

    @property
    def vmd_dir(self) -> Path:
        """L3 存盘 VMD 目录（导入导出边界）。"""
        return self.storage_root / "vmd"

    @property
    def library_dir(self) -> Path:
        """L2 动作库文件目录（与 L3 的 storage/vmd 分开，互不干扰）。"""
        return self.storage_root / "library"

    @property
    def blobs_dir(self) -> Path:
        """历史版本（撤销）blob 目录：按内容寻址 storage/blobs/<sha256>.vmd。

        ★ 文件名就是 VMD 文件字节的 sha256，所以「同内容只存一份」由文件名
          天然保证：30 步撤销历史里绝大多数动作内容没变，同一个 sha256
          反复出现也只落一份，不会随历史步数膨胀。
        """
        return self.storage_root / "blobs"

    @field_validator("ai_base_url")
    @classmethod
    def normalize_ai_base_url(cls, value: str) -> str:
        return value.strip().rstrip("/")

    @field_validator("ai_model", "ai_api_key")
    @classmethod
    def strip_ai_value(cls, value: str) -> str:
        return value.strip()

    @property
    def ai_allowed_tools_list(self) -> list[str]:
        """把逗号分隔的 allowed_tools 解析成列表。"""
        return [t.strip() for t in self.ai_allowed_tools.split(",") if t.strip()]

    @property
    def ai_tools_list(self) -> list[str]:
        """基础工具白名单（不含 Task/Agent）。"""
        return [t.strip() for t in self.ai_tools.split(",") if t.strip()]

    @property
    def ai_deny_tools_list(self) -> list[str]:
        """显式禁用的工具名。"""
        return [t.strip() for t in self.ai_deny_tools.split(",") if t.strip()]

    def ensure_dirs(self) -> None:
        """启动时确保存储目录存在，并把 pose.png 落到 media 根。"""
        self.models_dir.mkdir(parents=True, exist_ok=True)
        self.vmd_dir.mkdir(parents=True, exist_ok=True)
        self.library_dir.mkdir(parents=True, exist_ok=True)
        self.blobs_dir.mkdir(parents=True, exist_ok=True)
        self.ai_workdir.mkdir(parents=True, exist_ok=True)
        self.media_dir.mkdir(parents=True, exist_ok=True)
        self.media_videos_dir.mkdir(parents=True, exist_ok=True)
        self.capture_videos_dir.mkdir(parents=True, exist_ok=True)
        self.capture_actions_dir.mkdir(parents=True, exist_ok=True)
        self.media_glb_dir.mkdir(parents=True, exist_ok=True)
        self._ensure_first_frame()

    def _ensure_first_frame(self) -> None:
        """把随仓库附带的 pose.png 复制到 media/pose.png（已存在则不覆盖）。

        pose.png 是能力1（文本→动作）的**固定首帧**，随系统一起分发；
        用户无法替换它（工具参数里根本不暴露首帧）。
        """
        target = self.action_first_frame
        if target.is_file():
            return
        src = self.pose_source_path
        if not src.is_file():
            _log.warning("[config] 未找到 pose.png 源文件：%s", src)
            return
        try:
            shutil.copyfile(src, target)
            _log.info("[config] 已落地固定首帧：%s", target)
        except OSError as exc:  # noqa: BLE001 - 复制失败不应阻断启动
            _log.warning("[config] 复制 pose.png 失败：%s", exc)


settings = Settings()

# ★ 系统设置的运行时覆盖（见 system_config.py）：启动加载
#   <storage_root>/system_config.json。ai_base_url / ai_model / 三个密钥这五项
#   可在运行期通过 GET/PUT /api/system/config 修改；覆盖文件压过环境变量，
#   未覆盖项保留环境 / .env 默认；文件缺失或损坏只记日志，不阻断启动；不改 .env。
# ★ 放在 config 模块末尾：任何 import config 的进程（uvicorn / 脚本 / 测试）
#   都会在「启动」时点拿到覆盖后的值，与 settings 单例保持一致。
from . import system_config as _system_config  # noqa: E402

_system_config.init_runtime_overrides(settings)
