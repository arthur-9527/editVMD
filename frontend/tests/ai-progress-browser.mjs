// Run with Node and Playwright Chromium. Simulate SSE and REST without a model or database.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import tailwindcss from '@tailwindcss/vite';

const browser = await chromium.launch();
let server;
try {
  server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)), configFile: false,
    esbuild: { jsx: 'automatic' }, server: { host: '127.0.0.1', port: 0, hmr: false },
    optimizeDeps: { include: ['react', 'react/jsx-dev-runtime', 'react-dom/client', 'clsx', 'tailwind-merge'] },
    plugins: [tailwindcss(), {
      name: 'progress-test',
      resolveId(id) { if (id === '/progress.jsx') return id; },
      load(id) {
        if (id === '/progress.jsx') return `
          import '/src/styles/index.css';
          import { createRoot } from 'react-dom/client';
          import { AIProvider } from '/src/ai/store.tsx';
          import { AISidebar } from '/src/ui/sidebar/AISidebar.tsx';
          window.EventSource = class {
            constructor() {
              window.emit = (type, data) => this.onmessage({data: JSON.stringify({type, data})});
            }
          };
          createRoot(document.getElementById('root')).render(
            <AIProvider><AISidebar open onToggle={() => {}} /></AIProvider>
          );`;
      },
    }],
  });
  await server.listen();
  const url = server.resolvedUrls.local[0];
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const session_id = 'private-session';
  const sent = [];
  const decision = '要调整哪一次挥手？\n\n## options\n```json\n{"choices":["第一次挥手", "第二次挥手"]}\n```';
  const generating = { session_id, is_streaming: true, tool_progress: { steps: [{id: 1, label: '生成动作', state: 'running'}], elapsed_ms: 0 } };
  await page.route('**/*', route => {
    const path = route.request().url();
    if (path === url) return route.fulfill({contentType: 'text/html', body: '<div id="root" style="display:flex;height:540px"></div><script type="module" src="/progress.jsx"></script>'});
    if (path.startsWith(`${url}api/ai/sessions/${session_id}/messages`)) return route.fulfill({json: {
      ...generating, messages: [{type: 'user', content: '生成动作'}, {type: 'assistant', content: decision}],
      tool_progress: {...generating.tool_progress, elapsed_ms: 38000},
    }});
    if (path === `${url}api/ai/messages`) sent.push(route.request().postDataJSON());
    if (path.startsWith(`${url}api/`)) return route.fulfill({json: {session_id, sessions: []}});
    return path.startsWith(url) ? route.continue() : route.abort();
  });
  await page.clock.install({time: new Date('2026-01-01T00:00:00Z')});
  await page.clock.pauseAt(new Date('2026-01-01T00:00:02Z'));
  await page.goto(url);
  await page.waitForFunction(() => !!window.emit);
  const emit = (type, data) => page.evaluate(([type, data]) => window.emit(type, data), [type, data]);
  const status = page.getByRole('status');
  const text = () => page.locator('body').innerText();
  await emit('system:status', {available: true, sessions: []});
  await page.locator('textarea').fill('生成动作');
  await page.locator('textarea').press('Enter');
  await status.getByText('正在发送…').waitFor();
  await emit('session:switch', {session_id});
  await emit('message:start', {session_id});
  await status.getByText('等待模型响应…').waitFor();
  await emit('message:complete', {session_id: 'other', content: 'private-other'});
  assert.doesNotMatch(await text(), /private-/);
  assert.equal(await page.locator('textarea').isDisabled(), true);

  // Replay observed start offsets and tool durations using a virtual clock.
  const calls = [
    [4447, 39, '检查所选动作'], [10331, 22, '检查识图能力状态'],
    [13689, 28, '查看指定帧的姿势'], [17650, 256, '分析运动轨迹'],
    [21460, 16, '读取更多分析结果'], [28730, 140, '编辑动作（预览）'],
    [35144, 21, '分析运动轨迹', true],
  ];
  let elapsed = 0;
  const advance = async ms => { await page.clock.runFor(ms); elapsed += ms; };
  const finished = [];
  const snapshot = steps => emit('session:status', {session_id, is_streaming: true,
    tool_progress: {steps, elapsed_ms: elapsed}});
  for (const [i, [start, duration, label, failed]] of calls.entries()) {
    await advance(start - elapsed);
    const step = {id: i + 1, label, state: 'running'};
    await snapshot([...finished, step]);
    await status.getByText(`正在${label}…`).waitFor();
    await advance(duration);
    finished.push({...step, state: failed ? 'failed' : 'done'});
    if (finished.length > 4) finished.shift();
    await snapshot(finished);
    await status.getByText(failed ? `${label}失败` : `已${label}`).waitFor();
    await status.getByText('等待模型响应…').waitFor();
  }
  await advance(40043 - elapsed);
  await status.getByText('已用 40 秒').waitFor();
  assert.equal(await status.locator(':scope > div').count(), 5);
  assert.match(await status.innerText(), /已读取更多分析结果/);
  const scroll = page.locator('.overflow-y-auto').first();
  await scroll.evaluate(el => {
    el.firstElementChild.style.minHeight = '1800px';
    el.scrollTop = el.scrollHeight;
  });
  const before = await status.boundingBox();
  assert.ok(await scroll.evaluate(el => el.scrollTop > 120));
  await scroll.evaluate(el => { el.scrollTop = 0; });
  assert.deepEqual(await status.boundingBox(), before);
  assert.ok(before.y > 0 && before.y + before.height <= (await page.locator('textarea').boundingBox()).y);
  await emit('message:complete', {session_id, cancelled: true, success: false});
  await status.waitFor({state: 'hidden'});
  await emit('system:status', {available: true, sessions: [{session_id}], active_sessions: [generating]});
  await page.getByText(/已用 3[89] 秒/).waitFor();
  assert.equal(await status.count(), 1);
  await emit('message:complete', {session_id, message_id: 'private-id', success: true, content: '动作已生成。'});
  await page.getByText('动作已生成。').waitFor();
  assert.equal(await status.count(), 0);
  assert.doesNotMatch(await text(), /private-|已用|正在生成动作/);
  await emit('session:status', generating);
  await status.waitFor();
  await emit('system:error', {session_id, error: 'private-error'});
  await status.waitFor({state: 'hidden'});
  assert.doesNotMatch(await text(), /private-/);
  const answers = page.getByRole('button', {name: '第二次挥手'});
  assert.equal(await answers.count(), 1);
  assert.ok(await answers.first().isDisabled());
  await emit('message:complete', {session_id, message_id: 'choice', success: true, content: decision});
  await answers.nth(1).waitFor();
  assert.ok(await answers.last().isEnabled());
  assert.doesNotMatch(await text(), /## options|choices|```/);
  const posted = page.waitForRequest(`${url}api/ai/messages`);
  await answers.last().click();
  await posted;
  await status.getByText('正在发送…').waitFor();
  assert.ok(await answers.last().isDisabled());
  assert.deepEqual(sent.map(body => body.prompt), ['生成动作', '第二次挥手']);
  assert.equal(sent[1].session_id, session_id);
  assert.equal(sent[1].editor_context, '');
  await emit('message:complete', {session_id, message_id: 'followup', success: true,
    content: '调整幅度是多少？\n## options\n```json\n{bad}\n```'});
  await page.getByText('调整幅度是多少？').waitFor();
  assert.ok(await answers.last().isDisabled());
  assert.ok(await page.locator('textarea').isEnabled());
  assert.doesNotMatch(await text(), /## options|choices|```|\{bad\}/);
  console.log('AI sidebar progress and choices OK');
} finally {
  await browser.close();
  await server?.close();
}
