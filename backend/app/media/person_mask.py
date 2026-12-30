"""多人视频中的人物实例分割、跟踪和遮罩。

优先使用本地 YOLOv8n-seg ONNX（COCO person 类别 0），模型不可用时透明降级为
OpenCV HOG 框检测。分割结果只用于遮罩其他人物，不会补全被遮挡的身体部位。
"""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Callable

import cv2
import numpy as np

from ..config import settings
from .errors import MediaError
from .video_capture import _open, _writer


@dataclass
class Detection:
    box: tuple[int, int, int, int]
    score: float = 1.0
    track_id: int = -1
    mask: np.ndarray | None = None


_YOLO_SESSION = None
_YOLO_FAILED = False


def _yolo_session():
    global _YOLO_SESSION, _YOLO_FAILED
    if _YOLO_SESSION is not None or _YOLO_FAILED:
        return _YOLO_SESSION
    model = Path(settings.person_seg_model)
    if not model.is_file():
        _YOLO_FAILED = True
        return None
    try:
        import onnxruntime as ort
        _YOLO_SESSION = ort.InferenceSession(str(model), providers=["CPUExecutionProvider"])
    except Exception:
        _YOLO_FAILED = True
    return _YOLO_SESSION


def _detector():
    hog = cv2.HOGDescriptor()
    hog.setSVMDetector(cv2.HOGDescriptor_getDefaultPeopleDetector())
    return hog


def _detect_hog(detector, frame: np.ndarray) -> list[Detection]:
    h, w = frame.shape[:2]
    scale = min(1.0, 960.0 / max(w, h))
    small = cv2.resize(frame, None, fx=scale, fy=scale) if scale < 1 else frame
    boxes, weights = detector.detectMultiScale(small, winStride=(8, 8), padding=(8, 8), scale=1.05)
    result = []
    for (x, y, bw, bh), weight in zip(boxes, weights):
        score = float(np.asarray(weight).reshape(-1)[0])
        if score < 0.1 or bw < 16 or bh < 32:
            continue
        x, y, bw, bh = [int(round(v / scale)) for v in (x, y, bw, bh)]
        x = max(0, min(w - 1, x)); y = max(0, min(h - 1, y))
        result.append(Detection((x, y, min(w - x, bw), min(h - y, bh)), score))
    return result


def _letterbox(frame: np.ndarray, size: int = 640) -> tuple[np.ndarray, float, int, int]:
    h, w = frame.shape[:2]
    scale = min(size / w, size / h)
    nw, nh = max(1, round(w * scale)), max(1, round(h * scale))
    resized = cv2.resize(frame, (nw, nh), interpolation=cv2.INTER_LINEAR)
    canvas = np.full((size, size, 3), 114, dtype=np.uint8)
    left, top = (size - nw) // 2, (size - nh) // 2
    canvas[top:top + nh, left:left + nw] = resized
    return canvas, scale, left, top


def _sigmoid(x):
    return 1.0 / (1.0 + np.exp(-np.clip(x, -50, 50)))


