# editVMD

editVMD 是一款 MMD 动作编辑器，可在 Windows 桌面或浏览器中导入 PMX 模型、编辑动作关键帧并导出 VMD。默认分支为 `desktop`。

## Windows 桌面版下载（x64 · v0.0.2）

| 下载 | 使用方法 |
|---|---|
| [安装版 EXE](https://github.com/arthur-9527/editVMD/releases/download/v0.0.2/editVMD_Setup_0.0.2.exe) | 运行安装向导，选择安装位置，完成后从开始菜单启动。 |
| [免安装版 ZIP](https://github.com/arthur-9527/editVMD/releases/download/v0.0.2/editVMD_Portable_0.0.2_x64.zip) | 完整解压后运行 `win-unpacked\editVMD.exe`。保留整个目录，不能只复制 EXE。 |

两个版本都内置本地后端，无需另装 Docker、Python 或 Node.js。导入模型、编辑和导出 VMD 可在本地完成；默认的文字生成动作、视频动捕和云端 AI 助手需要联网。使用云端动捕时，视频会发送给第三方服务。

[查看全部版本和更新说明](https://github.com/arthur-9527/editVMD/releases)

## 主要功能

- 导入 PMX 渲染、导入 VMD 回放、导出 VMD
- 多行 dope sheet 时间轴 + 逐通道 Bézier 曲线编辑
- 关键帧增删改、撤销重做、刷新后断点继续
- 一句话生成动作 / 表情，或上传参考视频生成动作
- 侧边栏 AI 助手，可直接操作编辑器

### 用自然语言精修动作

加载 PMX 角色，从动作库选取生成、动捕或导入的动作。在 AI 输入框用 `@` 选择动作或编排块（不是手打文件名），再描述想改的部位。可先让 AI 只分析、不修改。

| 可以这样说 | 预览时重点看 |
| --- | --- |
| “找出第二次举右手的区间，手腕抬高一点，保持掌向。” | 举手和一次举手中的多次摆动是否区分正确；不确定时先确认区间。 |
| “左手靠近脸时改成比耶，转头时保持这只手和头的相对位置。” | 选一个已经靠近脸的姿势作基准，检查头转动时手的位置与穿插。也可选腰、上半身或世界位置。 |
| “右臂抬起时放慢到 0.8 倍，收手前追上原节奏，左手不变。” | 速度范围 0.5–2 倍，只调肩、臂、肘和腕；补偿段需有足够帧数。 |
| “右肘突然弹了一下，先找出疑似帧，确认后只修这一小段。” | 区分主动快速转动与单帧突跳；修复后复查同一区间。 |
| “把 @动作B 的左臂换到 @动作A，保留 A 的手指、走路和表情。” | 两个动作都要引用。按同名骨迁移旋转，可单独借用手型，非跨骨架重定向。 |
| “检查下蹲时双脚的支撑区间和滑动量，先不要改。” | 确认区间后再要求锁脚，需有效的足 IK 轨。默认不改重心，明确允许后才微调中心骨。 |
| “在双手已经靠拢的这段让两掌接触。” | 确认接触时段后试改。掌心按腕与中指根中点估计，不自动对齐掌向或处理网格碰撞。 |

以上姿势精修先生成**未入库候选**。可切换原版/精修版、循环、查看改动骨骼、继续调整或撤掉最后一步；点“确认入库”才另存新动作，不替换原编排块。要换目标请先确认或丢弃，刷新前记得处理候选。普通剪辑、精简等仍按原流程直接另存。

组合修改时先调节奏、修复或迁移，再调整姿势，最后做位置约束。跟随和双掌接触不能在同一只手的同一区间叠加。跟随与双掌接触每次最多 121 帧，锁脚最多 61 帧，首尾含过渡。缺骨、目标不可达或复测超差时，先检查映射、减小幅度或缩短区间。确认前请检查全景及局部，导出后可重新导入 VMD 对照。

---

## 一、选择部署方式

| 方式 | 适用情况 | 视频动捕 | 显卡 |
|---|---|---|---|
| **Desktop 桌面版** | Windows x64，直接运行 | 云端 AnimChar | 动捕无需本地 CUDA |
| **Web 离线版** | Docker 部署，本地动捕 | 本地 `motioncap` 容器（CUDA） | NVIDIA **显存 ≥ 8GB**（推荐 12GB+） |
| **Web 在线版** | Docker 部署，使用云端动捕 | 云端 AnimChar | 动捕无需本地 CUDA |

> 两种 Web 版都通过 **http://localhost:8200** 访问。桌面版会自动打开应用窗口，默认也使用 `8200` 端口；同时运行时，请通过 `EDITVMD_DESKTOP_PORT` 为桌面版指定其他端口。
>
> 另有一个 `docker-compose.yml`（从源码构建，开发 / 自定义用），普通用户无需关心。

---

## Desktop Electron 版（`desktop` 分支）

Desktop 版不是一个只加载网页的壳，而是随 Electron 启动本地应用后端：

```text
Electron + React
      │
      └── 本地 FastAPI（127.0.0.1:8200）
            ├── 本地 AI Agent / SSE
            ├── 本地 SQLite（保存到 Electron userData）
            ├── 本地文件 storage
            └── 在线 HTTP
                  ├── text2motion（默认 http://101.33.69.207:8100）
                  └── AnimChar（online 视频动捕）
```

Desktop **不启动、不打包** `text2motion` 或 `motioncap` 镜像；视频动捕固定使用 online 版本的 AnimChar API，GLB 到 VMD 的转换仍在本地执行。前端始终只请求本地 FastAPI，线上服务地址和密钥由本地后端配置。

### 开发

当前机器需要 Node.js、pnpm，以及能运行后端依赖的 Python 环境。首次准备：

```bash
cd frontend
pnpm install
pnpm electron:compile
pnpm dev:desktop
```

`dev:desktop` 会启动 Vite 和 Electron；Electron 再启动 `backend`。开发时优先使用 `backend/.venv/bin/python`（Windows 使用 `.venv\\Scripts\\python.exe`），也可以显式设置 `EDITVMD_PYTHON`。

### Windows x64 打包（WSL）

按 [脚本说明](scripts/README.md) 准备构建环境，保存工作并退出旧版后，从仓库根目录运行：

```bash
bash scripts/build-win.sh
```

脚本构建并自检独立后端，将 NSIS 安装包写入 `frontend/release/`，并更新 `D:\editvmd\win-unpacked`。制作免安装 ZIP 时，压缩整个 `win-unpacked` 目录。仅更新本机免安装版可加 `--dir-only`。

Linux（AppImage/deb）和 macOS（dmg）打包配置复制后端源码，需要另行准备 Python 环境及 `backend/requirements.txt` 中的依赖。

### 本地数据与服务配置

免安装指无需安装程序，数据并不随 EXE 移动。Windows 下 `<userData>` 通常为 `%APPDATA%\editVMD`。迁移前请退出应用，备份数据库和素材目录。

Desktop 环境变量示例见 `frontend/.env.desktop.example`。本地数据目录由 Electron 管理，通常位于：

```text
<userData>/editvmd.db
<userData>/storage/
```

线上 text2motion 当前已验证健康地址为 `http://101.33.69.207:8100`。AnimChar 需要配置 `EDITVMD_ANIMCHAR_API_KEY`；AI Agent 需要配置 `EDITVMD_AI_BASE_URL`、`EDITVMD_AI_MODEL` 和 `EDITVMD_AI_API_KEY`。密钥不要写入 React 源码或打包进 renderer。

---

## 二、离线版部署（有显卡，显存 ≥ 8GB）

### 第 1 步：确认显卡与显存

```bash
nvidia-smi
```

- 能看到显卡信息；
- **显存（Memory）≥ 8GB**（推荐 12GB+）。默认启用「低显存档」，把 CUDA 可见显存
  伪装成 8G，峰值压到 ~8G；实测不加该钩子会把 24G 显卡吃满。

### 第 2 步：安装并启用 NVIDIA 容器运行时

```bash
sudo apt install -y nvidia-container-toolkit
sudo nvidia-ctk runtime configure --runtime=docker
sudo systemctl restart docker
```

验证容器能用上显卡（能打印出显卡表格即成功）：

```bash
docker run --rm --gpus all ubuntu:22.04 nvidia-smi
```

### 第 3 步：确认所需镜像已在本地

离线环境不联网拉镜像，请提前用 `docker load` 导入以下 4 个镜像：

| 镜像 | 用途 | 大小 |
|---|---|---|
| `ghcr.io/arthur-9527/editvmd:latest` | Web + API（含前端和本地面部关键点检测） | 约 2.27 GB（本地磁盘占用） |
| `ghcr.io/arthur-9527/text2motion:latest` | 动作 / 表情生成（纯 CPU） | 1.89GB |
| `ghcr.io/arthur-9527/motioncap:latest` | 视频动捕（CUDA 11.8） | 35GB |
| `postgres:16-alpine` | 数据库 | 420MB |

> `motioncap` 本地若为 `v0.1.0`，与 `latest` 为同一镜像 ID，可把 compose 里 `image` 改为 `:v0.1.0`。

检查是否齐全：

```bash
docker images | grep -E 'arthur-9527|postgres'
```

### 第 4 步：下载并准备版权模型与低显存钩子

SMPL / SMPL-H / MANO / HaMeR 模型有版权限制，镜像内不包含。所需目录已打成一个
**分发包（约 2.6GB）**，下载后**解压到本仓库根目录**（与 `docker-compose-offline.yml` 同级）：

```bash
curl -L -o editvmd.zip \
  https://mmdarthur9527.oss-cn-hangzhou.aliyuncs.com/editvmd.zip
unzip -o editvmd.zip -d .
```

解压后得到：

```
仓库根目录/
├── mocap_models/          # 版权模型（约 2.8G）
│   ├── body_models/       → 挂载到容器 /app/models/body_models
│   ├── mano_v1_2/         → 挂载到容器 /app/models/mano_v1_2
│   └── hamer/             → 挂载到容器 /app/models/hamer
└── tools/lowvram/         # 低显存钩子
    └── sitecustomize.py   → 挂载到容器 /app/tools/lowvram
```

校验（三个文件都应存在）：

```bash
ls mocap_models/body_models/smplh/neutral/model.npz \
   mocap_models/hamer/hamer.ckpt \
   tools/lowvram/sitecustomize.py
```

> - 缺失 `mocap_models/` 时视频动捕会报 `RuntimeError: missing model files: ...`。
>   `mocap_models/` 受版权许可限制，**请勿公开再分发**。
> - `mocap_data/`、`storage/` **无需下载**，首次 `up` 时由 compose 自动创建。
> - 该分发包**不含 Docker 镜像**；离线机器仍需另行 `docker load` 导入「第 3 步」的 4 个镜像。

`tools/lowvram/` 是低显存钩子。`docker-compose-offline.yml` 会把 `MOTIONCAP_VRAM_GB`
（默认 `8`）与 `PYTHONPATH=/app:/app/tools/lowvram` 传给 motioncap，并把该目录只读挂载进容器；
Python 启动时 `site` 自动加载 `sitecustomize.py`，把 CUDA 可见显存压到该值，避免吃满整卡。
想调档位可在 `.env` 或 shell 里设置 `MOTIONCAP_VRAM_GB=4`（或 `12`）。

> 单独获取模型（不使用分发包）也可从官方下载：
> SMPL / SMPL-H 见 https://smpl.is.tue.mpg.de ，MANO 见 https://mano.is.tue.mpg.de 。

### 第 5 步：启动

```bash
cp .env.example .env          # 可选：填 AI / Metaso Key，其余保持默认
docker compose -f docker-compose-offline.yml up -d --pull never --no-build
```

- `--pull never --no-build`：只用本地镜像，绝不联网拉取，缺镜像会立刻报错。
- 确认低显存钩子生效（应看到 `[lowvram] CUDA visible + hard cap: 8.0 GiB of ...`）：
  ```bash
  docker compose -f docker-compose-offline.yml logs motioncap | grep lowvram
  ```

查看状态（首次启动 `motioncap` 加载大权重需 1~3 分钟，`starting` 属正常）：

```bash
docker compose -f docker-compose-offline.yml ps
```

全部 `healthy` 后，浏览器打开 **http://localhost:8200**。

---

## 三、在线版部署（无显卡）

```bash
cp .env.example .env
docker compose -f docker-compose-online.yml up -d
docker compose -f docker-compose-online.yml ps      # 等待全部 healthy
```

浏览器打开 **http://localhost:8200**。

---

## 四、配置（可选）

在 **设置 → 配置系统** 中填写 AI 接口地址、模型名称、AI API Key、秘塔（Metaso）API Key 和 AnimChar API Key。按需填写即可，**不填任何 Key 也能正常使用**编辑器、导入导出、动作库等基础功能。保存后对新会话和新任务生效，无需重启。密钥留空表示保留原值，更换已配置密钥的 AI 接口地址时需要重新填写对应密钥。

界面修改过的配置优先于环境变量，不会改写 `.env`。Docker 部署使用仓库根目录的 `.env`，本地开发使用 `backend/.env`，各自的模板是同目录下的 `.env.example`。界面配置保存在后端存储目录的 `system_config.json` 中，所有连接同一后端的客户端共用。**该文件含明文密钥，请限制文件和后端接口的访问权限，不要随项目分享。**

侧边栏 AI 和骨骼映射共用 LiteLLM Proxy。启用时请填齐下表前三项。本地开发修改后请重启后端。

**网关必须支持 Claude 的 Anthropic Messages API（`/v1/messages`），所选模型必须支持工具调用。** 仅提供 OpenAI Chat Completions（`/v1/chat/completions`）的网关无法直接使用。

| 变量 | 必填 | 说明 |
|---|---|---|
| `EDITVMD_AI_BASE_URL` | 否 | LiteLLM 网关基础地址，本机示例 `http://localhost:4000`，无需附加 `/v1/messages`。Docker 请使用容器可访问的地址 |
| `EDITVMD_AI_MODEL` | 否 | LiteLLM 中配置的模型别名 |
| `EDITVMD_AI_API_KEY` | 否 | LiteLLM 网关密钥 |
| `EDITVMD_METASO_API_KEY` | 否 | 文本 → 动作（MiniMax 图生视频） |
| `EDITVMD_ANIMCHAR_API_KEY` | 否 | 在线版视频 → 动作（动捕） |
| `POSTGRES_PASSWORD` | 否 | 数据库密码，默认 `editvmd` |
| `EDITVMD_AI_ENABLED` | 否 | 是否启用 AI 助手，默认 `true` |
| `EDITVMD_AI_MAX_TURNS` | 否 | 单次任务最多步数，默认 `20` |
| `EDITVMD_AI_PERMISSION_MODE` | 否 | `bypassPermissions` = 不弹审批直接放行 |
| `EDITVMD_AI_ALLOWED_TOOLS` | 否 | 开放给 AI 的工具（逗号分隔） |
| `EDITVMD_AI_MAX_SESSIONS` | 否 | 同时存活会话上限，默认 `10` |
| `EDITVMD_MEDIA_ENABLED` | 否 | 是否启用媒体能力，默认 `true` |
| `EDITVMD_VIDEO_MAX_SECONDS` | 否 | 参考视频时长上限（秒），默认 `30` |
| `EDITVMD_VIDEO_MAX_MB` | 否 | 参考视频体积上限（MB），默认 `200` |
| `MOTIONCAP_VRAM_GB` | 否 | 动捕显存档位，默认 `8`，可按显卡调整 |

> 修改 `.env` 后需重建应用容器才生效：
> `docker compose -f docker-compose-offline.yml up -d --force-recreate app`

---

## 五、常用运维命令

以下以离线版为例；在线版把 `-f docker-compose-offline.yml` 换成 `-f docker-compose-online.yml`。

```bash
docker compose -f docker-compose-offline.yml logs -f app     # 查看日志
docker compose -f docker-compose-offline.yml restart app     # 重启应用
docker compose -f docker-compose-offline.yml stop            # 停止（数据保留）
docker compose -f docker-compose-offline.yml down            # 停止并删除容器（数据保留）
```

---

## 六、数据与备份

| 内容 | 位置 | 说明 |
|---|---|---|
| 上传的模型 / VMD / 生成物 | `./storage` | 直接 `cp -a` 备份 |
| 动捕任务产物（离线版） | `./mocap_data` | 直接 `cp -a` 备份 |
| 数据库 | Docker 命名卷 `pgdata` | 用 `pg_dump` 导出 |

```bash
# 备份数据库
docker compose -f docker-compose-offline.yml exec -T db pg_dump -U editvmd editvmd > backup.sql

# 停止并删除数据库（⚠ 数据全丢）
docker compose -f docker-compose-offline.yml down -v
```

---

## 七、常见问题

**Q：视频动捕报 `RuntimeError: missing model files: ...`？**
A：版权模型没挂上。确认 `./mocap_models/{body_models,mano_v1_2,hamer}` 都存在，然后重建动捕容器：
```bash
docker compose -f docker-compose-offline.yml up -d --force-recreate motioncap
```

**Q：`motioncap` 一直是 `starting`，是不是挂了？**
A：不是，它在加载数 GB 权重，首次 1~3 分钟正常。看日志确认：
```bash
docker compose -f docker-compose-offline.yml logs --tail=50 motioncap
```

**Q：动捕很慢或报显存不足（OOM）？**
A：默认走「低显存档」（`MOTIONCAP_VRAM_GB=8`），显存 ≥ 8GB 即可。若仍 OOM：
```bash
# 确认钩子真的生效（应打印 [lowvram] CUDA visible + hard cap: ...）
docker compose -f docker-compose-offline.yml logs motioncap | grep lowvram
# 没有这行 = ./tools/lowvram 没挂上；把档位再降一档后重建
MOTIONCAP_VRAM_GB=6 docker compose -f docker-compose-offline.yml up -d --force-recreate motioncap
```
显存实在不够（< 8GB）请改用在线版（`docker-compose-online.yml`）。

**Q：日志里没有 `[lowvram]` 字样？**
A：说明低显存钩子没生效。检查分发包是否含 `tools/lowvram/sitecustomize.py`，并确认
`docker-compose-offline.yml` 里 motioncap 有 `./tools/lowvram:/app/tools/lowvram:ro`
与 `PYTHONPATH=/app:/app/tools/lowvram`，补齐后 `--force-recreate motioncap`。

**Q：端口 8200 被占用？**
A：改 compose 文件里 app 的 `"8200:8200"` 左侧宿主机端口，再重新 `up -d`。

**Q：`docker compose ps` 里没有 GPU / `nvidia-smi` 报错？**
A：NVIDIA 容器运行时没装好，回到「第 2 步」重新配置并 `sudo systemctl restart docker`。

---

## 八、许可证

- **代码**：[MIT](LICENSE) © 2026 arthur-9527
- **模型 / 动作库**（随官方 Docker 镜像提供，不随源码分发）：见 [ASSETS-LICENSE.md](ASSETS-LICENSE.md)
- **渲染引擎** [reze-engine](https://github.com/AmyangXYZ/reze-engine)：MIT
- **第三方依赖**：[THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)

> ⚠ `mocap_models/` 内为受版权许可限制的模型，请勿公开分发；`.env` 内含密钥，请勿提交到 Git。
