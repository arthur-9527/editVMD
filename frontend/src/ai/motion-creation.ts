import { rotationChannels, captureChannel } from '../doc/upper-body-pose.ts';
import { sides } from '../doc/motion-codec/curves.ts';
import { decodeMotionWeights, type RigContext } from '../doc/motion-codec/decoder.ts';
import { encodeMotionWeights, lockContacts } from '../doc/motion-codec/encoder.ts';
import type { SampleFrame } from '../doc/motion-codec/experiment.ts';
import { axes, controls, validateMotionIR, type MotionIR, type MotionKey } from '../doc/motion-codec/protocol.ts';
import { observe } from '../doc/motion-codec/reconstruction.ts';
import { select } from '../doc/motion-codec/sparse.ts';
import { checkMotionNumbers } from '../doc/motion-reference.ts';
import { simplifyClipAdvanced } from '../doc/simplify-rdp.ts';
import type { Clip, MorphKeyframe } from '../doc/types.ts';

/** 只读范例，不要求原片能通过全身重建。只向创作者提供生成模式能写的通道。 */
export function describeMotionExample(clip: Clip, rig: RigContext, sample: SampleFrame) {
  checkMotionNumbers(clip);
  const encoded = encodeMotionWeights(clip, rig);
  const warnings = new Set(encoded.warnings);
  const lastFrame = clip.frameCount;
  const motion: MotionIR = {version:1, fps:30, base:'neutral', space:'start_leg', interpolation:'linear', lastFrame, keys:[], support:[]};
  const rows = new Map<number, MotionKey>();
  function row(frame: number) {
    let key = rows.get(frame);
    if (!key) { key = {frame}; rows.set(frame, key); }
    return key;
  }
  // 每个通道独立精简，保留回零点；不把每个峰值扩展成一整份全身姿势。
  function reduce(values: number[], tolerance: number, anchors: number[], write: (key: MotionKey, v: number) => void) {
    if (!values.some(v => Math.abs(v) >= .0005)) return;
    const keep = new Set(anchors);
    select(values, anchors, tolerance, keep);
    for (const f of keep) write(row(f), Math.round(values[f] * 1000) / 1000);
  }
  const keys: MotionKey[] = encoded.kind === 'dense' ? encoded.ir.keys : encoded.rotationKeys;
  for (const c of rotationChannels) {
    const range = captureChannel(c);
    const values = keys.map(key => {
      const w = key.weights?.[c.group];
      const v = (w?.[c.positive] ?? 0) - (w?.[c.negative] ?? 0);
      // V2 的肩摆、腕侧偏量程比生成模式宽。按同一实际角度重新归一化。
      const normalized = v * (v < 0 ? range.min / c.min : range.max / c.max);
      if (Math.abs(normalized) > 1.00001) warnings.add(`${c.group}.${v < 0 ? c.negative : c.positive} 已按生成量程截断`);
      return Math.min(1, Math.max(-1, normalized));
    });
    reduce(values, .02, [0, lastFrame], (key, v) => {
      const group = (key.weights ??= {})[c.group] ??= {};
      group[v < 0 ? c.negative : c.positive] = Math.abs(v);
    });
  }

  const landings: {side:string; frame:number}[] = [];
  if (encoded.kind === 'dense') {
    const {space, ir} = encoded;
    const ankles = sides.map(s => space[s].ankle);
    const indices = ankles.map(name => rig.bones.findIndex(b => b.name === name) * 3);
    const frames = keys.map(({frame}) => {
      const {positions, evaluatedFrame} = sample(clip, frame);
      if (evaluatedFrame !== frame) throw Error(`参考采样未到达第 ${frame} 帧`);
      return Object.fromEntries(ankles.map((bone, j) => {
        const i = indices[j], x = positions[i], y = positions[i+1], z = positions[i+2];
        if (![x,y,z].every(Number.isFinite)) throw Error(`参考第 ${frame} 帧 ${bone} 骨点无效`);
        return [bone, {x,y,z}];
      }));
    });
    const contacts = sides.flatMap(side => {
      const observed = observe(frames, side, space[side].ankle, space[side].ankleRest.y, space.L);
      landings.push(...observed.landings);
      return observed.contacts;
    });
    landings.sort((a,b) => a.frame - b.frame);
    const locked = lockContacts(ir, contacts);
    motion.support = locked.support;
    // 落地、支撑末帧及释放时刻不能跨段近似，否则足 IK 会和锚点冲突。
    const anchors = new Set([0, lastFrame]);
    for (const {from,to} of motion.support) { anchors.add(from); anchors.add(to-1); }
    const times = [...anchors].sort((a,b) => a-b);
    for (const field of controls) for (const axis of axes) {
      reduce(locked.keys.map(key => key[field]![axis]!), .003, times, (key, v) => {
        (key[field] ??= {})[axis] = v;
      });
    }
  }
  motion.keys = [...rows.values()].sort((a,b) => a.frame - b.frame);
  validateMotionIR(motion);
  if (!motion.keys.length) warnings.add('未提取到非零生成通道');
  return {kind: encoded.kind === 'dense' ? 'reference' : 'rotation_only', motion, landings, warnings:[...warnings]};
}

