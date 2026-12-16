// Optional browser checks. Run with Node, Playwright Chromium and ffprobe installed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';

// A double-sided triangle bound to one movable bone, entirely in memory.
function fixture() {
  const bytes = [];
  function write(method, n) {
    const b = Buffer.alloc(4);
    b[method](n);
    bytes.push(...b);
  }
  const int = n => write('writeInt32LE', n);
  const float = (...ns) => ns.forEach(n => write('writeFloatLE', n));
  function text(s) {
    const buf = Buffer.from(s);
    int(buf.length);
    bytes.push(...buf);
  }
  bytes.push(...Buffer.from('PMX ')); float(2);
  bytes.push(8, 1, 0, 1, 1, 1, 1, 1, 1);
  ['triangle', '', '', ''].forEach(text);
  int(3);
  for (const [x,y] of [[-2,8],[0,15],[2,8]]) {
    float(x,y,0, 0,0,-1, 0,0);
    bytes.push(0,0); // BDEF1, bone index 0
    float(1); // edge scale
  }
  int(3); bytes.push(0,1,2);
  int(0); int(1);
  text('blue'); text('');
  float(0,0.3,1,1, 0,0,0, 1, 0.3,0.3,0.3);
  bytes.push(1); float(0,0,0,1); float(1);
  bytes.push(255,255,0,0,255);
  text(''); int(3);
  int(1); text('センター'); text('center'); float(0,10,0);
  bytes.push(255); int(0); bytes.push(30,0); float(0,1,0);
  int(0); int(0); int(0); int(0);
  return bytes;
}

