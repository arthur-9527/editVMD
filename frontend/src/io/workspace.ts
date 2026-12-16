/**
 * 工作区（断点继续）：把工程 + 播放头 + 撤销栈存到后端 Postgres。
 *
 * 与 `lib/draft.ts` 的分工
 * ----------------------
 *   draft.ts   IndexedDB，**离线兜底**：后端不可用时动作也不丢。
 *   本文件      Postgres，**权威**：换设备 / 换浏览器也能接着编。
 *
 *   启动时优先拉后端，没有才回落到 IndexedDB 草稿（见 App.tsx）。
 *
 * 撤销栈：**只存引用，正文走 blob**
 * ------------------------------
 *   需求：30 步。旧实现每一步都内嵌「整份关键帧 + 整份工程库」，
 *   30 步就是 30 × 几 MB，刷新还要全量下载。
 *
 *   现在一步只有 `{ kind, seq, label, snapshot: { activeClipId, clipHash, project } }`：
 *     · 库条目的正文换成 `clipHash`（blob 正文自身的 SHA-256）；
 *     · 正文（带版本标识的 clip JSON）按 hash 落在后端 `storage/blobs/`，多步共享一份；
 *     · 前端内存按 hash 缓存**已解析**的 Clip（见 `io/blobs.ts`）。
 *
 *   于是「30 步」里同一版本被反复引用时只占一份空间，
 *   撤销时也只需要补拉「本地没有的那几个 hash」—— 这就是增量。
 *
 * 增量上传
 * -------
 *   `saveWorkspace` 会记住「上次已发给服务端的每一步」，本次只发**变化了的那几段**，
 *   并用 `replace_from` 让服务端砍掉尾部重写：
 *     · 只有最后 1 步变了 → 只发 1 步；
 *     · 撤销后 future 变短   → `replace_from = 新长度`，服务端删掉多余行。
 *
 *   ★ 满 30 步后的「滑动窗口」会整段重发
 *     前端 past 用 `slice(-30)`（见 studio-store `pushPast`）：一旦到 30 步，
 *     每新增一步都会丢掉最旧一步、其余整体左移，于是所有 `(kind, seq)` 都变，
 *     diff 命中 `firstDiff=0` → 整段重发。这是**位置寻址**（后端按 kind+seq 存）的
 *     固有代价，无法回避——但此时发的是「引用」（每条几百字节），
 *     整段也就几十 KB，仍远优于旧实现「一步内嵌几 MB」。
 *
 *   ★ 后端 `_upsert_history` 有一条兜底规则：**没出现在 `replace_from` 里的 kind**，
 *     会删掉「库里有、本次没带」的行。所以只要任一 kind 有变化，
 *     另一个 kind 也必须进 `replace_from`（起始=其新长度，删空无事），
 *     否则增量发送会把没变的那一栈误删。
 */

import { del, getJson, postJson, putJson } from "./api.ts";
import type { Clip, ModelRef, Selection } from "../doc/types.ts";
import type { Project } from "../doc/project.ts";
import {
  decodeClip,
  encodeClip,
  decodeProject,
  encodeProjectRefs,
  decodeProjectRefs,
  resolveProjectClips,
  type WireClip,
  type WireProject,
  type WireProjectRefs,
} from "./serialize.ts";
import { ensureMany, pushMissing, remember, resetBlobs, retainReferencedBlobs } from "./blobs.ts";

/** 一步历史的「引用版」快照：正文不在线上，只有 hash */
export interface WireHistorySnapshotRef {
  /** 该步正在编辑的库片段 id（null = 空目标） */
  activeClipId: string | null;
  /** 当前编辑那份 clip 的内容指纹 */
  clipHash: string;
  /** 无摘要且编辑片段不在库中时，保留该步的独立正文。 */
  inlineClip?: WireClip;
  /** 工程（库条目只带 clipHash；无指纹时退回内嵌 clip） */
  project: WireProjectRefs;
  /** 兼容旧存档：模型引用已挂在 project 上，这里只在极旧存档出现 */
  model?: ModelRef | null;
}

