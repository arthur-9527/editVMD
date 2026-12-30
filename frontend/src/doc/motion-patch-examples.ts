import { validateMotionIR } from './motion-codec/protocol.ts';
import { checkPatchFade, checkPatchParts, checkPatchWeights, type MotionPatchIR } from './motion-patch.ts';
import { type ArmBone, type ReferenceWindow } from './motion-reference.ts';

/** 这是实验输入，不是合成器内置的动作模板。正负方向在同一轴上分别给权重。逐值原样保留 fixture 数据。 */
export const wave: MotionPatchIR = {
  include: ['右腕', '右ひじ', '右手首'],
  lock: ['センター','左足','右足','左ひざ','右ひざ','左足ＩＫ','右足ＩＫ'],
  fadeIn: 12, fadeOut: 12,
  keys: [
    { frame: 90, weights: { right: { arm_up: 0, arm_forward: 0, arm_out: 0, elbow_flex: 0, pronation: 0, radial: 0 } } },
    { frame: 102, weights: { right: { arm_up: .73, arm_forward: .25, arm_out: .82, elbow_flex: .55, pronation: .5 } } },
    { frame: 112, weights: { right: { arm_up: .86, arm_forward: .24, arm_out: .97, elbow_flex: .43, pronation: .68, radial: .65 } } },
    { frame: 120, weights: { right: { elbow_flex: .75, ulnar: .62 } } },
    { frame: 128, weights: { right: { arm_up: .86, arm_forward: .24, arm_out: .97, elbow_flex: .43, pronation: .68, radial: .65 } } },
    { frame: 138, weights: { right: { arm_up: .64, arm_forward: .19, arm_out: .66, elbow_flex: .55, pronation: .4, ulnar: .18 } } },
    { frame: 150, weights: { right: { arm_up: 0, arm_forward: 0, arm_out: 0, elbow_flex: 0, pronation: 0, radial: 0 } } },
  ],
};

const planFields = ['include', 'lock', 'fadeIn', 'fadeOut', 'keys'];

function checkScope(window: ReferenceWindow) {
  const { start, end } = window;
  if (![start, end].every(Number.isSafeInteger) || start < 0 || end - start < 2 || end - start + 1 > 600) {
    throw Error('reference_scope_invalid: 需要 3–600 帧的闭区间');
  }
}

/** 把 wave 的绝对帧 [90,150] 按比例映射进 3–600 帧闭区间窗口；淡化同步缩放且不超过窗口一半。键重叠或无效区间拒绝，结果不共享可变对象。 */
export function waveForWindow(window: ReferenceWindow): MotionPatchIR {
  return fitPatch(wave, { start: 90, end: 150 }, window);
}

/** 显式适配已通过校验的手写计划，保留留白、通道及未指定的淡化。 */
export function fitPatch(plan: MotionPatchIR, previous: ReferenceWindow, window: ReferenceWindow): MotionPatchIR {
  checkScope(previous);
  checkScope(window);
  const { start, end } = window;
  const length = end - start + 1, span = end - start;
  const first = previous.start, sourceSpan = previous.end - first;
  const scale = (value: number) => Math.min(Math.round(value * span / sourceSpan), Math.floor(length / 2));
  let last = start - 1;
  const keys = plan.keys.map((key, i) => {
    const frame = start + Math.round((key.frame - first) * span / sourceSpan);
    if (frame <= last) throw Error(`waveForWindow: keys[${i}] 映射帧与前一键重叠`);
    last = frame;
    return { frame, weights: { right: { ...key.weights.right } } };
  });
  return {
    include: [...plan.include], lock: [...plan.lock],
    ...(plan.fadeIn == null ? {} : { fadeIn: scale(plan.fadeIn) }),
    ...(plan.fadeOut == null ? {} : { fadeOut: scale(plan.fadeOut) }),
    keys,
  };
}

/** 解析手写 JSON 局部权重计划；严格校验形状、白名单、淡化、帧序与权重区间，错误给出中文键位置。 */
export function parseMotionPatch(text: string, window: ReferenceWindow): MotionPatchIR {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch (error) {
    throw Error(`patch 需要合法 JSON：${error instanceof Error ? error.message : String(error)}`);
  }
  checkScope(window);
  const { start, end } = window;
  const length = end - start + 1;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.getPrototypeOf(raw) !== Object.prototype) {
    throw Error('patch 需要对象');
  }
  const patch = raw as Record<string, unknown>;
  for (const name of Object.keys(patch)) if (!planFields.includes(name)) throw Error(`patch.${name} 不支持`);
  for (const field of ['include', 'lock'] as const) {
    const value = patch[field];
    if (!Array.isArray(value) || value.some(n => typeof n !== 'string')) throw Error(`patch.${field} 需要字符串数组`);
  }
  checkPatchParts(patch.include, patch.lock);
  for (const field of ['fadeIn', 'fadeOut'] as const) {
    if (field in patch) checkPatchFade(patch[field], length, `patch.${field}`);
  }
  if (!Array.isArray(patch.keys) || !patch.keys.length || patch.keys.length > length) {
    throw Error(`patch.keys 需要 1–${length} 个时刻`);
  }
  const built: MotionPatchIR['keys'] = [];
  let last = start - 1;
  for (const [i, entry] of patch.keys.entries()) {
    const path = `keys[${i}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.getPrototypeOf(entry) !== Object.prototype) {
      throw Error(`${path} 需要对象`);
    }
    const key = entry as Record<string, unknown>;
    for (const name of Object.keys(key)) if (!['frame', 'weights'].includes(name)) throw Error(`${path}.${name} 不支持`);
    const frame = key.frame;
    if (typeof frame !== 'number' || !Number.isSafeInteger(frame) || frame < start || frame > end) {
      throw Error(`${path}.frame 需要 ${start}–${end} 的整数`);
    }
    if (frame <= last) throw Error(`${path}.frame 需要严格递增`);
    last = frame;
    const weights = key.weights;
    if (!weights || typeof weights !== 'object' || Array.isArray(weights) ||
        Object.keys(weights).length !== 1 || !Object.hasOwn(weights, 'right')) {
      throw Error(`${path}.weights 只支持 right 组`);
    }
    const right = (weights as Record<string, unknown>).right;
    if (!right || typeof right !== 'object' || Array.isArray(right) || !Object.keys(right).length) {
      throw Error(`${path}.weights.right 需要非空对象`);
    }
    built.push({ frame, weights: { right: { ...(right as Record<string, number>) } } });
  }
  // 复用 decoder 的 V1 校验：权重 0–1 有限数、正负互斥、通道表。
  validateMotionIR({ version: 1, fps: 30, base: 'neutral', space: 'start_leg',
    interpolation: 'smooth', lastFrame: length - 1, support: [],
    keys: built.map(({ frame, weights }) => ({ frame: frame - start, weights })) });
  const active = new Set<ArmBone>();
  for (const [i, key] of built.entries()) checkPatchWeights(patch.include as ArmBone[], key.weights.right, active, `keys[${i}]`);
  const plan: MotionPatchIR = { include: [...(patch.include as ArmBone[])], lock: [...(patch.lock as string[])], keys: built };
  if ('fadeIn' in patch) plan.fadeIn = patch.fadeIn as number;
  if ('fadeOut' in patch) plan.fadeOut = patch.fadeOut as number;
  return plan;
}