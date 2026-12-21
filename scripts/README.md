# editVMD 开发与打包（WSL）

在项目根目录的 Bash 终端执行。各模式共用 5173 或 8200 端口，不要同时启动。

| 命令 | 用途 |
| --- | --- |
| `./scripts/dev-desktop.sh ui` | 仅 Vite：打开 http://127.0.0.1:5173 ，保存 React/CSS 即可预览。Ctrl+C 退出。没有桌面按钮和后端，API 请求可能报错。 |
| `./scripts/dev-desktop.sh` | WSLg 下启动 Linux Electron + Vite + 本地 FastAPI/SQLite，无需 Docker。 |
| `./scripts/dev-desktop.sh status` | 查看桌面脚本状态，不检查 ui 模式。 |
| `./scripts/dev-desktop.sh stop` | 关闭开发实例，也可在原终端 Ctrl+C。 |
| `./scripts/dev-desktop.sh restart` | 重启桌面开发，修改 Python 后使用。 |
| `./scripts/build-win.sh` | 离线生成 Windows x64 免安装目录，不生成安装程序。 |
| `bash scripts/dev.sh` | 原 Web 全栈开发，要求 Docker、PostgreSQL、推理服务和模型。 |

## 首次准备

- 使用 Linux Node.js 22.12+，可自动查找 NVM 版本。前端依赖未准备时运行 `pnpm --dir frontend install --frozen-lockfile`。桌面和打包脚本不会自动安装系统包。
- 桌面开发需要 WSLg 和 Linux Electron 依赖。Ubuntu 可用 `ldd frontend/node_modules/electron/dist/electron | grep 'not found'` 检查。缺少 NSS/NSPR 时安装 `libnss3 libnspr4`。
- 后端默认使用 `backend/.venv/bin/python`，也可设置 `EDITVMD_PYTHON` 为绝对路径。虚拟环境不存在时先运行 `python3 -m venv backend/.venv`，然后执行 `backend/.venv/bin/python -m pip install -r backend/requirements.txt`。AI 依赖另见 `bash scripts/setup-ai.sh`。
- 桌面开发不做生产打包。React/CSS 由 Vite 热更新；启动和修改 `frontend/electron` 下的主进程或 preload 时自动编译 Electron 入口，修改后会重启窗口，注意先保存编辑内容。Windows 原生行为仍需在 Windows 测试。

## Windows 免安装版

需要 Bun、pnpm、WSL 互操作、Windows PowerShell、D 盘和匹配已安装 Electron 版本的 `electron-v版本-win32-x64.zip`。可用 `ELECTRON_CACHE` 指定包含 zip 的目录；默认检查 Linux Electron 缓存及其一级子目录。校验失败不会下载或替换旧版。

构建前保存工作。脚本仅请求正常关闭当前用户位于目标路径的程序，无法确认退出则停止。构建到 D 盘临时目录，检查 x64 和 app.asar 后再切换。旧目录保存在日志标明的 `.build-*/previous`，确认新版可用后可自行清理备份。

双击 `D:\editvmd\win-unpacked\editVMD.exe`，必须保留整个 `win-unpacked` 目录。打包会复制后端源码，不会把 Linux 虚拟环境变成 Windows Python；请保留 `resources/python` 或在 Windows 配置装有后端依赖的 `EDITVMD_PYTHON`。
