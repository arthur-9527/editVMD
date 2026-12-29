import { parseVmd, writeVmd } from '../io/vmd.ts';
import { sampleBoneTrack } from './clip-ops.ts';
import { identity, length, sub, zero } from './hand-refine.ts';
import type { SampleFrame } from './motion-codec/experiment.ts';
import { checkMotionNumbers, rightArm, type ArmBone, type MotionReference } from './motion-reference.ts';
import type { Clip, Quat4, Vec3Like } from './types.ts';

function quaternionError(a: Quat4, b: Quat4) {
  const sign = a.x*b.x + a.y*b.y + a.z*b.z + a.w*b.w < 0 ? -1 : 1;
  return Math.hypot(a.x-sign*b.x, a.y-sign*b.y, a.z-sign*b.z, a.w-sign*b.w);
}

function degrees(a: Quat4, b: Quat4) {
  const dot = Math.abs(a.x*b.x + a.y*b.y + a.z*b.z + a.w*b.w);
  return Math.acos(Math.min(1, dot / (Math.hypot(a.x,a.y,a.z,a.w)*Math.hypot(b.x,b.y,b.z,b.w)))) * 360 / Math.PI;
}

// 文件格式可能量化插值、补显隐键。先用同一编解码器取得 R0 对照，再独立测相对源的误差。
function reload(clip: Clip) {
  const result = parseVmd(writeVmd(clip));
  if (result.warnings.length || result.clip.frameCount !== clip.frameCount) {
    throw Error(`vmd_roundtrip_failed: 末帧 ${clip.frameCount} → ${result.clip.frameCount} ${result.warnings.join('；')}`);
  }
  return result.clip;
}

export type QualityProgress = { stage: string; completed: number; total: number };

function* checkTracks(ref: MotionReference, candidate: Clip, allowed: Set<string>, control: Clip, stage: string) {
  const { base, summary: { start, end, lastFrame } } = ref;
  // 本地实验对整段做四次采样，限制总工作量；不通过截断尾帧规避接回检查。
  if (lastFrame > 12000) throw Error('reference_scope_invalid: 全片质量检查限末帧 12000 以内');
  if (candidate.frameCount !== lastFrame) throw Error('timeline_changed: 候选时长改变');
  checkMotionNumbers(candidate);
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  for (const key of ['morphTracks','ikTracks','visibility','camera','light','selfShadow'] as const) {
    if (!same(control[key], candidate[key])) throw Error(`locked_track_changed: ${key}`);
  }
  const names = new Set([...Object.keys(base.boneTracks), ...Object.keys(candidate.boneTracks)]);
  let lockedMax = 0, change = 0;
  const seam = { bone: '', frame: 0, degrees: 0 };
  let trackIndex = 0;
  for (const name of names) {
    const a = base.boneTracks[name] ?? [], b = candidate.boneTracks[name] ?? [];
    const writable = allowed.has(name);
    let prevA = identity, prevB = identity;
    for (let f = 0; f <= lastFrame; f++) {
      if (f % 256 === 0) yield { stage, completed: trackIndex * (lastFrame + 1) + f, total: names.size * (lastFrame + 1) };
      const x = sampleBoneTrack(a, f), y = sampleBoneTrack(b, f);
      const qa = x?.rotation ?? identity, qb = y?.rotation ?? identity;
      const delta = length(sub(x?.translation ?? zero, y?.translation ?? zero));
      const inside = writable && f > start && f < end;
      const error = Math.max(delta, inside ? 0 : quaternionError(qa, qb));
      if (!Number.isFinite(error) || error > 1e-6) {
        const code = name === 'センター' ? 'root_jump' : 'locked_track_changed';
        throw Error(`${code}: ${name} 第 ${f} 帧误差 ${error}`);
      }
      lockedMax = Math.max(lockedMax, error);
      if (inside) change = Math.max(change, degrees(qa, qb));
      if (writable && f > start && f <= end) {
        const added = degrees(prevB, qb) - degrees(prevA, qa);
        const edge = f === start + 1 || f === end;
        if (added > (edge ? 12 : 30)) throw Error(`seam_discontinuity: ${name} 第 ${f} 帧新增 ${added}°`);
        if (edge && added > seam.degrees) Object.assign(seam, { bone: name, frame: f, degrees: added });
      }
      prevA = qa;
      prevB = qb;
    }
    if (!writable && !same(control.boneTracks[name], candidate.boneTracks[name])) throw Error(`locked_track_changed: ${name} 原轨被改写`);
    trackIndex++;
  }
  if (allowed.size && change < 1e-4) throw Error('empty_patch: 窗口内未检测到旋转变化');
  return { lockedMax, change, seam };
}