/** 服务端返回的一条历史快照（引用版）。 */
export interface WireHistoryStepRef {
  kind: "past" | "future";
  seq: number;
  label: string;
  snapshot: WireHistorySnapshotRef;
}

/** 旧版（内嵌正文）历史步 —— 只用于读旧存档，兼容一次后即被引用版取代。 */
interface LegacyWireHistoryStep {
  kind: "past" | "future";
  seq: number;
  label: string;
  snapshot: { clip: WireClip; project: WireProject; model?: ModelRef | null };
}

type WireHistoryStep = WireHistoryStepRef | LegacyWireHistoryStep;

export interface WireWorkspace {
  data: WireProject | WireProjectRefs;
  active_clip_id: string | null;
  current_frame: number;
  selection: Record<string, unknown>;
  camera_selected: boolean;
  timeline_mode: "keys" | "arrange";
  revision: number;
  updated_at: string;
  history: WireHistoryStep[];
}

/** 一步已还原的撤销记录（正文已从 blob 取回） */
export interface LoadedHistoryStep {
  clip: Clip;
  project: Project;
  label: string;
}

export interface LoadedWorkspace {
  project: Project;
  activeClipId: string | null;
  currentFrame: number;
  selection: Selection;
  cameraSelected: boolean;
  timelineMode: "keys" | "arrange";
  revision: number;
  updatedAt: string;
  past: LoadedHistoryStep[];
  future: LoadedHistoryStep[];
}

// ---------------------------------------------------------------- 读

function isRefStep(step: WireHistoryStep): step is WireHistoryStepRef {
  const snap = step.snapshot as WireHistorySnapshotRef & { clip?: unknown };
  return typeof snap.clipHash === "string" && snap.clip === undefined;
}

/** 引用版工程（没有内嵌 clip、只有 clipHash）判定 */
function isRefProject(data: WireWorkspace["data"]): data is WireProjectRefs {
  const library = (data as { library?: { clip?: unknown; clipHash?: unknown }[] }).library ?? [];
  return library.some((e) => e.clip === undefined && typeof e.clipHash === "string");
}

/**
 * 取工作区；后端没有存档时返回 null。
 *
 * ★ 正文补拉是**一次批量差集**：先把所有历史步 + 当前工程的 `clipHash`
 *   收成一个集合，交给 `ensureMany()` 只下载本地缺的（并发去重）。
 */
export async function loadWorkspace(): Promise<LoadedWorkspace | null> {
  const raw = await getJson<WireWorkspace | null>("/workspace");
  if (!raw) return null;

  const steps = raw.history ?? [];

  const hashes = workspaceRefs(raw);
  retainReferencedBlobs(hashes);

  // ② 批量增量补拉正文
  let resolved = new Map<string, Clip>();
  try {
    resolved = await ensureMany(hashes);
  } catch (err) {
    console.warn("[editVMD] 历史正文补拉失败（部分版本将不可撤销）：", err);
  }

  // 当前工程不能带着占位空片段进入编辑器，否则自动保存会覆盖原引用。
  if (isRefProject(raw.data) && hasMissingBody(raw.data, resolved)) {
    throw new WorkspaceBodyError("当前工程的片段正文缺失或损坏，已暂停远端自动保存，请检查服务后刷新重试");
  }
  const project = isRefProject(raw.data)
    ? resolveProjectClips(decodeProjectRefs(raw.data).project, resolved)
    : decodeProject(raw.data as WireProject);

  // ④ 还原历史步
  const decodeSteps = (kind: "past" | "future"): LoadedHistoryStep[] =>
    steps
      .filter((h) => h.kind === kind)
      .sort((a, b) => a.seq - b.seq)
      .flatMap((h) => {
        if (isRefStep(h)) {
          // 即使活动片段可读，其他库条目缺失时也不能恢复这一步。
          if (hasMissingBody(h.snapshot.project, resolved)) return [];
          const stepProject = resolveProjectClips(
            decodeProjectRefs(h.snapshot.project).project,
            resolved,
          );
          const clip = h.snapshot.clipHash
            ? resolved.get(h.snapshot.clipHash)
            : h.snapshot.inlineClip
              ? decodeClip(h.snapshot.inlineClip)
              : stepProject.library.find((c) => c.id === h.snapshot.activeClipId)?.clip;
          if (!clip) return [];
          return [{ clip, project: stepProject, label: h.label }];
        }
        const legacyProject = decodeProject(h.snapshot.project);
        if (legacyProject.model === undefined) legacyProject.model = h.snapshot.model ?? null;
        return [{ clip: decodeClip(h.snapshot.clip), project: legacyProject, label: h.label }];
      });

  // ⑤ 记录「服务端当前已有什么」，供下次增量比对
  resetHistoryDelta();
  for (const step of steps) {
    lastSent.set(deltaKey(step.kind, step.seq), JSON.stringify(step.snapshot));
  }

  return {
    project,
    activeClipId: raw.active_clip_id,
    currentFrame: raw.current_frame,
    selection: (raw.selection as unknown as Selection) ?? { kind: "none" },
    cameraSelected: raw.camera_selected,
    timelineMode: raw.timeline_mode,
    revision: raw.revision,
    updatedAt: raw.updated_at,
    past: decodeSteps("past"),
    future: decodeSteps("future"),
  };
}

