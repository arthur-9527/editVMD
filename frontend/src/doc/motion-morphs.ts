import type { Clip } from './types.ts';

/** 仅检查生成物。导入的用户文件始终保留原始轨道。null 表示尚未加载模型。 */
export function checkMorphs(clip: Clip, names: readonly string[] | null) {
  const known = names === null ? null : new Set(names);
  const tracks = Object.keys(clip.morphTracks);
  const dropped = known ? tracks.filter(name => !known.has(name)) : [];
  const kept = known ? tracks.filter(name => known.has(name)) : tracks;
  const result = dropped.length ? {
    ...clip,
    morphTracks: Object.fromEntries(kept.map(name => [name, clip.morphTracks[name]])),
  } : clip;
  return {clip: result, kept, dropped, morphCheck: known ? 'checked' : 'pending'};
}