export function createWeightedMotion(input: unknown, rig: RigContext) {
  const result = decodeMotionWeights(input, rig);
  checkMotionNumbers(result.clip);
  return result;
}

export interface ExpressionTracks {
  morphTracks: Record<string, MorphKeyframe[]>;
  frameCount: number;
}

/**
 * 校验顶层 morphTracks/lastFrame 并构造原生表情键。
 * morphNames 为 null 表示模型未加载（跳过名字过滤）；否则拒绝未知名字。
 * 拒绝空轨、非递增或越界帧、非有限及超 0..1 权重；合法弱峰值原样保留，不归一化、不精简。
 */
export function createExpressionTracks(
  input: unknown,
  morphNames: readonly string[] | null,
  lastFrame?: unknown,
): ExpressionTracks {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('morphTracks 需要对象');
  const entries = Object.entries(input as Record<string, unknown>);
  if (!entries.length) throw Error('morphTracks 不能为空');
  let end: number | undefined;
  if (lastFrame !== undefined && lastFrame !== null) {
    if (typeof lastFrame !== 'number' || !Number.isSafeInteger(lastFrame) || lastFrame < 0 || lastFrame > 600) {
      throw Error('lastFrame 需要 0–600 的整数');
    }
    end = lastFrame;
  }
  const known = morphNames === null ? null : new Set(morphNames);
  const morphTracks: Record<string, MorphKeyframe[]> = {};
  let maxFrame = 0;
  for (const [name, raw] of entries) {
    if (known && !known.has(name)) throw Error(`未知表情：${name}`);
    if (!Array.isArray(raw) || !raw.length) throw Error(`表情 ${name} 轨道为空`);
    const keys: MorphKeyframe[] = [];
    let prev = -1;
    for (const item of raw) {
      if (!Array.isArray(item) || item.length !== 2) throw Error(`表情 ${name} 键需要 [frame, weight]`);
      const [frame, weight] = item as [unknown, unknown];
      if (typeof frame !== 'number' || !Number.isSafeInteger(frame) || frame <= prev || frame > 600) {
        throw Error(`表情 ${name} 帧号需要 0–600 的递增整数`);
      }
      if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0 || weight > 1) {
        throw Error(`表情 ${name} 第 ${frame} 帧权重需要 0–1 的有限数`);
      }
      if (end !== undefined && frame > end) throw Error(`表情 ${name} 第 ${frame} 帧超过 lastFrame ${end}`);
      keys.push({ morphName: name, frame, weight });
      prev = frame;
      maxFrame = Math.max(maxFrame, frame);
    }
    morphTracks[name] = keys;
  }
  return { morphTracks, frameCount: end ?? maxFrame };
}

/** 身体 motion：解码 → 数值校验 → simplifyClipAdvanced 保守精简骨轨（时间长度严格不变）。 */
export function createGeneratedMotion(input: unknown, rig: RigContext) {
  const decoded = decodeMotionWeights(input, rig);
  checkMotionNumbers(decoded.clip);
  const slimmed = simplifyClipAdvanced(decoded.clip, {
    rotationDeg: 0.5, translation: 0.02, maxRotationDeg: 1.5, maxTranslation: 0.05, smoothSigma: 0,
  });
  slimmed.clip.frameCount = decoded.clip.frameCount;
  return { clip: slimmed.clip, diagnostics: decoded.diagnostics, slimming: slimmed.report };
}

/** get_motion_reference 表情分支：parseVmd 的 morphTracks 转为参考描述，不入库。 */
export function describeExpressionReference(clip: Clip) {
  const morphTracks: Record<string, [number, number][]> = {};
  for (const [name, keys] of Object.entries(clip.morphTracks)) {
    morphTracks[name] = keys.map(({ frame, weight }) => [frame, weight]);
  }
  return { kind: 'expression' as const, lastFrame: clip.frameCount, morphTracks, warnings: [] };
}
