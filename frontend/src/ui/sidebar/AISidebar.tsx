/**
 * 右侧 AI 侧边栏。
 *
 * 布局：与 LeftPanel / RightPanel 同为 Card，宽 360px；
 *      收起时缩成 40px 窄条（图标 + 状态点），点一下展开。
 *
 * 数据流：AIProvider（store.tsx）持有状态，本组件只负责渲染与输入。
 * 编辑器上下文由父组件通过 `getEditorContext` 注入 —— 这样侧边栏
 * 不需要知道 studio-store 的任何内部结构。
 *
 * ★ 输入框（参考 claude-desktop 的 InputBar）：
 *   圆角胶囊容器 + 内嵌 textarea + 底部工具条；聚焦只提亮边框（不整块蓝底）；
 *   右下角是独立的圆形发送按钮，执行中切成停止按钮。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Check, CircleAlert, Clapperboard, History, LoaderCircle, Plus, Send } from "lucide-react";
import type { AIProgress, ProgressStep } from "../../ai/progress.ts";
import { useAI } from "../../ai/store.tsx";
import type { AIMessage as AIMessageType, MentionCandidate } from "../../ai/types.ts";
import { Card } from "../primitives/Card.tsx";
import { cn } from "../cn.ts";
import { AIMessage } from "./AIMessage.tsx";
import { MentionPopup, type MentionCategory } from "./MentionPopup.tsx";
import { SessionPanel } from "./SessionPanel.tsx";

import { moveBindings, referenceContext, videoMentions, type Binding } from '../../ai/mentions.ts';
import { listVideos, uploadReferenceVideo } from '../../io/media.ts';

const STORAGE_KEY = "editvmd.ai.sidebar.open";

function ProcessZone({ steps, startedAt, sending }: AIProgress) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const rows: ProgressStep[] = steps.some(step => step.state === "running") ? steps : [
    ...steps.slice(-4),
    { id: 0, state: "running", label: sending ? "正在发送…" : "等待模型响应…" },
  ];
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  return (
    <div role="status" aria-label="AI 执行过程" className="shrink-0 space-y-1 border-t border-line bg-accent/5 px-3 py-2 text-[11.5px] leading-4">
      {rows.map(({ id, state, label }, index) => {
        const running = state === "running";
        const failed = state === "failed";
        const Icon = running ? LoaderCircle : failed ? CircleAlert : Check;
        return (
          <div key={id} className={cn("flex items-center gap-1.5", running ? "font-medium text-fg" : failed ? "text-danger" : "text-dim")}>
            <Icon aria-hidden="true" className={cn("size-3 shrink-0", running && "motion-safe:animate-spin text-accent")} />
            <span className="min-w-0 flex-1 truncate">
              {running ? (id ? `正在${label}…` : label) : failed ? `${label}失败` : `已${label}`}
            </span>
            {index === rows.length - 1 && (
              <span aria-hidden="true" className="shrink-0 tabular-nums text-dim">已用 {seconds} 秒</span>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** 浮层最多显示多少条（再多就是没在过滤，翻不动） */
const MAX_SUGGESTIONS = 30;

/**
 * 光标前是否正处在一个 `@查询词` 里。
 *
 * 规则：`@` 前面是行首或空白，且到光标之间没有空白 —— 这样
 * 「邮箱 a@b.com」「已经说过的 @xx」都不会反复弹窗。
 */
function readMentionQuery(text: string, caret: number): { start: number; query: string } | null {
  const upto = text.slice(0, caret);
  const at = upto.lastIndexOf("@");
  if (at < 0) return null;
  const before = at === 0 ? "" : upto[at - 1]!;
  if (before && !/\s/.test(before)) return null;
  const query = upto.slice(at + 1);
  if (/\s/.test(query)) return null;
  return { start: at, query };
}

