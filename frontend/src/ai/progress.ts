export interface ProgressStep {
  id: number;
  label: string;
  state: "running" | "done" | "failed";
}

export interface AIProgress {
  startedAt: number;
  steps: ProgressStep[];
  sending?: boolean;
}

/** 用服务器已用时间恢复会话，避免依赖两端时钟同步。 */
export function readProgress(raw: unknown, now = Date.now()): AIProgress {
  const data = raw as { steps?: ProgressStep[]; elapsed_ms?: number } | null;
  const elapsed = data?.elapsed_ms ?? 0;
  return {
    startedAt: now - (Number.isFinite(elapsed) ? Math.max(0, elapsed) : 0),
    steps: Array.isArray(data?.steps) ? data.steps.slice(-5) : [],
  };
}
