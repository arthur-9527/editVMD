import { sampleBoneTrack, slerp } from './clip-ops.ts';
import { identity } from './hand-refine.ts';
import { decodeMotionWeights } from './motion-codec/decoder.ts';
import { resolveReferenceBone, rightArm, type ArmBone, type MotionReference } from './motion-reference.ts';
import { applyPatch } from './pose-tracks.ts';
import type { Quat4 } from './types.ts';
import { rotationChannels } from './upper-body-pose.ts';

/** 局部计划使用源片段绝对帧；只允许右臂语义旋转，不接受任意骨骼键。 */
export interface MotionPatchIR {
  include: ArmBone[];
  lock: string[];
  fadeIn?: number;
  fadeOut?: number;
  keys: { frame: number; weights: { right: Record<string, number> } }[];
}

/** include/lock 白名单与互斥；合成与解析共用。at 非空时用于解析错误的键位置。 */
export function checkPatchParts(include: unknown, lock: unknown, at = '') {
  if (!Array.isArray(include) || !include.length || include.some(n => !rightArm.includes(n)) ||
      !Array.isArray(lock) || new Set([...include, ...lock]).size !== include.length + lock.length) {
    throw Error(at ? `${at}: unsupported_body_part: 需要右臂白名单，include/lock 不得重复或重叠`
      : 'unsupported_body_part: 需要右臂白名单，include/lock 不得重复或重叠');
  }
}

function checkTracks({ rig, summary }: MotionReference, plan: MotionPatchIR) {
  checkPatchParts(plan.include, plan.lock);
  const { include, lock } = plan;
  const names = new Set([...summary.tracks, ...Object.keys(rig.mapping ?? {}), ...include, ...lock]);
  for (const name of lock) resolveReferenceBone(rig, name);
  for (const name of include) {
    const real = resolveReferenceBone(rig, name);
    for (const other of names) {
      if (other !== name && (rig.mapping?.[other] ?? other) === real) {
        throw Error(`unsupported_body_part: ${name} 与 ${other} 共享 ${real}`);
      }
    }
  }
}

/** 淡化上下界；合成与解析共用。at 非空时用于解析错误的键位置。 */
export function checkPatchFade(value: unknown, length: number, at = '') {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > Math.floor(length / 2)) {
    throw Error(at ? `${at}: 淡入/淡出需要 0 至窗口帧数一半的整数` : '淡入/淡出需要 0 至窗口帧数一半的整数');
  }
}

function fade(value: number, length: number) {
  checkPatchFade(value, length);
  return (distance: number) => {
    if (distance === 0) return 0; // 零淡入/淡出也保留两个接缝的原始姿势。
    const t = value ? Math.min(1, distance / value) : 1;
    return t * t * (3 - 2 * t);
  };
}

/** weights.right 通道合法性与 include 归属；合成与解析共用。at 非空时用于解析错误的键位置。 */
export function checkPatchWeights(include: ArmBone[], right: Record<string, number>, active: Set<ArmBone>, at = '') {
  for (const name of Object.keys(right)) {
    const channel = rotationChannels.find(c => c.group === 'right' && name && (name === c.positive || name === c.negative));
    const bone = include.find(n => n === '右' + channel?.part);
    if (!bone) throw Error(at ? `${at}: unsupported_body_part: ${name} 不在 include 内` : `unsupported_body_part: ${name} 不在 include 内`);
    active.add(bone);
  }
}

export function composeMotionPatch(ref: MotionReference, plan: MotionPatchIR) {
  const { base, rig, summary: { start, end } } = ref;
  const length = end - start + 1;
  if (!plan || Object.keys(plan).some(k => !['include','lock','fadeIn','fadeOut','keys'].includes(k)) ||
      !Array.isArray(plan.keys) || !plan.keys.length || plan.keys.length > length) throw Error('需要局部动作权重');
  checkTracks(ref, plan);
  const defaultFade = Math.min(8, Math.floor(length / 2));
  const enter = fade(plan.fadeIn ?? defaultFade, length), exit = fade(plan.fadeOut ?? defaultFade, length);
  const active = new Set<ArmBone>();
  const keys = plan.keys.map(k => {
    if (!Number.isSafeInteger(k?.frame) || Object.keys(k).length !== 2 || !k.weights?.right || Object.keys(k.weights).length !== 1) {
      throw Error('局部键只支持 frame 和 weights.right');
    }
    checkPatchWeights(plan.include, k.weights.right, active);
    return { frame: k.frame - start, weights: k.weights };
  });
  // 复用 V1 校验、限幅和曲线。没有空间控制点，不重建或求解参考的腿部。
  const decoded = decodeMotionWeights({ version: 1, fps: 30, base: 'neutral', space: 'start_leg',
    interpolation: 'smooth', lastFrame: length - 1, keys, support: [] }, rig);
  const rotations: Record<string, Quat4[]> = {};
  // V1 也会输出没有权重的中立轨，不能用它们覆盖源摆臂。
  for (const name of active) {
    const track = base.boneTracks[name] ?? [];
    rotations[name] = decoded.clip.boneTracks[name].map(({ rotation }, i) => {
      const weight = Math.min(enter(i), exit(length - 1 - i));
      // 全权重直接使用目标；密集轨的已有键也无需再次走插值和归一化。
      if (weight === 1) return rotation;
      const f = start + i;
      const q = track[f]?.frame === f ? track[f].rotation : sampleBoneTrack(track, f)?.rotation ?? identity;
      return weight === 0 ? q : slerp(q, rotation, weight);
    });
  }
  // applyPatch 对跨接缝的 Bézier 段逐帧补采样，并保留原平移和窗口端点。
  const result = applyPatch(base, start, end, { rotations });
  const modifiedBones = [...active].filter(n => result.boneTracks[n] !== base.boneTracks[n]);
  if (!modifiedBones.length) throw Error('局部权重没有改变任何姿势');
  return { clip: structuredClone(result), modifiedBones, warnings: decoded.diagnostics.warnings };
}
