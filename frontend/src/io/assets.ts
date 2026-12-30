/**
 * 资源操作：上传 / 列出 / 导入（重建 File）。
 *
 * 概念边界（务必分清，这是本次改动的核心）
 * -------------------------------------
 *   上传 Upload    外部文件 → 系统存储（只对「外来的」文件需要）
 *   保存 Save      内存数据 → 系统存储（系统生成的 VMD，跳过上传）
 *   导入 Import    系统存储 → 当前工作区（片段库 / 引擎）
 *
 * 所以「导入」对 uploaded / generated 一视同仁 —— 都只是「把这条资源取出来用」。
 *
 * ★ 模型导入为什么要把 `webkitRelativePath` 补回去
 *   reze-engine 用 `file.webkitRelativePath || file.name` 建立文件索引，
 *   并按 PMX 里记录的相对路径解析贴图。用 fetch 重建 File 时，
 *   `new File()` 造出来的对象**没有** webkitRelativePath（它是只读原型属性），
 *   必须 `Object.defineProperty` 补上，否则贴图全部 404、模型一片白。
 */

import { blobToBase64, bytesToBase64, del, getBytes, getJson, patchJson, postJson, putJson } from "./api.ts";
import { contentDigest, modelFingerprint } from "./fingerprints.ts";

// ---------------------------------------------------------------- 类型

export type Origin = "uploaded" | "generated";

/**
 * 列表接口附带的 L1 分析摘要（后端 `asset_summaries` 的子集）。
 *
 * ★ 无索引行的资源没有这个对象（`analysis` 为 undefined/null）——
 *   展示时必须按「待分析」兼容缺失，不能假设它一定存在。
 */
export interface VmdAnalysisSummary {
  /** MOTION_INDEX_STATES 之一：pending/queued/extracting/analyzing/indexing/ready/partial/failed/unsupported/stale */
  status: string;
  revision: number;
  segment_count: number;
  /** 失败 / 部分完成的原因；悬停展示 */
  error: string | null;
  tags: string[] | null;
  category: string | null;
  /** 参考质量 0–100；`source === "program"` 时是程序估算值 */
  quality: number | null;
  /** text / vision / program；program = AI 不可用时的程序降级 */
  source: string | null;
  /** false = 用户已禁用该资源作为参考 */
  reference_enabled: boolean | null;
}

export interface ModelAsset {
  id: string;
  name: string;
  pmx_file: string;
  bone_count: number | null;
  morph_count: number | null;
  size_bytes: number;
  file_count: number;
  created_at: string;
  /** 服务端命中同指纹记录时为 true（没有重复写盘） */
  reused?: boolean;
}

export interface ModelFileEntry {
  rel_path: string;
  size: number;
}

export interface ModelFiles {
  id: string;
  name: string;
  pmx_file: string;
  files: ModelFileEntry[];
}

export interface VmdAsset {
  id: string;
  name: string;
  origin: Origin;
  size_bytes: number;
  frame_count: number | null;
  bone_count: number | null;
  morph_count: number | null;
  model_id: string | null;
  source_asset_id: string | null;
  created_at: string;
  /** 内容指纹（SHA-256 十六进制）；用于 L2↔L3 一致性比对 */
  sha256: string | null;
  /** 服务端命中同 sha256 记录时为 true（没有重复写盘） */
  reused?: boolean;
  /** L1 分析摘要；无索引行时缺失（展示为「待分析」） */
  analysis?: VmdAnalysisSummary | null;
}

// ---------------------------------------------------------------- 模型

/**
 * 计算一段字节的 SHA-256（十六进制小写）。
 *
 * ★ 只在安全上下文（https / localhost）才有 `crypto.subtle`；
 *   拿不到时返回 `undefined`，调用方应把它当作「不做查重」而非错误 ——
 *   上传本身必须照常工作。
 */
async function sha256Hex(data: ArrayBuffer): Promise<string | undefined> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return undefined;
  try {
    const digest = await subtle.digest("SHA-256", data);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    return undefined;
  }
}

/** 文件在文件夹输入里的相对路径（无则退回文件名）。 */
function relativePathOf(file: File): string {
  const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
  return rel && rel.length > 0 ? rel : file.name;
}

