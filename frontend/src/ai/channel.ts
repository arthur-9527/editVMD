/**
 * 侧边栏 AI 的传输层（SSE 服务端推 + REST 客户端命令）。
 *
 * 为什么替换掉 WebSocket
 * ----------------------
 * WS 把「服务端推」与「客户端发命令」塞进一条双向连接，代价是：
 * `curl` 调不通、proxy 要显式放行 Upgrade、半开连接拿不到可靠错误。
 * 单机部署下这两半完全可以拆开：
 *   - 服务端推   -> SSE（GET /api/ai/stream?client_id=...）
 *   - 客户端命令 -> 普通 REST（POST/PATCH/DELETE）
 * 语义等价，且能用 `curl -N` 直接观察流。
 *
 * 为什么对外仍暴露 on/off/onStatus/connect/send
 * ---------------------------------------------
 * 业务侧（store.tsx / tools.ts / App.tsx）只关心「按 type 分发」，
 * 不该关心底层是 WS 还是 SSE。保留同名方法 => 调用点零改动。
 *
 * 事件名与旧 WS 版逐一对应
 * ------------------------
 * 服务端 SSE 帧体就是 {"type": ..., "data": {...}}，直接走同一套分发
 * 逻辑，所以 store.tsx 里 20 多个 handler 一个字都不用改。
 *
 * 连接标识 client_id
 * ------------------
 * 反向 RPC（tool:call）必须只投给「正在看这个会话」的标签页，否则别的
 * 标签页会去执行不属于它的编排操作。所以每条 SSE 连接带一个 id，
 * 后端用它维护 session 订阅关系。
 */

import { apiUrl, del, getJson, patchJson, postJson } from "../io/api";

type MessageHandler = (data: Record<string, unknown>) => void;
type StatusHandler = (status: ChannelStatus) => void;

/** 名字沿用旧版（connecting/connected/error），store 里的 reducer 直接复用 */
export type ChannelStatus = "connecting" | "connected" | "error";

const debug =
  (import.meta.env?.DEV ?? false)
    ? (...args: unknown[]) => console.log("[ai-channel]", ...args)
    : () => {};

