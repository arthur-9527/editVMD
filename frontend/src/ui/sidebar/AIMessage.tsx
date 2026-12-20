/**
 * 一条 AI / 用户消息。
 *
 * ★ 助手消息严格按 msg.blocks 的顺序渲染（text / tool 交替出现），
 *   工具因此落回它真实发生的位置，不再全部堆到气泡底部。
 *
 * 观感（配色走当前 tokens，不用参考项目的紫）：
 *   - 用户消息：右对齐、无边框、柔和底色 —— 明确是「对话气泡」而不是输入框
 *   - 助手消息：左对齐「头像 + 内容」，不画整块描边
 *   - Markdown：本项目零依赖渲染器（先转义再渲染，防 XSS）
 */

import { memo, useMemo, useState } from "react";

import { renderMarkdown } from "../../ai/markdown.ts";
import type { AIBlock, AIMessage as AIMessageType } from "../../ai/types.ts";
import { cn } from "../cn.ts";

/** 只解析助手回复末尾的选项；历史消息中残缺的协议内容也不展示或复制。 */
function parseOptions(text: string): { prompt?: string; choices: string[]; rest: string } {
  const header = /^#{1,6}[ \t]*options[ \t]*$/im.exec(text);
  if (!header) return { choices: [], rest: text };
  const rest = text.slice(0, header.index).trim();
  const block = text.slice(header.index + header[0].length).trim();
  const match = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(block);
  if (!match) return { choices: [], rest };
  try {
    const parsed = JSON.parse(match[1]!) as { prompt?: unknown; choices?: unknown };
    const choices = parsed?.choices;
    if (!Array.isArray(choices) || choices.length < 2 || choices.length > 5 ||
        !choices.every((c): c is string => typeof c === "string" && !!c.trim() && !/[\r\n]/.test(c))) {
      return { choices: [], rest };
    }
    const labels = choices.map(c => c.trim());
    if (new Set(labels).size !== labels.length) return { choices: [], rest };
    return { prompt: typeof parsed.prompt === "string" ? parsed.prompt : undefined, choices: labels, rest };
  } catch {
    return { choices: [], rest };
  }
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      title="复制"
      onClick={async (e) => {
        e.stopPropagation();
        try {
          await navigator.clipboard.writeText(text);
        } catch {
          const ta = document.createElement("textarea");
          ta.value = text;
          ta.style.position = "fixed";
          ta.style.left = "-9999px";
          document.body.appendChild(ta);
          ta.select();
          document.execCommand("copy");
          document.body.removeChild(ta);
        }
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
      className={cn(
        "absolute right-1 top-1 z-10 rounded-chip px-1 py-0.5 text-[10px] transition-opacity",
        copied
          ? "text-ok opacity-100"
          : "text-faint opacity-0 hover:bg-white/[0.08] hover:text-fg group-hover:opacity-100",
      )}
    >
      {copied ? "已复制" : "复制"}
    </button>
  );
}

/** 文本块（走 Markdown 渲染）。options 块在整条消息层面统一处理，这里不再解析。 */
function TextBlock({ text }: { text: string }) {
  const html = useMemo(() => renderMarkdown(text), [text]);
  if (!html) return null;
  return (
    <div
      className="ai-md break-words text-[12px] leading-relaxed text-fg"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

export const AIMessage = memo(function AIMessage({
  msg,
  onContinue,
  disabled,
}: {
  msg: AIMessageType;
  onContinue?: (text: string) => void;
  disabled?: boolean;
}) {
  const isUser = msg.role === "user";

  // ---------------------------------------------------------------- 用户消息
  if (isUser) {
    return (
      <div className="flex flex-col items-end gap-1">
        {/* ★ 无边框、扁平右对齐：一眼就是对话气泡，不会被误认成输入框 */}
        <div className="max-w-[86%] whitespace-pre-wrap break-words rounded-card bg-accent-soft px-2.5 py-1.5 text-[12px] leading-relaxed text-fg">
          {msg.text}
        </div>
      </div>
    );
  }

  // ---------------------------------------------------------------- 助手消息
  // 只渲染助手面向用户的文字；工具块及历史内部标记均不展示。
  const stripInternal = (value: string) => value
    .replace(/<details\b[^>]*>[\s\S]*?(?:<\/details\s*>|$)/gi, "")
    .split(/\r?\n/)
    .filter(line => !/request_?id|draft_?version|当前候选版本|importReceipt|modelVersion|mcp__|data:image\/|\.(?:webm|mp4|png|jpe?g|gif)\b/i.test(line))
    .join("\n")
    .trim();
  const blocks: AIBlock[] = msg.blocks && msg.blocks.length > 0
    ? msg.blocks
    : msg.text ? [{ kind: "text", text: msg.text }] : [];
  const text = blocks
    .filter((block): block is Extract<AIBlock, { kind: "text" }> => block.kind === "text")
    .map(block => block.text)
    .join("\n\n");
  const { rest, choices, prompt } = parseOptions(stripInternal(text));
  const copyText = [rest, prompt, ...choices].filter(Boolean).join("\n");
  const canChoose = onContinue && !disabled && !msg.streaming && !msg.cancelled && !msg.error && !msg.maxTurnsReached;
  const hasTool = blocks.some((b) => b.kind === "tool");

  return (
    <div className="flex gap-1.5">
      <div className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full bg-accent/15 text-[11px] leading-none text-accent">
        ✦
      </div>
      <div className="group relative min-w-0 flex-1">
        {copyText && <CopyButton text={copyText} />}
        <TextBlock text={rest} />

        {msg.streaming && !msg.text && !hasTool && (
          <span className="inline-flex items-center gap-1 text-[11.5px] text-faint">
            <span className="size-1.5 animate-pulse rounded-full bg-accent" />
            正在思考…
          </span>
        )}

        {msg.streaming && (msg.text || hasTool) && (
          <span className="mt-1 inline-block size-1.5 animate-pulse rounded-full bg-accent align-middle" />
        )}

        {choices.length > 0 && (
          <div className="mt-2" role="group" aria-label={prompt || "选择回复"}>
            {prompt && <div className="mb-1 break-words text-[12px] text-fg">{prompt}</div>}
            <div className="flex flex-wrap gap-1.5">
              {choices.map((c) => (
                <button
                  key={c}
                  type="button"
                  disabled={!canChoose}
                  onClick={() => onContinue?.(c)}
                  className="max-w-full break-words rounded-ctl border border-line-strong bg-raised px-2.5 py-1.5 text-left text-[12px] text-fg transition-colors enabled:hover:border-accent/60 enabled:hover:bg-accent-soft focus-visible:outline-accent disabled:opacity-50"
                >
                  {c}
                </button>
              ))}
            </div>
            {canChoose && <div className="mt-1 text-[11px] text-faint">点击选项直接发送，也可以自行输入</div>}
          </div>
        )}

        {msg.maxTurnsReached && (
          <button
            type="button"
            disabled={disabled}
            onClick={() => onContinue?.("继续")}
            className="mt-1.5 rounded-ctl border border-accent/60 bg-accent/15 px-2 py-0.5 text-[11px] text-accent hover:bg-accent/25 disabled:opacity-40"
          >
            ▶ 继续执行
          </button>
        )}

        {msg.cancelled && <div className="mt-1 text-[11px] text-warn">⏹ 已中断</div>}
        {msg.error && <div className="mt-1 text-[11px] text-danger">⚠ {msg.error}</div>}

      </div>
    </div>
  );
});