export class WorkspaceBodyError extends Error {}

function hasMissingBody(project: WireProjectRefs, resolved: Map<string, Clip>): boolean {
  return project.library.some(entry => !entry.clip && (!entry.clipHash || !resolved.has(entry.clipHash)));
}

/** GET 和 PUT 都返回完整的历史栈，包含本次增量未发送的步骤。 */
function workspaceRefs(raw: WireWorkspace): Set<string> {
  const hashes = new Set(isRefProject(raw.data) ? collectRefs(raw.data) : []);
  for (const step of raw.history ?? []) {
    if (!isRefStep(step)) continue;
    if (step.snapshot.clipHash) hashes.add(step.snapshot.clipHash);
    for (const hash of collectRefs(step.snapshot.project)) hashes.add(hash);
  }
  return hashes;
}

function collectRefs(project: WireProjectRefs | undefined): string[] {
  const out: string[] = [];
  for (const entry of project?.library ?? []) {
    const hash = (entry as { clipHash?: string }).clipHash;
    if (hash) out.push(hash);
  }
  return out;
}

// ---------------------------------------------------------------- 写

let revisionCounter = 0;

/**
 * ★ 刷新后必须从服务端已有的 revision 接着数（否则刷新后的保存会被服务端丢弃）。
 */
export function seedRevision(revision: number): void {
  revisionCounter = Math.max(revisionCounter, Math.max(0, Math.round(revision)));
}

function nextRevision(): number {
  revisionCounter += 1;
  return revisionCounter;
}

/** 「上次已同步给服务端的每一步」：`kind:seq` → 快照 JSON（只用于算差集）。 */
const lastSent = new Map<string, string>();
const deltaKey = (kind: string, seq: number) => `${kind}:${seq}`;

/** 清空差集记录（恢复存档 / 清空工作区后调用，强制下次全量对齐） */
export function resetHistoryDelta(): void {
  lastSent.clear();
}

interface StepInput {
  clip: Clip;
  project: Project;
  label: string;
}

/**
 * 把内部步数组编译成线上的引用版，并登记正文。
 *
 * ★ 每一步的工程库条目**必须用它自己那份 clip** 算指纹 ——
 *   历史步里的库内容常常与「当前工程」不同（那正是撤销要回去的状态）。
 *   若复用当前工程的 hash 映射，历史步会指向错误的正文。
 */
