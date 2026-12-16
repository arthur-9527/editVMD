// Run with Node and Playwright Chromium. Simulate SSE and REST without a model or database.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const browser = await chromium.launch();
let server;
try {
  server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)), configFile: false,
    esbuild: { jsx: 'automatic' }, server: { host: '127.0.0.1', port: 0, hmr: false },
    optimizeDeps: { include: ['react', 'react/jsx-dev-runtime', 'react-dom/client', 'clsx', 'tailwind-merge'] },
    plugins: [{
      name: 'progress-test',
      resolveId(id) { if (id === '/progress.jsx') return id; },
      load(id) {
        if (id === '/progress.jsx') return `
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
  const generating = { session_id, is_streaming: true, tool_progress: { label: '正在生成动作…', elapsed_ms: 0 } };
  await page.route('**/*', route => {
    const path = route.request().url();
    if (path === url) return route.fulfill({contentType: 'text/html', body: '<div id="root"></div><script type="module" src="/progress.jsx"></script>'});
    if (path.startsWith(`${url}api/ai/sessions/${session_id}/messages`)) return route.fulfill({json: {
      ...generating, messages: [{type: 'user', content: '生成动作'}],
      tool_progress: {...generating.tool_progress, elapsed_ms: 38000},
    }});
    if (path.startsWith(`${url}api/`)) return route.fulfill({json: {session_id, sessions: []}});
    return path.startsWith(url) ? route.continue() : route.abort();
  });
  await page.goto(url);
  await page.waitForFunction(() => !!window.emit);
  const emit = (type, data) => page.evaluate(([type, data]) => window.emit(type, data), [type, data]);
  const status = page.getByRole('status');
  const text = () => page.locator('body').innerText();
  await emit('system:status', {available: true, sessions: []});
  await page.locator('textarea').fill('生成动作');
  await page.locator('textarea').press('Enter');
  assert.equal(await status.innerText(), '正在思考…');
  await emit('session:switch', {session_id});
  await emit('session:status', generating);
  await status.getByText('正在生成动作…').or(page.getByText('正在生成动作…', {exact:true})).first().waitFor();
  await emit('message:complete', {session_id: 'other', content: 'private-other'});
  assert.equal(await status.innerText(), '正在生成动作…');
  assert.doesNotMatch(await text(), /private-|已用/);
  await emit('session:status', {...generating, tool_progress: null});
  await page.getByText('正在思考…', {exact:true}).waitFor();
  assert.equal(await page.locator('textarea').isDisabled(), true);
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
  console.log('AI sidebar progress OK');
} finally {
  await browser.close();
  await server?.close();
}
