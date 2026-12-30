/**
 * 资源管理弹窗：导入系统资源，或下载已存盘的 VMD 原文件。
 *
 * ★ 这里是「上传 vs 导入」这条分界线在 UI 上的落点
 *   - 上传仅写入系统存储，导入模型或 VMD 需另行选择。视频供 AI 侧栏引用。
 *
 *   清单里的 VMD 分 uploaded（外来）与 generated（系统生成）两类，
 *   但**导入时一视同仁** —— 用户不需要在意它从哪来。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { deleteVideo, listVideos, uploadReferenceVideo, type VideoAsset } from "../../io/media.ts";
import { Box, Download, FolderUp, RefreshCw, Trash2, Upload, X } from "lucide-react";
import {
  deleteModel as deleteModelAsset,
  deleteVmd as deleteVmdAsset,
  fetchVmdBytes,
  listModels,
  listVmd,
  uploadModelFolder,
  uploadVmd,
  type ModelAsset,
  type VmdAnalysisSummary,
  type VmdAsset,
} from "../../io/assets.ts";
import { fmtBytes } from "../../io/api.ts";
import { cn } from "../cn.ts";

type Tab = "models" | "vmd" | "videos";
const stateLabels = { queued: "待动捕", converting: "转换中", ready: "已生成动作", failed: "动捕失败" };

/** L1 分析状态的中文展示（MOTION_INDEX_STATES 全覆盖；未知状态回退原文） */
const analysisStates: Record<string, { label: string; cls: string }> = {
  pending: { label: "待分析", cls: "bg-white/[0.08] text-dim" },
  queued: { label: "排队", cls: "bg-white/[0.08] text-dim" },
  extracting: { label: "提取中", cls: "bg-accent/15 text-accent" },
  analyzing: { label: "分析中", cls: "bg-accent/15 text-accent" },
  indexing: { label: "建索引中", cls: "bg-accent/15 text-accent" },
  ready: { label: "已分析", cls: "bg-ok/15 text-ok" },
  partial: { label: "已提取待 AI", cls: "bg-warn/15 text-warn" },
  failed: { label: "失败", cls: "bg-danger/15 text-danger" },
  unsupported: { label: "不支持", cls: "bg-white/[0.08] text-dim" },
  stale: { label: "已过期", cls: "bg-warn/15 text-warn" },
};
/** 在办状态（排队 / 运行中 / 过期待重排）：存在其一才轮询 VMD 列表 */
const ACTIVE_ANALYSIS = new Set(["pending", "queued", "extracting", "analyzing", "indexing", "stale"]);

/** 悬停提示：失败原因优先，其次分类 / 来源 / 禁用 / 标签 */
function analysisHint(a: VmdAnalysisSummary): string {
  const parts: string[] = [];
  if (a.error) parts.push(a.error);
  if (a.category) parts.push(`分类：${a.category}`);
  if (a.source) {
    parts.push(a.source === "program" ? "来源：程序估算"
      : a.source === "vision" ? "来源：AI 看图"
      : a.source === "text" ? "来源：AI 文本" : `来源：${a.source}`);
  }
  if (a.reference_enabled === false) parts.push("已禁用：不作为参考");
  if (a.tags?.length) parts.push(`标签：${a.tags.join("、")}`);
  return parts.join(" · ");
}

export interface AssetPickerProps {
  open: boolean;
  initialTab?: Tab;
  onClose: () => void;
  /** 导入：系统模型 → 引擎 */
  onImportModel: (id: string) => void;
  /** 导入：系统 VMD → 片段库。`name` 是资源名，用于片段的库条目命名 */
  onImportVmd: (id: string, name: string) => void;
  /**
   * 从系统删掉一份 VMD 之后的通知。
   *
   * ★ 删除是「删硬盘上的存盘文件」：动作库里可能还有条目挂着这个 assetId，
   *   回调让上层把那些条目解除硬盘关联（标记为「未存盘」），
   *   否则会留下悬空 assetId（点存盘会 404）。
   */
  onVmdDeleted?: (id: string) => void;
  /**
   * VMD 列表的用途：
   *   `open`  —— 换掉当前正在编辑的文档（菜单 → 导入 VMD）
   *   `library` —— 往动作库里再加一份（片段库面板的「导入」）
   * 只影响按钮文案与「当前」标记，数据来源相同：都只列系统已上传的 VMD。
   */
  vmdMode?: "open" | "library";
  /** `vmdMode === "open"` 时，当前文档对应的资源 id（用于打「当前」标记） */
  currentVmdAssetId?: string | null;
  /**
   * 场上当前已载入的模型资源 id。
   *
   * ★ 存储可以有多份 PMX，但**场上只能有一个模型**：
   *   这一条用于打「当前」标记，并禁用它的「载入」按钮（重复载入无意义）。
   */
  currentModelAssetId?: string | null;
  busy?: boolean;
}

