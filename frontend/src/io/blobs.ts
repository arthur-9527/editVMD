/**
 * 动作正文（Clip JSON blob）的前端缓存 + 增量补拉 / 推送。
 *
 * 为什么需要它
 * -----------
 *   历史快照与工程现在只存 `{ id, clipHash }` **引用**，正文按 sha256 落在后端
 *   `storage/blobs/<sha256>`。于是任何「拿到某一步的历史」都要分两步：
 *     ① 先读骨架（几 KB 的引用）；
 *     ② 再按 hash 把缺的**正文**补回来。
 *
 *   第 ② 步必须**增量**：30 步里常常只有个位数个不同版本（多步共享同一版），
 *   而且刷新后大部分版本在内存里已经有了。全量重下既慢又浪费流量。
 *
 * 正文格式：带版本标识的 clip JSON（不是 VMD 字节）
 * ----------------------------
 *   正文是 `{ v: 1, clip: WireClip }` JSON 文档（相机插值字节转数字数组，
 *   见 `io/serialize.ts`）。为什么不用 VMD 字节：
 *
 *   · VMD 是**有损**交换格式 —— 声明末帧（`frameCount`）、超 15 字节轨道名
 *     （截断后重名合并）和 `provenance` 都装不进 VMD；
 *   · 同一份 VMD、不同声明末帧的两个版本，按 VMD 口径会算出**同一个指纹**
 *     互相覆盖；JSON 正文自身参与哈希，天然区分；
 *   · 后端 `POST /library/blob` 要求声明 sha256 必须是正文**实算摘要**，
 *     `GET` 只认 64 位 hex 键 —— 「同指纹下另挂一份文件」没有空间，
 *     正文本身必须无损。
 *
 *   ★ 旧 blob（VMD 字节、键是旧 VMD 指纹 —— `PUT /library` 的副产品）：
 *     `fetchOne` 按首字节区分格式（`{` = 新 JSON，否则 VMD）走旧路径解析；
 *     有损是旧档的已知边界（声明末帧只能按末键读回）。
 *
 * 三个集合（务必分清）
 * ------------------
 *   `clips`  hash → 已解析的 Clip   **正文缓存**（前端唯一该长期持有的 VMD 数据）
 *   `known`  后端确有正文的 hash    用来算「推送差集」：已知的绝不重推
 *   `inflight` 正在下载的 hash → Promise  并发去重：同版本只发一次请求
 *
 * ★ 只缓存正文，不缓存历史截图之外的任何冗余
 *   历史步与工程本身都是引用（KB 级），由 `io/workspace.ts` 按需拼装；
 *   真正吃内存/带宽的只有这里的正文，而且同内容只有一份。
 */

import type { Clip } from "../doc/types.ts";
import { sha256Hex } from "../lib/clip-hash.ts";
import { fetchBlobBytes, putBlob } from "./assets.ts";
import { parseVmd } from "./vmd.ts";
import { decodeClip, encodeClip, type WireClip } from "./serialize.ts";

/** blob 正文版本标识：线格式变更时递增；fetchOne 拒绝解析不认识的版本 */
const BLOB_VERSION = 1;

/** blob 正文线格式：版本号 + 无损 clip（相机插值字节为数字数组） */
interface ClipBlob {
  v: number;
  clip: WireClip;
}

/** hash → 已解析正文（前端正文缓存，同内容只存一份） */
const clips = new Map<string, Clip>();

/** 后端**确有**正文的 hash（推送差集用；下载成功 / 推送成功都会登记） */
const known = new Set<string>();

/** 正在下载的 hash → Promise（并发去重） */
const inflight = new Map<string, Promise<Clip | null>>();

/** clip 引用 → 其 blob 正文 hash（避免同一对象反复序列化 + 哈希）；resetBlobs 时整体换新 */
let hashOfClip = new WeakMap<Clip, string>();

/** 一次最多几个并发下载（本机后端够用，又不至于把浏览器连接池占满） */
const MAX_CONCURRENT = 4;

// ---------------------------------------------------------------- 正文字节

/** Uint8Array → 独立 ArrayBuffer（精确边界，避开共享缓冲视图） */
function toBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/**
 * 把 clip 序列化成 blob 正文字节（`{ v, clip }` JSON）。
 *
 * ★ `remember` 的哈希与 `pushMissing` 的上传字节**必须同出这一个函数**：
 *   后端实算摘要核验（POST /library/blob），口径不一致会直接 400。
 */
function blobBytes(clip: Clip): Uint8Array {
  const body: ClipBlob = { v: BLOB_VERSION, clip: encodeClip(clip) };
  return new TextEncoder().encode(JSON.stringify(body));
}

// ---------------------------------------------------------------- 指纹

/**
 * 取一份 clip 的 blob 正文 hash，并顺手把它登记进正文缓存。
 *
 * ★ hash 就是**正文字节自身的 sha256**（不是旧 VMD 指纹）：
 *   后端要求「键 = 正文实算摘要」，正文是这份 JSON。
 *
 * @returns 64 位十六进制；`crypto.subtle` 不可用（非安全上下文）时返回空串，
 *          调用方据此退回内嵌正文，不写缓存
 */
export async function remember(clip: Clip): Promise<string> {
  const cached = hashOfClip.get(clip);
  if (cached !== undefined) return cached;

  let hash = "";
  try {
    hash = await sha256Hex(toBuffer(blobBytes(clip)));
  } catch {
    hash = ""; // 序列化失败（极少见）：调用方退回内嵌正文，不写缓存
  }
  if (!hash) return "";
  hashOfClip.set(clip, hash);
  if (!clips.has(hash)) clips.set(hash, clip);
  return hash;
}

