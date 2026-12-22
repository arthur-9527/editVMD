# editVMD 开发与打包（WSL）

在项目根目录的 Bash 终端执行。各模式共用 5173 或 8200 端口，不要同时启动。

| 命令 | 用途 |
| --- | --- |
| `./scripts/dev-desktop.sh ui` | 仅 Vite：打开 http://127.0.0.1:5173 ，保存 React/CSS 即可预览。Ctrl+C 退出。没有桌面按钮和后端，API 请求可能报错。 |
| `./scripts/dev-desktop.sh` | WSLg 下启动 Linux Electron + Vite + 本地 FastAPI/SQLite，无需 Docker。 |
| `./scripts/dev-desktop.sh status` | 查看桌面脚本状态，不检查 ui 模式。 |
| `./scripts/dev-desktop.sh stop` | 关闭开发实例，也可在原终端 Ctrl+C。 |
| `./scripts/dev-desktop.sh restart` | 重启桌面开发，修改 Python 后使用。 |
| `./scripts/build-win.sh` | 生成内置独立后端的 Windows x64 免安装目录和 NSIS 安装包。 |
| `bash scripts/dev.sh` | 原 Web 全栈开发，要求 Docker、PostgreSQL、推理服务和模型。 |

## 首次准备

- 使用 Linux Node.js 22.12+，可自动查找 NVM 版本。前端依赖未准备时运行 `pnpm --dir frontend install --frozen-lockfile`。桌面和打包脚本不会自动安装系统包。
- 桌面开发需要 WSLg 和 Linux Electron 依赖。Ubuntu 可用 `ldd frontend/node_modules/electron/dist/electron | grep 'not found'` 检查。缺少 NSS/NSPR 时安装 `libnss3 libnspr4`。
- 后端默认使用 `backend/.venv/bin/python`，也可设置 `EDITVMD_PYTHON` 为绝对路径。虚拟环境不存在时先运行 `python3 -m venv backend/.venv`，然后执行 `backend/.venv/bin/python -m pip install -r backend/requirements.txt`。AI 依赖另见 `bash scripts/setup-ai.sh`。
- 桌面开发不做生产打包。React/CSS 由 Vite 热更新；启动和修改 `frontend/electron` 下的主进程或 preload 时自动编译 Electron 入口，修改后会重启窗口，注意先保存编辑内容。Windows 原生行为仍需在 Windows 测试。

## Windows 安装版与免安装版

需要 Bun、pnpm、WSL 互操作、Windows PowerShell、D 盘和匹配已安装 Electron 版本的 `electron-v版本-win32-x64.zip`。可用 `ELECTRON_CACHE` 指定包含 zip 的目录；默认检查 Linux Electron 缓存及其一级子目录。校验失败不会下载或替换旧版。

构建机还需要 Windows 版 `uv` 和项目的 ONNX 权重 `backend/app/text2motion_runtime/data/model/onnx/bge-large-zh-v1.5/model_int8.onnx`。脚本在 `%LOCALAPPDATA%\editvmd-build\cp311` 使用独立 Windows Python 3.11 x64 环境，按 `backend/requirements-windows.txt` 安装依赖，用 PyInstaller 生成包含运行时、CLI 和模型的目录。首次构建可能需要联网。不要跳过脚本直接运行 electron-builder，否则可能使用缺失或过期的后端。

构建前保存工作。脚本仅请求正常关闭当前用户位于目标路径的程序，无法确认退出则停止。构建到 D 盘临时目录，检查 x64、app.asar、后端文件和独立自检后再切换。旧目录保存在日志标明的 `.build-*/previous`，确认新版可用后可自行清理备份。

双击 `D:\editvmd\win-unpacked\editVMD.exe`，必须保留整个 `win-unpacked` 目录。也可分发 `frontend/release/editVMD_Setup_版本.exe`。两种发布版都只启动 `resources\editvmd-backend\editvmd-backend.exe`，不使用系统 Python 或 `EDITVMD_PYTHON`。用户数据仍保存在 `%APPDATA%\editvmd-frontend`。在线 AI 和 AnimChar 动捕仍需要网络与有效配置。

排查时可在 PowerShell 中运行 `& 'D:\editvmd\win-unpacked\resources\editvmd-backend\editvmd-backend.exe' --self-test`。追加 `--samples 视频路径 GLB路径 PMX路径` 可在临时目录用已有结果验证转换，不重新提交云端任务。
