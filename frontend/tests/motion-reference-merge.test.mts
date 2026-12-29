import test from 'node:test';
import assert from 'node:assert/strict';
import { composeMotionPatch, type MotionPatchIR } from '../src/doc/motion-patch.ts';
import { makeBoneKeyframe, sampleBoneTrack, slerp } from '../src/doc/clip-ops.ts';
import { eulerDegToQuat } from '../src/lib/animation.ts';
import { reference, walk, wave } from './motion-reference-fixture.mts';

test('V3 / 禁止空计划、未授权写轨、冲突、越界、额外字段与非法权重', async () => {
  const ref = await reference();
  const key = wave.keys[1];
  for (const invalid of [
    { include: [] }, { include: ['左腕'] }, { include: ['右腕','右腕'] }, { lock: ['右腕'] },
    { include: ['右腕'] }, { lock: ['missing'] }, { keyposes: [] }, { keys: [] },
    { fadeIn: 31 }, { fadeOut: -1 }, { fadeIn: 1.5 }, { fadeOut: Infinity },
    { keys: [key,key] }, { keys: [key, wave.keys[0]] },
    { keys: [{ ...key, frame: 89 }] }, { keys: [{ ...key, frame: 151 }] },
    { keys: [{ ...key, center: { up: 1 } }] }, { keys: [{ ...key, weights: { left: { arm_up: .3 } } }] },
    ...[{ arm_up: NaN }, { arm_up: 1.01 }, { arm_up: .1, arm_down: .1 }, { elbow_swing_up: .2 }, {}, { bad: .1 }]
      .map(right => ({ keys: [{ frame: 106, weights: { right } }] })),
  ]) assert.throws(() => composeMotionPatch(ref, { ...wave, ...invalid } as MotionPatchIR), JSON.stringify(invalid));
});

test('V3 / 非线性稀疏摆臂的窗口外逐帧采样及全程平移不变，其他轨深拷贝', async () => {
  const source = walk();
  const first = makeBoneKeyframe('右腕', 10, { rotation: eulerDegToQuat(15,0,10) });
  const last = makeBoneKeyframe('右腕', 174, { rotation: eulerDegToQuat(0,38,0), translation: { x: 1, y: 2, z: -1 } });
  last.interpolation.rotation = [{ x: 10, y: 98 }, { x: 95, y: 115 }];
  last.interpolation.translationX = [{ x: 80, y: 10 }, { x: 121, y: 94 }];
  source.boneTracks['右腕'] = [first, last];
  const vec = { x: 0, y: 1, z: 0 };
  source.camera.push({ frame: 115, distance: 18, target: vec, rotation: vec, fov: 30, interpolation: new Uint8Array(24) });
  source.light.push({ frame: 123, color: vec, direction: vec });
  source.selfShadow.push({ frame: 119, mode: 1, distance: .4 });
  const ref = await reference(source);
  const { clip, modifiedBones } = composeMotionPatch(ref, { ...wave, keys: [
    { frame: 90, weights: { right: { arm_up: .4 } } },
  ] });
  assert.deepEqual(modifiedBones, ['右腕']);
  assert.equal(clip.frameCount, source.frameCount);
  for (let f = 0; f <= source.frameCount; f++) {
    const a = sampleBoneTrack(source.boneTracks['右腕'], f)!;
    const b = sampleBoneTrack(clip.boneTracks['右腕'], f)!;
    for (const axis of ['x','y','z'] as const) assert.ok(Math.abs(a.translation[axis]-b.translation[axis]) < 1e-6);
    if (f <= 90 || f >= 150) {
      for (const axis of ['x','y','z','w'] as const) assert.ok(Math.abs(a.rotation[axis]-b.rotation[axis]) < 1e-6);
    }
  }
  const untouched = (c: typeof source) => ({ ...c, boneTracks: { ...c.boneTracks, 右腕: [] } });
  assert.deepEqual(untouched(clip), untouched(source));
  clip.boneTracks['右ひじ'][0].rotation.x++;
  clip.camera[0].interpolation![0]++;
  clip.morphTracks['笑い'][0].weight++;
  assert.deepEqual(ref.base, source);
});

test('V3 / 默认 8 帧及非对称淡入淡出按最短弧合成，零淡化仍保留接缝', async () => {
  const ref = await reference();
  const run = (fadeIn?: number, fadeOut?: number) => composeMotionPatch(ref, { ...wave, fadeIn, fadeOut }).clip.boneTracks['右腕'];
  const full = run(0,0), original = ref.base.boneTracks['右腕'];
  for (const f of [90,150]) assert.deepEqual(full[f], original[f]);
  for (const [track, from, to] of [[run(),94,146],[run(4,20),92,140]] as const) {
    for (const f of [from,to]) assert.deepEqual(track[f].rotation, slerp(original[f].rotation, full[f].rotation, .5));
  }
});

test('V3 / 没有手首原轨时只在窗口内部新增旋转，左右两侧均为单位姿势', async () => {
  const source = walk();
  delete source.boneTracks['右手首'];
  const result = composeMotionPatch(await reference(source), wave);
  const track = result.clip.boneTracks['右手首'];
  const rest = makeBoneKeyframe('右手首', 0).rotation;
  for (const f of [0,89,90,150,151,180]) assert.deepEqual(sampleBoneTrack(track, f)?.rotation, rest);
  assert.notDeepEqual(sampleBoneTrack(track, 120)?.rotation, rest);
});