export function AssetPicker({
  open,
  initialTab = "vmd",
  onClose,
  onImportModel,
  onImportVmd,
  onVmdDeleted,
  currentModelAssetId = null,
  vmdMode = "open",
  currentVmdAssetId = null,
  busy = false,
}: AssetPickerProps) {
  const [tab, setTab] = useState<Tab>(initialTab);
  const [videos, setVideos] = useState<VideoAsset[]>([]);
  const [pending, setPending] = useState(false);
  const [selected, setSelected] = useState("");
  const [notice, setNotice] = useState("");
  const modelInput = useRef<HTMLInputElement>(null);
  const motionInput = useRef<HTMLInputElement>(null);
  const videoInput = useRef<HTMLInputElement>(null);
  const selectedRow = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (open) {
      setTab(initialTab);
      setSelected("");
      setNotice("");
    }
  }, [open, initialTab]);
  const [models, setModels] = useState<ModelAsset[]>([]);
  const [vmd, setVmd] = useState<VmdAsset[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [m, v, clips] = await Promise.allSettled([listModels(), listVmd(), listVideos()]);
      if (m.status === "fulfilled") setModels(m.value);
      if (v.status === "fulfilled") setVmd(v.value);
      if (clips.status === "fulfilled") setVideos(clips.value);
      for (const result of [m, v, clips]) if (result.status === "rejected") throw result.reason;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) void refresh();
  }, [open, refresh]);

  useEffect(() => {
    if (!open || tab !== "videos" || pending || loading || !videos.some(v => v.status === "converting")) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      listVideos().then(rows => { if (!cancelled) setVideos(rows); })
        .catch(err => { if (!cancelled) setError(String(err)); });
    }, 3000);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [open, tab, videos, pending, loading]);

  // ★ 窗口可见性：后台标签页不轮询
  const [visible, setVisible] = useState(() => document.visibilityState === "visible");
  useEffect(() => {
    const onChange = () => setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  }, []);

  // ★ 仅在「窗口可见 且 有分析任务在办」时轮询 VMD 列表（3s 一轮）：
  //   串行定时防重叠；卸载 / 切 tab / 关弹窗时经 cancelled 丢弃在途过期响应；
  //   全部到达终态（ready/partial/failed/unsupported）后自动停止。只刷 VMD，不动模型 / 视频 / L2 / L3。
  useEffect(() => {
    if (!open || tab !== "vmd" || pending || loading || !visible) return;
    if (!vmd.some(a => a.analysis && ACTIVE_ANALYSIS.has(a.analysis.status))) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      listVmd().then(rows => { if (!cancelled) setVmd(rows); })
        .catch(err => { if (!cancelled) setError(String(err)); });
    }, 3000);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [open, tab, vmd, pending, loading, visible]);

  useEffect(() => {
    if (selected && !pending) selectedRow.current?.scrollIntoView({ block: "nearest" });
  }, [selected, pending, tab]);

  async function upload(kind: Tab, input: HTMLInputElement) {
    const files = Array.from(input.files ?? []);
    input.value = "";
    if (!files.length || pending) return;
    setPending(true);
    setError(null);
    setNotice("正在检查资源，未找到时将自动上传…");
    setTab(kind);
    try {
      const file = files[0];
      const asset = kind === "models" ? await uploadModelFolder(files)
        : kind === "videos" ? await uploadReferenceVideo(file)
        : await uploadVmd(file.name.replace(/\.vmd$/i, ""), await file.arrayBuffer());
      await refresh();
      setSelected(asset.id);
      setNotice(asset.reused ? `已选中已有资源「${asset.name}」，无需重复上传` : `已上传「${asset.name}」`);
    } catch (err) {
      setNotice("");
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(false);
    }
  }

  async function removeVideo(video: VideoAsset) {
    if (!window.confirm(`删除视频「${video.name}」？关联的动捕文件也会被删除，无法撤销。\n如需保留动作，请先在动作库中另存为 VMD。`)) return;
    setPending(true);
    setNotice("");
    setError(null);
    try {
      await deleteVideo(video.id);
      setVideos(prev => prev.filter(v => v.id !== video.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(false);
    }
  }

  const removeModel = useCallback(async (id: string) => {
    if (!window.confirm("确定从系统删除该模型及其所有文件？")) return;
    setNotice("");
    try {
      await deleteModelAsset(id);
      setModels((prev) => prev.filter((m) => m.id !== id));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  async function downloadVmd(asset: VmdAsset) {
    if (pending) return;
    setPending(true);
    setError(null);
    setNotice(`正在下载「${asset.name}」…`);
    try {
      // 按存盘资源 ID 读取原文件，不使用动作库中可能尚未存盘的修改。
      const bytes = await fetchVmdBytes(asset.id);
      const fileName = `${asset.name.trim().replace(/\.vmd$/i, "") || "motion"}.vmd`;
      const link = document.createElement("a");
      link.download = fileName;
      const url = URL.createObjectURL(new Blob([bytes.slice()], { type: "application/octet-stream" }));
      try {
        link.href = url;
        link.click();
      } finally {
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      setNotice(`已发起下载「${fileName}」`);
    } catch (err) {
      setNotice("");
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(false);
    }
  }

  const removeVmd = useCallback(
    async (id: string) => {
      if (!window.confirm("确定从系统删除这份 VMD 存盘文件？")) return;
      setNotice("");
      try {
        await deleteVmdAsset(id);
        setVmd((prev) => prev.filter((v) => v.id !== id));
        // ★ 通知上层：动作库里挂着这条 assetId 的条目要解除硬盘关联（变「未存盘」）
        onVmdDeleted?.(id);
        // ★ 重新拉一次列表：保证 tab 计数等所有派生显示都刷新
        void refresh();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [onVmdDeleted, refresh],
  );

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-black/55 p-6 backdrop-blur-sm"
      onClick={pending ? undefined : onClose}
    >
      <div
        className="flex max-h-[80vh] w-full max-w-[560px] flex-col overflow-hidden rounded-card border border-line-strong bg-surface shadow-[0_24px_64px_rgb(0_0_0/0.55)]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 头部 */}
        <div className="flex h-10 shrink-0 items-center gap-2 border-b border-line px-3">
          <Box size={13} className="text-accent" />
          <span className="text-[12.5px] font-semibold text-fg">资源管理</span>
          <button
            type="button"
            title="刷新"
            disabled={pending || loading}
            onClick={() => void refresh()}
            className="ml-auto grid size-6 place-items-center rounded text-faint transition-colors hover:bg-white/[0.07] hover:text-fg"
          >
            <RefreshCw size={12} className={loading ? "animate-spin" : undefined} />
          </button>
          <button
            type="button"
            title="关闭"
            disabled={pending}
            onClick={onClose}
            className="grid size-6 place-items-center rounded text-faint transition-colors hover:bg-white/[0.07] hover:text-danger"
          >
            <X size={13} />
          </button>
        </div>

        {/* 上传区（外部 → 系统存储） */}
        <div className="flex shrink-0 items-center gap-2 border-b border-line bg-raised/40 px-3 py-2">
          <span className="text-[10.5px] text-faint">上传到系统存储：</span>
          <button
            type="button"
            onClick={() => modelInput.current?.click()}
            disabled={busy || pending || loading}
            className="flex items-center gap-1 rounded border border-line-strong bg-raised px-2 py-1 text-[11px] text-dim transition-colors hover:text-fg disabled:opacity-40"
          >
            <FolderUp size={11} />
            上传模型
          </button>
          <button
            type="button"
            onClick={() => motionInput.current?.click()}
            disabled={busy || pending || loading}
            className="flex items-center gap-1 rounded border border-line-strong bg-raised px-2 py-1 text-[11px] text-dim transition-colors hover:text-fg disabled:opacity-40"
          >
            <Upload size={11} />
            上传 VMD
          </button>
          <button type="button" onClick={() => videoInput.current?.click()} disabled={busy || pending || loading}
            className="flex items-center gap-1 rounded border border-line-strong bg-raised px-2 py-1 text-[11px] text-dim hover:text-fg disabled:opacity-40">
            <Upload size={11} />上传视频
          </button>
          <input hidden type="file" multiple ref={modelInput} {...{ webkitdirectory: "" }} onChange={e => void upload("models", e.currentTarget)} />
          <input hidden type="file" accept=".vmd" ref={motionInput} onChange={e => void upload("vmd", e.currentTarget)} />
          <input hidden type="file" accept=".mp4,video/mp4" ref={videoInput} onChange={e => void upload("videos", e.currentTarget)} />
        </div>
        {notice && <div role="status" className="truncate px-3 py-1 text-[11px] text-accent">{notice}</div>}

        {/* Tab */}
        <div className="flex shrink-0 items-center gap-1 border-b border-line px-2 pt-1.5">
          {(["models", "vmd", "videos"] as const).map((key) => (
            <button
              key={key}
              type="button"
              disabled={pending}
              onClick={() => { setTab(key); setNotice(""); }}
              className={cn(
                "rounded-t px-3 py-1.5 text-[11.5px] transition-colors",
                tab === key
                  ? "border-b-2 border-accent text-fg"
                  : "border-b-2 border-transparent text-faint hover:text-dim",
              )}
            >
              {key === "videos" ? `视频（${videos.length}）` : key === "vmd" ? `VMD（${vmd.length}）` : `模型（${models.length}）`}
            </button>
          ))}
        </div>

        {/* 列表 */}
        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {error && (
            <p className="mb-2 rounded border border-danger/40 bg-danger/10 px-2 py-1.5 text-[11px] text-danger">
              {error}
            </p>
          )}

          {tab === "videos" && (
            <ul className="space-y-1">
              {!videos.length && !loading && <li className="py-6 text-center text-[11px] text-faint">暂无参考视频。上传 MP4 后可在 AI 侧栏用 @ 引用。</li>}
              {videos.map(video => (
                <li key={video.id} ref={selected === video.id ? selectedRow : null}
                  className={cn("flex items-center gap-2 rounded border border-line/60 bg-raised/30 px-2.5 py-2 text-[11px] text-dim", selected === video.id && "ring-1 ring-accent")}>
                  <span className="min-w-0 flex-1 truncate text-[12px] text-fg" title={video.name}>{video.name}</span>
                  <span className="tabular-nums">{video.duration_ms ? `${(video.duration_ms / 1000).toFixed(1)} 秒` : "时长未知"} · {fmtBytes(video.size_bytes)}</span>
                  <span title={video.error ?? undefined} className={video.status === "failed" ? "text-danger" : "text-accent"}>{stateLabels[video.status]}</span>
                  <button type="button" disabled={busy || pending || loading || video.status === "converting"}
                    title={video.status === "converting" ? "转换完成后才能删除" : "删除视频"}
                    onClick={() => void removeVideo(video)} className="flex items-center gap-1 rounded px-1 py-0.5 hover:text-danger disabled:opacity-40">
                    <Trash2 size={12} />删除
                  </button>
                </li>
              ))}
            </ul>
          )}
          {tab === "vmd" && (
            <ul className="space-y-1">
              {vmd.length === 0 && !loading && (
                <li className="px-2 py-6 text-center text-[11.5px] text-faint">
                  暂无 VMD。请先上传 VMD，或在动作库中点击「存盘」。
                </li>
              )}
              {vmd.map((asset) => (
                <li
                  key={asset.id} ref={selected === asset.id ? selectedRow : null}
                  className={cn("group flex items-center gap-2 rounded border border-line/60 bg-raised/30 px-2.5 py-1.5", selected === asset.id && "ring-1 ring-accent")}
                >
                  <span
                    className={cn(
                      "shrink-0 rounded-full px-1.5 py-px font-mono text-[9.5px]",
                      asset.origin === "generated" ? "bg-accent/15 text-accent" : "bg-white/[0.08] text-dim",
                    )}
                    title={asset.origin === "generated" ? "系统生成" : "用户上传"}
                  >
                    {asset.origin === "generated" ? "生成" : "上传"}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[12px] text-fg" title={asset.name}>
                    {asset.name}
                  </span>
                  <span className="shrink-0 font-mono text-[10px] tabular-nums text-faint">
                    {asset.frame_count ?? 0} 帧 · {fmtBytes(asset.size_bytes)}
                  </span>
                  {asset.analysis ? (
                    <span className="flex shrink-0 items-center gap-1.5 text-[10px] text-faint" title={analysisHint(asset.analysis)}>
                      <span
                        className={cn(
                          "rounded-full px-1.5 py-px font-mono text-[9.5px]",
                          analysisStates[asset.analysis.status]?.cls ?? "bg-white/[0.08] text-dim",
                        )}
                      >
                        {analysisStates[asset.analysis.status]?.label ?? asset.analysis.status}
                      </span>
                      {asset.analysis.segment_count > 0 && (
                        <span className="tabular-nums">{asset.analysis.segment_count} 段</span>
                      )}
                      {asset.analysis.quality != null && (
                        <span className="tabular-nums">
                          质量 {asset.analysis.quality}{asset.analysis.source === "program" ? "（估算）" : ""}
                        </span>
                      )}
                      {asset.analysis.reference_enabled === false && <span className="text-dim">禁用</span>}
                      {asset.analysis.tags?.length ? (
                        <span className="max-w-[72px] truncate">
                          {asset.analysis.tags.slice(0, 2).join("、")}{asset.analysis.tags.length > 2 ? "…" : ""}
                        </span>
                      ) : null}
                    </span>
                  ) : (
                    <span className="shrink-0 font-mono text-[9.5px] text-faint" title="尚未建立 L1 索引">待分析</span>
                  )}
                  <button
                    type="button"
                    title={vmdMode === "library" ? "加入动作库" : "打开这份动作"}
                    onClick={() => onImportVmd(asset.id, asset.name)}
                    disabled={busy || pending || (vmdMode === "open" && asset.id === currentVmdAssetId)}
                    className="shrink-0 rounded border border-accent/40 bg-accent/12 px-2 py-0.5 text-[10.5px] text-accent transition-colors hover:bg-accent/20 disabled:opacity-40"
                  >
                    {vmdMode === "library" ? "加入库" : asset.id === currentVmdAssetId ? "当前" : "导入"}
                  </button>
                  <button
                    type="button"
                    title="下载已存盘的 VMD 原文件"
                    disabled={busy || pending || loading}
                    onClick={() => void downloadVmd(asset)}
                    className="flex shrink-0 items-center gap-1 rounded border border-line-strong bg-raised px-2 py-0.5 text-[10.5px] text-dim transition-colors hover:text-fg disabled:opacity-40"
                  >
                    <Download size={11} />下载
                  </button>
                  <button
                    type="button"
                    title="从系统删除"
                    disabled={busy || pending || loading}
                    onClick={() => void removeVmd(asset.id)}
                    className="grid size-5 shrink-0 place-items-center rounded text-faint opacity-0 transition-opacity hover:text-danger group-hover:opacity-100"
                  >
                    <Trash2 size={11} />
                  </button>
                </li>
              ))}
            </ul>
          )}

          {tab === "models" && (
            <ul className="space-y-1">
              {models.length === 0 && !loading && (
                <li className="px-2 py-6 text-center text-[11.5px] text-faint">
                  系统里还没有模型。点上方「上传模型」加入一个 PMX 文件夹。
                </li>
              )}
              {models.map((asset) => {
                const isCurrent = asset.id === currentModelAssetId;
                return (
                <li
                  key={asset.id} ref={selected === asset.id ? selectedRow : null}
                  className={cn("group flex items-center gap-2 rounded border border-line/60 bg-raised/30 px-2.5 py-1.5", selected === asset.id && "ring-1 ring-accent")}
                >
                  <span className="min-w-0 flex-1 truncate text-[12px] text-fg" title={asset.name}>
                    {asset.name}
                  </span>
                  {isCurrent && (
                    <span className="shrink-0 rounded-full bg-ok/15 px-1.5 py-px font-mono text-[9.5px] text-ok">
                      当前
                    </span>
                  )}
                  <span className="shrink-0 font-mono text-[10px] tabular-nums text-faint">
                    {asset.file_count} 文件 · {fmtBytes(asset.size_bytes)}
                  </span>
                  <button
                    type="button"
                    title="导入到当前工作区"
                    onClick={() => onImportModel(asset.id)}
                    disabled={busy || pending || isCurrent}
                    className="shrink-0 rounded border border-accent/40 bg-accent/12 px-2 py-0.5 text-[10.5px] text-accent transition-colors hover:bg-accent/20 disabled:opacity-40"
                  >
                    {isCurrent ? "当前" : "载入"}
                  </button>
                  <button
                    type="button"
                    title="从系统删除"
                    disabled={busy || pending || loading}
                    onClick={() => void removeModel(asset.id)}
                    className="grid size-5 shrink-0 place-items-center rounded text-faint opacity-0 transition-opacity hover:text-danger group-hover:opacity-100"
                  >
                    <Trash2 size={11} />
                  </button>
                </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