const sides = ['left','right'] as const;
type Side = typeof sides[number];
type Contact = { side: Side; from: number; to: number };

function* measure(ref: MotionReference, clip: Clip, sample: SampleFrame, stage: string) {
  const { space, rig, summary } = ref;
  const names = ['センター','左足首','右足首','左つま先','右つま先','左手首','頭','右腕','右ひじ','右手首'];
  const indices = names.map(name => {
    const i = rig.bones.findIndex(b => b.name === name);
    if (i < 0) throw Error(`engine_sampling_failed: 缺少 ${name}`);
    return [name, i * 3] as const;
  });
  const frames: Record<string, Vec3Like>[] = [];
  for (let f = 0; f <= summary.lastFrame; f++) {
    const { evaluatedFrame, positions } = sample(clip, f);
    if (evaluatedFrame !== f) throw Error(`engine_sampling_failed: 未到达第 ${f} 帧`);
    const row: Record<string, Vec3Like> = {};
    for (const [name, i] of indices) {
      const p = { x: positions[i], y: positions[i+1], z: positions[i+2] };
      if (!Number.isFinite(length(p))) throw Error(`engine_sampling_failed: ${name} 第 ${f} 帧骨点无效`);
      row[name] = p;
    }
    frames.push(row);
    // sample 已同步归还主视口，此处才允许让出主线程。
    yield { stage, completed: f + 1, total: summary.lastFrame + 1 };
  }
  // 同 V2 平地代理：连续四帧近地且稳定；只有明确抬脚后才计落地。
  const contacts: Contact[] = [], landings: { side: Side; frame: number }[] = [];
  for (const side of sides) {
    const { ankle, ankleRest } = space[side];
    let airborne = false;
    for (let f = 0; f + 4 <= frames.length; f++) {
      const p = frames[f][ankle];
      if (p.y - ankleRest.y > .03 * space.L) airborne = true;
      if (!frames.slice(f, f+4).every(row => Math.abs(row[ankle].y-ankleRest.y) <= .006*space.L &&
          length(sub(row[ankle], p)) <= .001*space.L)) continue;
      const last = contacts.at(-1);
      if (last?.side === side && last.to >= f) last.to = f+4;
      else contacts.push({ side, from: f, to: f+4 });
      if (airborne) landings.push({ side, frame: f });
      airborne = false;
    }
  }
  landings.sort((a,b) => a.frame-b.frame);
  return { frames, contacts, landings };
}

