export interface AIProgress {
  label: string;
  startedAt: number;
}

/** 后端只传已用时间，避免依赖服务器与浏览器时钟同步。 */
export function readProgress(raw: unknown, now = Date.now()): AIProgress {
  const data = raw as { label?: unknown; elapsed_ms?: unknown } | null;
  if (typeof data?.label !== "string" || !data.label) {
    return { label: "正在思考…", startedAt: now };
  }
  const elapsed = typeof data.elapsed_ms === "number" && Number.isFinite(data.elapsed_ms)
    ? Math.max(0, data.elapsed_ms) : 0;
  return { label: data.label, startedAt: now - elapsed };
}

export function elapsedHint(startedAt: number, now: number): string {
  const seconds = Math.floor((now - startedAt) / 1000);
  return seconds >= 10 ? ` · 已用 ${seconds} 秒` : "";
}