/** 上传 PMX 文件夹（保留相对目录结构）到系统存储。 */
export async function uploadModelFolder(
  files: readonly File[],
  meta?: { name?: string; boneCount?: number; morphCount?: number },
): Promise<ModelAsset> {
  const pmx = files.find((f) => f.name.toLowerCase().endsWith(".pmx"));
  if (!pmx) throw new Error("所选文件夹里没有 .pmx 文件");

  const entries = files.map(file => ({ file, path: relativePathOf(file) }));
  const query = new URLSearchParams(await modelFingerprint(relativePathOf(pmx), entries));
  const existing = await getJson<ModelAsset | null>(`/models/lookup?${query}`);
  if (existing) return existing;
  const payloadFiles = [];
  for (const { file, path } of entries) {
    payloadFiles.push({ rel_path: path, data_base64: await blobToBase64(file) });
  }

  return postJson<ModelAsset>("/models/upload", {
    name: meta?.name,
    pmx_file: relativePathOf(pmx),
    bone_count: meta?.boneCount,
    morph_count: meta?.morphCount,
    files: payloadFiles,
  });
}

export function listModels(): Promise<ModelAsset[]> {
  return getJson<ModelAsset[]>("/models");
}

export function getModelFiles(id: string): Promise<ModelFiles> {
  return getJson<ModelFiles>(`/models/${id}/files`);
}

export function deleteModel(id: string): Promise<{ ok: boolean }> {
  return del(`/models/${id}`);
}

/**
 * 从系统存储导入模型：拉取全部文件，重建带相对路径的 `File[]`。
 *
 * 产物可直接交给 `EngineHost.loadPmxFolder(files)` —— 引擎按相对路径
 * 使用贴图，所以这里必须还原目录结构（见文件头注释）。
 */
export async function fetchModelAsFiles(id: string): Promise<{ name: string; files: File[]; pmxFile: File }> {
  const manifest = await getModelFiles(id);
  const files: File[] = [];
  let pmxFile: File | null = null;

  for (const entry of manifest.files) {
    const bytes = await getBytes(`/models/${id}/raw?path=${encodeURIComponent(entry.rel_path)}`);
    const baseName = entry.rel_path.split("/").pop() ?? entry.rel_path;
    // ★ bytes 的 buffer 类型是 ArrayBufferLike，不能直接当 BlobPart；
    //   先 copy 到独立的 ArrayBuffer
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const file = new File([copy.buffer], baseName);
    // ★ 只读原型属性，只能这样补；不补则引擎找不到贴图
    Object.defineProperty(file, "webkitRelativePath", {
      value: entry.rel_path,
      writable: false,
      configurable: true,
      enumerable: true,
    });
    files.push(file);
    if (entry.rel_path === manifest.pmx_file) pmxFile = file;
  }

  if (!pmxFile) {
    pmxFile = files.find((f) => f.name.toLowerCase().endsWith(".pmx")) ?? null;
  }
  if (!pmxFile) throw new Error("模型目录里找不到 PMX 文件");
  return { name: manifest.name, files, pmxFile };
}

// ---------------------------------------------------------------- VMD

/** 上传外来 VMD（origin=uploaded）。 */
export async function uploadVmd(
  name: string,
  bytes: Uint8Array | ArrayBuffer,
  opts?: { modelId?: string; dataBase64?: string },
): Promise<VmdAsset> {
  const sha256 = contentDigest(bytes);
  const existing = await getJson<VmdAsset | null>(`/vmd/lookup?sha256=${sha256}`);
  if (existing) return existing;
  const data_base64 = opts?.dataBase64 ?? bytesToBase64(bytes);
  return postJson<VmdAsset>("/vmd/upload", { name, data_base64, model_id: opts?.modelId, sha256 });
}

