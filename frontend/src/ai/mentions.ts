import type { MentionCandidate } from './types.ts';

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

export function referenceContext(text: string, items: Binding[], choices: MentionCandidate[]): string {
  const targets = [];
  let cursor = 0;
  for (const item of [...items].sort((a, b) => a.start - b.start)) {
    const choice = choices.find(c => c.key === item.key);
    const end = item.start + item.token.length;
    if (!choice || choice.detail !== item.detail || `@${choice.label}` !== item.token ||
        !text.startsWith(item.token, item.start) || /\S/.test(text[end] ?? '') ||
        text.slice(cursor, item.start).includes('@')) {
      throw Error('动作引用已变化，请用 @ 重新选择。');
    }
    targets.push(JSON.parse(choice.detail));
    cursor = end;
  }
  if (text.slice(cursor).includes('@')) throw Error('请从 @ 列表中选择动作。');
  return targets.length ? JSON.stringify(targets) : '';
}
