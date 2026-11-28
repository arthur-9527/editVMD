# editVMD

在线 VMD（MMD 动作）编辑器：在浏览器里导入 PMX 模型、编辑动作关键帧、生成并导出 VMD。

- 导入 PMX 渲染、导入 VMD 回放、导出 VMD（字节级 roundtrip）
- 多行 dope sheet 时间轴 + 逐通道 Bézier 曲线编辑
- 关键帧增删改、30 步撤销重做、刷新后断点继续
- 一句话生成动作 / 表情，或上传参考视频生成动作
- 侧边栏 AI 助手，可直接操作编辑器

## 快速开始

动作 / 表情生成与视频动捕已拆成**独立推理服务**，通过 HTTP 与本项目协作
（本项目不再内嵌任何推理栈）。按机器是否有 NVIDIA 显卡选择部署方式：

### 方式一：有显卡（本地离线动捕）

```bash
cp .env.example .env                                  # 按需填 API Key，其余保持默认
docker compose -f docker-compose-offline.yml up -d
```

视频动捕走本地 `motioncap` 容器（FlowHMR + CUDA），mp4 按目标 PMX 直接导出 VMD。
需要先装好 `nvidia-container-toolkit`（见 `docker-compose-offline.yml` 顶部说明）。

### 方式二：无显卡（云端动捕，任何机器可跑）

```bash
cp .env.example .env                                  # 按需填 API Key，其余保持默认
docker compose -f docker-compose-online.yml up -d
```

视频动捕走云端 AnimChar（先出 `.glb`，再由本地 glb2vmd 转 VMD），零 GPU 依赖。

打开 **http://localhost:8200**。

> 两份 compose 都会一并启动 `text2motion`（动作 / 表情生成，纯 CPU）；若宿主机上
> 已有同名独立容器，请先 `docker rm -f text2motion motioncap` 避免容器名冲突。

### 方式三：从源码构建（开发 / 自定义）

```bash
cp .env.example .env
docker compose up -d --build                          # 约 5~10 分钟
```

> 源码构建只构建 `app` 与 `db`；动作 / 表情生成仍由独立的 `text2motion` 服务承担，
> 需要你另行准备并启动它（并让 `EDITVMD_GEN_URL` 指向它）。


### 配置

所有配置都在仓库根目录的 `.env`（模板 `.env.example`，与 compose 文件同目录）：

| 变量 | 必填 | 说明 |
|---|---|---|
| `EDITVMD_AI_API_KEY` | 否 | DeepSeek API Key；不填则 AI 助手不可用 |
| `EDITVMD_METASO_API_KEY` | 否 | 文本 → 动作（MiniMax 图生视频） |
| `EDITVMD_ANIMCHAR_API_KEY` | 否 | 视频 → 动作（动捕） |
| `POSTGRES_PASSWORD` | 否 | 数据库密码，默认 `editvmd` |

> 一个 Key 都不填也能用：编辑器、上传 / 导入 / 导出、动作库、断点继续等基础功能全部正常。

### 数据

| 内容 | 位置 |
|---|---|
| 上传的模型 / VMD / 生成物 | `./storage`（绑定挂载，可直接备份） |
| 数据库 | Docker 卷 `editvmd_pgdata` |
| AI 会话配置 | Docker 卷 `editvmd_claude_cfg` |

```bash
docker compose logs -f app     # 查看日志
docker compose down            # 停止（数据保留）
docker compose down -v         # 停止并删除数据库
```

## 本地开发

```bash
bash scripts/dev.sh        # 起数据库 + 后端(8200) + 前端(5173)
bash scripts/dev.sh stop
```

需要 Python 3.12 / pnpm / Docker；开发配置用 `backend/.env`。

> 本地开发时，动作 / 表情生成与动捕需要你**另行启动独立推理服务**
> （`text2motion` / `motioncap`），并在 `backend/.env` 里把
> `EDITVMD_GEN_URL` / `EDITVMD_MOCAP_URL` 指向它们（默认 `127.0.0.1:8100` / `:8300`）。
> 服务不可达时 `dev.sh` 只打印警告，不阻断其余功能。

## 技术栈

| 层 | 选型 |
|---|---|
| 前端 | Vite 7 + React 19 + TypeScript 5.9 |
| 渲染 | [reze-engine](https://github.com/AmyangXYZ/reze-engine)（MIT，WebGPU） |
| 后端 | Python 3.12 + FastAPI + Uvicorn |
| 数据库 | PostgreSQL 16 + SQLAlchemy 2.0 |
| 部署 | Docker Compose（app + Postgres；动作 / 表情 / 动捕为独立服务） |

## 许可证

- **代码**：[MIT](LICENSE) © 2026 arthur-9527
- **模型 / 动作库**（随官方 Docker 镜像提供，不随源码分发）：见 [ASSETS-LICENSE.md](ASSETS-LICENSE.md)
- **渲染引擎** [reze-engine](https://github.com/AmyangXYZ/reze-engine)：MIT
- **第三方依赖**：[THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)