/** Uint8Array / ArrayBuffer → 精确的 ArrayBuffer（避开共享池边界） */
function toArrayBuffer(bytes: Uint8Array | ArrayBuffer): ArrayBuffer {
  if (bytes instanceof ArrayBuffer) return bytes;
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/** 保存系统生成的 VMD（origin=generated），跳过上传。 */
export async function saveVmd(payload: {
  name: string;
  bytes: Uint8Array | ArrayBuffer;
  frameCount?: number;
  boneCount?: number;
  morphCount?: number;
  modelId?: string;
  sourceAssetId?: string;
  /**
   * 强制新建，跳过「内容相同就复用已有记录」的查重。
   *
   * ★ 「改名 -> 存盘 = 另存为新文件」时必须传 true：
   *   改名后内容可能一字未改，走查重会复用旧记录（连名字都是旧的），
   *   用户新起的名字就静默丢了。
   */
  forceNew?: boolean;
}): Promise<VmdAsset> {
  // ★ 反复「保存到系统」同一份未改动的动作时，服务端据 sha256 直接复用
  const sha256 = await sha256Hex(toArrayBuffer(payload.bytes));
  return postJson<VmdAsset>("/vmd/save", {
    name: payload.name,
    data_base64: bytesToBase64(payload.bytes),
    frame_count: payload.frameCount,
    bone_count: payload.boneCount,
    morph_count: payload.morphCount,
    model_id: payload.modelId,
    source_asset_id: payload.sourceAssetId,
    sha256,
    force_new: payload.forceNew ?? false,
  });
}

/**
 * **只改硬盘上这份 VMD 的名字**，不读写文件字节。
 *
 * ★ 为什么不能复用 `overwriteVmd`
 *   overwrite 会把传进去的字节重写原文件 —— 那是「内容更新」。
 *   改名只是元数据变化：文件身份（id / path）、内容、哈希都不该动。
 *   走 PATCH，服务端只更新 name 一列。
 */
export function renameVmd(assetId: string, name: string): Promise<VmdAsset> {
  return patchJson<VmdAsset>(`/vmd/${assetId}`, { name });
}


/** 把动作库条目的最新内容**原地覆盖**到它对应的系统存储文件（身份不变）。 */
export async function overwriteVmd(payload: {
  assetId: string;
  name: string;
  bytes: Uint8Array | ArrayBuffer;
  frameCount?: number;
  boneCount?: number;
  morphCount?: number;
}): Promise<VmdAsset> {
  const sha256 = await sha256Hex(toArrayBuffer(payload.bytes));
  return putJson<VmdAsset>(`/vmd/${payload.assetId}`, {
    name: payload.name,
    data_base64: bytesToBase64(payload.bytes),
    frame_count: payload.frameCount,
    bone_count: payload.boneCount,
    morph_count: payload.morphCount,
    sha256,
  });
}

/**
 * 按**文件名**从系统存储取一份 VMD 的字节。
 *
 * ★ 为什么需要它
 *   菜单「导入 / 打开 VMD」按资源名工作（旧行为），但动作库需要把
 *   「这份动作来自硬盘哪个文件」记下来。这里在按名导入后回查一次 id，
 *   把关联补上；查不到就当作未存盘。
 */
export async function fetchVmdAsFiles(
  name: string,
): Promise<{ asset: VmdAsset; bytes: Uint8Array } | null> {
  const list = await listVmd();
  const hit = list.find((v) => v.name === name);
  if (!hit) return null;
  const bytes = await fetchVmdBytes(hit.id);
  return { asset: hit, bytes };
}

export function listVmd(origin?: Origin): Promise<VmdAsset[]> {
  return getJson<VmdAsset[]>(origin ? `/vmd?origin=${origin}` : "/vmd");
}

// ---------------------------------------------------------------- L3 索引表
//
// 「动作库（L2）↔ 存盘（L3）」一致性判定需要一张映射表：
//   assetId → { name, sha256 }
// 启动恢复 / 存盘成功 / 删除 VMD 后刷新，配合条目的 `savedHash` 判断是否「未存盘」。

export interface VmdIndexEntry {
  name: string;
  sha256: string | null;
}

let vmdIndex: Map<string, VmdIndexEntry> = new Map();

/**
 * 拉取 L3 文件清单，重建索引表。
 *
 * 失败（后端不可用）时**保留旧表**（不清空）—— 清空会让所有条目瞬间变「未存盘」，
 * 比暂时用旧表更糟。
 */
export async function refreshVmdIndex(): Promise<Map<string, VmdIndexEntry>> {
  try {
    const list = await listVmd();
    const next = new Map<string, VmdIndexEntry>();
    for (const a of list) next.set(a.id, { name: a.name, sha256: a.sha256 ?? null });
    vmdIndex = next;
  } catch {
    /* 保留旧表 */
  }
  return vmdIndex;
}

/** 同步读当前索引表（未加载时为空表）。 */
export function getVmdIndex(): ReadonlyMap<string, VmdIndexEntry> {
  return vmdIndex;
}

export function deleteVmd(id: string): Promise<{ ok: boolean }> {
  return del(`/vmd/${id}`);
}

/** 下载 VMD 字节（导入片段库时用）。 */
export function fetchVmdBytes(id: string): Promise<Uint8Array> {
  return getBytes(`/vmd/${id}/raw`);
}

// ---------------------------------------------------------------- 动作库（L2）
//
// 与 L3 存盘（/vmd/*）分开：动作库是本机编辑缓存，每条内容整体存一份 VMD 文件
// + 一行 library_assets 索引。前端改完一条动作，就把该动作的**全量字节**整体替换。
//
//   GET    /library                   列表（只有元数据，启动时拉进缓存）
//   GET    /library/{id}/raw          取某条动作字节
//   GET    /library/blob/{sha256}     按内容指纹取某一版历史字节（撤销用）
//   POST   /library                   新建（从 L3 导入 / AI / 动捕）
//   PUT    /library/{id}              整份替换该动作（id 不变）
//   DELETE /library/{id}              删除
//
//   POST   /library/blob              按正文 SHA-256 上传工程及历史的 Clip JSON
//   库文件的 VMD 字节和工程 JSON 分别计算摘要。读取时仍支持旧 VMD 引用。

export type LibraryOrigin = "imported" | "ai" | "mocap";

export interface LibraryAsset {
  id: string;
  name: string;
  origin: LibraryOrigin;
  size_bytes: number;
  sha256: string | null;
  frame_count: number | null;
  bone_count: number | null;
  morph_count: number | null;
  /** 来源存盘行（从 L3 导入时记；AI / 动捕生成为空） */
  l3_asset_id: string | null;
  created_at: string;
  updated_at: string;
}

/** 列出全部动作库条目（元数据）。启动时一次性拉进前端缓存。 */
export function listLibrary(): Promise<LibraryAsset[]> {
  return getJson<LibraryAsset[]>("/library");
}

/** 取某条动作库动作的 VMD 字节。 */
export function fetchLibraryBytes(id: string): Promise<Uint8Array> {
  return getBytes(`/library/${id}/raw`);
}

/** 新建动作库条目（整份字节）。 */
export async function createLibrary(payload: {
  id?: string;
  name: string;
  origin?: LibraryOrigin;
  bytes: Uint8Array | ArrayBuffer;
  l3AssetId?: string;
}): Promise<LibraryAsset> {
  const sha256 = await sha256Hex(toArrayBuffer(payload.bytes));
  return postJson<LibraryAsset>("/library", {
    id: payload.id,
    name: payload.name,
    origin: payload.origin ?? "imported",
    data_base64: bytesToBase64(payload.bytes),
    l3_asset_id: payload.l3AssetId,
    sha256,
  });
}

/**
 * **整份替换**某条动作库动作（id 不变）。
 *
 * ★ 前端改完一条动作就调它：把该动作的全量 VMD 字节发过去，服务端覆盖文件 + 更新行。
 */
export async function putLibrary(
  id: string,
  payload: { bytes: Uint8Array | ArrayBuffer; name?: string },
): Promise<LibraryAsset> {
  const sha256 = await sha256Hex(toArrayBuffer(payload.bytes));
  return putJson<LibraryAsset>(`/library/${encodeURIComponent(id)}`, {
    name: payload.name,
    data_base64: bytesToBase64(payload.bytes),
    sha256,
  });
}

/**
 * 按内容指纹取回某一版历史动作字节（撤销用）。
 *
 * `sha256` 形如 64 位十六进制；相同内容在各步历史里重复出现也只存一份。
 */
export function fetchBlobBytes(sha256: string): Promise<Uint8Array> {
  return getBytes(`/library/blob/${encodeURIComponent(sha256)}`);
}

/**
 * 只改动作库条目的名字，**不碰文件字节**。
 *
 * ★ 为什么不能拿 `putLibrary` 代替
 *   PUT 会用「前端手里的内容」重写库文件；改名时前端手里的 clip 未必是
 *   磁盘上那一版（例如只加载了可见区间、或解析重排过），一次改名就可能
 *   静默截断用户的文件。PATCH 只更新 `name` 一列。
 */
export function renameLibrary(id: string, name: string): Promise<LibraryAsset> {
  return patchJson<LibraryAsset>(`/library/${encodeURIComponent(id)}`, { name });
}

export function deleteLibrary(id: string): Promise<{ ok: boolean }> {
  return del(`/library/${encodeURIComponent(id)}`);
}

/**
 * 把一份历史版本正文按内容指纹存进后端 blob 区（幂等）。
 *
 * `io/blobs.ts` 的 `pushMissing` 在提交工作区引用前补齐缺失的 JSON 正文。
 * 服务端校验解码后的字节摘要，同一份正文只存一次。
 */
export function putBlob(sha256: string, bytes: Uint8Array | ArrayBuffer): Promise<{
  ok: boolean;
  sha256: string;
  existed: boolean;
}> {
  return postJson("/library/blob", { sha256, data_base64: bytesToBase64(bytes) });
}
