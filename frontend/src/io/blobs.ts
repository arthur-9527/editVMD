/**
 * 动作正文（VMD blob）的前端缓存 + 增量补拉 / 推送。
 *
 * 为什么需要它
 * -----------
 *   历史快照与工程现在只存 `{ id, clipHash }` **引用**，正文按 sha256 落在后端
 *   `storage/blobs/<sha256>.vmd`。于是任何「拿到某一步的历史」都要分两步：
 *     ① 先读骨架（几 KB 的引用）；
 *     ② 再按 hash 把缺的**正文**补回来。
 *
 *   第 ② 步必须**增量**：30 步里常常只有个位数个不同版本（多步共享同一版），
 *   而且刷新后大部分版本在内存里已经有了。全量重下既慢又浪费流量。
 *
 * 三个集合（务必分清）
 * ------------------
 *   `clips`  hash → 已解析的 Clip   **正文缓存**（前端唯一该长期持有的 VMD 数据）
 *   `known`  后端确有正文的 hash    用来算「推送差集」：已知的绝不重推
 *   `inflight` 正在下载的 hash → Promise  并发去重：同版本只发一次请求
 *
 * ★ 只缓存正文，不缓存历史截图之外的任何冗余
 *   历史步与工程本身都是引用（KB 级），由 `io/workspace.ts` 按需拼装；
 *   真正吃内存/带宽的只有这里的 VMD 正文，而且同内容只有一份。
 */

import type { Clip } from "../doc/types.ts";
import { clipFingerprint } from "../lib/clip-hash.ts";
import { fetchBlobBytes, putBlob } from "./assets.ts";
import { parseVmd, writeVmd } from "./vmd.ts";

/** hash → 已解析正文（前端正文缓存，同内容只存一份） */
const clips = new Map<string, Clip>();

/** 后端**确有**正文的 hash（推送差集用；下载成功 / 推送成功都会登记） */
const known = new Set<string>();

/** 正在下载的 hash → Promise（并发去重） */
const inflight = new Map<string, Promise<Clip | null>>();

/** clip 引用 → 其内容指纹（避免同一对象反复序列化 + 哈希） */
const hashOfClip = new WeakMap<Clip, string>();

/** 一次最多几个并发下载（本机后端够用，又不至于把浏览器连接池占满） */
const MAX_CONCURRENT = 4;

// ---------------------------------------------------------------- 指纹

/**
 * 取一份 clip 的内容指纹，并顺手把它登记进正文缓存。
 *
 * ★ 与后端 `PUT /library/{id}` 落盘的 sha256 口径**完全一致**：
 *   都来自 `writeVmd(clip, { tracks: "all", modelName: "" })` 的字节。
 *   若口径不一致，就会出现「前端算的 hash 后端没有」→ 每次保存都在重推。
 *
 * @returns 64 位十六进制；`crypto.subtle` 不可用（非安全上下文）时返回空串
 */
export async function remember(clip: Clip): Promise<string> {
  const cached = hashOfClip.get(clip);
  if (cached !== undefined) return cached;

  const hash = await clipFingerprint(clip);
  if (!hash) return ""; // 算不出指纹：调用方退回内嵌正文，不写缓存
  hashOfClip.set(clip, hash);
  if (!clips.has(hash)) clips.set(hash, clip);
  return hash;
}

/** 同步读已缓存的正文（未命中返回 undefined）。 */
export function peek(hash: string): Clip | undefined {
  return clips.get(hash);
}

/** 登记「后端已有这份正文」（`PUT /library` 的副产品、或恢复存档时已知）。 */
export function markPushed(hash: string): void {
  if (hash) known.add(hash);
}

/** 批量登记后端已有的正文 hash（恢复存档时用，避免立刻重推一遍）。 */
export function seedKnown(hashes: Iterable<string>): void {
  for (const hash of hashes) if (hash) known.add(hash);
}

/** 清空全部缓存（清空工作区 / 换工程时调用）。 */
export function resetBlobs(): void {
  clips.clear();
  known.clear();
  inflight.clear();
}

// ---------------------------------------------------------------- 拉

/** 抓一份正文并解析；失败（404 / 网络）返回 null，交给调用方保留占位。 */
async function fetchOne(hash: string): Promise<Clip | null> {
  try {
    const bytes = await fetchBlobBytes(hash);
    // ★ 精确切出独立 ArrayBuffer：Uint8Array 可能只是某块共享缓冲的视图，
    //   直接把 `.buffer` 交给 DataView 会读到别的数据。
    const buffer = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;
    const parsed = parseVmd(buffer);
    clips.set(hash, parsed.clip);
    known.add(hash);
    return parsed.clip;
  } catch (err) {
    // 后端没有这一版（被 GC / 从未推送）：只影响「回到那一版」，不影响当前工程
    console.warn(`[editVMD] 历史正文缺失 hash=${hash.slice(0, 8)}…`, err);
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
 * ★ 只推「后端还没有」的 hash：`known` 记录已确认存在的版本，
 *   所以连续保存时请求数趋近于 0。
 *   绝大多数版本本来就是 `PUT /library/{id}` 的副产品，走到这里的
 *   只是「刚导入 / 刚编辑、还没被库文件覆盖过」的中间版本。
 *
 * @returns 实际发出的推送数
 */
export async function pushMissing(
  items: Iterable<{ hash: string; clip: Clip }>,
): Promise<number> {
  let sent = 0;
  const seen = new Set<string>();

  for (const { hash, clip } of items) {
    if (!hash || seen.has(hash) || known.has(hash)) continue;
    seen.add(hash);
    try {
      const bytes = writeVmd(clip, { tracks: "all", modelName: "" });
      await putBlob(hash, bytes);
      known.add(hash);
      if (!clips.has(hash)) clips.set(hash, clip);
      sent += 1;
    } catch (err) {
      // 推送失败不阻塞保存：历史仍记下引用，撤销时按需再取
      console.warn(`[editVMD] 历史正文推送失败 hash=${hash.slice(0, 8)}…`, err);
    }
  }

  return sent;
}
