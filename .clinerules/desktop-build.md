# Windows 免安装版更新规则

适用于本项目后续所有代码修改任务。

## 触发条件

当完成会影响 `frontend`、Electron 主进程、preload、前端 UI 或构建配置的代码修改后，必须更新 Windows 免安装版，方便用户测试。

## 更新目标

- Windows 目标目录：`D:\editvmd`
- WSL/Linux 对应路径：`/mnt/d/editvmd`
- 免安装启动文件：`D:\editvmd\win-unpacked\editVMD.exe`

## 执行规则

1. 构建前先检查 `D:\editvmd\win-unpacked\editVMD.exe` 是否正在运行。
2. 如果正在运行，先关闭该进程；不要在进程仍占用文件时覆盖构建产物。
3. 只关闭 `D:\editvmd` 中的本项目 `editVMD.exe`，不要误关闭其他路径下的同名程序或其他用户进程。
4. 确认旧进程已经退出后，再执行桌面构建：
   - `cd frontend`
   - `bun run build:desktop`
   - 使用 electron-builder 的 Windows `dir` 目标输出到 `/mnt/d/editvmd`
5. 构建完成后确认以下文件存在：
   - `/mnt/d/editvmd/win-unpacked/editVMD.exe`
   - `/mnt/d/editvmd/win-unpacked/resources/app.asar`
6. 如果关闭进程失败、构建失败或产物检查失败，不得宣称免安装版已更新；应报告具体错误并停止后续步骤。
7. 免安装版更新完成后，向用户明确说明 Windows 启动路径，并提醒必须保留整个 `win-unpacked` 目录，不能只复制 exe。

## 环境兼容

- 当前工作区可能运行在 WSL/Linux 中，Windows 盘通常挂载为 `/mnt/d`。
- 如果可用，使用 PowerShell/WMI 按完整 executable path 检查进程；不要仅按进程名粗略杀进程。
- 如果当前环境缺少 Node.js、Bun、electron-builder 或 `/mnt/d`，先说明阻塞原因，不要伪造构建成功。
- 不要为实现本规则额外创建构建脚本；本规则本身只约束执行流程。

## 验收

完成代码修改后，必须在最终回复中同时报告：

- 代码验证结果（例如 TypeScript/build 是否通过）
- 免安装版是否成功更新
- 实际输出目录和启动文件
- 若未更新成功，说明原因，不能将旧产物当作新版本报告
