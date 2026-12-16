// Run via backend/tests/motion_workspace.py, which provisions a disposable API and database.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const port = Number(process.argv[2]);
assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
const server = await createServer({
  root: fileURLToPath(new URL('../', import.meta.url)), configFile: false,
  server: {host: '127.0.0.1', port: 0, hmr: false, proxy: {'/api': `http://127.0.0.1:${port}`}},
});
let browser;
try {
  await server.listen();
  browser = await chromium.launch();
  const page = await browser.newPage();
  const url = server.resolvedUrls.local[0];
  await page.route(url, route => route.fulfill({contentType: 'text/html', body: '<!doctype html><title>Storage</title>'}));
  await page.goto(url);
  const hashes = await page.evaluate(async () => {
    const {emptyClip} = await import('/src/doc/types.ts');
    const {newProjectWith} = await import('/src/doc/project.ts');
    const {loadWorkspace, saveWorkspace} = await import('/src/io/workspace.ts');
    if (await loadWorkspace() !== null) throw Error('Expected an empty test workspace');
    const clip = emptyClip();
    clip.frameCount = 120;
    clip.provenance = {sourceId: 'B', requestId: 'preview', version: 'v1', operations: []};
    clip.videoSource = {kind: 'generated', id: 'child', parentId: 'parent'};
    for (const [morphName, weight] of [['smile_expression_L', 0.8], ['smile_expression_R', 0.5]]) {
      clip.morphTracks[morphName] = [{morphName, frame: 90, weight}];
    }
    const project = newProjectWith('微笑', clip);
    const previous = structuredClone(project);
    const prior = previous.library[0].clip;
    prior.frameCount = 100;
    const saved = await saveWorkspace({project, activeClipId: project.library[0].id, currentFrame: 97,
      selection: {kind: 'none'}, cameraSelected: false, timelineMode: 'keys',
      past: [{clip: prior, project: previous, label: '原版'}], future: []});
    return [saved.data.library[0].clipHash, saved.history[0].snapshot.project.library[0].clipHash];
  });
  for (const hash of hashes) assert.match(hash, /^[0-9a-f]{64}$/);
  assert.notEqual(hashes[0], hashes[1]);
  await page.reload();
  const result = await page.evaluate(async () => {
    const {loadWorkspace} = await import('/src/io/workspace.ts');
    const {exportVmd, VmdNameError} = await import('/src/io/export-vmd.ts');
    const {parseVmd} = await import('/src/io/vmd.ts');
    const loaded = await loadWorkspace();
    const current = loaded.project.library.find(c => c.id === loaded.activeClipId).clip;
    const prior = loaded.past[0].clip;
    let blocked = false;
    try { exportVmd(current); } catch (error) {
      if (!(error instanceof VmdNameError)) throw error;
      blocked = error.invalidNames.length === 2;
    }
    const aliases = {smile_expression_L: 'smile_L', smile_expression_R: 'smile_R'};
    const exported = parseVmd(exportVmd(current, aliases).buffer).clip;
    return {blocked, frame: loaded.currentFrame, history: loaded.past.length, prior: prior.frameCount,
      priorWeight: prior.morphTracks.smile_expression_L[0].weight,
      frameCount: current.frameCount, request: current.provenance.requestId, parent: current.videoSource.parentId,
      lastKeys: Object.values(current.morphTracks).map(t => t.at(-1).frame),
      names: Object.keys(current.morphTracks).sort(), exported: Object.keys(exported.morphTracks).sort(),
      end: exported.frameCount};
  });
  assert.deepEqual(result, {blocked: true, frame: 97, history: 1, prior: 100, priorWeight: 0.8,
    frameCount: 120, request: 'preview', parent: 'parent', lastKeys: [90, 90],
    names: ['smile_expression_L', 'smile_expression_R'], exported: ['smile_L', 'smile_R'], end: 120});
  console.log('T16 T29 T30 workspace reload passed', result);
} finally {
  await browser?.close();
  await server.close();
}
