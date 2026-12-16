/**
 * Clip 内容指纹（SHA-256）。
 *
 * 为什么需要它
 * -----------
 *   「动作库（L2）里的这份动作，和「存盘（L3）里对应的那份文件」是不是同一个内容？」
 *   —— 只有内容指纹能回答。用布尔 `dirty` 只能表达「编辑过没有」，
 *   无法发现「L3 那份被外部改过 / 被删掉了」这类漂移。
 *
 * 实现
 * ----
 *   `clipFingerprint` 对模型名为空的动作库 VMD 字节计算 SHA-256。
 *   工程正文使用 `io/blobs.ts` 的 JSON 摘要，能区分声明末帧和原始轨道名。
 *   手动导出可能补末键或使用别名，实际文件摘要由 `savedL3Hash` 记录。
 *
 * ★ 按 clip **引用**缓存
 *   `Clip` 在项目里是不可变的（所有编辑都产生新对象）。
 *   所以「引用相同 ⇒ 内容相同 ⇒ 指纹相同」，用 WeakMap 缓存即可，
 *   不需要每次渲染都重新序列化 + 哈希。
 *
 * ★ `crypto.subtle` 不可用（非安全上下文）
 *   返回空串。调用方据此降级为「只做存在性判断」（有 assetId 即视为已存盘），
 *   不能让「算不出指纹」把整份动作误判成未存盘。
 *
 * ★ **不写 modelName**（关键）
 *   这份指纹只描述 VMD 可表达的动作内容。
 *   若把 modelName 掺进来，同一份内容会随「模型加载 / 切换」产生不同指纹，
 *   于是刚导入、什么都没动就被判成「未存盘」。动作内容与 VMD 头里的模型名无关，
 *   这里固定写空串，从根上消除漂移。
 */

import type { Clip } from "../doc/types.ts";
import { writeVmd } from "../io/vmd.ts";

/** 引用 → 指纹（Promise，避免并发重复计算） */
const cache = new WeakMap<Clip, Promise<string>>();

/** 十六进制小写 */
function toHex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * 任意字节的 SHA-256 十六进制（小写）。
 *
 * `crypto.subtle` 不可用（非安全上下文）或计算失败时返回空串，
 * 调用方按「无法比对」降级 —— 与 `clipFingerprint` 的口径一致。
 * `io/blobs.ts` 也用它计算上传正文的摘要并校验下载内容。
 */
export async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return "";
  try {
    const digest = await subtle.digest("SHA-256", bytes);
    return toHex(digest);
  } catch {
    return "";
  }
}

/**
 * 计算一份 clip 的**内容指纹**（SHA-256 十六进制）。
 *
 * @param clip 要计算的片段
 * @returns 指纹；`crypto.subtle` 不可用时返回空串（调用方按「无法比对」降级）
 */
export function clipFingerprint(clip: Clip): Promise<string> {
  const cached = cache.get(clip);
  if (cached) return cached;

  const promise = (async (): Promise<string> => {
    try {
      // ★ 模型名固定空串：指纹只描述动作内容，不随模型加载/切换漂移
      const bytes = writeVmd(clip, { tracks: "all", modelName: "" });
      return await sha256Hex(bytes);
    } catch {
      // 序列化失败（极少见）→ 退化为「无法比对」
      return "";
    }
  })();

  cache.set(clip, promise);
  return promise;
}
