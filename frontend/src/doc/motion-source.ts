import type { Project } from './project.ts';
import type { Clip } from './types.ts';
import { encodeClip } from '../io/serialize.ts';

type Entry = Project['library'][number];

/** 回填会影响联动删除，宁可多留一份旧动作也不按名称猜测。 */
export function legacyCapture(library: Entry[], name: string, parsed: Clip) {
  if (!name) return;
  const candidates = library.filter(entry => entry.name === name);
  if (candidates.length !== 1) return;
  const [entry] = candidates;
  if (entry.origin === 'derived' || entry.assetId || entry.sourceVideoId || entry.clip.provenance || entry.clip.videoSource) return;
  if (JSON.stringify(encodeClip(entry.clip)) === JSON.stringify(encodeClip(parsed))) return entry;
}

export function videoSourceOf(entry?: Entry | null): Clip['videoSource'] {
  return entry?.clip.videoSource ?? (entry?.sourceVideoId ? {kind:'capture', id:entry.sourceVideoId} : undefined);
}
