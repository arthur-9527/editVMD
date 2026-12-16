// Run with Node and Playwright Chromium. All library writes stay in this test.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const browser = await chromium.launch();
let server;
try {
  server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)), configFile: false,
    esbuild: {jsx: 'automatic'}, server: {host: '127.0.0.1', port: 0, hmr: false},
    optimizeDeps: {include: ['react','react/jsx-dev-runtime','react-dom/client','reze-engine','clsx','tailwind-merge']},
    plugins: [{
      name: 'delivery-test',
      resolveId(id) { if (id === '/delivery.js') return id; },
      load(id) { if (id === '/delivery.js') return `export {createRoot} from 'react-dom/client'; export {createElement} from 'react';`; },
    }],
  });
  await server.listen();
  const page = await browser.newPage();
  const url = server.resolvedUrls.local[0];
  const files = [];
  let attempts = 0;
  await page.route('**/*', route => {
    const req = route.request();
    if (req.url() === url) return route.fulfill({contentType:'text/html', body:'<div id="root"></div>'});
    if (req.url().startsWith(`${url}api/library/`) && req.method() === 'PUT') {
      if (++attempts === 1) return route.fulfill({status:503, json:{detail:'模拟失败'}});
      const {name, data_base64} = req.postDataJSON();
      files.push({id:req.url().split('/').pop(), name, data_base64});
      return route.fulfill({json:{name}});
    }
    if (req.url().startsWith(url) || req.url().startsWith('blob:')) return route.continue();
    return route.abort();
  });
  await page.goto(url);
  const result = await page.evaluate(async () => {
    const {createRoot, createElement:h} = await import('/delivery.js');
    const {StudioProvider, useStudioActions, useStudioSnapshotReader} = await import('/src/state/studio-store.tsx');
    const {PlaybackProvider} = await import('/src/state/playback-store.tsx');
    const {ToolBridge} = await import('/src/ai/tools.ts');
    const {aiChannel} = await import('/src/ai/channel.ts');
    const {EDITOR_PREFIX} = await import('/src/ai/motion-capabilities.ts');
    const {emptyClip} = await import('/src/doc/types.ts');
    const {newProjectWith} = await import('/src/doc/project.ts');
    const {writeVmd} = await import('/src/io/vmd.ts');
    const {makeBoneKeyframe} = await import('/src/doc/clip-ops.ts');
    let actions, read;
    function Harness() {
      actions = useStudioActions();
      read = useStudioSnapshotReader();
      return h(ToolBridge, {getEngine: () => null, importCapture: async videoId =>
        read().project.library.find(item => item.sourceVideoId === videoId)?.id ??
        actions.importLibraryClip('动捕', clip, undefined, {videoId})});
    }
    const root = createRoot(document.querySelector('#root'));
    root.render(h(StudioProvider, null, h(PlaybackProvider, null, h(Harness))));
    const deadline = performance.now() + 5000;
    while (!aiChannel.handlers.get('tool:call')?.length) {
      if (performance.now() > deadline) throw Error('ToolBridge missing');
      await new Promise(resolve => requestAnimationFrame(resolve));
    }
    const call = (tool, args, request_id = crypto.randomUUID()) => new Promise((resolve,reject) => {
      const timer = setTimeout(() => reject(Error(tool + ' timed out')), 5000);
      aiChannel.send = (type, msg) => {
        if (type !== 'tool:result' || msg.request_id !== request_id) return false;
        clearTimeout(timer);
        if (msg.ok) resolve(msg.data); else reject(Error(msg.error));
        return true;
      };
      aiChannel.dispatch('tool:call', {request_id, tool:EDITOR_PREFIX + tool, args});
    });
    const downloads = [];
    HTMLAnchorElement.prototype.click = function () { downloads.push(this.download); };
    const project = newProjectWith('原件', emptyClip());
    const active = project.library[0].id;
    actions.restoreProject(project, active);
    const clip = emptyClip();
    clip.frameCount = 120;
    clip.boneTracks['右腕'] = [0,120].map(f => makeBoneKeyframe('右腕', f, {translation:{x:f,y:0,z:0}}));
    clip.morphTracks['あ'] = [{frame:120,morphName:'あ',weight:1}];
    const input = {name:'挥手', data_base64:btoa(String.fromCharCode(...new Uint8Array(writeVmd(clip))))};
    const generate = () => call('import_vmd_bytes', input, 'generate');
    const failed = await generate().then(() => false, () => read().project.library.length === 1);
    const saved = await generate();
    const replay = await generate();
    aiChannel.dispatch('message:complete', {});
    const adjust = async (target, op) => {
      const source = await call('inspect_motion', {target});
      return call('preview_motion', {target:source.target,operations:[op]});
    };
    const first = await adjust(saved.target, {op:'retime',speed:0.8});
    const second = await adjust(first.target, {op:'morph',morphs:['笑い'],weight:0.8});
    const rejected = await call('capture_preview', {}).then(() => false, () => true);
    const state = read();
    if (downloads.length || document.querySelector('[aria-label="动作精修"]')) throw Error('Unexpected UI');
    await call('export_vmd', {target:second.target});
    window.testVideo = async () => {
      const reference = 'a'.repeat(32);
      const first = await call('import_capture', {reference});
      const again = await call('import_capture', {reference});
      const {target} = await call('inspect_motion', {target:again.target});
      const face = await call('transfer_video_face', {target, channels:[['あ']], samples:[[0,0],[.5,.75],[1,0]]});
      return [first.target.id === again.target.id, face.target.id !== target.id, face.updated,
        read().project.library.length - state.project.library.length];
    };
    return {failed, replayed:replay.replayed, rejected, active:state.activeClipId === active,
      unchanged:JSON.stringify(project.tracks) === JSON.stringify(state.project.tracks),
      names:state.project.library.map(item => item.name), downloads};
  });
  const names = ['挥手','01_调整_挥手','02_调整_挥手'];
  assert.deepEqual(result, {failed:true,replayed:true,rejected:true,active:true,unchanged:true,
    names:['原件', ...names],downloads:['02_调整_挥手.vmd']});
  assert.equal(attempts, 4);
  assert.equal(new Set(files.map(f => f.id)).size, 3);
  assert.deepEqual(files.map(f => f.name), names);
  const tracks = await page.evaluate(async files => {
    const {parseVmd} = await import('/src/io/vmd.ts');
    return files.map(f => {
      const {clip} = parseVmd(Uint8Array.from(atob(f.data_base64), c => c.charCodeAt(0)).buffer);
      return [clip.frameCount,clip.morphTracks['あ'].at(-1).frame,!!clip.morphTracks['笑い']];
    });
  }, files);
  assert.deepEqual(tracks, [[120,120,false],[150,150,false],[150,150,true]]);
  assert.deepEqual(await page.evaluate(() => window.testVideo()), [true, true, ['あ'], 2]);
  assert.equal(files.length, 5);
  const face = await page.evaluate(async files => {
    const {parseVmd} = await import('/src/io/vmd.ts');
    const [source, saved] = files.map(f => parseVmd(Uint8Array.from(atob(f.data_base64), c => c.charCodeAt(0)).buffer).clip);
    return [JSON.stringify(source.boneTracks) === JSON.stringify(saved.boneTracks),
      source.morphTracks['あ'].length, saved.morphTracks['あ'].map(k => [k.frame,k.weight])];
  }, files.slice(3));
  assert.deepEqual(face, [true, 1, [[0,0],[60,.75],[120,0]]]);
  console.log('Passed: delivery, VMD round trips, capture reuse and independent face transfer');
} finally {
  await server?.close();
  await browser.close();
}
