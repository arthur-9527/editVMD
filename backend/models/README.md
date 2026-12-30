# backend/models — 随仓库分发的推理模型与许可归属

## yolov8n-seg.onnx

- **用途**：多人视频扫描 / 遮罩管线的人物实例分割
  （`backend/app/media/person_mask.py`；路径可用环境变量 `EDITVMD_PERSON_SEG_MODEL` 覆盖，
  见 `backend/app/config.py`）。模型缺失时管线自动降级为 OpenCV HOG。
- **模型来源**：Ultralytics YOLOv8n-seg（COCO 预训练实例分割模型，80 类，person = 类别 0），
  经 `onnx.utils.extract_model` 抽取导出为 ONNX（文件 producer_name 即 `onnx.utils.extract_model`），
  由 onnxruntime CPUExecutionProvider 加载运行。
- **输出布局**（与 `person_mask.py` 的解码实现一一对应）：
  - proto：`[1, 32, 160, 160]`（mask 基，stride 4）
  - 检测头：`[1, 144, G, G]`，G = 80/40/20；144 = 4×16（DFL 框距离）+ 80（类别分数）
  - mask 系数头：`[1, 32, G, G]`，G = 80/40/20
- **许可归属（保留，勿删）**：该文件的模型卡（model card）标注许可为 **GPL-3.0**，
  并注明源自 **Ultralytics YOLOv8** 项目。上游 Ultralytics YOLOv8 由 Ultralytics 以
  AGPL-3.0 发布（参见 https://www.ultralytics.com/legal ）；对外分发本模型或包含本模型的
  产物时，请保留本归属说明，并遵循相应的开源许可条款（以更严格者为准）。