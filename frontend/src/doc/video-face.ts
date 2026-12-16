import type { Clip } from './types.ts';

export interface FaceCapture {
  channels: string[][];
  samples: number[][];
}

/** 采样时间为视频进度。缩短时同帧保留峰值，避免短促眨眼消失。 */
export function transferFace(clip: Clip, face: FaceCapture, supported: string[] | null) {
  if (clip.frameCount < 1 || face.samples.length < 3) throw Error('动作或面部采样过短');
  const morphTracks = {...clip.morphTracks};
  const updated: string[] = [];
  face.channels.forEach((aliases, i) => {
    const available = aliases.filter(n => !supported || supported.includes(n));
    const name = available.find(n => morphTracks[n]) ?? available[0];
    if (!name) return;
    const values = new Map<number, number>();
    for (const sample of face.samples) {
      const time = sample[0], value = sample[i + 1];
      if (![time, value].every(v => Number.isFinite(v) && v >= 0 && v <= 1)) throw Error('视频表情数据无效');
      const frame = Math.round(time * clip.frameCount);
      values.set(frame, Math.max(values.get(frame) ?? 0, value));
    }
    if (![...values.values()].some(v => v >= 0.1)) return;
    for (const alias of aliases) delete morphTracks[alias];
    morphTracks[name] = [...values].sort(([a], [b]) => a - b)
      .map(([frame, weight]) => ({frame, weight, morphName:name}));
    updated.push(name);
  });
  if (!updated.length) throw Error('没有检测到模型可用的表情变化，原动作已保留');
  return {clip:{...clip, morphTracks}, updated};
}