type Measurement = {
  frames: Record<string, Vec3Like>[];
  contacts: Contact[];
  landings: { side: Side; frame: number }[];
};
function compare(ref: MotionReference, base: Measurement, candidate: Measurement, edited = true) {
  const { space: { L }, summary: { start, end } } = ref;
  const { contacts, landings } = candidate;
  if (!base.contacts.length || contacts.length !== base.contacts.length || landings.length !== base.landings.length ||
      base.contacts.some((c,i) => c.side !== contacts[i].side || Math.abs(c.from-contacts[i].from)>1 || Math.abs(c.to-contacts[i].to)>1) ||
      base.landings.some((e,i) => e.side !== landings[i].side || Math.abs(e.frame-landings[i].frame)>1)) {
    throw Error('support_drift: 无可信支撑或支撑/落地事件改变');
  }
  let extraSlide = 0, centerMax = 0, footMax = 0, wristChange = 0;
  for (const { side, from, to } of base.contacts) {
    const name = ref.space[side].ankle;
    for (let f = from; f < to; f++) {
      const offset = (m: Measurement) => sub(m.frames[f][name], m.frames[from][name]);
      const a = offset(base), b = offset(candidate);
      const added = (Math.hypot(b.x,b.z) - Math.hypot(a.x,a.z)) / L;
      if (added > .01) throw Error(`foot_slide: ${name} 第 ${f} 帧新增 ${added} 腿长`);
      extraSlide = Math.max(extraSlide, added);
    }
  }
  for (const [f, row] of candidate.frames.entries()) {
    for (const name of Object.keys(row)) {
      const error = length(sub(row[name], base.frames[f][name])) / L;
      if (edited && f > start && f < end && /^右(腕|ひじ|手首)$/.test(name)) {
        if (name === '右手首') wristChange = Math.max(wristChange, error);
        continue;
      }
      if (name === 'センター') centerMax = Math.max(centerMax, error);
      if (/足首|つま先/.test(name)) footMax = Math.max(footMax, error);
      // 只动右臂时，其余受检骨点逐帧应重合，使用比 P95 更严的最大偏差。
      if (error > 1e-4) throw Error(`locked_track_changed: ${name} 第 ${f} 帧骨点偏差 ${error} 腿长`);
    }
  }
  return { extraSlide, centerMax, footMax, wristChange, landings };
}

/** 同步回归与交互式检查共用同一判据、采样顺序和全片范围。 */
function* qualitySteps(ref: MotionReference, clip: Clip, modified: ArmBone[], sample: SampleFrame) {
  const allowed = new Set<string>(modified);
  if (!allowed.size || modified.some(n => !rightArm.includes(n))) throw Error('unsupported_body_part');
  const direct = yield* checkTracks(ref, clip, allowed, ref.base, '检查锁定轨道与接缝');
  const control = reload(ref.base), roundtrip = reload(clip);
  const reloaded = yield* checkTracks(ref, roundtrip, allowed, control, '检查 VMD 重载轨道');
  const original = yield* measure(ref, ref.base, sample, '采样原动作 · 1/4');
  const r0 = compare(ref, original, yield* measure(ref, control, sample, '采样原动作重载 · 2/4'), false);
  const directPose = yield* measure(ref, clip, sample, '采样候选 · 3/4');
  const reloadedPose = yield* measure(ref, roundtrip, sample, '采样候选重载 · 4/4');
  const before = compare(ref, original, directPose);
  const after = compare(ref, original, reloadedPose);
  // 与原片比较时豁免创作区域；与候选自身比较时，重载的右臂也必须逐帧一致。
  compare(ref, directPose, reloadedPose, false);
  return { contacts: original.contacts, landings: original.landings, r0,
    before: { ...direct, ...before }, after: { ...reloaded, ...after }, roundtrip };
}

export function checkMotionCandidate(...args: Parameters<typeof qualitySteps>) {
  const steps = qualitySteps(...args);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

export type MotionQualityReport = ReturnType<typeof checkMotionCandidate>;

export async function checkMotionCandidateAsync(
  ref: MotionReference, clip: Clip, modified: ArmBone[], sample: SampleFrame,
  signal: AbortSignal, onProgress: (progress: QualityProgress) => void,
): Promise<MotionQualityReport> {
  const steps = qualitySteps(ref, clip, modified, sample);
  let deadline = 0;
  for (;;) {
    signal.throwIfAborted();
    const step = steps.next();
    if (step.done) return step.value;
    if (performance.now() >= deadline) {
      onProgress(step.value);
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      deadline = performance.now() + 10;
    }
  }
}