/** 同步读已缓存的正文（未命中返回 undefined）。 */
export function peek(hash: string): Clip | undefined {
  return clips.get(hash);
}

/** 历史裁剪后，未引用的正文可能已被后端回收。再次使用时必须补传。 */
export function retainReferencedBlobs(referenced: ReadonlySet<string>): void {
  for (const hash of known) if (!referenced.has(hash)) known.delete(hash);
  for (const hash of clips.keys()) if (!referenced.has(hash)) clips.delete(hash);
}

/** 清空全部缓存（清空工作区 / 换工程时调用）。 */
export function resetBlobs(): void {
  clips.clear();
  known.clear();
  inflight.clear();
  hashOfClip = new WeakMap();
}

// ---------------------------------------------------------------- 拉

/**
 * 按格式区分并解析正文：首字节 `{` 是新版 clip JSON，否则是旧 VMD 字节。
 *
 * ★ 旧 blob（`PUT /library` 副产品，键是旧 VMD 指纹）走 VMD 路径：
 *   有损是旧档的已知边界（声明末帧只能按末键读回、provenance 丢失）。
 */
function decodeBlob(buffer: ArrayBuffer): Clip {
  const head = new Uint8Array(buffer, 0, Math.min(1, buffer.byteLength));
  if (head[0] !== 0x7b) return parseVmd(buffer).clip; // 0x7b = '{'

  const body = JSON.parse(new TextDecoder().decode(buffer)) as Partial<ClipBlob> | null;
  if (!body || body.v !== BLOB_VERSION || !body.clip) {
    throw new Error(`blob 正文版本不受支持：${String(body?.v)}`);
  }
  return decodeClip(body.clip);
}

/** 抓一份正文、核验摘要并解析；失败（404 / 摘要不符 / 损坏）返回 null，交给调用方保留占位。 */
async function fetchOne(hash: string): Promise<Clip | null> {
  try {
    const bytes = await fetchBlobBytes(hash);
    // ★ 精确切出独立 ArrayBuffer：Uint8Array 可能只是某块共享缓冲的视图，
    //   直接把 `.buffer` 交给 DataView 会读到别的数据。
    const buffer = toBuffer(bytes);
    // ★ 核验摘要：键与内容必须一致（后端 POST 已核验，GET 侧再核一道，
    //   防磁盘脏数据被当成正文）。crypto 不可用时无法核验，照常解析。
    const actual = await sha256Hex(buffer);
    if (actual && actual !== hash.toLowerCase()) {
      throw new Error(`blob 摘要不符：键=${hash.slice(0, 8)}… 内容=${actual.slice(0, 8)}…`);
    }
    const clip = decodeBlob(buffer);
    clips.set(hash, clip);
    known.add(hash);
    return clip;
  } catch (err) {
    // 后端没有这一版（被 GC / 从未推送）或数据损坏：只影响「回到那一版」，不影响当前工程
    console.warn(`[editVMD] 历史正文缺失或损坏 hash=${hash.slice(0, 8)}…`, err);
    return null;
  }
}

/** 带并发去重的下载入口。 */
function load(hash: string): Promise<Clip | null> {
  const running = inflight.get(hash);
  if (running) return running;
  const task = fetchOne(hash).finally(() => inflight.delete(hash));
  inflight.set(hash, task);
  return task;
}

/**
 * **增量**补拉一批正文：已有缓存的不发请求，缺的按 `MAX_CONCURRENT` 并发下载。
 *
 * ★ 这是「撤销 / 恢复时从后端取正文」的唯一入口：
 *   传进来的通常是「整份工程 + 全部历史步」的 hash 并集，函数内部自动
 *   与缓存做差集 —— 于是重复调用是幂等的，第二次几乎零请求。
 *
 * @returns hash → Clip（只含成功拿到的；缺失的 hash 不在结果里）
 */
export async function ensureMany(hashes: Iterable<string>): Promise<Map<string, Clip>> {
  const out = new Map<string, Clip>();
  const missing: string[] = [];

  for (const hash of new Set(hashes)) {
    if (!hash) continue;
    const hit = clips.get(hash);
    if (hit) {
      out.set(hash, hit);
      continue;
    }
    missing.push(hash);
  }

  if (missing.length === 0) return out;

  let cursor = 0;
  const workers = Array.from({ length: Math.min(MAX_CONCURRENT, missing.length) }, async () => {
    while (cursor < missing.length) {
      const hash = missing[cursor];
      cursor += 1;
      const clip = await load(hash);
      if (clip) out.set(hash, clip);
    }
  });
  await Promise.all(workers);
  return out;
}

// ---------------------------------------------------------------- 推

/**
 * **增量**推送一批正文到后端 blob 区（幂等）。
 *
 * ★ 只推「后端还没有」的（`known` 差集）；同一 hash 在 30 步历史里被引用多次
 *   也只推一份：`seen` 本轮去重、`known` 跨轮去重，历史快照里始终只有几字节的引用。
 *
 * ★ 上传字节与 `remember` 的哈希同出一源（`blobBytes`），后端实算摘要核验。
 *   **失败必须抛错**：历史引用随后就要写进工作区，静默吞掉失败会让
 *   「回到那一版」在日后必然落空，宁可让调用方知道并重试。
 *
 * @returns 实际发出过请求的条目数
 */
export async function pushMissing(
  items: Iterable<{ hash: string; clip: Clip }>,
): Promise<number> {
  let sent = 0;
  const seen = new Set<string>();

  for (const { hash, clip } of items) {
    if (!hash || seen.has(hash)) continue;
    seen.add(hash);
    if (known.has(hash)) continue;
    await putBlob(hash, blobBytes(clip));
    known.add(hash);
    if (!clips.has(hash)) clips.set(hash, clip);
    sent += 1;
  }

  return sent;
}