async function buildSteps(
  kind: "past" | "future",
  steps: readonly StepInput[],
  pendingPush: { hash: string; clip: Clip }[],
): Promise<WireHistoryStepRef[]> {
  return Promise.all(
    steps.map(async (step, seq) => {
      const ownHashes = new Map<string, string>();
      await Promise.all(
        step.project.library.map(async (entry) => {
          const hash = await remember(entry.clip);
          if (hash) {
            ownHashes.set(entry.id, hash);
            pendingPush.push({ hash, clip: entry.clip });
          }
        }),
      );
      const clipHash = await remember(step.clip);
      if (clipHash) pendingPush.push({ hash: clipHash, clip: step.clip });
      const activeClipId = step.project.library.find((c) => c.clip === step.clip)?.id ?? null;
      return {
        kind,
        seq,
        label: step.label,
        snapshot: {
          activeClipId,
          clipHash,
          ...(!clipHash && activeClipId === null ? { inlineClip: encodeClip(step.clip) } : {}),
          // ★ 算不出指纹时给空串（而不是 undefined）：encodeProjectRefs 会退回
          //   内嵌正文，不会拿条目上的旧 clipHash 当引用发出去（无 crypto 降级路径）
          project: encodeProjectRefs(step.project, (id) => ownHashes.get(id) ?? ""),
        } satisfies WireHistorySnapshotRef,
      };
    }),
  );
}

// 串行执行正文上传、历史差分和提交，避免另一轮保存回收尚未提交的正文。
let pendingWrite = Promise.resolve();
function enqueueWrite<T>(write: () => Promise<T>): Promise<T> {
  const result = pendingWrite.then(write);
  pendingWrite = result.then(() => {}, () => {});
  return result;
}

interface WorkspaceInput {
  project: Project;
  activeClipId: string | null;
  currentFrame: number;
  selection: Selection;
  cameraSelected: boolean;
  timelineMode: "keys" | "arrange";
  past: readonly StepInput[];
  future: readonly StepInput[];
}

export function saveWorkspace(payload: WorkspaceInput): Promise<WireWorkspace> {
  return enqueueWrite(() => writeWorkspace(payload));
}

async function writeWorkspace(payload: WorkspaceInput): Promise<WireWorkspace> {
  const project = payload.project;

  // ① 工程库条目指纹
  const projectHashes = new Map<string, string>();
  const pendingPush: { hash: string; clip: Clip }[] = [];
  await Promise.all(
    project.library.map(async (entry) => {
      const hash = await remember(entry.clip);
      if (hash) {
        projectHashes.set(entry.id, hash);
        pendingPush.push({ hash, clip: entry.clip });
      }
    }),
  );

  const pastSteps = await buildSteps("past", payload.past, pendingPush);
  const futureSteps = await buildSteps("future", payload.future, pendingPush);

  // ② 差集补齐正文（幂等）
  await pushMissing(pendingPush);

  // ③ 算增量
  const { steps: delta, replace_from } = diffSteps([...pastSteps, ...futureSteps]);

  // ★ 同上：缺指纹的条目给空串 → encodeProjectRefs 内嵌正文（无 crypto 降级）
  const data = encodeProjectRefs(project, (id) => projectHashes.get(id) ?? "");

  const revision = nextRevision();
  const result = await putJson<WireWorkspace>("/workspace", {
    data,
    active_clip_id: payload.activeClipId,
    current_frame: Math.max(0, Math.round(payload.currentFrame)),
    selection: payload.selection as unknown as Record<string, unknown>,
    camera_selected: payload.cameraSelected,
    timeline_mode: payload.timelineMode,
    revision,
    history: delta,
    replace_from,
  });

  retainReferencedBlobs(workspaceRefs(result));
  if (result.revision !== revision) {
    throw new Error("远端工作区版本已变化，本次保存未生效，请刷新后重试");
  }
  commitDelta(delta, replace_from);
  return result;
}

/** 增量追加历史（不重发工程本体）。没有变化时不发请求。 */
export function appendHistory(payload: Pick<WorkspaceInput, "project" | "past" | "future">) {
  return enqueueWrite(() => writeHistory(payload));
}

