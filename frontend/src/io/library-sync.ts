/**
 * 动作库（L2）→ 后端 的写回同步。
 *
 * 需求
 * ----
 *   「当用户操作动作库 VMD 时，把动作 id + 全量 VMD 数据发送到后端，直接替换后端 vmd 文件」。
 *
 * 语义
 * ----
 *   · 前端是**唯一编辑者**，所以「库的最新版」永远是前端手里的那份；
 *   · 一旦某条动作的内容变了（内容指纹变），就把它的**整份字节** `PUT /library/{id}`；
 *   · 服务端保存 VMD 文件。工程和撤销历史由工作区独立上传完整 JSON 正文。
 *   · 内容没变的条目**不发请求**（用指纹比对），所以自动保存不会每次都推全库。
 *
 * ★ 为什么用 PUT 而不是「先 POST 新建、再 PUT 覆盖」
 *   后端 `PUT /library/{id}` 与 `POST /library` 都是 UPSERT：id 不存在即新建。
 *   所以这里**一律 PUT**：既保持 id（历史引用 `{ id, clipHash }` 才对得上），
 *   又省掉「这条后端有没有」的往返查询。
 *
 * ★ 为什么按内容指纹而不是「脏标记」
 *   脏标记只能表达「动过没有」，无法表达「内容又改回来了」。
 *   指纹比对天然幂等：改了又改回原样时不会多推一次。
 *
 * ★ 与 `io/blobs.ts` 的分工
 *   本文件负责「库里的当前版本」落盘（写文件 + 顺手写 VMD 字节 blob）；
 *   `blobs.ts` 负责工程和历史的补推与补拉（clip JSON 正文，只碰 blob 区）。
 *   两者键空间不同（VMD 指纹 vs JSON 正文摘要），各自按「键 = 正文实算摘要」
 *   的口径落盘，互不冒充；历史引用恢复时 `blobs.ts` 按格式区分两种正文。
 */

import type { Project } from "../doc/project.ts";
import { checkVmdNames, VmdNameError } from "./export-vmd.ts";
import { deleteLibrary, putLibrary, renameLibrary } from "./assets.ts";
import { writeVmd } from "./vmd.ts";
import { clipFingerprint } from "../lib/clip-hash.ts";

/** entryId → 上次成功同步到后端的**内容指纹** */
const synced = new Map<string, string>();

/** 清空全部同步状态（清空工作区 / 换工程时调用）。 */
export function resetLibrarySync(): void {
  synced.clear();
}

type LibraryEntry = Project["library"][number];

/**
 * 把一批 clip **整份替换**进后端动作库（内容没变的不发请求）。
 *
 * @returns 本次真正发出去的请求数（0 = 全部已是最新）
 */
export async function syncLibraryEntries(entries: Iterable<LibraryEntry>): Promise<number> {
  let changed = 0;
  const conflicts: string[] = [];
  for (const entry of entries) {
    // 不同原名可能生成相同的 VMD 字节，必须先检查再比对指纹。
    try {
      checkVmdNames(entry.clip);
    } catch (err) {
      if (!(err instanceof VmdNameError)) throw err;
      conflicts.push(`「${entry.name}」${err.message}`);
      continue;
    }
    // ★ 库文件比对用**独立的 VMD 指纹**（与 PUT 落盘字节同口径），不用 blobs.remember ——
    //   后者是 blob 正文（clip JSON）的 sha256，键空间不同，拿来比对永远不相等。
    const hash = await clipFingerprint(entry.clip);
    // 指纹不可用（非安全上下文）→ 无法判断，保守每次同步（保证不丢内容）
    if (hash && synced.get(entry.id) === hash) continue;

    const bytes = writeVmd(entry.clip, { tracks: "all", modelName: "" });
    // PUT 是 UPSERT：id 不存在则新建（见后端 upsert_library）。
    await putLibrary(entry.id, { bytes, name: entry.name });
    if (hash) synced.set(entry.id, hash);
    changed += 1;
  }
  if (conflicts.length) throw new VmdNameError(`以下片段未写入动作库 VMD。${conflicts.join("。")}`);
  return changed;
}

/**
 * 与上一次的工程做差集，只同步**新增 / 内容变化**的库条目。
 *
 * ★ 给自动保存 effect 用的入口：避免「每次自动保存都把整个库推一遍」。
 *   判据是 clip **引用**（Clip 不可变，引用变即内容变），零序列化成本。
 */
export async function syncProjectLibrary(project: Project, prev: Project | null): Promise<number> {
  const prevById = new Map((prev?.library ?? []).map((c) => [c.id, c] as const));
  const dirty = project.library.filter((c) => prevById.get(c.id)?.clip !== c.clip);
  if (dirty.length === 0) return 0;
  return syncLibraryEntries(dirty);
}

/** 从后端删除一条动作库条目（前端删除动作时调用）。后端 404 会被静默忽略。 */
export async function removeLibraryFromBackend(entryId: string): Promise<void> {
  synced.delete(entryId);
  try {
    await deleteLibrary(entryId);
  } catch {
    // 后端本就没有这条 / 后端不可用：本地已删，无需报错
  }
}

/**
 * 只改动作库条目的名字（用 PATCH，**不碰文件字节**）。
 *
 * ★ 与 `syncLibraryEntries`（PUT 整份替换）分开：
 *   改名时前端手里的 clip 未必等于磁盘上那版，用 PUT 会把磁盘文件按
 *   前端内容重写、可能截断。改名只走 `PATCH /library/{id}`。
 */
export async function renameLibraryInBackend(entryId: string, name: string): Promise<void> {
  try {
    await renameLibrary(entryId, name);
  } catch {
    // 后端不可用：本地名字已改，下次 PUT 会带上正确名字
  }
}
