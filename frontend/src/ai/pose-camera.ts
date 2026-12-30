/**
 * 多角度截图的相机姿态计算（纯函数，不依赖引擎与 DOM，可单测）。
 *
 * 背景
 * ----
 *   后端六个角度（current/front/side/top/angle45/quad）全部映射 view=color 走色彩视口，
 *   色彩视口没有投影概念，必须由前端临时改写引擎相机才能拍到对应角度：
 *   front=当前正视、side=+90°、top=自顶向下、angle45=+45°、quad=四格。
 *   引擎 reze 0.70.6 提供 getCameraPose/setCameraPose（engine.d.ts:2858/2890/3099），
 *   setCameraPose 在设置期间每帧强制重放，传 null 即释放、交由 orbit / 相机 VMD 接管。
 *
 * 旋转约定
 * --------
 *   相机姿态 = {target, rotation(欧拉弧度), distance, fov} 五个通道。
 *   rotation.y 是绕世界竖直轴的 yaw：orbit 的 alpha 与 VMD 欧拉共用该口径
 *   （camera.js getPose：orbit 导出 rotation.y = -alpha），所以「绕目标转视角」
 *   = 给 rotation.y 加角度，target/distance/fov 保持不变 —— 取景距离不变。
 *   rotation.x 是俯仰（orbit 导出 beta - π/2）：top 顶视 = 自上方往下看 → rotation.x = -π/2。
 *   distance 带符号（VMD 口径相机在目标后方，常为负），特写只缩绝对值、保留符号。
 */

/** 与引擎 Vec3/CameraPose 结构兼容的纯对象形态（不 import 引擎类型，保持可单测）。 */
export interface Vec3Like { x: number; y: number; z: number; }
export interface CameraPoseLike { target: Vec3Like; rotation: Vec3Like; distance: number; fov: number; }

/** 后端 _POSE_ANGLE_VIEWS 支持的六个角度，全部映射 view=color 走色彩视口。 */
export type CaptureAngle = "current" | "angle45" | "quad" | "front" | "side" | "top";

export function isCaptureAngle(v: unknown): v is CaptureAngle {
  return v === "current" || v === "angle45" || v === "quad" || v === "front" || v === "side" || v === "top";
}

/** 绕目标竖直轴旋转 degrees，返回新姿态；不改原对象（引擎会拷贝，调用方也可复用基姿态）。 */
export function rotateAroundTarget(pose: CameraPoseLike, degrees: number): CameraPoseLike {
  return {
    target: { x: pose.target.x, y: pose.target.y, z: pose.target.z },
    rotation: { x: pose.rotation.x, y: pose.rotation.y + (degrees * Math.PI) / 180, z: pose.rotation.z },
    distance: pose.distance,
    fov: pose.fov,
  };
}

/** quad 的四个视角：相对当前视角 0°/90°/180°/270°，带标签供九宫格式拼图标注。 */
export const QUAD_OFFSETS = [0, 90, 180, 270] as const;
export const QUAD_LABELS = ["0°", "+90°", "+180°", "+270°"] as const;

export function quadPoses(pose: CameraPoseLike): { label: string; pose: CameraPoseLike }[] {
  return QUAD_OFFSETS.map((deg, i) => ({ label: QUAD_LABELS[i], pose: rotateAroundTarget(pose, deg) }));
}

/** top 顶视的俯仰：orbit 导出 rotation.x = beta - π/2，beta=0（自上方往下看）→ -π/2。 */
export const TOP_PITCH = -Math.PI / 2;

/**
 * angle → 临时覆盖姿态。固定视角：front=当前正视（不覆盖）、side=绕目标 +90°、
 * top=自顶向下（rotation.x = -π/2，yaw 保留）、angle45=+45°；current 返回 null。
 */
export function anglePose(pose: CameraPoseLike, angle: CaptureAngle): CameraPoseLike | null {
  if (angle === "angle45") return rotateAroundTarget(pose, 45);
  if (angle === "side") return rotateAroundTarget(pose, 90);
  if (angle === "top") {
    return {
      target: { x: pose.target.x, y: pose.target.y, z: pose.target.z },
      rotation: { x: TOP_PITCH, y: pose.rotation.y, z: pose.rotation.z },
      distance: pose.distance,
      fov: pose.fov,
    };
  }
  return null;
}

/** 特写距离系数：distance 缩到骨架尺度 × 该系数，且不大于原距离（永不拉远）。 */
export const FOCUS_DISTANCE_FACTOR = 1.5;

/**
 * focus 特写相机：target 对准 focus 骨点世界坐标，distance 按骨架尺度缩短
 * （保留符号：VMD 距离为负、相机在目标后方），rotation/fov 不变。
 */
export function focusPose(base: CameraPoseLike, focus: Vec3Like, scale: number): CameraPoseLike {
  const sign = base.distance < 0 ? -1 : 1;
  const near = Math.max(scale * FOCUS_DISTANCE_FACTOR, 1e-3);
  return {
    target: { x: focus.x, y: focus.y, z: focus.z },
    rotation: { x: base.rotation.x, y: base.rotation.y, z: base.rotation.z },
    distance: sign * Math.min(Math.abs(base.distance) || near, near),
    fov: base.fov,
  };
}

/** 临时覆盖相机所需的最小接口（结构化，测试可假实现）。 */
export interface CameraDriver {
  getCameraPoseOverride(): CameraPoseLike | null;
  setCameraPose(pose: CameraPoseLike | null): void;
}

/**
 * 临时覆盖相机姿态，保证恢复：fn 无论成功还是抛错，finally 都把覆盖还原为
 * 调用前的值（null = 释放，orbit / 相机 VMD 重新接管）。截图失败也不留残相机。
 */
export function withCameraPose<T>(camera: CameraDriver, pose: CameraPoseLike, fn: () => T): T {
  const previous = camera.getCameraPoseOverride();
  camera.setCameraPose(pose);
  try {
    return fn();
  } finally {
    camera.setCameraPose(previous);
  }
}