// Linux headless needs Vulkan shared images for the WebGPU swap chain.
const browser = await chromium.launch({args:[
  '--enable-unsafe-webgpu','--use-angle=swiftshader',
  ...(process.platform === 'linux' ? ['--enable-features=Vulkan','--use-vulkan=swiftshader','--disable-vulkan-surface'] : []),
]});
let server;
try {
  server = await createServer({
    root:fileURLToPath(new URL('../',import.meta.url)), configFile:false,
    esbuild:{jsx:'automatic'}, server:{host:'127.0.0.1',port:0,hmr:false},
    optimizeDeps:{include:['react','react/jsx-dev-runtime','react-dom/client','reze-engine','clsx','tailwind-merge']},
    plugins:[{
      name:'motion-test-entry',
      resolveId(id) { if (id==='/motion-test-entry.js') return id; },
      load(id) {
        if (id==='/motion-test-entry.js') return `
          import {createRoot} from 'react-dom/client';
          import {createElement} from 'react';
          export {createRoot,createElement};
        `;
      },
    }],
  });
  await server.listen();
  const page = await browser.newPage({viewport:{width:320,height:240}});
  const url = server.resolvedUrls.local[0];
  page.on('pageerror',e=>console.error(e.message));
  page.on('console',msg=>{
    if (msg.type()==='error' || msg.type()==='warning' || msg.text().startsWith('Samples ')) console.log(msg.text().slice(0,400));
  });
  await page.route('**/*',route=>{
    const request = route.request().url();
    if (request === url) return route.fulfill({contentType:'text/html',body:'<style>canvas{width:320px;height:240px}</style><div id="root"></div>'});
    if (request.startsWith(url) || request.startsWith('blob:')) return route.continue();
    return route.abort();
  });
  await page.goto(url);
  // Exercise the real ToolBridge and panel without a network model or a user project.
  const workflow = await page.evaluate(async () => {
    const {createRoot, createElement: h} = await import('/motion-test-entry.js');
    const {StudioProvider, useStudioActions} = await import('/src/state/studio-store.tsx');
    const {PlaybackProvider} = await import('/src/state/playback-store.tsx');
    const {ToolBridge} = await import('/src/ai/tools.ts');
    const {aiChannel} = await import('/src/ai/channel.ts');
    const {emptyClip} = await import('/src/doc/types.ts');
    const {newProjectWith} = await import('/src/doc/project.ts');
    const {parseVmd, writeVmd} = await import('/src/io/vmd.ts');
    const {makeBoneKeyframe} = await import('/src/doc/clip-ops.ts');
    const mount = document.body.appendChild(document.createElement('div'));
    const root = createRoot(mount);
    let actions;
    function Harness() {
      actions = useStudioActions();
      return h(ToolBridge, {getEngine: () => null, panelOpen: true});
    }
    const send = aiChannel.send;
    let download;
    const receive = e => {
      if (e.target instanceof HTMLAnchorElement) {
        e.preventDefault();
        download = fetch(e.target.href).then(r => r.arrayBuffer());
      }
    };
    document.addEventListener('click', receive);
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      document.body.appendChild(this);
      try { click.call(this); } finally { this.remove(); }
    };
    const call = (tool, args = {}) => new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error(`No response from ${tool}`)), 4000);
      aiChannel.send = (type, result) => {
        if (type !== 'tool:result') return false;
        clearTimeout(timeout);
        if (result.ok) resolve(result.data);
        else reject(Error(`${tool}: ${result.error}`));
        return true;
      };
      aiChannel.dispatch('tool:call', {request_id:crypto.randomUUID(), tool, args});
    });
    const paint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    try {
      root.render(h(StudioProvider, null, h(PlaybackProvider, null, h(Harness))));
      const deadline = performance.now() + 4000;
      while (!aiChannel.handlers.get('tool:call')?.length) {
        if (performance.now() > deadline) throw Error('ToolBridge did not subscribe');
        await paint();
      }
      const project = newProjectWith('A', emptyClip());
      const active = project.library[0].id;
      actions.restoreProject(project, active);
      const clip = emptyClip();
      clip.frameCount = 120;
      clip.boneTracks['右腕'] = [0,120].map(f => makeBoneKeyframe('右腕', f, {translation:{x:f,y:0,z:0}}));
      clip.morphTracks['あ'] = [{frame:120, morphName:'あ', weight:1}];
      const imported = await call('import_vmd_bytes', {name:'B',video_asset_id:'child',parent_video_id:'parent',
        data_base64:btoa(String.fromCharCode(...new Uint8Array(writeVmd(clip))))});
      aiChannel.dispatch('message:complete', {});
      const source = await call('inspect_motion', {target:imported.target});
      const preview = await call('preview_motion', {target:source.target, requestId:'chain', operations:[{op:'retime',speed:0.8}]});
      const next = await call('preview_motion', {target:preview.draft, requestId:'chain', operations:[{op:'morph',morphs:['笑い'],weight:0.8}]});
      await paint();
      const panel = mount.querySelector('[aria-label="动作精修"]');
      const apply = [...panel.querySelectorAll('button')].find(b => b.textContent === '保存为新片段');
      if (!apply || apply.disabled) throw Error(panel.textContent);
      apply.click();
      const current = await call('get_editor_state');
      const target = current.lastMotion;
      const delivery = await call('export_vmd', {target});
      const output = parseVmd(await download).clip;
      actions.undo();
      const undone = await call('get_editor_state');
      const stale = await call('export_vmd', {target}).then(() => false, () => true);
      actions.redo();
      const redone = await call('inspect_motion', {target});
      return {active:current.activeClipId===active, distinct:target.id!==active && target.id!==imported.clipId,
        imported:source.videoSource, edited:redone.videoSource, applied:current.clips.length,
        undo:undone.clips.length, original:undone.clips.some(c => c.id===imported.clipId), stale,
        draftEnd:next.diff.after, frame:output.frameCount, morph:output.morphTracks['あ'].at(-1).frame,
        smile:!!output.morphTracks['笑い'], delivery:delivery.delivery};
    } finally {
      aiChannel.send = send;
      HTMLAnchorElement.prototype.click = click;
      document.removeEventListener('click', receive);
      root.unmount();
      mount.remove();
    }
  });
  const expectedSource = {kind:'generated',id:'child',parentId:'parent'};
  assert.deepEqual(workflow, {active:true,distinct:true,imported:expectedSource,edited:expectedSource,
    applied:3,undo:2,original:true,stale:true,draftEnd:150,frame:150,morph:150,smile:true,delivery:'download_requested'});
  console.log('ToolBridge and panel workflow passed');
  const result = await page.evaluate(async bytes=>{
    const {captureColor, encodePreview} = await import('/src/ai/motion-media.ts');
    const {emptyClip} = await import('/src/doc/types.ts');
    const {makeBoneKeyframe} = await import('/src/doc/clip-ops.ts');
    const {default:Host} = await import('/src/engine/EngineHost.tsx');
    const {newProjectWith} = await import('/src/doc/project.ts');
    const {bakeComposition,exportMotion,resolveMotion} = await import('/src/doc/motion-target.ts');
    const {sampleAt} = await import('/src/doc/motion-checks.ts');
    const {parseVmd} = await import('/src/io/vmd.ts');
    const {createRoot,createElement} = await import('/motion-test-entry.js');
    const host = await new Promise((resolve,reject)=>{
      const timeout = setTimeout(()=>reject(Error('WebGPU initialization timeout')),30000);
      createRoot(document.querySelector('#root')).render(createElement(Host,{
        onReady:h=>{clearTimeout(timeout);resolve(h);},
        onStatus:s=>{if (s.kind==='error') reject(Error(s.message));},
      }));
    });
    await host.loadPmxFolder([new File([new Uint8Array(bytes)],'sample.pmx')],{boneMap:{}});
    const name = 'センター';
    function motion(xs) {
      const keys = xs.map((x,i)=>makeBoneKeyframe(name,i*15,{translation:{x,y:0,z:0}}));
      return {...emptyClip(),frameCount:90,boneTracks:{[name]:keys}};
    }
    const still = motion([1,1,1]);
    const clip = motion([0,2,-2,2,-2,2,0]);
    const target = {clip,from:0,to:91,offset:0};
    host.attachClip(clip);
    const reference = [0,15,30].map(f=>{
      host.syncClip(clip,f);
      host.getEngine().renderFrame(0);
      return host.getBoneWorldPositions()[0];
    });
    // Frame 5 starts at source 15. A is on screen while we sample the arrangement.
    const project = newProjectWith('sample',clip);
    const block = project.tracks[0].placements[0];
    Object.assign(block,{start:5,in:15,out:46,weight:0.3});
    const state = {project,clip,activeClipId:block.clipId};
    const arranged = resolveMotion(state,{kind:'composition'});
    const trimmed = resolveMotion(state,{kind:'placement',id:block.id});
    const back = parseVmd(exportMotion(state,arranged.receipt,'all').buffer).clip;
    const samples = [0,4,5,20,35];
    const ai = samples.map(f=>sampleAt(arranged,f,host.sampleFrame).positions[0]);
    const cut = sampleAt(trimmed,5,host.sampleFrame).positions[0];
    const reloaded = samples.map(f=>host.sampleFrame(back,f).positions[0]);
    const baked = bakeComposition(project);
    host.attachClip(baked);
    const viewport = samples.map(f=>{
      host.syncClip(baked,f);
      host.getEngine().renderFrame(0);
      return host.getBoneWorldPositions()[0];
    });
    host.attachClip(still);
    host.syncClip(still,9);
    const before = host.getAnimationProgress();
    const frames = [0,15,30,15,0];
    const read = c=>frames.map(f=>host.sampleFrame(c,f).positions[0]);
    const dynamic = read(clip), fixed = read(still);
    console.log('Samples '+JSON.stringify({dynamic,fixed,before}));
    const draw = frame=>captureColor(host,target,frame,'none');
    const changed = draw(15).toDataURL() !== draw(30).toDataURL();
    const controller = new AbortController();
    let aborted = false;
    try {
      await encodePreview(0,90,15,f=>{
        if (f===4) setTimeout(()=>controller.abort(),0);
        return draw(f);
      },controller.signal);
    } catch (e) {
      if (e.name!=='AbortError') throw e;
      aborted = true;
    }
    const afterCancel = host.getAnimationProgress();
    const {blob} = await encodePreview(0,90,15,draw,new AbortController().signal);
    return {reference,dynamic,fixed,ai,viewport,reloaded,cut,changed,aborted,before,afterCancel,after:host.getAnimationProgress(),video:[...new Uint8Array(await blob.arrayBuffer())]};
  },fixture());
  const {video,...checks} = result;
  console.log(checks);
  // The engine approximates Bezier inversion even at exact key times.
  const [a,b,c] = checks.reference;
  checks.reference.forEach((x,i)=>assert.ok(Math.abs(x-[0,2,-2][i])<0.001));
  assert.deepEqual(checks.dynamic,[a,b,c,b,a]);
  assert.ok(Math.abs(checks.cut-2)<0.001);
  for (const row of [checks.ai,checks.viewport,checks.reloaded]) {
    [0,0,0.6,-0.6,0.6].forEach((expected,i)=>assert.ok(Math.abs(row[i]-expected)<0.001, `sample ${i}: ${row[i]} vs ${expected}`));
  }
  assert.deepEqual(checks.afterCancel,checks.before);
  assert.deepEqual(checks.fixed,[1,1,1,1,1]);
  assert.deepEqual(checks.after,checks.before);
  assert.ok(checks.changed && checks.aborted);
  const report = JSON.parse(execFileSync('ffprobe',['-v','error','-show_entries',
    'frame=pts_time:stream=codec_name,r_frame_rate:format=duration','-of','json','pipe:0'],{input:Buffer.from(video)}));
  assert.equal(report.frames.length,45);
  assert.equal(Number(report.format.duration),3);
  report.frames.forEach(({pts_time},i)=>assert.ok(Math.abs(Number(pts_time)-i/15)<0.001));
  console.log(report.streams,report.frames.length,'frames',report.format.duration,'seconds');
} finally {
  await browser.close();
  await server?.close();
}
