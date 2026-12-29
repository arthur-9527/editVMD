import { clipFingerprint } from '../lib/clip-hash.ts';
import { boneStatus } from './motion-checks.ts';
import { calibrate, type RigContext } from './motion-codec/decoder.ts';
import type { Clip } from './types.ts';

export const rightArm = ['右肩', '右腕', '右ひじ', '右手首'] as const;
export type ArmBone = typeof rightArm[number];
export type ReferenceWindow = { start: number; end: number };

// 文档轨和 getSkeleton 用标准名；在引擎中多个文档轨可能被合并到同一真实骨。
export function resolveReferenceBone(rig: RigContext, name: string) {
  const real = rig.realNames ?? rig.bones.map(b => b.name);
  const status = boneStatus(name, real, rig.mapping);
  if (rig.mapping?.[name] === null || !rig.bones.some(b => b.name === name) ||
      status.mapping === 'missing' || status.mapping === 'conflict') {
    throw Error(`unsupported_body_part: ${name} 无有效骨骼映射`);
  }
  return status.model;
}

export function checkMotionNumbers(clip: Clip) {
  for (const [name, keys] of Object.entries(clip.boneTracks)) {
    for (const { frame, rotation: q, translation: p } of keys) {
      const norm = Math.hypot(q.x, q.y, q.z, q.w);
      if (!Number.isSafeInteger(frame) || frame < 0 || frame > clip.frameCount ||
          ![norm, p.x, p.y, p.z].every(Number.isFinite) || norm < 1e-8) {
        throw Error(`non_finite_motion: ${name} 第 ${frame} 帧姿态无效`);
      }
    }
  }
  for (const [name, keys] of Object.entries(clip.morphTracks)) {
    for (const k of keys) if (!Number.isFinite(k.weight)) throw Error(`non_finite_motion: ${name} 第 ${k.frame} 帧权重无效`);
  }
}

/** Alpha-1 本机实验快照，不是 RPC 授权凭证。窗口两端包含；Clip.frameCount 是末帧号。 */
export async function readMotionReference(source: Clip, rig: RigContext, window: ReferenceWindow, modelVersion: string) {
  const { start, end } = window;
  if (![start, end, source.frameCount].every(Number.isSafeInteger) || start < 0 || end > source.frameCount ||
      end - start < 2 || end - start + 1 > 600 || !modelVersion) {
    throw Error('reference_scope_invalid: 需要有效模型版本和源范围内 3–600 帧的闭区间');
  }
  // 使用新引用取指纹，避免源对象原地编辑时命中 WeakMap 中的旧值。
  const base = structuredClone(source);
  checkMotionNumbers(base);
  const sourceVersion = await clipFingerprint(base);
  if (!sourceVersion) throw Error('无法取得源动作内容指纹');
  const summary = { sourceVersion, modelVersion, start, end, fps: 30, lastFrame: base.frameCount,
    tracks: Object.keys(base.boneTracks).filter(n => base.boneTracks[n].length).sort() };
  const missing = ['センター', '左足ＩＫ', '右足ＩＫ'].filter(n => !base.boneTracks[n]?.length);
  for (const name of ['左足ＩＫ', '右足ＩＫ']) {
    if (!rig.ikEnabled || base.ikTracks[name]?.some(k => !k.enabled)) missing.push(`${name} 未全程启用`);
  }
  if (missing.length) return { kind: 'partial' as const, summary, missing };
  for (const n of ['センター', '左足ＩＫ', '右足ＩＫ']) resolveReferenceBone(rig, n);
  return { kind: 'ready' as const, summary, base, rig, space: calibrate(rig) };
}

export type MotionReference = Extract<Awaited<ReturnType<typeof readMotionReference>>, { kind: 'ready' }>;