/** 候选是否匹配查询词（对标签与提示都做不区分大小写的子串匹配） */
function matches(candidate: MentionCandidate, query: string): boolean {
  if (!query) return true;
  const q = query.toLowerCase();
  return candidate.label.toLowerCase().includes(q) || candidate.hint.toLowerCase().includes(q);
}


export interface AISidebarProps {
  /** 展开 / 收起 */
  open: boolean;
  onToggle: () => void;
  /** 当前可被 `@` 引用的候选（动作库条目 + 编排块） */
  getMentions?: () => MentionCandidate[];
  /** 每轮追加进 editor_context 的模型上下文（assetId + 生效映射；无模型为空） */
  getEditorExtras?: () => Record<string, unknown>[];
}

export function AISidebar({ open, onToggle, getMentions, getEditorExtras }: AISidebarProps) {
  const {
    state,
    messages,
    send,
    cancel,
    newSession,
    switchSession,
    renameSession,
    deleteSession,
    refreshSessions,
    clearError,
  } = useAI();

  const [text, setText] = useState("");
  const [showHistory, setShowHistory] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const taRef = useRef<HTMLTextAreaElement | null>(null);

  /** 当前活跃的 `@查询词`（null = 浮层关闭） */
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null);
  const [mentionCategory, setMentionCategory] = useState<MentionCategory>("all");
  const [videoLoadState, setVideoLoadState] = useState<"idle" | "loading" | "loaded" | "error">("idle");
  const [boundMentions, setBoundMentions] = useState<Binding[]>([]);
  const [mentionError, setMentionError] = useState('');
  const [uploadingVideo, setUploadingVideo] = useState(false);
  const [reusedVideo, setReusedVideo] = useState('');
  useEffect(() => {
    if (!reusedVideo) return;
    const timer = window.setTimeout(() => setReusedVideo(''), 3500);
    return () => window.clearTimeout(timer);
  }, [reusedVideo]);
  const videoInputRef = useRef<HTMLInputElement | null>(null);
  /** 键盘当前高亮项（在过滤后的候选数组里的下标） */
  const [activeIndex, setActiveIndex] = useState(0);

  const { available, model } = state.status;
  const executing = state.isExecuting;

  const [videoChoices, setVideoChoices] = useState<MentionCandidate[]>([]);
  const mentionStart = mention?.start;
  useEffect(() => {
    if (mentionStart == null) return;
    let active = true;
    setVideoLoadState("loading");
    listVideos().then(list => {
      if (active) {
        setVideoChoices(videoMentions(list));
        setVideoLoadState("loaded");
      }
    }).catch(() => {
      if (active) {
        setVideoChoices([]);
        setVideoLoadState("error");
      }
    });
    return () => { active = false; };
  }, [mentionStart]);

  /** 全部候选（浮层要渲染时才现造，避免每帧遍历 project） */
  const allMentions = useMemo(
    () => (mention ? (getMentions?.() ?? []) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [mention?.start, mention?.query, text, getMentions],
  );

  const matchingMentions = useMemo(
    () => mention ? [allMentions, videoChoices].flatMap(group =>
      group.filter(c => matches(c, mention.query)).slice(0, MAX_SUGGESTIONS)) : [],
    [allMentions, videoChoices, mention],
  );
  const mentionCounts = useMemo(() => ({
    all: matchingMentions.length,
    library: matchingMentions.filter(c => c.kind === "library").length,
    arrange: matchingMentions.filter(c => c.kind === "arrange").length,
    video: matchingMentions.filter(c => c.kind === "video").length,
  }), [matchingMentions]);
  const filtered = useMemo(
    () => mentionCategory === "all"
      ? matchingMentions
      : matchingMentions.filter(candidate => candidate.kind === mentionCategory),
    [matchingMentions, mentionCategory],
  );
  const emptyMentionMessage = mentionCategory === "video"
    ? videoLoadState === "loading" || videoLoadState === "idle"
      ? "正在加载已上传视频…"
      : videoLoadState === "error"
        ? "视频列表加载失败，请稍后重试"
        : mention?.query
          ? "没有匹配的视频"
          : "暂无已上传视频"
    : mention?.query
      ? "没有匹配的候选"
      : "此分类暂无候选";

  const mentionOpen = mention !== null;

  // 过滤后条数变少时把高亮夹回合法范围
  useEffect(() => {
    setActiveIndex((i) => (filtered.length === 0 ? 0 : Math.min(i, filtered.length - 1)));
  }, [filtered.length]);

  // ---- 自动滚底（只在贴近底部时跟随，避免打断用户翻阅历史）----
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
    if (nearBottom) el.scrollTop = el.scrollHeight;
  }, [messages, state.progress]);

  // ---- 收起状态持久化 ----
  useEffect(() => {
    window.localStorage.setItem(STORAGE_KEY, open ? "1" : "0");
  }, [open]);

  /** 把选中的候选写进输入框（替换掉 `@查询词` 那段） */
  const insertMention = useCallback(
    (candidate: MentionCandidate) => {
      const el = taRef.current;
      const caret = el?.selectionStart ?? text.length;
      const active = readMentionQuery(text, caret);
      if (!active) {
        setMention(null);
        return;
      }
      const token = `@${candidate.label} `;
      const next = text.slice(0, active.start) + token + text.slice(caret);
      setMentionError('');
      setBoundMentions(previous => [
        ...moveBindings(previous, text, next),
        { start: active.start, token: token.trimEnd(), key: candidate.key, detail: candidate.detail },
      ]);
      const nextCaret = active.start + token.length;
      setText(next);
      setMention(null);
      setActiveIndex(0);
      requestAnimationFrame(() => {
        const node = taRef.current;
        if (!node) return;
        node.focus();
        node.setSelectionRange(nextCaret, nextCaret);
        node.style.height = "auto";
        node.style.height = `${Math.min(node.scrollHeight, 95)}px`;
      });
    },
    [text],
  );

  const checking = useRef(false);
  const handleSend = useCallback(async () => {
    const value = text.trim();
    if (!value || executing || !available || checking.current) return;
    checking.current = true;
    try {
      const videos = boundMentions.some(b => b.key.startsWith('video:'))
        ? videoMentions(await listVideos()) : [];
      if (taRef.current?.value !== text) return;
      const context = referenceContext(text, boundMentions,
        boundMentions.length ? [...(getMentions?.() ?? []), ...videos] : []);
      // ★ 模型上下文作为同一 JSON 数组的附加条目（格式兼容；后端只认 kind=model）
      const extras = getEditorExtras?.() ?? [];
      const targets: unknown[] = context ? JSON.parse(context) : [];
      send(value, extras.length ? JSON.stringify([...targets, ...extras]) : context);
      setText("");
      setBoundMentions([]);
      setMention(null);
      if (taRef.current) taRef.current.style.height = "auto";
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setMentionError(message);
    } finally {
      checking.current = false;
    }
  }, [text, executing, available, send, boundMentions, getMentions, getEditorExtras]);

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      // 浮层开启时优先吃导航键，避免顺手发出消息 / 换行
      if (mentionOpen) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          if (filtered.length) setActiveIndex((i) => (i + 1) % filtered.length);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          if (filtered.length) setActiveIndex((i) => (i - 1 + filtered.length) % filtered.length);
          return;
        }
        if (e.key === "Enter" || e.key === "Tab") {
          e.preventDefault();
          const picked = filtered[activeIndex];
          if (picked) insertMention(picked);
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setMention(null);
          return;
        }
      }

      if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
        e.preventDefault();
        handleSend();
      }
    },
    [mentionOpen, filtered, activeIndex, insertMention, handleSend],
  );

  const autoResize = useCallback((e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const value = e.target.value;
    setMentionError('');
    setBoundMentions(previous => moveBindings(previous, text, value));
    setText(value);
    // 依光标位置判断是否处在 `@查询词` 里
    const caret = e.target.selectionStart ?? value.length;
    const active = readMentionQuery(value, caret);
    if (active) {
      setMention(active);
      setActiveIndex(0);
    } else {
      setMention(null);
    }
    const el = e.target;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 95)}px`;
  }, [text]);

  /** 点击 / 方向键移动光标后，`@查询词` 的边界可能变了，需重算 */
  const syncMentionFromCaret = useCallback(() => {
    const el = taRef.current;
    if (!el) return;
    const caret = el.selectionStart ?? el.value.length;
    const active = readMentionQuery(el.value, caret);
    setMention(active ?? null);
  }, []);

  const statusDot = useMemo(() => {
    if (!available) return "bg-danger";
    if (executing) return "bg-warn animate-pulse";
    if (state.channelStatus === "connected") return "bg-ok";
    return "bg-faint";
  }, [available, executing, state.channelStatus]);

  const onContinue = useCallback((value: string) => send(value, ""), [send]);

  const handleVideoUpload = useCallback(async (file: File) => {
    if (uploadingVideo) return;
    setUploadingVideo(true);
    setReusedVideo('');
    setMentionError('');
    try {
      const asset = await uploadReferenceVideo(file);
      if (asset.reused) setReusedVideo(asset.name);
      const candidate = videoMentions([asset])[0];
      if (candidate) {
        const token = `@${candidate.label} `;
        const currentText = taRef.current?.value ?? text;
        const start = currentText.length;
        setBoundMentions(previous => [
          ...moveBindings(previous, currentText, `${currentText}${token}`),
          { start, token: token.trimEnd(), key: candidate.key, detail: candidate.detail },
        ]);
        setText(`${currentText}${token}`);
      }
    } catch (error) {
      setMentionError(error instanceof Error ? error.message : '视频上传失败');
    } finally {
      setUploadingVideo(false);
      if (videoInputRef.current) videoInputRef.current.value = '';
    }
  }, [text, uploadingVideo]);

  // ---------------------------------------------------------------- 收起态
  if (!open) {
    return (
      <Card className="flex w-10 shrink-0 items-center justify-center py-2">
        <button
          type="button"
          onClick={onToggle}
          title="展开 AI 助手 (⌘J / Ctrl+J)"
          className="flex flex-col items-center gap-1.5 rounded-ctl px-1 py-1.5 text-faint transition-colors hover:bg-white/[0.06] hover:text-fg"
        >
               <Clapperboard aria-hidden="true" className="size-4" />
          <span className={cn("size-1.5 rounded-full", statusDot)} />
          <span className="text-[9px] [writing-mode:vertical-rl]">AI</span>
        </button>
      </Card>
    );
  }

  // ---------------------------------------------------------------- 展开态
  return (
    <Card className="w-[360px] shrink-0">
      {/* 头部 */}
      <div className="flex shrink-0 items-center gap-1.5 border-b border-line px-2 py-1.5">
         <span className="flex items-center gap-1 text-[12px] font-semibold text-fg">
           <Clapperboard aria-hidden="true" className="size-3.5" />
           AI
         </span>
        <span className={cn("size-1.5 shrink-0 rounded-full", statusDot)} />
        <span className="truncate text-[10.5px] text-faint">
          {available ? model || "默认模型" : "未配置"}
        </span>
        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            title="历史会话"
            onClick={() => {
              refreshSessions();
              setShowHistory((v) => !v);
            }}
            className="grid size-7 place-items-center rounded-md border border-line-strong text-dim transition-colors hover:border-fg/40 hover:bg-white/[0.04] hover:text-fg"
          >
            <History aria-hidden="true" className="size-3.5" />
          </button>
          <button
            type="button"
            title="新对话"
            onClick={() => {
              newSession();
              setShowHistory(false);
            }}
            className="grid size-7 place-items-center rounded-md border border-line-strong text-dim transition-colors hover:border-fg/40 hover:bg-white/[0.04] hover:text-fg"
          >
            <Plus aria-hidden="true" className="size-3.5" />
          </button>
          <button
            type="button"
            title="收起"
            onClick={onToggle}
            className="grid size-7 place-items-center rounded-md border border-line-strong text-dim transition-colors hover:border-fg/40 hover:bg-white/[0.04] hover:text-fg"
          >
            ›
          </button>
        </div>
      </div>

      {/* 不可用提示：优先展示后端给出的安全原因（不含密钥 / 上游原文），并按 alert 播报 */}
      {!available && (
        <div role="alert" className="shrink-0 border-b border-warn/30 bg-warn/10 px-2 py-1.5 text-[10.5px] leading-relaxed text-warn">
          {state.status.error?.trim() || "AI 暂不可用，请检查服务配置。"}
        </div>
      )}

      {/* 模型视觉自检未通过：复用「未配置」警示样式；仅提示，不拦截对话、不改变可用性 */}
      {state.status.model_check?.status === "failed" && (
        <div role="alert" className="shrink-0 border-b border-warn/30 bg-warn/10 px-2 py-1.5 text-[10.5px] leading-relaxed text-warn">
          视觉自检未通过：{state.status.model_check.error || "模型响应异常"}
        </div>
      )}

      {/* 镜像库异常提示（结构不匹配 / 写库失败）—— 与「未配置」分开，避免混淆 */}
      {state.status.db_error && (
        <div className="shrink-0 border-b border-danger/30 bg-danger/10 px-2 py-1.5 text-[10.5px] leading-relaxed text-danger">
          暂时无法保存聊天记录。
        </div>
      )}

      {/* 历史面板 / 消息区 */}
      {showHistory ? (
        <SessionPanel
          sessions={state.sessions}
          currentId={state.currentSessionId}
          onSwitch={(id) => {
            switchSession(id);
            setShowHistory(false);
          }}
          onRename={renameSession}
          onDelete={deleteSession}
          onClose={() => setShowHistory(false)}
        />
      ) : (
        <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto p-2">
          {messages.length === 0 && !executing ? (
            <div className="grid place-items-center gap-2 py-10 text-center">
               <Clapperboard aria-hidden="true" className="size-5 text-faint opacity-40" />
              <div className="text-[11.5px] text-faint">
                {available ? "有什么可以帮你？" : "AI 尚未配置"}
              </div>
              {available && (
                <div className="max-w-[240px] space-y-1 text-[10.5px] leading-relaxed text-faint/70">
                  <div>
                    试试：<span className="text-dim">帮我生成一个自然挥手并微笑的动作</span>
                  </div>
                  <div>
                    或用 @ 选择已上传视频，提取动作或为已有动作重做表情
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-2.5">
              {messages.map((m: AIMessageType, index) => (
                <AIMessage
                  key={m.id}
                  msg={m}
                  onContinue={onContinue}
                  disabled={!available || executing || index !== messages.length - 1}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {/* 错误条 */}
      {state.error && (
        <div role="alert" className="flex shrink-0 items-start gap-1.5 border-t border-danger/30 bg-danger/10 px-2 py-1 text-[10.5px] leading-snug text-danger">
          <span className="min-w-0 flex-1">
            {state.error === 'HTTP 409' ? '上一轮 AI 请求尚未结束，请稍后重试。'
              : state.error === 'HTTP 503' ? 'AI 服务不可用（503），请检查 AI 配置。'
              : /^HTTP [45]\d\d$/.test(state.error) ? `AI 请求失败（${state.error}）。`
              : /Failed to fetch|NetworkError/.test(state.error) ? '无法连接应用后端，请检查服务是否运行。'
              : state.error.startsWith('AI 连接异常') ? 'AI 会话连接异常，请查看后端日志。'
              : 'AI 请求未完成，请查看后端日志。'}
          </span>
          <button type="button" onClick={clearError} className="shrink-0 hover:text-fg">
            ✕
          </button>
        </div>
      )}

      {!showHistory && state.progress && <ProcessZone {...state.progress} />}

      {/* 输入区：单层边框（.ai-composer 在 ai.css 里把内部 textarea 的 outline 归零）；
          打开历史面板时不显示（让位给列表）。 */}
      {!showHistory && (
        <div className="shrink-0 border-t border-line p-2">
          {uploadingVideo && <div role="status" className="mb-1 text-xs text-dim">正在检查视频，未找到时将自动上传…</div>}
          {reusedVideo && <div role="status" className="mb-1 truncate text-xs text-accent">已复用「{reusedVideo}」</div>}
          {mentionError && <div role="alert" className="mb-1 text-xs text-warn">{mentionError}</div>}
          {/* ★ 浮层定位在输入框上方：容器 relative，浮层 absolute bottom-full */}
          <div className="relative">
            {mentionOpen && (
              <div className="absolute inset-x-0 bottom-full z-20 mb-1">
                <MentionPopup
                  candidates={filtered}
                  counts={mentionCounts}
                  category={mentionCategory}
                  onCategoryChange={(nextCategory) => {
                    setMentionCategory(nextCategory);
                    setActiveIndex(0);
                  }}
                  emptyMessage={emptyMentionMessage}
                  activeIndex={activeIndex}
                  onPick={insertMention}
                  onHover={setActiveIndex}
                />
              </div>
            )}
          <div className="ai-composer flex flex-col gap-1.5 rounded-card border border-line-strong bg-raised px-2.5 py-2 transition-colors focus-within:border-accent/60 focus-within:shadow-[0_0_0_3px_rgb(37_138_240/0.08)]">
            <input
              ref={videoInputRef}
              type="file"
              accept="video/*"
              className="hidden"
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) void handleVideoUpload(file);
                event.target.value = '';
              }}
            />
            <textarea
              ref={taRef}
              rows={1}
              value={text}
              onChange={autoResize}
              onKeyDown={onKeyDown}
              onClick={syncMentionFromCaret}
              onKeyUp={(e) => {
                // 只处理纯移动键：输入字符时 onChange 已经算过了
                if (
                  e.key === "ArrowLeft" ||
                  e.key === "ArrowRight" ||
                  e.key === "Home" ||
                  e.key === "End"
                ) {
                  syncMentionFromCaret();
                }
              }}
              onBlur={() => setMention(null)}
              disabled={!available || executing}
              placeholder={
                !available
                  ? "AI 未配置"
                  : executing
                    ? "AI 正在执行…"
                    : "输入消息，@ 引用动作、编排或视频，Enter 发送"
              }
                className="block max-h-[95px] min-h-[38px] w-full resize-none overflow-y-auto bg-transparent py-0.5 text-[12px] leading-relaxed text-fg outline-none placeholder:text-faint/70 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden disabled:opacity-50"
            />
             <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                title="上传视频"
                disabled={!available || executing || uploadingVideo}
                onClick={() => videoInputRef.current?.click()}
                className="flex h-7 shrink-0 items-center gap-1 rounded-md border border-line-strong px-2 text-[11px] text-dim transition-colors hover:border-fg/40 hover:bg-white/[0.04] hover:text-fg disabled:opacity-40"
              >
                  <Clapperboard aria-hidden="true" className={cn("size-3.5", uploadingVideo && "animate-pulse")} />
              </button>
              {executing ? (
                <button
                  type="button"
                  onClick={cancel}
                  title="停止"
                  className="grid size-7 shrink-0 place-items-center rounded-md border border-danger/60 bg-danger/12 text-[12px] text-danger transition-colors hover:bg-danger/20"
                >
                  ⏹
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleSend}
                  disabled={!available || !text.trim()}
                   title="发送（⌘ Enter）"
                   className="grid size-7 shrink-0 place-items-center rounded-md border border-accent/70 bg-accent text-white transition-colors hover:bg-[#0a7aeb] disabled:opacity-40"
                >
                  <Send aria-hidden="true" className="size-3.5" />
                </button>
              )}
            </div>
          </div>
          </div>
        </div>
      )}
    </Card>
  );
}