def _decode_yolo(session, frame: np.ndarray) -> list[Detection]:
    h, w = frame.shape[:2]
    canvas, scale, pad_x, pad_y = _letterbox(frame)
    tensor = canvas[:, :, ::-1].transpose(2, 0, 1).astype(np.float32)[None] / 255.0
    outputs = session.run(None, {session.get_inputs()[0].name: tensor})
    proto = outputs[0][0].astype(np.float32)
    heads = {80: None, 40: None, 20: None}
    coeffs = {80: None, 40: None, 20: None}
    for output in outputs[1:]:
        value = output[0]
        if value.shape[0] == 144:
            heads[value.shape[1]] = value
        elif value.shape[0] == 32:
            coeffs[value.shape[1]] = value
    candidates: list[tuple[tuple[float, float, float, float], float, np.ndarray]] = []
    for grid, stride in ((80, 8), (40, 16), (20, 32)):
        head, coeff = heads[grid], coeffs[grid]
        if head is None or coeff is None:
            continue
        values = head.reshape(144, -1).T
        mask_values = coeff.reshape(32, -1).T
        dfl = values[:, :64].reshape(-1, 4, 16)
        bins = np.arange(16, dtype=np.float32)
        distances = (_sigmoid(dfl - dfl.max(axis=2, keepdims=True)) * bins).sum(axis=2)
        # The exported head contains logits for DFL bins; normalize softmax explicitly.
        probabilities = np.exp(dfl - dfl.max(axis=2, keepdims=True))
        distances = (probabilities / probabilities.sum(axis=2, keepdims=True) * bins).sum(axis=2) * stride
        cls = _sigmoid(values[:, 64:])[:, 0]
        scores = cls
        ys, xs = np.divmod(np.arange(grid * grid), grid)
        cx, cy = (xs + 0.5) * stride, (ys + 0.5) * stride
        for i, score in enumerate(scores):
            if float(score) < 0.35:
                continue
            l, t, r, b = distances[i]
            x1 = max(0.0, (cx[i] - l - pad_x) / scale)
            y1 = max(0.0, (cy[i] - t - pad_y) / scale)
            x2 = min(float(w), (cx[i] + r - pad_x) / scale)
            y2 = min(float(h), (cy[i] + b - pad_y) / scale)
            if x2 - x1 < 8 or y2 - y1 < 16:
                continue
            candidates.append(((x1, y1, x2 - x1, y2 - y1), float(score), mask_values[i]))
    if not candidates:
        return []
    boxes = [list(map(float, item[0])) for item in candidates]
    scores = [item[1] for item in candidates]
    keep = cv2.dnn.NMSBoxes(boxes, scores, 0.35, 0.5)
    selected = [int(i) for i in np.asarray(keep).reshape(-1)] if len(keep) else []
    detections: list[Detection] = []
    ph, pw = proto.shape[1:]
    for index in selected:
        (x, y, bw, bh), score, mask_coeff = candidates[index]
        x_i, y_i = max(0, int(x)), max(0, int(y))
        bw_i, bh_i = min(w - x_i, int(round(bw))), min(h - y_i, int(round(bh)))
        if bw_i <= 0 or bh_i <= 0:
            continue
        mask_small = _sigmoid(np.einsum("c,chw->hw", mask_coeff, proto))
        mask_canvas = cv2.resize(mask_small, (640, 640), interpolation=cv2.INTER_LINEAR)
        crop = mask_canvas[pad_y:pad_y + round(h * scale), pad_x:pad_x + round(w * scale)]
        mask = cv2.resize(crop, (w, h), interpolation=cv2.INTER_LINEAR) > 0.5
        mask[:y_i, :] = False; mask[y_i + bh_i:, :] = False
        mask[:, :x_i] = False; mask[:, x_i + bw_i:] = False
        detections.append(Detection((x_i, y_i, bw_i, bh_i), score, mask=mask))
    return detections


def _detect(frame: np.ndarray, hog=None) -> tuple[list[Detection], str]:
    session = _yolo_session()
    if session is not None:
        try:
            return _decode_yolo(session, frame), "yolov8n_seg_onnx"
        except Exception:
            pass
    return _detect_hog(hog or _detector(), frame), "opencv_hog_fallback"


def _iou(a, b) -> float:
    ax, ay, aw, ah = a; bx, by, bw, bh = b
    x1, y1 = max(ax, bx), max(ay, by)
    x2, y2 = min(ax + aw, bx + bw), min(ay + ah, by + bh)
    inter = max(0, x2 - x1) * max(0, y2 - y1)
    union = aw * ah + bw * bh - inter
    return inter / union if union else 0.0


def _track(detections: list[list[Detection]], threshold: float = 0.25):
    next_id = 1
    previous: list[Detection] = []
    for current in detections:
        used: set[int] = set()
        for det in current:
            best, best_iou = -1, threshold
            for i, old in enumerate(previous):
                if i not in used:
                    value = _iou(det.box, old.box)
                    if value > best_iou:
                        best, best_iou = i, value
            if best >= 0:
                det.track_id = previous[best].track_id
                used.add(best)
            else:
                det.track_id = next_id
                next_id += 1
        previous = current


def analyze(path: Path, sample_step: int = 3) -> tuple[dict, list[list[Detection]], list[np.ndarray]]:
    cap, fps, count, width, height = _open(path)
    hog = _detector()
    all_detections: list[list[Detection]] = []
    frames: list[np.ndarray] = []
    detector_names: list[str] = []
    try:
        index = 0
        while True:
            ok, frame = cap.read()
            if not ok:
                break
            if index % max(1, sample_step) == 0:
                frames.append(frame.copy())
                detected, name = _detect(frame, hog)
                all_detections.append(detected)
                detector_names.append(name)
            index += 1
    finally:
        cap.release()
    _track(all_detections)
    stats: dict[int, dict] = {}
    for frame_detections in all_detections:
        for det in frame_detections:
            x, y, bw, bh = det.box
            item = stats.setdefault(det.track_id, {'track_id': det.track_id, 'frames': 0,
                                                    'max_area_ratio': 0.0, 'first_box': det.box,
                                                    'last_box': det.box})
            item['frames'] += 1
            item['max_area_ratio'] = max(item['max_area_ratio'], bw * bh / (width * height))
            item['last_box'] = det.box
    people = sorted(stats.values(), key=lambda item: (-item['frames'], item['track_id']))
    detector = detector_names[0] if detector_names and all(x == detector_names[0] for x in detector_names) else 'mixed'
    facts = {'width': width, 'height': height, 'fps': fps, 'frames': count,
             'seconds': count / fps, 'sample_step': sample_step, 'people': people,
             'detector': detector, 'model_path': str(settings.person_seg_model)}
    return facts, all_detections, frames


