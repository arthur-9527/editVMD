import type { Clip } from "../doc/types.ts";
import { inspectName, parseVmd, writeVmd } from "./vmd.ts";

export class VmdNameError extends Error {
  readonly invalidNames: string[];

  constructor(message: string, invalidNames: string[] = []) {
    super(message);
    this.invalidNames = invalidNames;
  }
}

/** 仅供手动导出使用。取消或复检失败时，调用方拿不到可写入的字节。 */
export function withConfirmedAliases<T>(
  render: (aliases: Record<string, string>) => T,
  ask: (reason: string, name: string) => string | null,
): T | null {
  const aliases: Record<string, string> = Object.create(null);
  try {
    return render(aliases);
  } catch (error) {
    if (!(error instanceof VmdNameError) || !error.invalidNames.length) throw error;
    for (const name of error.invalidNames) {
      const alias = ask(error.message, name);
      if (alias === null) return null;
      aliases[name] = alias;
    }
    return render(aliases);
  }
}

/** 按写入器的字节边界检查同类轨道。只有导出副本使用别名。 */
export function checkVmdNames(clip: Clip, aliases: Record<string, string> = {}): void {
  const unused = new Set(Object.keys(aliases));
  const problems: string[] = [];
  const invalid = new Set<string>();
  const groups = [
    ["骨骼", clip.boneTracks, 15],
    ["表情", clip.morphTracks, 15],
    ["IK", clip.ikTracks, 20],
  ] as const;
  for (const [label, record, size] of groups) {
    const seen = new Map<string, string>();
    for (const [name, keys] of Object.entries(record)) {
      if (!keys.length) continue;
      unused.delete(name);
      const to = Object.hasOwn(aliases, name) ? aliases[name] : name;
      if (typeof to !== "string" || !to.trim()) {
        invalid.add(name);
        problems.push(`${label}「${name}」的别名无效`);
        continue;
      }
      const report = inspectName(to, size);
      const previous = seen.get(report.encoded);
      if (previous !== undefined) {
        problems.unshift(`${label}名称冲突，「${previous}」和「${name}」写出后同为「${report.encoded}」`);
      } else {
        seen.set(report.encoded, name);
      }
      if (report.truncated || report.lossy || report.encoded !== to) invalid.add(name);
      if (report.truncated) {
        problems.push(`「${name}」超过 ${size} 字节上限，截断后为「${report.encoded}」`);
      } else if (report.lossy || report.encoded !== to) {
        problems.push(`「${name}」无法编码为 Shift-JIS`);
      }
    }
  }
  if (unused.size) throw new VmdNameError(`别名「${[...unused].join("、")}」没有匹配到任何轨道`);
  if (problems.length) throw new VmdNameError(`${problems.join("。")}。请指定可区分的别名`, [...invalid]);
}

/** 保持声明末帧只需延长一条已选轨道。原始工程和库文件指纹不受影响。 */
export function exportVmd(clip: Clip, aliases: Record<string, string> = {}, modelName = ""): Uint8Array<ArrayBuffer> {
  checkVmdNames(clip, aliases);
  const tracks = [
    ...Object.values(clip.boneTracks), ...Object.values(clip.morphTracks),
    ...Object.values(clip.ikTracks), clip.visibility, clip.camera, clip.light, clip.selfShadow,
  ];
  const last = tracks.reduce((f, t) => Math.max(f, t.at(-1)?.frame ?? -1), -1);
  if (last < 0) throw new Error("没有可导出的关键帧");
  const pad = last < clip.frameCount ? tracks.find(t => t.length) : undefined;
  function hold<T extends { frame: number }>(keys: T[]): T[] {
    return Object.is(keys, pad) ? [...keys, { ...keys.at(-1)!, frame: clip.frameCount }] : keys;
  }
  function rename<T extends { frame: number }>(record: Record<string, T[]>, field: keyof T) {
    const out: Record<string, T[]> = Object.create(null);
    for (const [name, keys] of Object.entries(record)) {
      if (!keys.length) continue;
      const to = Object.hasOwn(aliases, name) ? aliases[name] : name;
      const held = hold(keys);
      out[to] = held.every(k => k[field] === to) ? held : held.map(k => ({ ...k, [field]: to }));
    }
    return out;
  }
  const copy: Clip = {
    ...clip,
    boneTracks: rename(clip.boneTracks, "boneName"),
    morphTracks: rename(clip.morphTracks, "morphName"),
    ikTracks: rename(clip.ikTracks, "ikName"),
    visibility: hold(clip.visibility),
    camera: hold(clip.camera),
    light: hold(clip.light),
    selfShadow: hold(clip.selfShadow),
  };
  const bytes = writeVmd(copy, { tracks: "all", modelName });
  const parsed = parseVmd(bytes).clip;
  if (parsed.frameCount !== Math.max(last, clip.frameCount)) throw new Error("VMD 末帧回读不一致");
  for (const kind of ["boneTracks", "morphTracks", "ikTracks"] as const) {
    for (const [name, keys] of Object.entries(copy[kind])) {
      if (parsed[kind][name]?.length !== keys.length) throw new Error(`VMD 轨道「${name}」名称或键数回读不一致`);
    }
  }
  return new Uint8Array(bytes);
}