async function writeHistory(payload: Pick<WorkspaceInput, "project" | "past" | "future">) {
  const pendingPush: { hash: string; clip: Clip }[] = [];
  const pastSteps = await buildSteps("past", payload.past, pendingPush);
  const futureSteps = await buildSteps("future", payload.future, pendingPush);
  await pushMissing(pendingPush);

  const { steps, replace_from } = diffSteps([...pastSteps, ...futureSteps]);
  if (steps.length === 0 && Object.keys(replace_from).length === 0) return null;

  const res = await postJson<{ trimmed: unknown[]; count?: number }>("/workspace/history", {
    steps,
    replace_from,
  });
  commitDelta(steps, replace_from);
  // 独立历史接口不返回工作区。仅保留本次历史仍引用的正文，其余下次可幂等补传。
  retainReferencedBlobs(new Set(pendingPush.map(item => item.hash)));
  return res;
}

/** 把本次增量写回 `lastSent` 基线（旧的超出部分先删，再写入新发的）。 */
function commitDelta(steps: WireHistoryStepRef[], replace_from: Record<string, number>): void {
  for (const [kind, start] of Object.entries(replace_from)) {
    for (const key of [...lastSent.keys()]) {
      const [k, s] = key.split(":");
      if (k === kind && Number(s) >= start) lastSent.delete(key);
    }
  }
  for (const step of steps) {
    lastSent.set(deltaKey(step.kind, step.seq), JSON.stringify(step.snapshot));
  }
}

/**
 * 与上次已发送的快照比对，算出**最小增量**。
 *
 * ★ 后端 `_upsert_history` 会删除「没出现在 `replace_from` 里的 kind」中
 *   库里有、本次没带的行。所以只要有任一 kind 变化，另一个 kind 也要补一条
 *   `replace_from[kind]=其长度`（删除 seq>=长度 的行＝无事发生），
 *   否则未变的栈会被误删。
 */
function diffSteps(steps: WireHistoryStepRef[]): {
  steps: WireHistoryStepRef[];
  replace_from: Record<string, number>;
} {
  const kinds = ["past", "future"] as const;
  const lists: Record<string, WireHistoryStepRef[]> = { past: [], future: [] };
  for (const s of steps) lists[s.kind].push(s);
  for (const k of kinds) lists[k].sort((a, b) => a.seq - b.seq);

  const replace_from: Record<string, number> = {};
  const out: WireHistoryStepRef[] = [];
  let anyChange = false;

  for (const kind of kinds) {
    const list = lists[kind];
    const oldSeqs = [...lastSent.keys()]
      .filter((k) => k.startsWith(`${kind}:`))
      .map((k) => Number(k.split(":")[1] ?? 0));
    const oldLength = oldSeqs.length === 0 ? 0 : Math.max(...oldSeqs) + 1;

    let firstDiff = -1;
    for (let i = 0; i < list.length; i += 1) {
      const prev = lastSent.get(deltaKey(kind, i));
      if (prev === undefined || prev !== JSON.stringify(list[i]!.snapshot)) {
        firstDiff = i;
        break;
      }
    }

    if (firstDiff === -1 && list.length < oldLength) {
      replace_from[kind] = list.length; // 只是变短：删掉尾部多余行
      anyChange = true;
      continue;
    }
    if (firstDiff === -1) continue; // 该 kind 完全一致
    replace_from[kind] = firstDiff;
    out.push(...list.slice(firstDiff));
    anyChange = true;
  }

  // ★ 兜底：有变化时，未出现在 replace_from 的 kind 补 `replace_from=长度`，
  //   抵消后端的「未带即删」规则（删除 seq>=长度 无事）。
  if (anyChange) {
    for (const kind of kinds) {
      if (!(kind in replace_from)) replace_from[kind] = lists[kind].length;
    }
  }

  return { steps: out, replace_from };
}

/** 清除后端工作区与撤销栈。 */
export async function clearWorkspace(): Promise<{ ok: boolean }> {
  return enqueueWrite(async () => {
    const result = await del<{ ok: boolean }>("/workspace");
    resetHistoryDelta();
    resetBlobs();
    return result;
  });
}