/** 每个标签页一个 id。用 sessionStorage 让「刷新」保持同一身份。 */
function resolveClientId(): string {
  const KEY = "editvmd.ai.client_id";
  try {
    const existing = sessionStorage.getItem(KEY);
    if (existing) return existing;
    const id = (
      globalThis.crypto?.randomUUID?.() ?? `c-${Date.now()}-${Math.random()}`
    ).replace(/-/g, "");
    sessionStorage.setItem(KEY, id);
    return id;
  } catch {
    // 隐私模式 / 非浏览器环境：退化为进程内随机（仅影响 tool:call 的定向投递）
    return `c-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }
}

class AIChannel {
  private source: EventSource | null = null;
  private handlers = new Map<string, MessageHandler[]>();
  private statusHandlers: StatusHandler[] = [];
  private status: ChannelStatus = "error";
  private readonly clientId = resolveClientId();

  // ------------------------------------------------------------ 连接

  /** 建立（或复用）SSE 连接。幂等。 */
  connect(): void {
    if (this.source && this.source.readyState !== EventSource.CLOSED) return;

    this.emitStatus("connecting");
    const url = apiUrl(`/ai/stream?client_id=${encodeURIComponent(this.clientId)}`);
    debug("connecting", url);

    const source = new EventSource(url);
    this.source = source;

    source.onopen = () => {
      debug("connected");
      this.emitStatus("connected");
    };

    // 不用 addEventListener 命名事件：后端把所有消息都放进默认的
    // message 事件里，帧体带 type 字段，与旧 WS 的解析完全同构。
    source.onmessage = (event: MessageEvent<string>) => {
      try {
        const msg = JSON.parse(event.data) as {
          type?: string;
          data?: Record<string, unknown>;
        };
        const type = msg.type ?? "";
        const data = msg.data ?? {};
        debug("recv", type, data);
        if (type === 'system:error') console.error('[ai-channel] system:error');
        this.dispatch(type, data);
      } catch (err) {
        // 心跳注释行不会进 onmessage；这里只可能是坏帧
        console.error("[ai-channel] 解析失败:", err);
      }
    };

    // EventSource 自带重连（默认 3s），这里只负责状态上报。
    // 重连成功后服务端握手会重发 system:status，前端据此重新拉消息对齐。
    source.onerror = () => {
      debug("error");
      console.warn('[ai-channel] SSE disconnected');
      this.emitStatus("error");
    };
  }

  disconnect(): void {
    this.source?.close();
    this.source = null;
    this.emitStatus("error");
  }

  get isConnected(): boolean {
    return this.source !== null && this.source.readyState === EventSource.OPEN;
  }

  get clientIdValue(): string {
    return this.clientId;
  }

  // ------------------------------------------------------------ 命令（REST）

  /**
   * 发送命令。返回 boolean 只为兼容旧签名；调用方均未使用返回值。
   *
   * 每个 type 映射到一个 REST 端点。请求失败只记录日志（与旧版
   * 「WS 断开时 console.warn」一致），不向 UI 抛异常。
   */
  send(type: string, data: Record<string, unknown> = {}): boolean {
    debug("send", type, data);
    void this.run(type, data).catch((err) => {
      console.error(`[ai-channel] 命令失败 ${type}:`, err);
    });
    return true;
  }

  private async run(type: string, data: Record<string, unknown>): Promise<void> {
    const cid = encodeURIComponent(this.clientId);
    const sessionId = typeof data.session_id === "string" ? data.session_id : null;

    switch (type) {
      case "message:send": {
        try {
          await postJson<{ session_id: string }>("/ai/messages", {
            prompt: data.prompt,
            editor_context: data.editor_context,
            session_id: sessionId,
            client_id: this.clientId,
          });
        } catch (err) {
          // 409（上一轮未结束）/ 503（AI 不可用）：把错误交给 UI
          const status = err instanceof Error && 'status' in err ? Number(err.status) : 0;
          const text = status ? `HTTP ${status}` : err instanceof Error ? err.message : String(err);
          this.dispatch("system:error", { error: text });
          this.dispatch("session:status", {
            session_id: sessionId ?? "",
            is_streaming: false,
            active_tasks: [],
          });
          throw err;
        }
        return;
      }

      case "message:cancel": {
        await postJson("/ai/messages/cancel", { session_id: sessionId });
        return;
      }

      case "task:stop": {
        const taskId = String(data.task_id ?? "");
        if (!taskId) return;
        await postJson(`/ai/tasks/${encodeURIComponent(taskId)}/stop`, {
          session_id: sessionId,
        });
        return;
      }

      case "tool:result": {
        await postJson("/ai/tool-result", {
          request_id: data.request_id,
          ok: data.ok,
          data: data.data,
          error: data.error,
        });
        return;
      }

      case "session:new": {
        await postJson(`/ai/sessions?client_id=${cid}`, {});
        return;
      }

      case "session:list": {
        const res = await getJson<{ sessions: unknown[] }>("/ai/sessions?limit=50");
        this.dispatch("session:list", res as Record<string, unknown>);
        return;
      }

      case "session:switch":
      case "session:messages": {
        if (!sessionId) return;
        const res = await getJson<Record<string, unknown>>(
          `/ai/sessions/${encodeURIComponent(sessionId)}/messages` +
            `?limit=200&offset=0&client_id=${cid}`,
        );
        // 回放成与旧 WS 同名的事件，store 的 handler 无需感知传输差异
        this.dispatch("session:messages", res);
        this.dispatch("session:status", {
          session_id: sessionId,
          is_streaming: Boolean(res.is_streaming),
          tool_progress: res.tool_progress,
          active_tasks: [],
        });
        return;
      }

      case "session:rename": {
        if (!sessionId) return;
        await patchJson(`/ai/sessions/${encodeURIComponent(sessionId)}`, {
          title: data.title,
        });
        await this.run("session:list", {});
        return;
      }

      case "session:delete": {
        if (!sessionId) return;
        // 后端删完会广播 session:delete（带最新 sessions），无需本地补发
        await del(`/ai/sessions/${encodeURIComponent(sessionId)}`);
        return;
      }

      default:
        console.warn("[ai-channel] 未知命令:", type);
    }
  }

  // ------------------------------------------------------------ 订阅

  on(type: string, handler: MessageHandler): void {
    const list = this.handlers.get(type) ?? [];
    list.push(handler);
    this.handlers.set(type, list);
  }

  off(type: string, handler?: MessageHandler): void {
    if (!handler) {
      this.handlers.delete(type);
      return;
    }
    const list = this.handlers.get(type);
    if (!list) return;
    const idx = list.indexOf(handler);
    if (idx >= 0) list.splice(idx, 1);
    if (list.length === 0) this.handlers.delete(type);
  }

  onStatus(handler: StatusHandler): void {
    this.statusHandlers.push(handler);
  }

  offStatus(handler: StatusHandler): void {
    const idx = this.statusHandlers.indexOf(handler);
    if (idx >= 0) this.statusHandlers.splice(idx, 1);
  }

  // ------------------------------------------------------------ 内部

  private dispatch(type: string, data: Record<string, unknown>): void {
    this.handlers.get(type)?.forEach((fn) => {
      try {
        fn(data);
      } catch (err) {
        console.error("[ai-channel] handler 异常:", type, err);
      }
    });
  }

  private emitStatus(status: ChannelStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.statusHandlers.forEach((fn) => {
      try {
        fn(status);
      } catch {
        /* ignore */
      }
    });
  }
}

export const aiChannel = new AIChannel();
