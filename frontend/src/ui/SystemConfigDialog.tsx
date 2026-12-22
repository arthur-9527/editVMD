import { useEffect, useState, type FormEvent } from "react";
import { Dialog } from "radix-ui";
import { useAI } from "../ai/store.tsx";
import type { AIModelCheck } from "../ai/types.ts";
import { ApiError, getJson, postJson, putJson } from "../io/api.ts";
import { Button } from "./primitives/Button.tsx";
import { Field } from "./primitives/Field.tsx";

const secrets = ["ai_api_key", "metaso_api_key", "animchar_api_key"] as const;
type Secret = (typeof secrets)[number];
type SystemConfig = {
  ai_base_url: string;
  ai_model: string;
} & Record<`${Secret}_set`, boolean>;

function SecretField({ name, label, config }: { name: Secret; label: string; config: SystemConfig }) {
  const configured = config[`${name}_set`];
  return (
    <label className="block space-y-1.5">
      <span className="flex justify-between">
        {label}
        <span className={configured ? "text-emerald-400" : "text-faint"}>
          {configured ? "已配置" : "未配置"}
        </span>
      </span>
      <Field type="password" name={name} autoComplete="new-password"
        placeholder={configured ? "留空保留原密钥" : "输入 API Key"} />
    </label>
  );
}

/** 自检结果块：与「配置已保存」分开呈现；失败用 role=alert。 */
function ModelCheckView({ check }: { check: AIModelCheck }) {
  if (check.status === "checking") {
    return <p role="status" className="mt-3 text-dim">视觉自检进行中…</p>;
  }
  if (check.status === "ok") {
    return (
      <p role="status" className="mt-3 text-emerald-400">
        视觉自检通过{typeof check.duration_ms === "number" ? `（${check.duration_ms} ms）` : ""}。
      </p>
    );
  }
  if (check.status === "failed") {
    return (
      <p role="alert" className="mt-3 text-danger">
        视觉自检失败：{check.error || "模型响应异常"}
      </p>
    );
  }
  return null;
}

function ConfigForm({ onClose }: { onClose: () => void }) {
  const { state, refreshStatus } = useAI();
  const [config, setConfig] = useState<SystemConfig | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  /** 表单被编辑过：已保存配置对应的自检结果对当前输入不再可信，先隐藏 */
  const [edited, setEdited] = useState(false);
  const [retesting, setRetesting] = useState(false);
  const complete = Boolean(config?.ai_base_url && config.ai_model && config.ai_api_key_set);
  const checking = retesting || state.status.model_check?.status === "checking";

  useEffect(() => {
    let alive = true;
    void getJson<SystemConfig>("/system/config")
      .then((value) => { if (alive) setConfig(value); })
      .catch(() => { if (alive) setError("读取配置失败，请检查后端是否已启动并更新，再重新打开此窗口。"); });
    return () => { alive = false; };
  }, []);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!config || saving) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const changes: Record<string, string> = {};
    for (const name of ["ai_base_url", "ai_model"] as const) {
      const value = String(data.get(name) ?? "").trim();
      if (value !== config[name]) changes[name] = value;
    }
    for (const name of secrets) {
      const value = String(data.get(name) ?? "").trim();
      if (value) changes[name] = value;
    }
    setSaving(true);
    setError("");
    setSaved(false);
    try {
      const result = await putJson<SystemConfig>("/system/config", changes);
      setConfig(result);
      form.reset();
      setSaved(true);
      // AI 连接项变化时后端已作废旧自检并自动重测：本地结果清空，改看 store 推送。
      await refreshStatus().catch(() => setError("AI 状态刷新失败，请重新加载编辑器。"));
      setEdited(false);
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : "保存失败，请检查后端连接。");
    } finally {
      setSaving(false);
    }
  }

  /** 手动重测**已保存**的配置（POST /system/config/check，不带请求体）。 */
  async function retest() {
    if (!complete || edited || saving || checking) return;
    setRetesting(true);
    setError("");
    setSaved(false);
    try {
      await postJson<AIModelCheck>("/system/config/check", {});
      await refreshStatus();
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : "自检失败，请检查后端连接。");
    } finally {
      setRetesting(false);
    }
  }

  const check: AIModelCheck | null = edited || !complete ? null
    : checking ? { status: "checking" } : state.status.model_check ?? null;

  return (
    <Dialog.Root open onOpenChange={(next) => { if (!next && !saving) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[100] bg-black/60" />
        <Dialog.Content
          className="fixed left-1/2 top-1/2 z-[101] max-h-[90vh] w-[min(460px,94vw)] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-xl border border-line-strong bg-ground p-5 text-xs text-fg shadow-2xl"
          onKeyDown={(event) => event.stopPropagation()}
        >
          <Dialog.Title className="text-sm font-semibold">配置系统</Dialog.Title>
          <Dialog.Description className="mb-4 mt-1 text-dim">
            配置保存在后端，对新会话和新任务生效。已保存的密钥不会回显。
          </Dialog.Description>
          <form onSubmit={save}
            onChange={(event) => {
              setSaved(false);
              setError("");
              if (event.target instanceof HTMLInputElement && event.target.name.startsWith("ai_")) setEdited(true);
            }}
            autoComplete="off">
            {config ? (
              <fieldset key={JSON.stringify(config)} disabled={saving} className="space-y-3 text-dim">
                <label className="block space-y-1.5">
                  <span>AI 接口地址</span>
                  <Field type="url" name="ai_base_url" defaultValue={config.ai_base_url} placeholder="https://api.example.com" />
                </label>
                <label className="block space-y-1.5">
                  <span>AI 模型名称</span>
                  <Field name="ai_model" defaultValue={config.ai_model} placeholder="输入网关中的模型名称" />
                </label>
                <SecretField name="ai_api_key" label="AI API Key" config={config} />
                <p className="text-[11px]">更换接口地址时，请重新填写对应的 AI API Key。保存新的 AI 配置后会发送一张测试图，检测连接和视觉能力。</p>
                <div className="h-px bg-line" />
                <SecretField name="metaso_api_key" label="秘塔（Metaso）API Key" config={config} />
                <SecretField name="animchar_api_key" label="AnimChar API Key" config={config} />
              </fieldset>
            ) : !error && <p role="status">正在读取配置…</p>}
            {saved && <p role="status" className="mt-3 text-emerald-400">配置已保存。</p>}
            {check && <ModelCheckView check={check} />}
            {error && <p role="alert" className="mt-3 text-danger">{error}</p>}
            <footer className="mt-5 flex justify-end gap-2 border-t border-line pt-3">
              <Button onClick={() => void retest()} disabled={!complete || edited || saving || checking}>
                {checking ? "检测中…" : "检测模型"}
              </Button>
              <Button onClick={onClose} disabled={saving}>关闭</Button>
              <Button type="submit" variant="primary" disabled={!config || saving}>
                {saving ? "保存中…" : "保存配置"}
              </Button>
            </footer>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function SystemConfigDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  return open ? <ConfigForm onClose={onClose} /> : null;
}
