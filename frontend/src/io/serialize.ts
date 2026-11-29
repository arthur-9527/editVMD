/**
 * Clip / Project 的 JSON 线格式：把 `Uint8Array` 换成数字数组。
 *
 * 为什么需要这一层
 * --------------
 *   文档模型里 `CameraKeyframe.interpolation` 是 **Uint8Array（24 字节原始副本）**，
 *   它是 VMD 相机段往返一致的关键（见 `doc/types.ts` 注释）。
 *   但 `JSON.stringify(new Uint8Array([1,2]))` 得到的是
 *   `{"0":1,"1":2}` —— 一个对象字典，读回来再 `writeVmd` 时
 *   `interp.subarray(0, 24)` 直接抛错。
 *
 *   所以进出后端时统一走这里：
 *     出口 `encodeClip()`    Uint8Array → number[]
 *     入口 `decodeClip()`    number[]   → Uint8Array
 *
 * ★ 只碰 `camera[].interpolation` 一个字段。
 *   骨骼插值是普通对象（ControlPoint[]），本来就可 JSON 化，不动它 ——
 *   少碰数据，就少一处能写错的地方。
 */

import { emptyClip, type CameraKeyframe, type Clip } from "../doc/types.ts";
import type { Project } from "../doc/project.ts";

/** 线格式：与 CameraKeyframe 相同，但插值字节是数字数组 */
export type WireCameraKeyframe = Omit<CameraKeyframe, "interpolation"> & {
  interpolation?: number[];
};

export type WireClip = Omit<Clip, "camera"> & { camera: WireCameraKeyframe[] };

export type WireProject = Omit<Project, "camera" | "library"> & {
  camera: WireCameraKeyframe[];
  library: {
    id: string;
    name: string;
    visible?: boolean;
    origin?: "imported" | "derived";
    /** 由哪段视频捕捉生成（无 = 非视频来源） */
    sourceVideoId?: string;
    /** 硬盘上的资源 id（无 = 未存盘） */
    assetId?: string;
    /** 上次与硬盘同步时的名字 */
    savedName?: string;
    /** 上次与硬盘同步成功时的 **L2 内容指纹**（L2↔L3 一致性判定用） */
    savedHash?: string;
    /** 上次与硬盘同步成功时的 **L3 文件字节 sha256**（判定硬盘是否被外部改过） */
    savedL3Hash?: string;
    /** 内容相对硬盘上那份有没有改动（旧字段，仅兼容保留） */
    dirty?: boolean;
    clip: WireClip;
  }[];
};

// ---------------------------------------------------------------- 出口

export function encodeCamera(kf: CameraKeyframe): WireCameraKeyframe {
  const { interpolation, ...rest } = kf;
  // 只有真有字节时才写数组；undefined 保持缺席，读回时按「默认线性」处理
  return interpolation && interpolation.length > 0
    ? { ...rest, interpolation: Array.from(interpolation) }
    : rest;
}

export function encodeClip(clip: Clip): WireClip {
  return { ...clip, camera: clip.camera.map(encodeCamera) };
}

export function encodeProject(project: Project): WireProject {
  return {
    ...project,
    camera: project.camera.map(encodeCamera),
    library: project.library.map((entry) => ({
      id: entry.id,
      name: entry.name,
      visible: entry.visible,
      origin: entry.origin,
      // ★ 视频来源：不带的话刷新后视频窗口就找不到「这段视频对应哪条动作」，
      //   也无法在删除动作时把视频退回待生成。
      sourceVideoId: entry.sourceVideoId,
      // ★ 这几个字段是「动作 ⇄ 硬盘」的唯一纽带，漏了就等于刷新后判定失真：
      //   savedHash 是「上次同步成功时的 L2 内容指纹」，
      //   savedL3Hash 是「上次同步成功时的 L3 文件字节 sha256」，
      //   缺了会让所有条目被当成「未同步」。
      assetId: entry.assetId,
      savedName: entry.savedName,
      savedHash: entry.savedHash,
      savedL3Hash: entry.savedL3Hash,
      dirty: entry.dirty,
      clip: encodeClip(entry.clip),
    })),
  };
}

// ---------------------------------------------------------------- 入口

export function decodeCamera(kf: WireCameraKeyframe): CameraKeyframe {
  const { interpolation, ...rest } = kf;
  return Array.isArray(interpolation) && interpolation.length > 0
    ? { ...rest, interpolation: Uint8Array.from(interpolation) }
    : rest;
}

export function decodeClip(clip: WireClip): Clip {
  return { ...clip, camera: (clip.camera ?? []).map(decodeCamera) };
}

export function decodeProject(project: WireProject): Project {
  return {
    ...project,
    camera: (project.camera ?? []).map(decodeCamera),
    library: (project.library ?? []).map((entry) => ({ ...entry, clip: decodeClip(entry.clip) })),
  };
}

// ---------------------------------------------------------------- 引用化（只存 clipHash）

