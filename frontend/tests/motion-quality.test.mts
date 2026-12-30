import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { clipFingerprint } from '../src/lib/clip-hash.ts';
import { parseVmd } from '../src/io/vmd.ts';
import { readMotionReference } from '../src/doc/motion-reference.ts';
import { composeMotionPatch } from '../src/doc/motion-patch.ts';
import { checkMotionCandidate } from '../src/doc/motion-quality.ts';
import { eulerDegToQuat } from '../src/lib/animation.ts';
import type { Clip } from '../src/doc/types.ts';
import { motionPmx, skeleton } from './motion-codec-fixture.mts';
import { reference, walk, wave, window } from './motion-reference-fixture.mts';

// 与 V2 引擎测试相同，仅在加载 reze-engine 时补齐包内 ESM 扩展名。
const hook = registerHooks({ resolve(name, context, next) {
  if (!context.parentURL?.includes('/reze-engine/dist/') || !/^\.\.?\//.test(name) || name.endsWith('.js')) return next(name, context);
  return next(name + (existsSync(new URL(name+'.js', context.parentURL)) ? '.js' : '/index.js'), context);
} });
const { PmxLoader, boneMarkerPositions } = await import('reze-engine');
const { EngineClipStore } = await import('../src/engine/clip-store.ts');
hook.deregister();

test('V3 / 锁定、时长、非有限数、接缝和引擎错帧均不能通过', async () => {
  const ref = await reference();
  const { clip, modifiedBones } = composeMotionPatch(ref, wave);
  function reject(edit: (bad: Clip) => void, pattern: RegExp) {
    const bad = structuredClone(clip);
    edit(bad);
    assert.throws(() => checkMotionCandidate(ref, bad, modifiedBones,
      () => ({ positions: new Float32Array(), evaluatedFrame: -1 })), pattern);
  }
  reject(c => c.frameCount++, /timeline_changed/);
  reject(c => c.boneTracks['センター'][111].translation.x++, /root_jump.*111/);
  reject(c => c.boneTracks['左足ＩＫ'][96].translation.z++, /locked_track_changed.*96/);
  reject(c => c.boneTracks['右腕'][91].rotation = eulerDegToQuat(170,0,0), /seam_discontinuity.*91/);
  reject(c => c.boneTracks['右腕'][151].translation.y++, /locked_track_changed.*151/);
  reject(c => c.boneTracks['右ひじ'][109].rotation.w = NaN, /non_finite_motion.*109/);
  reject(c => c.ikTracks['右足ＩＫ'][0].enabled = false, /locked_track_changed.*ikTracks/);
  reject(c => c.morphTracks['笑い'][0].weight = 0, /locked_track_changed.*morphTracks/);
  reject(() => {}, /engine_sampling_failed.*0/);
});

const bytes = (path: string) => Uint8Array.from(readFileSync(path)).buffer;
const { MOTION_TEST_PMX: pmx, MOTION_TEST_VMD: vmd } = process.env;
const inputs = [{ name: '合成四步', pmx: motionPmx(skeleton()), vmd: undefined as ArrayBuffer | undefined }];
if (pmx && vmd) inputs.push({ name: '授权素材', pmx: bytes(pmx), vmd: bytes(vmd) });
for (const input of inputs) test(`V3 / ${input.name} / 局部挥手、支撑、引擎回放及 VMD 往返`, async t => {
  const model = PmxLoader.loadFromBuffer(input.pmx);
  const bones = model.getSkeleton().bones;
  const mapping: Record<string,string> = {};
  if (!bones.some(b => b.name === '上半身3') && bones.some(b => b.name === '上半身2')) mapping['上半身3'] = '上半身2';
  const rig = { bones, mapping, ikEnabled: true };
  let loaded: Clip | undefined;
  function sample(clip: Clip, frame: number) {
    if (loaded !== clip) {
      model.loadClip('alpha', new EngineClipStore(clip, n => mapping[n] ?? n).getMap());
      loaded = clip;
    }
    model.show('alpha');
    model.seek(frame / 30);
    model.update(0, true);
    return { positions: Float32Array.from(boneMarkerPositions(model)), evaluatedFrame: Math.round(model.getAnimationProgress().current * 30) };
  }
  const base = input.vmd ? parseVmd(input.vmd).clip : walk(rig);
  const original = structuredClone(base);
  const version = createHash('sha256').update(new Uint8Array(input.pmx)).digest('hex');
  const ref = await readMotionReference(base, rig, window, version);
  assert.equal(ref.kind, 'ready');
  const { sourceVersion, lastFrame } = ref.summary;
  t.diagnostic(JSON.stringify({ version, mapping, sourceVersion, lastFrame, L: ref.space.L }));
  const { clip, modifiedBones, warnings } = composeMotionPatch(ref, wave);
  assert.deepEqual(modifiedBones, wave.include);
  const { before, after, r0, roundtrip, contacts, landings } = checkMotionCandidate(ref, clip, modifiedBones, sample);
  t.diagnostic(JSON.stringify({ r0, before, after, contacts, warnings }));
  assert.deepEqual(original, base);
  assert.deepEqual(original, ref.base);
  assert.equal(await clipFingerprint(structuredClone(base)), sourceVersion);
  assert.notEqual(await clipFingerprint(clip), sourceVersion);
  if (!input.vmd) assert.deepEqual(landings.map(e => [e.side,e.frame]), [['right',36],['left',66],['right',96],['left',126]]);
  for (const stats of [before, after]) {
    assert.ok(stats.lockedMax <= 1e-6 && stats.extraSlide <= .01 && stats.footMax <= .02);
    assert.deepEqual(stats.landings, landings);
    assert.ok(stats.wristChange > .1);
  }
  // 检验真实骨点而不是“键数增加”：腕高于肘，前臂相对身体横轴先向内再向外。
  for (const candidate of [clip, roundtrip]) {
    const poses = [112,120,128].map(f => {
      const { positions: p } = sample(candidate, f);
      const index = (name: string) => 3 * bones.findIndex(b => b.name === name);
      const elbow = index('右ひじ'), wrist = index('右手首');
      const x = index('左腕'), y = index('右腕');
      const axis = [0,1,2].map(i => p[x+i]-p[y+i]);
      const lateral = axis.reduce((s,v,i) => s + v*(p[wrist+i]-p[elbow+i]), 0) / Math.hypot(...axis);
      return { f, up: (p[wrist+1]-p[elbow+1])/ref.space.L, lateral: lateral/ref.space.L };
    });
    t.diagnostic(JSON.stringify(poses));
    assert.ok(poses.every(p => p.up > .03), '挥手时手腕应高于手肘');
    assert.ok(poses[1].lateral - Math.max(poses[0].lateral, poses[2].lateral) > .06, '缺少往返摆动');
  }
});
