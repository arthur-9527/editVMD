import type { Edit } from './motion-edit.ts';

export type MotionEvent = {
  id: string;
  duration: number;
  after?: string;
  with?: string;
  delay?: number;
  edit: Edit;
};

/** 顺序引用已经定义的事件。先安排所有事件，再由候选的时间操作统一重映射。 */
export function scheduleEvents(events: MotionEvent[], from: number, to: number) {
  if (!Array.isArray(events) || !events.length || events.length > 24) throw Error('需要 1–24 个事件');
  const slots = new Map<string, {start:number; end:number; tracks:string[]}>();
  const operations = events.map(({id, duration, after, with: parallel, delay = 0, edit}) => {
    if (typeof id !== 'string' || !id.trim() || slots.has(id)) throw Error('事件 ID 缺失或重复');
    if (!Number.isSafeInteger(duration) || duration < 1 || !Number.isSafeInteger(delay) || delay < 0) throw Error('事件长度或延迟无效');
    if (after !== undefined && parallel !== undefined) throw Error('事件只能选 after 或 with');
    const dependency = after ?? parallel;
    const previous = dependency === undefined ? undefined : slots.get(dependency);
    if (dependency !== undefined && !previous) throw Error('依赖事件不存在或尚未定义');
    const start = (previous ? after !== undefined ? previous.end + 1 : previous.start : from) + delay;
    const end = start + duration - 1;
    if (end >= to || (parallel !== undefined && start > previous!.end)) throw Error(`事件 ${id} 超出可用范围`);
    if (!['morph','rotate','path','overlay','replace','scale_motion','smooth','pin'].includes(edit?.op)) throw Error('事件只支持不改变时间轴的局部操作');
    const tracks = [...(edit.bones ?? []).map(n => `bone/${n}`), ...(edit.morphs ?? []).map(n => `morph/${n}`)];
    if (!tracks.length) throw Error('需要指定事件轨道');
    for (const [other, slot] of slots) {
      if (start <= slot.end && end >= slot.start && tracks.some(t => slot.tracks.includes(t))) throw Error(`${other} 与 ${id} 写入同一轨道`);
    }
    slots.set(id, {start, end, tracks});
    return {...edit, start, end};
  });
  return {events: Array.from(slots, ([id, slot]) => ({id, ...slot})), operations};
}

export type WristReading = {frame:number; relative:number};
/** 只对连续且完整的相对位移往返计数。重复的页边界按帧号合并。 */
export function wristExcursions(readings: WristReading[], from:number, to:number, threshold:number) {
  if (!Number.isFinite(threshold) || threshold <= 0) throw Error('需要正数位移阈值');
  const samples = new Map<number, number>();
  for (const {frame, relative} of readings) {
    if (!Number.isSafeInteger(frame) || frame < from || frame > to || !Number.isFinite(relative) ||
        (samples.has(frame) && Math.abs(samples.get(frame)! - relative) > 1e-5)) throw Error('证据帧无效或重叠帧不一致');
    samples.set(frame, relative);
  }
  if (samples.size !== to-from+1 || !samples.size) throw Error('帧覆盖不完整，无法计数');
  const cycles: {start:number; peak:number; end:number; amplitude:number}[] = [];
  const base = samples.get(from)!;
  let start = from, peak = from, amplitude = 0;
  for (let frame = from; frame <= to; frame++) {
    const delta = Math.abs(samples.get(frame)! - base);
    if (delta > amplitude) { peak = frame; amplitude = delta; }
    if (delta <= threshold * 0.2) {
      if (amplitude >= threshold) cycles.push({start, peak, end: frame, amplitude});
      start = frame;
      amplitude = 0;
    }
  }
  return {cycles, incompleteTail: amplitude >= threshold, requiresConfirmation: true};
}