/**
 * 「引用版」库条目：正文不在线上，只留内容指纹 `clipHash`。
 *
 * ★ 为什么要两套线格式
 *   `WireProject`（内嵌 clip）是**旧存档 + 无指纹降级**用的；
 *   日常保存走引用版 —— 30 步历史 × 每步整份关键帧，会把库和带宽都撑爆。
 *   引用版一步只有几 KB，正文按 hash 落在 `storage/blobs/`，多步共享一份。
 */
export type WireLibraryRef = Omit<WireProject["library"][number], "clip"> & {
  clipHash: string;
  /** 极少数情况下没有指纹（非安全上下文）→ 退回内嵌正文 */
  clip?: WireClip;
};

export type WireProjectRefs = Omit<WireProject, "library"> & {
  library: WireLibraryRef[];
};

/**
 * 工程 → 引用版（需要调用方先算好每个条目的 hash）。
 *
 * `hashOf(entry)` 返回空串时（算不出指纹）**退回内嵌 clip**，
 * 保证这种情况下依然能完整恢复，不会丢数据。
 */
export function encodeProjectRefs(
  project: Project,
  hashOf: (entryId: string) => string | undefined,
): WireProjectRefs {
  return {
    ...project,
    camera: project.camera.map(encodeCamera),
    library: project.library.map((entry) => {
      const { clip, ...meta } = entry;
      const hash = hashOf(entry.id) ?? entry.clipHash;
      const base = {
        id: meta.id,
        name: meta.name,
        visible: meta.visible,
        origin: meta.origin,
        sourceVideoId: meta.sourceVideoId,
        assetId: meta.assetId,
        savedName: meta.savedName,
        savedHash: meta.savedHash,
        savedL3Hash: meta.savedL3Hash,
        dirty: meta.dirty,
      };
      return hash
        ? { ...base, clipHash: hash }
        : // 降级：没有指纹就老实内嵌，宁可大一点也不能丢内容
          { ...base, clipHash: "", clip: encodeClip(clip) };
    }),
  };
}

/** 引用版里「还没有正文」的库条目：id + hash */
export interface PendingRef {
  id: string;
  hash: string;
}

/**
 * 引用版 → 工程骨架 + 待补正文清单。
 *
 * ★ 返回的 `project.library[].clip` 是**占位空片段**，必须先调
 *   `resolveProjectClips()` 填进去才能交给编辑器；否则会出现「动作变空」。
 *   这样拆分是为了让调用方能用 `io/blobs.ts` 的 `ensureMany()` 一次性
 *   批量补拉（增量、并发去重），而不是在这里逐条串行请求。
 */
export function decodeProjectRefs(wire: WireProjectRefs): {
  project: Project;
  pending: PendingRef[];
} {
  const pending: PendingRef[] = [];
  const library = (wire.library ?? []).map((entry) => {
    if (entry.clip) {
      // 内嵌正文（降级路径）：直接可用
      const { clipHash: _h, clip, ...meta } = entry;
      void _h;
      return { ...meta, clipHash: entry.clipHash || undefined, clip: decodeClip(clip) };
    }
    if (entry.clipHash) pending.push({ id: entry.id, hash: entry.clipHash });
    const { clipHash, ...meta } = entry;
    return { ...meta, clipHash, clip: emptyClipPlaceholder() };
  });

  return {
    project: {
      ...(wire as unknown as Project),
      camera: (wire.camera ?? []).map(decodeCamera),
      library,
    },
    pending,
  };
}

/**
 * 占位空片段：只有完整结构、没有关键帧（随后被 `resolveProjectClips` 替换）。
 *
 * ★ 必须用 `emptyClip()` 而不是手写半个对象：
 *   补拉失败时占位片段会**留着**，缺 `ikTracks` / `light` 等字段
 *   会在渲染阶段抛 `undefined.map`，把整个编辑器打挂。
 */
function emptyClipPlaceholder(): Clip {
  return emptyClip();
}

/**
 * 把待补正文填进工程（返回**新**工程；引用相同的条目保持引用不变）。
 *
 * @param project  decodeProjectRefs 产出的骨架
 * @param resolved hash → Clip（来自 `ensureMany`）
 */
export function resolveProjectClips(project: Project, resolved: Map<string, Clip>): Project {
  let changed = false;
  const library = project.library.map((entry) => {
    if (!entry.clipHash) return entry;
    const clip = resolved.get(entry.clipHash);
    if (!clip || clip === entry.clip) return entry;
    changed = true;
    return { ...entry, clip };
  });
  return changed ? { ...project, library } : project;
}

/** 收集引用版里所有 clipHash（保存前的差集推送 / 恢复时的批量补拉都用它） */
export function collectProjectHashes(project: WireProjectRefs | Project): string[] {
  const out = new Set<string>();
  const library = (project as { library?: { clipHash?: string }[] }).library ?? [];
  for (const entry of library) {
    if (entry.clipHash) out.add(entry.clipHash);
  }
  return [...out];
}