def _annotated(frame: np.ndarray, detections: list[Detection]) -> np.ndarray:
    image = frame.copy()
    for det in detections:
        x, y, bw, bh = det.box
        color = (0, 220, 0)
        if det.mask is not None:
            overlay = image.copy(); overlay[det.mask] = (0, 180, 255)
            image = cv2.addWeighted(image, 0.7, overlay, 0.3, 0)
        cv2.rectangle(image, (x, y), (x + bw, y + bh), color, 2)
        cv2.putText(image, f'person {det.track_id}', (x, max(24, y - 8)),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.7, color, 2, cv2.LINE_AA)
    return image


def scan(path: Path, save_image: Callable[[np.ndarray], str] | None = None) -> dict:
    facts, detections, frames = analyze(path)
    if frames and save_image:
        index = max(range(len(detections)), key=lambda i: len(detections[i]))
        facts['preview_path'] = save_image(_annotated(frames[index], detections[index]))
    facts['people_count'] = len(facts['people'])
    facts['quality_hint'] = ('未检测到人物，请改用 H3 或检查模型/画面' if not facts['people'] else
                             '检测到多人，需选择 track_id 后再遮罩' if len(facts['people']) > 1 else
                             '只检测到一人，可直接评估动捕')
    return facts


def _box_for_track(detections, track_id, fallback, width, height):
    candidates = [d.box for ds in detections for d in ds if d.track_id == track_id]
    if candidates:
        x = int(np.median([b[0] for b in candidates])); y = int(np.median([b[1] for b in candidates]))
        bw = int(np.median([b[2] for b in candidates])); bh = int(np.median([b[3] for b in candidates]))
        return x, y, bw, bh
    return fallback


def mask(path: Path, output: Path, track_id: int, bg_style: str = 'blur',
         save_preview: Callable[[np.ndarray], str] | None = None) -> dict:
    if bg_style not in {'blur', 'dim', 'solid'}:
        raise MediaError('bg_style 只能是 blur、dim 或 solid')
    facts, sampled, sampled_frames = analyze(path)
    if not any(p['track_id'] == track_id for p in facts['people']):
        raise MediaError(f'未找到 track_id={track_id}，请先调用 scan_video_people 查看编号')
    output.parent.mkdir(parents=True, exist_ok=True)
    cap, fps, count, width, height = _open(path)
    writer = _writer(output, (width, height))
    target_seen = 0; removed_pixels = 0; preview_pair = None
    try:
        fallback = next(p['first_box'] for p in facts['people'] if p['track_id'] == track_id)
        index = 0
        sample_step = int(facts.get('sample_step', 3))
        while True:
            ok, frame = cap.read()
            if not ok:
                break
            sample_index = min(len(sampled) - 1, index // sample_step)
            current = sampled[sample_index]
            target_dets = [d for d in current if d.track_id == track_id]
            if target_dets:
                target_seen += 1
                fallback = target_dets[0].box
            mask_image = frame.copy()
            blurred_frame = cv2.GaussianBlur(frame, (0, 0), 18)
            for det in current:
                if det.track_id == track_id:
                    continue
                x, y, bw, bh = det.box
                if det.mask is not None:
                    region_mask = det.mask
                else:
                    region_mask = np.zeros((height, width), dtype=bool)
                    x0, y0 = max(0, x - 12), max(0, y - 12)
                    x1, y1 = min(width, x + bw + 12), min(height, y + bh + 12)
                    region_mask[y0:y1, x0:x1] = True
                if bg_style == 'solid':
                    replacement = np.full_like(frame, (32, 32, 32))
                elif bg_style == 'dim':
                    replacement = (frame.astype(np.float32) * 0.25).astype(np.uint8)
                else:
                    replacement = blurred_frame
                mask_image[region_mask] = replacement[region_mask]
                removed_pixels += int(region_mask.sum())
            if preview_pair is None:
                preview_pair = np.vstack((frame, mask_image))
            writer.write(mask_image)
            index += 1
    finally:
        cap.release(); writer.release()
    ratio = target_seen / max(1, count)
    result = {**facts, 'masked_file': str(output), 'track_id': track_id,
              'background': bg_style, 'target_coverage_ratio': ratio,
              'removed_area_ratio_estimate': min(1.0, removed_pixels / max(1, count * width * height)),
              'quality_hint': ('遮罩完成，可先复查对照图；遮挡或缺失部分没有被补全' if ratio > .85
                              else '目标跟踪不连续，建议不要直接动捕，先重选人物或使用 H3')}
    if preview_pair is not None and save_preview:
        result['preview_path'] = save_preview(preview_pair)
    return result
