import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import type { BrowserWindow } from 'electron';

type Source = 'desktop' | 'backend' | 'renderer';
const limit = 5 * 1024 * 1024;

export function runtimeLog(run: string, directories: string[]) {
  let index = 0;
  function write(source: Source, message: string) {
    const line = `${new Date().toISOString()} run=${run} ${message.slice(0, 4096).replace(/[\r\n\x00]/g, ' ')}\n`;
    while (index < directories.length) {
      try {
        const dir = directories[index];
        const file = join(dir, `${source}.log`);
        if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
        if (existsSync(file) && statSync(file).size + Buffer.byteLength(line) > limit) {
          for (let i = 3; i >= 1; i--) {
            const old = i === 1 ? file : `${file}.${i - 1}`;
            if (existsSync(old)) renameSync(old, `${file}.${i}`);
          }
        }
        appendFileSync(file, line, { mode: 0o600 });
        return;
      } catch (error) {
        console.error('日志目录不可写', directories[index], (error as NodeJS.ErrnoException).code);
        index++;
      }
    }
  }
  function capture(stream: Readable, name: string) {
    // Do not persist arbitrary SDK output, prompts, SQL parameters or HTTP headers.
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    lines.on('line', line => {
      const record = line.match(/^EDITVMD_EVENT ([a-zA-Z0-9_/.{}: =-]+)$/);
      const frame = line.match(/^\s*File "([^"\n]+)", line (\d+)(?:, in ([\w<>]+))?/);
      const failure = line.match(/^([\w.]+(?:Error|Exception|Exit|Failure))\b/);
      const logger = line.match(/^(INFO|WARNING|ERROR|CRITICAL) ([\w.]+):/);
      const reason = line.match(/\b(?:WinError \d+|Errno \d+|ECONNREFUSED|ETIMEDOUT|ENOENT|EACCES|EADDRINUSE|[45]\d\d (?:Unauthorized|Forbidden|Not Found|Bad Request|Internal Server Error|Too Many Requests))\b/);
      const missing = line.match(/No module named '([\w.]+)'/);
      const detail = frame ? `${frame[1].split(/[\\/]/).pop()}:${frame[2]} ${frame[3] ?? ''}` : failure?.[1] ?? logger?.[0];
      if (record) write('backend', record[1]);
      else if (detail || reason || missing || line.startsWith('Traceback')) {
        write('backend', `${name} ${detail ?? 'exception'} ${reason?.[0] ?? ''}${missing ? ' missing=' + missing[1] : ''}`.trim());
      }
    });
    lines.on('error', error => write('desktop', `backend ${name} stream error=${error.name}`));
  }
  function watch(window: BrowserWindow, origin: string) {
    const wc = window.webContents;
    const log = (msg: string) => write('renderer', msg);
    wc.on('did-finish-load', () => log('page loaded'));
    wc.on('did-fail-load', (_e, code) => log(`load failed code=${code}`));
    wc.on('render-process-gone', (_e, info) => log(`renderer ${info.reason} code=${info.exitCode}`));
    wc.on('console-message', event => {
      if (event.level === 'error' || event.level === 'warning') {
        const marker = event.message.match(/^\[ai-channel\] (?:SSE disconnected|system:error|命令失败 [\w:]+|解析失败)/);
        log(`${event.level} ${marker?.[0] ?? 'console'} line=${event.lineNumber}`);
      }
    });
    const filter = { urls: ['http://127.0.0.1/*'] };
    const requests = wc.session.webRequest;
    requests.onBeforeSendHeaders(filter, (d, done) => {
      const url = new URL(d.url);
      if (url.origin === origin && url.pathname.startsWith('/api/')) {
        d.requestHeaders['X-EditVMD-Request'] = String(d.id);
        log(`req=${d.id} ${d.method} /api/${url.pathname.split('/')[2].replace(/[^a-z_-]/gi, '')}`);
      }
      done({ requestHeaders: d.requestHeaders });
    });
    requests.onCompleted(filter, d => log(`req=${d.id} status=${d.statusCode}`));
    requests.onErrorOccurred(filter, d => log(`req=${d.id} failed=${d.error}`));
  }
  return { write, capture, watch, get directory() { return directories[index] ?? '日志目录不可写'; } };
}
