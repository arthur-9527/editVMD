import type { MentionCandidate } from './types.ts';
import type { VideoAsset } from '../io/media.ts';

export function videoMentions(videos: VideoAsset[]): MentionCandidate[] {
  const status = {queued:'未动捕', converting:'动捕中', ready:'已动捕', failed:'动捕失败'};
  const used = new Set<string>();
  return videos.filter(v => v.origin === 'uploaded' && !v.session_id).map(v => {
    const base = `视频:${v.name.trim() || '未命名'}`;
    let label = base;
    for (let i = 2; used.has(label); i++) label = `${base}#${i}`;
    used.add(label);
    const duration = v.duration_ms ? `${(v.duration_ms / 1000).toFixed(1)}s · ` : '';
    return {kind:'video', key:`video:${v.id}`, label, hint:duration + status[v.status],
      detail:JSON.stringify({kind:'video', id:v.id, label, duration_ms:v.duration_ms, status:v.status})};
  });
}

export type Binding = Pick<MentionCandidate, 'key' | 'detail'> & { start: number; token: string };

// 输入框一次编辑只移动未被改动的引用。删除、粘贴同名文字都不能创建新绑定。
export function moveBindings(items: Binding[], before: string, after: string): Binding[] {
  if (!items.length || before === after) return items;
  let start = 0;
  while (start < before.length && before[start] === after[start]) start++;
  let end = before.length;
  const delta = after.length - before.length;
  while (end > start && end + delta > start && before[end - 1] === after[end + delta - 1]) end--;
  return items.flatMap(item => {
    if (item.start + item.token.length <= start) return [item];
    if (item.start >= end) return [{ ...item, start: item.start + delta }];
    // 输入法可能同时替换引用两侧的文字。仅移动前后都唯一的既有标记。
    const pos = after.indexOf(item.token);
    if (pos >= start && pos + item.token.length <= end + delta &&
        before.indexOf(item.token) === item.start && before.lastIndexOf(item.token) === item.start &&
        after.lastIndexOf(item.token) === pos) return [{ ...item, start: pos }];
    return [];
  });
}

function hasUnboundMention(segment: string, choices: MentionCandidate[]): boolean {
  for (let at = segment.indexOf('@'); at >= 0; at = segment.indexOf('@', at + 1)) {
    const before = at === 0 ? '' : segment[at - 1]!;
    if (before && !/\s/.test(before)) continue;
    const rest = segment.slice(at);
    if (/^@视频:\S/.test(rest)) return true;
    for (const choice of choices) {
      const token = `@${choice.label}`;
      if (rest.startsWith(token) && !/\S/.test(rest[token.length] ?? '')) return true;
    }
  }
  return false;
}

export function referenceContext(text: string, items: Binding[], choices: MentionCandidate[]): string {
  const targets = [];
  let cursor = 0;
  for (const item of [...items].sort((a, b) => a.start - b.start)) {
    const choice = choices.find(c => c.key === item.key);
    const end = item.start + item.token.length;
    // 视频的时长和动捕状态可能在输入期间更新，绑定只校验稳定的资源 key 和名称。
    if (!choice || (choice.kind !== 'video' && choice.detail !== item.detail) || `@${choice.label}` !== item.token ||
        !text.startsWith(item.token, item.start) || /\S/.test(text[end] ?? '') ||
        hasUnboundMention(text.slice(cursor, item.start), choices)) {
      throw Error('动作或视频引用已变化，请用 @ 重新选择。');
    }
    targets.push(JSON.parse(choice.detail));
    cursor = end;
  }
  if (hasUnboundMention(text.slice(cursor), choices)) throw Error('请从 @ 列表中选择动作或视频。');
  return targets.length ? JSON.stringify(targets) : '';
}
